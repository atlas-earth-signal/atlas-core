/* ------------------
   生ペイロード・ソース状態・Discord購読・保持期間の掃除。
   ------------------ */
import {randomUUID} from 'node:crypto';
import type {RawPayloadMeta, SourceHealth, SourceState} from '../types.ts';
import {clampLimit, clampOffset} from './base.ts';
import {toRawPayloadMeta} from './rows.ts';
import type {Row} from './rows.ts';
import {ApprovalStore} from './approvals.ts';

export abstract class MiscStore extends ApprovalStore {
  saveRawPayload(
    sourceId: string,
    body: string,
    contentType: string | null,
    now = new Date(),
  ): string {
    /* ------------------
       保存ペイロードは1MB（バイト）上限。生データは再処理/デバッグ用で
       アーカイブではない。文字数で切ると多バイト文字で上限を超え、
       サロゲートペアの途中で切れて壊れるためバイト単位で切る。
       ------------------ */
    const capped = capUtf8Bytes(body, 1_000_000);
    /* ------------------
       直近の保存分と本文が同一なら新規行を作らず取得時刻だけ進める。
       静的な一覧を短周期で再取得する経路で、同じ本文が何百行も
       積み上がってDBを圧迫するのを防ぐ。
       ------------------ */
    const latest = this.db
      .query(
        `SELECT id, body FROM raw_payloads WHERE source_id = ?
       ORDER BY fetched_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sourceId) as Row | null;
    if (latest && latest.body === capped) {
      this.db
        .query(
          'UPDATE raw_payloads SET fetched_at = ?, content_type = ? WHERE id = ?',
        )
        .run(now.toISOString(), contentType, latest.id as string);
      return latest.id as string;
    }
    const id = randomUUID();
    this.db
      .query(
        'INSERT INTO raw_payloads (id, source_id, fetched_at, content_type, body) VALUES (?,?,?,?,?)',
      )
      .run(id, sourceId, now.toISOString(), contentType, capped);
    return id;
  }

  /**
   * ------------------
   * 生ペイロードのメタデータのみ — 本文が一覧経由で出ることは決してない。
   * ------------------
   */
  listRawPayloads(
    opts: {sourceId?: string; limit?: number; offset?: number} = {},
  ): {items: RawPayloadMeta[]; total: number} {
    const where = opts.sourceId ? 'WHERE source_id = ?' : '';
    const params: string[] = opts.sourceId ? [opts.sourceId] : [];
    const limit = clampLimit(opts.limit, 100, 500);
    const offset = clampOffset(opts.offset);
    const total = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM raw_payloads ${where}`)
        .get(...params) as Row
    ).c as number;
    const rows = this.db
      .query(
        `SELECT id, source_id, fetched_at, content_type,
              LENGTH(CAST(body AS BLOB)) AS byte_length
       FROM raw_payloads ${where}
       ORDER BY fetched_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[];
    return {items: rows.map(toRawPayloadMeta), total};
  }

  /**
   * ------------------
   * 本文を含む完全な生ペイロード。内部再処理専用。
   * ------------------
   */
  getRawPayload(id: string): (RawPayloadMeta & {body: string}) | null {
    const r = this.db
      .query(
        `SELECT id, source_id, fetched_at, content_type, body,
              LENGTH(CAST(body AS BLOB)) AS byte_length
       FROM raw_payloads WHERE id = ?`,
      )
      .get(id) as Row | null;
    return r ? {...toRawPayloadMeta(r), body: r.body as string} : null;
  }

  getSourceState(sourceId: string): SourceState {
    const r = this.db
      .query('SELECT * FROM source_state WHERE source_id = ?')
      .get(sourceId) as Row | null;
    if (!r) {
      return {
        sourceId,
        health: 'unknown',
        lastAttemptAt: null,
        lastSuccessAt: null,
        consecutiveFailures: 0,
        lastErrorClass: null,
        lastError: null,
        nextRunAt: null,
        circuitOpenUntil: null,
        lastItemCount: null,
      };
    }
    return {
      sourceId,
      health: ([
        'unknown',
        'ok',
        'error',
        'disabled',
        'not-implemented',
      ].includes(r.health as string)
        ? r.health
        : 'unknown') as SourceHealth,
      lastAttemptAt: (r.last_attempt_at as string | null) ?? null,
      lastSuccessAt: (r.last_success_at as string | null) ?? null,
      consecutiveFailures: Math.max(
        0,
        Math.trunc(r.consecutive_failures as number) || 0,
      ),
      lastErrorClass: (r.last_error_class as string | null) ?? null,
      lastError: (r.last_error as string | null) ?? null,
      nextRunAt: (r.next_run_at as string | null) ?? null,
      circuitOpenUntil: (r.circuit_open_until as string | null) ?? null,
      lastItemCount: (r.last_item_count as number | null) ?? null,
    };
  }

  saveSourceState(s: SourceState): void {
    this.db
      .query(
        `INSERT INTO source_state (source_id, health, last_attempt_at, last_success_at, consecutive_failures,
           last_error_class, last_error, next_run_at, circuit_open_until, last_item_count)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(source_id) DO UPDATE SET health=excluded.health, last_attempt_at=excluded.last_attempt_at,
           last_success_at=excluded.last_success_at, consecutive_failures=excluded.consecutive_failures,
           last_error_class=excluded.last_error_class, last_error=excluded.last_error,
           next_run_at=excluded.next_run_at, circuit_open_until=excluded.circuit_open_until,
           last_item_count=excluded.last_item_count`,
      )
      .run(
        s.sourceId,
        s.health,
        s.lastAttemptAt,
        s.lastSuccessAt,
        s.consecutiveFailures,
        s.lastErrorClass,
        s.lastError,
        s.nextRunAt,
        s.circuitOpenUntil,
        s.lastItemCount,
      );
  }

  listDiscordSubscriptions(
    guildId: string | null,
    channelId: string,
  ): string[] {
    const rows = this.db
      .query(
        'SELECT kind FROM discord_subscriptions WHERE guild_id = ? AND channel_id = ? ORDER BY kind',
      )
      .all(guildId ?? '', channelId) as Row[];
    return rows.map(r => r.kind as string);
  }

  subscribeDiscord(
    guildId: string | null,
    channelId: string,
    kind: string,
    userId: string | null,
    now = new Date(),
  ): {created: boolean} {
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO discord_subscriptions
         (guild_id, channel_id, kind, created_by, created_at) VALUES (?,?,?,?,?)`,
      )
      .run(guildId ?? '', channelId, kind, userId, now.toISOString()) as {
      changes: number;
    };
    return {created: res.changes > 0};
  }

  unsubscribeDiscord(
    guildId: string | null,
    channelId: string,
    kind: string,
  ): boolean {
    const res = this.db
      .query(
        'DELETE FROM discord_subscriptions WHERE guild_id = ? AND channel_id = ? AND kind = ?',
      )
      .run(guildId ?? '', channelId, kind) as {changes: number};
    return res.changes > 0;
  }

  discordChannelsFor(
    kind: string,
  ): {guildId: string | null; channelId: string}[] {
    const rows = this.db
      .query(
        'SELECT guild_id, channel_id FROM discord_subscriptions WHERE kind = ? ORDER BY channel_id',
      )
      .all(kind) as Row[];
    return rows.map(r => ({
      guildId: (r.guild_id as string) || null,
      channelId: r.channel_id as string,
    }));
  }

  /* ------------------
     掃除で代表/プライマリが消えたインシデントを修復する。
     代表が居ないと残メンバーが重複排除フィルタで一覧から消え続け、
     プライマリが居ないと抑制判定の基準が無くなるためである。
     残メンバーが1件だけならグループ自体を解消する。
     ------------------ */
  private repairIncidents(): void {
    const groups = this.db
      .query(
        `SELECT incident_id AS id, COUNT(*) AS c,
              SUM(incident_primary) AS primaries,
              SUM(incident_representative) AS representatives
       FROM events WHERE incident_id IS NOT NULL
       GROUP BY incident_id
       HAVING c = 1 OR primaries = 0 OR representatives = 0
          OR primaries > 1 OR representatives > 1`,
      )
      .all() as Row[];
    const clear = this.db.query(
      'UPDATE events SET incident_id=NULL, incident_primary=0, ' +
        'incident_representative=0 WHERE incident_id=?',
    );
    const membersStmt = this.db.query(
      `SELECT id, status, incident_primary, incident_representative
       FROM events WHERE incident_id=?
       ORDER BY (status='active') DESC, first_seen_at, rowid`,
    );
    const setFlags = this.db.query(
      'UPDATE events SET incident_primary=?, incident_representative=? WHERE id=?',
    );
    for (const group of groups) {
      const incidentId = group.id as string;
      if ((group.c as number) <= 1) {
        clear.run(incidentId);
        continue;
      }
      const members = membersStmt.all(incidentId) as Row[];
      const primary =
        members.find(m => m.incident_primary === 1) ?? members[0]!;
      const representative =
        members.find(
          m => m.incident_representative === 1 && m.status === 'active',
        ) ?? members[0]!;
      for (const member of members) {
        setFlags.run(
          member.id === primary.id ? 1 : 0,
          member.id === representative.id ? 1 : 0,
          member.id as string,
        );
      }
    }
  }

  /**
   * ------------------
   * 保持: 古い解決済み/失効イベントと生ペイロードを削除する。
   * ------------------
   */
  prune(
    eventDays: number,
    rawDays: number,
    now = new Date(),
    rawPerSource = 0,
  ): {events: number; raw: number; deliveries: number} {
    return this.transaction(() =>
      this.pruneInner(eventDays, rawDays, now, rawPerSource),
    );
  }

  private pruneInner(
    eventDays: number,
    rawDays: number,
    now: Date,
    rawPerSource: number,
  ): {events: number; raw: number; deliveries: number} {
    const validDays = (d: number) => Number.isFinite(d) && d > 0;
    eventDays = validDays(eventDays) ? eventDays : 0;
    rawDays = validDays(rawDays) ? rawDays : 0;
    rawPerSource =
      Number.isFinite(rawPerSource) && rawPerSource > 0
        ? Math.trunc(rawPerSource)
        : 0;
    let events = 0;
    let raw = 0;
    let deliveries = 0;
    if (eventDays > 0) {
      const cutoff = new Date(
        now.getTime() - eventDays * 86400_000,
      ).toISOString();
      const res = this.db
        .query(
          "DELETE FROM events WHERE status != 'active' AND last_seen_at < ?",
        )
        .run(cutoff) as {changes: number};
      events = res.changes;
      if (events > 0) this.repairIncidents();
      // ------------------
      // 確定済みダイジェスト項目と判断監査行はイベント保持期間を共有する。
      // ------------------
      this.db
        .query(
          "DELETE FROM delivery_digest_items WHERE status != 'pending' AND created_at < ?",
        )
        .run(cutoff);
      this.db
        .query('DELETE FROM delivery_decisions WHERE created_at < ?')
        .run(cutoff);
      // ------------------
      // 配信時間の実測サンプルもイベント保持期間を共有する。
      // ------------------
      this.db
        .query('DELETE FROM delivery_latency_samples WHERE created_at < ?')
        .run(cutoff);
      this.db
        .query(
          "DELETE FROM approval_requests WHERE status != 'pending' AND created_at < ?",
        )
        .run(cutoff);
      // -------------------------------------------------------------
      // 確定済み配信ジョブはイベント保持期間を共有する。保留中ジョブは
      // 決して削除しない（送信試行がまだ残っている）。
      // -------------------------------------------------------------
      const dq = this.db
        .query(
          "DELETE FROM delivery_queue WHERE status != 'pending' AND COALESCE(sent_at, created_at) < ?",
        )
        .run(cutoff) as {changes: number};
      deliveries = dq.changes;
    }
    if (rawDays > 0) {
      const cutoff = new Date(
        now.getTime() - rawDays * 86400_000,
      ).toISOString();
      const res = this.db
        .query('DELETE FROM raw_payloads WHERE fetched_at < ?')
        .run(cutoff) as {changes: number};
      raw = res.changes;
    }
    if (rawPerSource > 0) {
      /* ------------------
         ソースごとに最新rawPerSource件だけ残す。日数保持の内側でも
         大きな一覧の高頻度取得でDBが膨らむ経路への歯止め。
         ------------------ */
      const res = this.db
        .query(
          `DELETE FROM raw_payloads WHERE rowid IN (
           SELECT rowid FROM (
             SELECT rowid, ROW_NUMBER() OVER (
               PARTITION BY source_id
               ORDER BY fetched_at DESC, rowid DESC
             ) AS rn FROM raw_payloads
           ) WHERE rn > ?
         )`,
        )
        .run(rawPerSource) as {changes: number};
      raw += res.changes;
    }
    return {events, raw, deliveries};
  }
}

/* ------------------
   UTF-8バイト上限で切り詰める。末尾の不完全な多バイト列は
   TextDecoder の非致命モードで落とす。
   ------------------ */
function capUtf8Bytes(body: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= maxBytes) return body;
  return new TextDecoder('utf-8', {fatal: false})
    .decode(bytes.slice(0, maxBytes))
    .replace(/\uFFFD+$/, '');
}
