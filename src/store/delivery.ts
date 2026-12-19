/* ------------------
   配信キュー・ダイジェスト集約・配信判断の監査記録。
   ------------------ */
import {randomUUID} from 'node:crypto';
import type {
  DeliveryDecision,
  DeliveryDecisionKind,
  DeliveryJob,
  DeliveryLatencySample,
  DigestItem,
  KindLatencyStats,
  LatencyStageStats,
  PendingDigestBucket,
  Severity,
} from '../types.ts';
import {toDelivery, toDigestItem} from './rows.ts';
import type {Row} from './rows.ts';
import {EventStore} from './events.ts';
import {clampLimit, clampOffset} from './base.ts';

export abstract class DeliveryStore extends EventStore {
  enqueueDelivery(
    job: Omit<
      DeliveryJob,
      | 'id'
      | 'status'
      | 'attempts'
      | 'lastError'
      | 'createdAt'
      | 'sentAt'
      | 'jobType'
      | 'sourceId'
      | 'immediate'
      | 'metadata'
    > &
      Partial<
        Pick<DeliveryJob, 'jobType' | 'sourceId' | 'immediate' | 'metadata'>
      >,
    now = new Date(),
  ): DeliveryJob {
    if (typeof job.payload !== 'string' || job.payload.length > 1_000_000) {
      throw new TypeError(
        '配信ペイロードは1MB以下の文字列でなければなりません',
      );
    }
    const id = randomUUID();
    this.db
      .query(
        `INSERT INTO delivery_queue (id, event_id, channel, transition, payload, status, attempts,
           next_attempt_at, last_error, created_at, sent_at, job_type, source_id, immediate, metadata)
         VALUES (?,?,?,?,?,'pending',0,?,NULL,?,NULL,?,?,?,?)`,
      )
      .run(
        id,
        job.eventId,
        job.channel,
        job.transition,
        job.payload,
        job.nextAttemptAt,
        now.toISOString(),
        job.jobType ?? 'event',
        job.sourceId ?? null,
        job.immediate ? 1 : 0,
        JSON.stringify(job.metadata ?? {}),
      );
    return this.getDelivery(id)!;
  }

  getDelivery(id: string): DeliveryJob | null {
    const r = this.db
      .query('SELECT * FROM delivery_queue WHERE id = ?')
      .get(id) as Row | null;
    return r ? toDelivery(r) : null;
  }

  dueDeliveries(now = new Date(), limit = 50): DeliveryJob[] {
    /*
     * ------------------
     * 負のLIMITはSQLiteで無制限になるため必ず正規化する。
     * ------------------
     */
    const rows = this.db
      .query(
        "SELECT * FROM delivery_queue WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY immediate DESC, created_at, rowid LIMIT ?",
      )
      .all(now.toISOString(), clampLimit(limit, 50, 1000)) as Row[];
    return rows.map(toDelivery);
  }

  updateDelivery(
    id: string,
    patch: Partial<
      Pick<
        DeliveryJob,
        'status' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'sentAt'
      >
    >,
  ): void {
    /* ------------------
       パッチされた列だけを原子的に更新する。読み込み→全列書き戻しだと
       並行更新（試行回数とステータス等）が互いを上書きしてしまう。
       ------------------ */
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push('status=?');
      params.push(patch.status);
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts=?');
      params.push(Math.max(0, Math.trunc(patch.attempts) || 0));
    }
    if (patch.nextAttemptAt !== undefined) {
      sets.push('next_attempt_at=?');
      params.push(patch.nextAttemptAt);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error=?');
      params.push(patch.lastError);
    }
    if (patch.sentAt !== undefined) {
      sets.push('sent_at=?');
      params.push(patch.sentAt);
    }
    if (!sets.length) return;
    this.db
      .query(`UPDATE delivery_queue SET ${sets.join(', ')} WHERE id=?`)
      .run(...params, id);
  }

  /**
   * ------------------
   * イベント+チャンネルの直近配信時刻（クールダウン確認用）。
   * ------------------
   */
  lastDeliveryAt(eventId: string, channel: string): string | null {
    const r = this.db
      .query(
        `SELECT MAX(COALESCE(sent_at, created_at)) AS t FROM delivery_queue
         WHERE event_id = ? AND channel = ? AND status IN ('sent','dry-run')`,
      )
      .get(eventId, channel) as Row | null;
    return (r?.t as string | null) ?? null;
  }

  listDeliveries(limit = 100): DeliveryJob[] {
    const rows = this.db
      .query(
        'SELECT * FROM delivery_queue ORDER BY created_at DESC, rowid DESC LIMIT ?',
      )
      .all(clampLimit(limit, 100, 1000)) as Row[];
    return rows.map(toDelivery);
  }

  /**
   * ------------------------------------------------------------------
   * カットオフ以降にソース向けに作成された非即時配信（ダイジェストと
   * 集約経路ジョブ）。ソース別レート制限を駆動する。即時（高深刻度
   * 迂回）ジョブは数にも入らずブロックもされない。
   * ------------------------------------------------------------------
   */
  countRateLimitedDeliveries(
    sourceId: string,
    sinceIso: string,
  ): {count: number; oldestAt: string | null} {
    const r = this.db
      .query(
        `SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM delivery_queue
         WHERE source_id = ? AND immediate = 0 AND created_at > ?
           AND status IN ('pending','sent','dry-run')`,
      )
      .get(sourceId, sinceIso) as Row;
    return {
      count: r.c as number,
      oldestAt: (r.oldest as string | null) ?? null,
    };
  }

  /*
   * ------------------
   * ダイジェスト集約
   * ------------------
   */

  addDigestItem(
    item: Omit<
      DigestItem,
      | 'id'
      | 'offsetAt'
      | 'carriedCount'
      | 'status'
      | 'digestJobId'
      | 'createdAt'
    >,
    now = new Date(),
  ): DigestItem {
    const id = randomUUID();
    this.db
      .query(
        `INSERT INTO delivery_digest_items (id, bucket_key, source_id, kind, event_id, transition,
           severity, title, region, occurred_at, initial_sync, offset_at, carried_count, status,
           window_ends_at, digest_job_id, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,0,'pending',?,NULL,?)`,
      )
      .run(
        id,
        item.bucketKey,
        item.sourceId,
        item.kind,
        item.eventId,
        item.transition,
        item.severity,
        item.title,
        item.region,
        item.occurredAt,
        item.initialSync ? 1 : 0,
        item.windowEndsAt,
        now.toISOString(),
      );
    return toDigestItem(
      this.db
        .query('SELECT * FROM delivery_digest_items WHERE id = ?')
        .get(id) as Row,
    );
  }

  pendingDigestItems(bucketKey?: string): DigestItem[] {
    const rows = (
      bucketKey
        ? this.db
            .query(
              "SELECT * FROM delivery_digest_items WHERE status='pending' AND bucket_key=? ORDER BY created_at",
            )
            .all(bucketKey)
        : this.db
            .query(
              "SELECT * FROM delivery_digest_items WHERE status='pending' ORDER BY created_at",
            )
            .all()
    ) as Row[];
    return rows.map(toDigestItem);
  }

  countPendingDigest(bucketKey: string): number {
    const r = this.db
      .query(
        "SELECT COUNT(*) AS c FROM delivery_digest_items WHERE status='pending' AND bucket_key=?",
      )
      .get(bucketKey) as Row;
    return r.c as number;
  }

  /**
   * ------------------
   * バケットの最も早い保留ウィンドウ終了（新項目はそのウィンドウへ参加）。
   * ------------------
   */
  pendingDigestWindowEnd(bucketKey: string): string | null {
    const r = this.db
      .query(
        "SELECT MIN(window_ends_at) AS t FROM delivery_digest_items WHERE status='pending' AND bucket_key=?",
      )
      .get(bucketKey) as Row;
    return (r.t as string | null) ?? null;
  }

  /**
   * ------------------------------------------------------------------
   * 集約ウィンドウが閉じたバケットキーと、最古項目が最大年齢を超えた
   * バケット（レート制限を越えて強制送出する。繰り越しでウィンドウが
   * 遠い将来まで延びていても同様）。
   * ------------------------------------------------------------------
   */
  dueDigestBuckets(now = new Date(), maxAgeSec = 0): string[] {
    const ageCutoff =
      maxAgeSec > 0
        ? new Date(now.getTime() - maxAgeSec * 1000).toISOString()
        : null;
    const rows = this.db
      .query(
        `SELECT bucket_key FROM delivery_digest_items
         WHERE status='pending' GROUP BY bucket_key
         HAVING MIN(window_ends_at) <= ? OR (? IS NOT NULL AND MIN(created_at) <= ?)
         ORDER BY MIN(window_ends_at)`,
      )
      .all(now.toISOString(), ageCutoff, ageCutoff) as Row[];
    return rows.map(r => r.bucket_key as string);
  }

  /**
   * ------------------
   * イベントの保留中ダイジェスト項目（回復オフセット検索用）。
   * ------------------
   */
  findPendingDigestItem(eventId: string): DigestItem | null {
    const r = this.db
      .query(
        "SELECT * FROM delivery_digest_items WHERE status='pending' AND event_id=? AND offset_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get(eventId) as Row | null;
    return r ? toDigestItem(r) : null;
  }

  markDigestItemOffset(id: string, now = new Date()): void {
    /*
     * ------------------
     * 保留中かつ未相殺の項目だけ。確定済み項目を変更しない。
     * ------------------
     */
    this.db
      .query(
        'UPDATE delivery_digest_items SET offset_at=? ' +
          "WHERE id=? AND status='pending' AND offset_at IS NULL",
      )
      .run(now.toISOString(), id);
  }

  /**
   * ------------------
   * バケット全体を延期する（レート制限）: ウィンドウを延ばし繰り越しを数える。
   * ------------------
   */
  carryDigestBucket(bucketKey: string, windowEndsAt: string): number {
    const res = this.db
      .query(
        "UPDATE delivery_digest_items SET window_ends_at=?, carried_count=carried_count+1 WHERE status='pending' AND bucket_key=?",
      )
      .run(windowEndsAt, bucketKey) as {changes: number};
    return res.changes;
  }

  /**
   * ------------------
   * バケットウィンドウを即座に閉じる（初回同期ダイジェスト）。
   * ------------------
   */
  closeDigestBucket(bucketKey: string, now = new Date()): number {
    const res = this.db
      .query(
        "UPDATE delivery_digest_items SET window_ends_at=? WHERE status='pending' AND bucket_key=? AND window_ends_at > ?",
      )
      .run(now.toISOString(), bucketKey, now.toISOString()) as {
      changes: number;
    };
    return res.changes;
  }

  markDigestItemsDigested(ids: string[], digestJobId: string): void {
    /* ------------------
       保留中の項目だけを確定させる。再実行や重複idで確定済み項目の
       紐付け先ジョブを上書きしない（冪等）。
       ------------------ */
    const stmt = this.db.query(
      "UPDATE delivery_digest_items SET status='digested', digest_job_id=? " +
        "WHERE id=? AND status='pending'",
    );
    this.transaction(() => {
      for (const id of new Set(ids)) stmt.run(digestJobId, id);
    });
  }

  recordDecision(
    d: {
      eventId: string | null;
      sourceId: string;
      kind: string | null;
      transition: string | null;
      severity: Severity | null;
      decision: DeliveryDecisionKind;
      detail?: string | null;
      jobId?: string | null;
    },
    now = new Date(),
  ): DeliveryDecision {
    const decision: DeliveryDecision = {
      id: randomUUID(),
      eventId: d.eventId,
      sourceId: d.sourceId,
      kind: d.kind,
      transition: d.transition,
      severity: d.severity,
      decision: d.decision,
      detail: d.detail ?? null,
      jobId: d.jobId ?? null,
      jobStatus: null,
      dryRun: null,
      createdAt: now.toISOString(),
    };
    this.db
      .query(
        `INSERT INTO delivery_decisions (id, event_id, source_id, kind, transition, severity,
           decision, detail, job_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        decision.id,
        decision.eventId,
        decision.sourceId,
        decision.kind,
        decision.transition,
        decision.severity,
        decision.decision,
        decision.detail,
        decision.jobId,
        decision.createdAt,
      );
    try {
      this.onDecision?.(decision);
    } catch {
      /*
       * ------------------
       * シンクが配信を壊してはならない
       * ------------------
       */
    }
    return decision;
  }

  listDecisions(
    opts:
      | number
      | {
          limit?: number;
          offset?: number;
          decision?: DeliveryDecisionKind;
          sourceId?: string;
        } = 100,
  ): DeliveryDecision[] {
    const o = typeof opts === 'number' ? {limit: opts} : opts;
    const limit = clampLimit(o.limit, 100, 500);
    const offset = clampOffset(o.offset);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (o.decision) {
      where.push('d.decision = ?');
      params.push(o.decision);
    }
    if (o.sourceId) {
      where.push('d.source_id = ?');
      params.push(o.sourceId);
    }
    const rows = this.db
      .query(
        `SELECT d.*, q.status AS job_status FROM delivery_decisions d
       LEFT JOIN delivery_queue q ON q.id = d.job_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[];
    return rows.map(r => {
      const jobStatus = (r.job_status as DeliveryJob['status'] | null) ?? null;
      return {
        id: r.id as string,
        eventId: (r.event_id as string | null) ?? null,
        sourceId: r.source_id as string,
        kind: (r.kind as string | null) ?? null,
        transition: (r.transition as string | null) ?? null,
        severity: (r.severity as Severity | null) ?? null,
        decision: r.decision as DeliveryDecisionKind,
        detail: (r.detail as string | null) ?? null,
        jobId: (r.job_id as string | null) ?? null,
        jobStatus,
        dryRun: jobStatus === null ? null : jobStatus === 'dry-run',
        createdAt: r.created_at as string,
      };
    });
  }

  countDecisions(
    filters: {decision?: DeliveryDecisionKind; sourceId?: string} = {},
  ): number {
    const where: string[] = [];
    const params: string[] = [];
    if (filters.decision) {
      where.push('decision = ?');
      params.push(filters.decision);
    }
    if (filters.sourceId) {
      where.push('source_id = ?');
      params.push(filters.sourceId);
    }
    const r = this.db
      .query(
        `SELECT COUNT(*) AS c FROM delivery_decisions
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      )
      .get(...params) as Row;
    return r.c as number;
  }

  /**
   * ------------------
   * バケットごとにグループ化した保留中ダイジェスト項目（運用者画面）。
   * ------------------
   */
  pendingDigestBuckets(): PendingDigestBucket[] {
    const rows = this.db
      .query(
        `SELECT bucket_key, source_id, COUNT(*) AS c,
              SUM(CASE WHEN offset_at IS NOT NULL THEN 1 ELSE 0 END) AS offset_c,
              SUM(initial_sync) AS initial_c,
              MAX(carried_count) AS max_carried,
              MIN(window_ends_at) AS window_ends_at,
              MIN(created_at) AS oldest_created_at,
              GROUP_CONCAT(DISTINCT kind) AS kinds
       FROM delivery_digest_items WHERE status='pending'
       GROUP BY bucket_key, source_id
       ORDER BY window_ends_at, bucket_key`,
      )
      .all() as Row[];
    return rows.map(r => ({
      bucketKey: r.bucket_key as string,
      sourceId: r.source_id as string,
      kinds: ((r.kinds as string | null) ?? '').split(',').filter(Boolean),
      count: r.c as number,
      offsetCount: (r.offset_c as number | null) ?? 0,
      initialSyncCount: (r.initial_c as number | null) ?? 0,
      maxCarriedCount: (r.max_carried as number | null) ?? 0,
      windowEndsAt: r.window_ends_at as string,
      oldestCreatedAt: r.oldest_created_at as string,
    }));
  }

  /**
   * ------------------
   * admin API向け集約カウンタ（保留、溢れ、判断）。
   * ------------------
   */
  deliveryStats(): {
    pendingDigestItems: number;
    pendingDigestBuckets: number;
    decisions: Record<string, number>;
  } {
    const pending = this.db
      .query(
        "SELECT COUNT(*) AS c, COUNT(DISTINCT bucket_key) AS b FROM delivery_digest_items WHERE status='pending'",
      )
      .get() as Row;
    const rows = this.db
      .query(
        'SELECT decision, COUNT(*) AS c FROM delivery_decisions GROUP BY decision',
      )
      .all() as Row[];
    const decisions: Record<string, number> = {};
    for (const r of rows) decisions[r.decision as string] = r.c as number;
    return {
      pendingDigestItems: pending.c as number,
      pendingDigestBuckets: pending.b as number,
      decisions,
    };
  }

  /*
   * ------------------
   * 配信時間の実測
   * ------------------
   */

  /**
   * ------------------------------------------------------------------
   * 遷移1件の実測サンプルを記録する。compatSentAtは送出前に記録する
   * ため通常nullで、実際のSSE送出時にmarkLatencyCompatSentが埋める。
   * 計測失敗で配信を止めないよう、呼び出し側で例外を隔離すること。
   * ------------------------------------------------------------------
   */
  recordLatencySample(
    s: Omit<DeliveryLatencySample, 'id' | 'createdAt'>,
    now = new Date(),
  ): DeliveryLatencySample {
    const sample: DeliveryLatencySample = {
      ...s,
      id: randomUUID(),
      createdAt: now.toISOString(),
    };
    this.db
      .query(
        `INSERT INTO delivery_latency_samples (id, event_id, source_id, kind, transition,
           source_at, detected_at, decided_at, compat_sent_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sample.id,
        sample.eventId,
        sample.sourceId,
        sample.kind,
        sample.transition,
        sample.sourceAt,
        sample.detectedAt,
        sample.decidedAt,
        sample.compatSentAt,
        sample.createdAt,
      );
    return sample;
  }

  /* ------------------
     互換APIのSSE送出時刻を、同じイベント・遷移の最新サンプルへ
     後付けする。集約フレームは合流待ちの後に送出されるため、
     記録時点では送出時刻が未定である。既に送出時刻がある場合は
     最初の送出を保持し、上書きしない。対象が無ければ何もしない。
     ------------------ */
  markLatencyCompatSent(
    eventId: string,
    transition: string,
    at = new Date(),
  ): void {
    this.db
      .query(
        `UPDATE delivery_latency_samples SET compat_sent_at = ?
         WHERE id = (
           SELECT id FROM delivery_latency_samples
           WHERE event_id = ? AND transition = ? AND compat_sent_at IS NULL
           ORDER BY created_at DESC, rowid DESC LIMIT 1
         )`,
      )
      .run(at.toISOString(), eventId, transition);
  }

  /**
   * ------------------------------------------------------------------
   * 種別ごとの配信時間集計。sinceIso以降のサンプルが対象で、
   * 情報源時刻が無いもの、検知より未来のもの（予報の対象時刻等）、
   * 7日を超えるもの（発生から大きく遅れた続報・履歴補完）は
   * excludedとして数え、所要時間の集計からは除く。段階ごとの
   * 所要時間は情報源時刻を起点とする。
   * ------------------------------------------------------------------
   */
  latencyStats(
    sinceIso: string,
    limit = 100_000,
  ): {since: string; kinds: KindLatencyStats[]} {
    const rows = this.db
      .query(
        `SELECT kind, source_at, detected_at, decided_at, compat_sent_at
         FROM delivery_latency_samples WHERE created_at >= ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(sinceIso, clampLimit(limit, 100_000, 500_000)) as Row[];
    const maxLatencyMs = 7 * 86400_000;
    interface Acc {
      samples: number;
      excluded: number;
      detection: number[];
      decision: number[];
      compat: number[];
    }
    const byKind = new Map<string, Acc>();
    for (const r of rows) {
      const kind = r.kind as string;
      let acc = byKind.get(kind);
      if (!acc) {
        acc = {
          samples: 0,
          excluded: 0,
          detection: [],
          decision: [],
          compat: [],
        };
        byKind.set(kind, acc);
      }
      const sourceMs = r.source_at ? Date.parse(r.source_at as string) : NaN;
      const detectedMs = Date.parse(r.detected_at as string);
      const detectionMs = detectedMs - sourceMs;
      if (
        !Number.isFinite(sourceMs) ||
        !Number.isFinite(detectedMs) ||
        detectionMs < 0 ||
        detectionMs > maxLatencyMs
      ) {
        acc.excluded++;
        continue;
      }
      acc.samples++;
      acc.detection.push(detectionMs / 1000);
      const decidedMs = Date.parse(r.decided_at as string);
      if (Number.isFinite(decidedMs) && decidedMs >= sourceMs) {
        acc.decision.push((decidedMs - sourceMs) / 1000);
      }
      if (r.compat_sent_at) {
        const sentMs = Date.parse(r.compat_sent_at as string);
        if (Number.isFinite(sentMs) && sentMs >= sourceMs) {
          acc.compat.push((sentMs - sourceMs) / 1000);
        }
      }
    }
    const stage = (values: number[]): LatencyStageStats => {
      if (!values.length) {
        return {count: 0, medianSec: null, p95Sec: null, maxSec: null};
      }
      const sorted = [...values].sort((a, b) => a - b);
      const at = (q: number): number =>
        sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
      const round = (v: number): number => Math.round(v * 10) / 10;
      return {
        count: sorted.length,
        medianSec: round(at(0.5)),
        p95Sec: round(at(0.95)),
        maxSec: round(sorted[sorted.length - 1]!),
      };
    };
    const kinds = [...byKind.entries()]
      .map(([kind, acc]) => ({
        kind,
        samples: acc.samples,
        excluded: acc.excluded,
        detection: stage(acc.detection),
        decision: stage(acc.decision),
        compat: stage(acc.compat),
      }))
      .sort((a, b) => b.samples - a.samples || a.kind.localeCompare(b.kind));
    return {since: sinceIso, kinds};
  }
}
