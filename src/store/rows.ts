/* ------------------
   DB行とドメイン型の変換、アーカイブカーソル、検索フィルタ型。
   保存行が壊れていても一覧全体を落とさない防御はここに集約する。
   ------------------ */
import {isKind, isSeverity} from '../types.ts';
import type {
  ApprovalRequest,
  ApprovalStatus,
  AtlasEvent,
  DeliveryJob,
  DigestItem,
  Lifecycle,
  RawPayloadMeta,
  Severity,
} from '../types.ts';

/**
 * ------------------
 * SQLiteの1行。列名から値への対応で、型は変換関数が検証する。
 * ------------------
 */
export type Row = Record<string, unknown>;

/* ------------------
   保存JSONの防御的解析。1行の破損で一覧全体が例外にならないよう、
   解析できない値は空オブジェクトとして扱う。
   ------------------ */
export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * ------------------
 * events 行を AtlasEvent へ変換する。壊れたJSON列は空として扱う。
 * ------------------
 */
export function toEvent(r: Row): AtlasEvent {
  return {
    id: r.id as string,
    fingerprint: r.fingerprint as string,
    contentHash: r.content_hash as string,
    sourceId: r.source_id as string,
    externalId: strOrNull(r.external_id),
    /*
     * ------------------
     * 未知の種別/深刻度は表示可能な既定へ倒し、型の嘘を残さない。
     * ------------------
     */
    kind: isKind(r.kind) ? r.kind : 'weather-info',
    title: typeof r.title === 'string' ? r.title : '',
    body: strOrNull(r.body),
    region: strOrNull(r.region),
    severity: isSeverity(r.severity) ? r.severity : 'info',
    state: r.status === 'resolved' ? 'resolved' : 'active',
    status:
      r.status === 'resolved' || r.status === 'expired' ? r.status : 'active',
    magnitude: numOrNull(r.magnitude),
    depthKm: numOrNull(r.depth_km),
    latitude: numOrNull(r.latitude),
    longitude: numOrNull(r.longitude),
    occurredAt: strOrNull(r.occurred_at),
    expiresAt: strOrNull(r.expires_at),
    metadata: parseJsonObject(r.metadata),
    firstSeenAt: r.first_seen_at as string,
    lastSeenAt: r.last_seen_at as string,
    updatedAt: strOrNull(r.updated_at) ?? (r.last_seen_at as string),
    incidentId: strOrNull(r.incident_id),
    incidentPrimary: (r.incident_primary as number | null) === 1,
    incidentRepresentative: (r.incident_representative as number | null) === 1,
  };
}

/**
 * ------------------
 * イベント一覧の絞り込み条件。未指定の項目は条件にしない。
 * ------------------
 */
export interface ListEventsFilter {
  kind?: string;
  sourceId?: string;
  severity?: Severity;
  status?: string;
  limit?: number;
  offset?: number;
  /**
   * ------------------
   * 一覧に非代表メンバーも含める（既定は重複排除済み表示）。
   * ------------------
   */
  includeDuplicates?: boolean;
}

/**
 * ------------------
 * アーカイブ検索の期間・種別・経路条件。期間は両端を含む。
 * ------------------
 */
export interface ArchiveFilter {
  /**
   * ------------------
   * ISOタイムスタンプ。COALESCE(occurred_at, last_seen_at)と比較、両端含む。
   * ------------------
   */
  from?: string;
  to?: string;
  /**
   * ------------------
   * ISOタイムスタンプ。その時刻以降に観測/更新されたイベントのみ（差分取得）。
   * ------------------
   */
  updatedSince?: string;
  sourceId?: string;
  kind?: string;
  /**
   * ------------------
   * 複数種別（OR）。`kind` とは積集合で組み合わせる。
   * ------------------
   */
  kinds?: string[];
  /**
   * ------------------
   * 完全に隠す種別（例: 公開EEWオフ時のEEW）。
   * ------------------
   */
  excludeKinds?: string[];
  severity?: Severity;
  /**
   * ------------------
   * 最小深刻度（含む）。SEVERITIESの順位による。
   * ------------------
   */
  minSeverity?: Severity;
  status?: string;
  /**
   * ------------------
   * タイトル/本文/地域に対する部分文字列一致（LIKE、エスケープ済み）。
   * ------------------
   */
  q?: string;
  /**
   * ------------------
   * 隠すソース（匿名呼び出し者に対する内部専用ソース）。
   * ------------------
   */
  excludeSourceIds?: string[];
  /**
   * ------------------
   * アーカイブに非代表メンバーも含める（既定は重複排除済み表示）。
   * ------------------
   */
  includeDuplicates?: boolean;
  limit?: number;
  offset?: number;
  /**
   * ------------------------------------------------------------------
   * 前ページのnextCursorからの不透明カーソル。ページは
   * COALESCE(occurred_at, last_seen_at) DESC, rowid DESC順。カーソルは
   * 前ページ最終行の厳密に後から再開するため、先頭へ挿入された行で
   * ウィンドウがずれない（offsetと異なる）。
   * ------------------------------------------------------------------
   */
  cursor?: string;
}

/**
 * ------------------
 * アーカイブカーソルの符号化/復号。不正な入力はnullへ復号される。
 * ------------------
 */
export function encodeArchiveCursor(time: string, rowid: number): string {
  return Buffer.from(JSON.stringify({t: time, r: rowid}), 'utf8').toString(
    'base64url',
  );
}
/**
 * ------------------
 * アーカイブ用カーソルを復号する。不正な値は null を返す。
 * ------------------
 */
export function decodeArchiveCursor(
  raw: string,
): {time: string; rowid: number} | null {
  try {
    if (!raw || raw.length > 512) return null;
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    );
    if (!parsed || typeof parsed !== 'object') return null;
    const {t, r} = parsed as Record<string, unknown>;
    if (
      typeof t !== 'string' ||
      !Number.isFinite(Date.parse(t)) ||
      !Number.isSafeInteger(r) ||
      (r as number) < 0
    )
      return null;
    return {time: t, rowid: r as number};
  } catch {
    return null;
  }
}

/**
 * ------------------
 * digest_items 行を DigestItem へ変換する。
 * ------------------
 */
export function toDigestItem(r: Row): DigestItem {
  return {
    id: r.id as string,
    bucketKey: r.bucket_key as string,
    sourceId: r.source_id as string,
    kind: r.kind as string,
    eventId: r.event_id as string,
    transition: r.transition as Lifecycle,
    severity: r.severity as Severity,
    title: r.title as string,
    region: (r.region as string | null) ?? null,
    occurredAt: (r.occurred_at as string | null) ?? null,
    initialSync: (r.initial_sync as number) === 1,
    offsetAt: (r.offset_at as string | null) ?? null,
    carriedCount: r.carried_count as number,
    status: r.status as DigestItem['status'],
    windowEndsAt: r.window_ends_at as string,
    digestJobId: (r.digest_job_id as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

/**
 * ------------------
 * delivery_jobs 行を DeliveryJob へ変換する。
 * ------------------
 */
export function toDelivery(r: Row): DeliveryJob {
  return {
    id: r.id as string,
    eventId: r.event_id as string,
    channel: r.channel as DeliveryJob['channel'],
    transition: r.transition as DeliveryJob['transition'],
    jobType: ((r.job_type as string | null) ??
      'event') as DeliveryJob['jobType'],
    sourceId: (r.source_id as string | null) ?? null,
    immediate: (r.immediate as number | null) === 1,
    metadata: parseJsonObject(r.metadata),
    payload: r.payload as string,
    status: r.status as DeliveryJob['status'],
    attempts: r.attempts as number,
    nextAttemptAt: r.next_attempt_at as string,
    lastError: (r.last_error as string | null) ?? null,
    createdAt: r.created_at as string,
    sentAt: (r.sent_at as string | null) ?? null,
  };
}

/**
 * ------------------
 * approvals 行を ApprovalRequest へ変換する。壊れた snapshot でも落とさない。
 * ------------------
 */
export function toApproval(r: Row): ApprovalRequest {
  /* ------------------
     スナップショットが壊れている行でも一覧を落とさない。
     最低限の形を持つイベントへ倒す。
     ------------------ */
  let snapshot: AtlasEvent;
  try {
    const parsed: unknown = JSON.parse(r.event_snapshot as string);
    if (!parsed || typeof parsed !== 'object') throw new Error('snapshot');
    snapshot = parsed as AtlasEvent;
    if (typeof snapshot.id !== 'string' || typeof snapshot.title !== 'string') {
      throw new Error('snapshot');
    }
    snapshot = {
      ...snapshot,
      metadata:
        snapshot.metadata && typeof snapshot.metadata === 'object'
          ? snapshot.metadata
          : {},
    };
  } catch {
    snapshot = {
      id: r.event_id as string,
      fingerprint: '',
      contentHash: '',
      sourceId: r.source_id as string,
      externalId: null,
      kind: isKind(r.kind) ? r.kind : 'weather-info',
      title: '',
      body: null,
      region: null,
      severity: isSeverity(r.severity) ? r.severity : 'info',
      state: 'active',
      status: 'active',
      magnitude: null,
      depthKm: null,
      latitude: null,
      longitude: null,
      occurredAt: null,
      expiresAt: null,
      metadata: {},
      firstSeenAt: r.created_at as string,
      lastSeenAt: r.created_at as string,
    };
  }
  return {
    id: r.id as string,
    eventId: r.event_id as string,
    sourceId: r.source_id as string,
    kind: r.kind as ApprovalRequest['kind'],
    transition: r.transition as Lifecycle,
    severity: r.severity as Severity,
    initialSync: (r.initial_sync as number) === 1,
    status: r.status as ApprovalStatus,
    event: snapshot,
    createdAt: r.created_at as string,
    expiresAt: (r.expires_at as string | null) ?? null,
    decidedAt: (r.decided_at as string | null) ?? null,
    decidedByRole:
      (r.decided_by_role as ApprovalRequest['decidedByRole']) ?? null,
    decisionNote: (r.decision_note as string | null) ?? null,
  };
}

/**
 * ------------------
 * raw_payloads 行から本文を除いたメタデータへ変換する。
 * ------------------
 */
export function toRawPayloadMeta(r: Row): RawPayloadMeta {
  return {
    id: r.id as string,
    sourceId: r.source_id as string,
    fetchedAt: r.fetched_at as string,
    contentType: (r.content_type as string | null) ?? null,
    byteLength: r.byte_length as number,
  };
}
