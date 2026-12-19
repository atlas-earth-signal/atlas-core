/**
 * ------------------
 * 深刻度の全値。弱い順に並び、順位比較の基準になる。
 * ------------------
 */
export const SEVERITIES = Object.freeze([
  'info',
  'low',
  'medium',
  'high',
  'critical',
] as const);
/**
 * ------------------
 * イベント深刻度。配信閾値と承認ゲートの比較に使う。
 * ------------------
 */
export type Severity = (typeof SEVERITIES)[number];

/* ------------------
   未知の深刻度（壊れた保存行や外部入力のキャスト）は -1 とし、
   info 未満として扱う。配信閾値の比較で安全側（抑制）に倒れる。
   ------------------ */
export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

/**
 * ------------------
 * 値が既知の深刻度かどうかを判定する型ガード。
 * ------------------
 */
export function isSeverity(value: unknown): value is Severity {
  return (
    typeof value === 'string' &&
    (SEVERITIES as readonly string[]).includes(value)
  );
}

/**
 * ------------------
 * 正規のイベント種別（34）。従来のATLAS設計から引き継いだ。
 * ------------------
 */
export const KINDS = Object.freeze([
  'quake',
  'eew',
  'tsunami',
  'warning',
  'typhoon',
  'flood',
  'sediment',
  'tornado',
  'record-rain',
  'linear-rain',
  'volcano',
  'river',
  'dam',
  'heat',
  'evacuation',
  'quake-advisory',
  'weather-info',
  'power-outage',
  'telecom-outage',
  'tide',
  'lightning',
  'fdma-report',
  'marine-warning',
  'marine-forecast',
  'forecast',
  'outlook',
  'road-closure',
  'userquake',
  'hazard-risk',
  'air-quality',
  'traffic-anomaly',
  'wave',
  'global-alert',
  'tide-info',
] as const);
/**
 * ------------------
 * 正規のイベント種別。KINDS のいずれかである。
 * ------------------
 */
export type Kind = (typeof KINDS)[number];

const KIND_ALIASES: Record<string, Kind> = {earthquake: 'quake'};

/**
 * ------------------
 * 種別表記を正規化する。別名 earthquake は quake、未知は null。
 * ------------------
 */
export function canonicalKind(kind: string | null | undefined): Kind | null {
  if (!kind) return null;
  const normalized = kind.trim().toLowerCase();
  if ((KINDS as readonly string[]).includes(normalized))
    return normalized as Kind;
  return Object.hasOwn(KIND_ALIASES, normalized)
    ? KIND_ALIASES[normalized]!
    : null;
}

/**
 * ------------------
 * 値が既知のイベント種別かどうかを判定する型ガード。
 * ------------------
 */
export function isKind(value: unknown): value is Kind {
  return (
    typeof value === 'string' && (KINDS as readonly string[]).includes(value)
  );
}

/**
 * ------------------
 * 報告時点の状態。active は継続中、resolved は終了を表す。
 * ------------------
 */
export type EventState = 'active' | 'resolved';
/**
 * ------------------
 * 保存時の遷移。new/updated/recovered/expired 以外は配信しない。
 * ------------------
 */
export type Lifecycle =
  'new' | 'updated' | 'unchanged' | 'recovered' | 'expired';

/**
 * ------------------
 * ingestアダプタが生成する正規化イベント。
 * ------------------
 */
export interface EventInput {
  sourceId: string;
  externalId?: string | null;
  kind: Kind;
  title: string;
  body?: string | null;
  region?: string | null;
  severity?: Severity;
  state?: EventState;
  magnitude?: number | null;
  depthKm?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  occurredAt?: string | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * ------------------
 * 保存済みイベント。id・指紋・受信時刻は store が確定させる。
 * ------------------
 */
export interface AtlasEvent extends Required<Omit<EventInput, 'metadata'>> {
  id: string;
  fingerprint: string;
  contentHash: string;
  status: 'active' | 'resolved' | 'expired';
  firstSeenAt: string;
  lastSeenAt: string;
  /* ------------------
     内容変更時刻: 保存済み報告が実際に変化（または閉鎖）した時だけ進む。
     再ポーリングごとに動くlastSeenAtとは異なる。手作りフィクスチャを
     有効に保つためだけに任意項目とし、storeは常に埋める。
     ------------------ */
  updatedAt?: string;
  metadata: Record<string, unknown>;
  /**
   * --------------------------------------------------------------
   * 経路横断インシデントグループ化（地震/EEW/津波）: 同一現象の複数経路の
   * 報告はincidentIdを共有する。null/不在=単独。incidentPrimaryは
   * 先着メンバー（その遷移が配信され、他メンバーは実質的でない限り
   * 抑制される）。incidentRepresentativeは重複排除後の一覧が表示する
   * メンバー（経路優先度）。sourcesはstoreが埋めた場合に全メンバー経路を
   * 集約する。
   *
   * --------------------------------------------------------------
   */
  incidentId?: string | null;
  incidentPrimary?: boolean;
  incidentRepresentative?: boolean;
  sources?: IncidentSource[];
}

/**
 * ------------------
 * 経路横断インシデント内の1経路の報告。
 * ------------------
 */
export interface IncidentSource {
  sourceId: string;
  externalId: string | null;
  eventId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /**
   * ------------------
   * この経路の内容変更時刻。意味は AtlasEvent.updatedAt と同じ。
   * ------------------
   */
  updatedAt?: string;
  primary: boolean;
  representative: boolean;
}

/**
 * ------------------------------------------------------------------
 * ソースが示す場合の、報告値の確定度。
 * - preliminary: 自動/初報（速報値）。値は変わりうる
 * - reviewed: 人/機関が精査した解（精査値）。例: USGSの
 *   status=reviewed。不変ではなく、後の改訂もありうる
 * - final: イベントに対するソースの最終報（最終報）。例: EEW
 * 不在=ソースが区別しない。決して推測しない。
 * metadata.reviewStatusに保存する。生のソース値があれば
 * metadata.sourceStatusに、ソース自身の更新時刻は
 * metadata.sourceUpdatedAtに保持する。マグニチュード尺度（mb/Mw/ML等）は
 * metadata.magTypeである。
 * ------------------------------------------------------------------
 */
export const REVIEW_STATUSES = Object.freeze([
  'preliminary',
  'reviewed',
  'final',
] as const);
/**
 * ------------------
 * 報告値の確定度。速報値・精査値・最終報のいずれかである。
 * ------------------
 */
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/**
 * ------------------
 * metadata から確定度を読む。示されていなければ null（推測しない）。
 * ------------------
 */
export function reviewStatusOf(
  metadata: Record<string, unknown> | null | undefined,
): ReviewStatus | null {
  const v = metadata?.reviewStatus;
  return (REVIEW_STATUSES as readonly string[]).includes(v as string)
    ? (v as ReviewStatus)
    : null;
}

/**
 * ------------------
 * マグニチュード尺度ラベル（mb、Mw、ML、芮氏規模等）。表示用に無害化済み。
 * ------------------
 */
export function magnitudeTypeOf(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const v = metadata?.magType;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  /* ------------------
     短い尺度名のみ。文のようなものや数字だけの値は尺度ではない。
     ------------------ */
  return /^(?=.*\p{L})[\p{L}\p{N}]{1,10}$/u.test(t) ? t : null;
}

/**
 * ------------------
 * 確定度の日本語表示（速報値・精査値・最終報）。
 * ------------------
 */
export function reviewStatusLabelJa(status: ReviewStatus): string {
  return status === 'preliminary'
    ? '速報値'
    : status === 'reviewed'
      ? '精査値'
      : '最終報';
}

/**
 * --------------------------------------------------------------
 * イベント値の確定度を説明するフッター/注記テキスト。
 * 未知のステータスには速報値と主張しない中立的な注意書きを付ける。
 * 値ステータスの概念が無い種別はnullを返す。
 * --------------------------------------------------------------
 */
export function valueStatusNoteJa(
  kind: Kind,
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const status = reviewStatusOf(metadata);
  if (kind === 'eew') {
    return status === 'final'
      ? '緊急地震速報（最終報）は推定値です。公式発表を確認してください（本情報は非公式です）。'
      : '緊急地震速報は推定値です。公式発表を確認してください（本情報は非公式です）。';
  }
  if (kind !== 'quake' && kind !== 'tsunami') return null;
  switch (status) {
    case 'preliminary':
      return '速報値：後続報で変わることがあります。';
    case 'reviewed':
      return '精査値：提供元で精査済みの値です。';
    case 'final':
      return '最終報：提供元の最終発表です。';
    default:
      // ---------------------------------------------------------
      // 国内/公式の値は実務上暫定だが、ソースが示したステータスが
      // 無ければ速報値と表示しない。
      // ---------------------------------------------------------
      return kind === 'quake' ? '後続報で変わることがあります。' : null;
  }
}

/**
 * ------------------
 * ソースの健全性。失敗は unknown とし「異常なし」と混同しない。
 * ------------------
 */
export type SourceHealth =
  'unknown' | 'ok' | 'error' | 'disabled' | 'not-implemented';

/**
 * ------------------
 * ソースごとの取得状態。連続失敗とサーキット開放時刻を含む。
 * ------------------
 */
export interface SourceState {
  sourceId: string;
  health: SourceHealth;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastErrorClass: string | null;
  lastError: string | null;
  nextRunAt: string | null;
  circuitOpenUntil: string | null;
  lastItemCount: number | null;
}

/**
 * ------------------
 * 配信キュー1件。payload は送信時点の確定内容である。
 * ------------------
 */
export interface DeliveryJob {
  id: string;
  /**
   * ------------------
   * 代表イベントid（ダイジェストでは最高深刻度の例）。
   * ------------------
   */
  eventId: string;
  channel: 'webhook' | 'discord' | 'discord-bot';
  transition: Lifecycle | 'digest';
  /**
   * ------------------
   * "event"=単一イベント配信、"digest"=集約要約。
   * ------------------
   */
  jobType: 'event' | 'digest';
  sourceId: string | null;
  /**
   * ------------------
   * 高深刻度迂回ジョブ。ソース別レート制限から除外される。
   * ------------------
   */
  immediate: boolean;
  metadata: Record<string, unknown>;
  payload: string;
  status: 'pending' | 'sent' | 'failed' | 'dry-run' | 'suppressed';
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

/**
 * ------------------
 * ダイジェスト集約ウィンドウに保持された1つのイベント遷移。
 * ------------------
 */
export interface DigestItem {
  id: string;
  bucketKey: string;
  sourceId: string;
  kind: string;
  eventId: string;
  transition: Lifecycle;
  severity: Severity;
  title: string;
  region: string | null;
  occurredAt: string | null;
  initialSync: boolean;
  /**
   * ------------------
   * ダイジェスト送信前に回復/失効した（"occurred -> recovered"）。
   * ------------------
   */
  offsetAt: string | null;
  /**
   * ------------------
   * この項目がソース別レート制限で延期された回数。
   * ------------------
   */
  carriedCount: number;
  status: 'pending' | 'digested' | 'dropped-overflow' | 'suppressed-initial';
  windowEndsAt: string;
  digestJobId: string | null;
  createdAt: string;
}

/**
 * ------------------
 * 配信判断の全種別。監査記録の decision 値として使う。
 * ------------------
 */
export const DELIVERY_DECISION_KINDS = Object.freeze([
  'immediate',
  'aggregated',
  'digested',
  'carried',
  'offset',
  'dropped-overflow',
  'suppressed-initial',
  'cooldown',
  'below-threshold',
  'approval-pending',
  'approval-approved',
  'approval-rejected',
  'approval-expired',
  'duplicate-suppressed',
] as const);

/**
 * ------------------
 * 配信判断の種別。即時・集約・抑制・承認待ち等を区別する。
 * ------------------
 */
export type DeliveryDecisionKind = (typeof DELIVERY_DECISION_KINDS)[number];

/**
 * ------------------
 * スロットリング/集約判断の監査記録（dry-run含む）。
 * ------------------
 */
export interface DeliveryDecision {
  id: string;
  eventId: string | null;
  sourceId: string;
  kind: string | null;
  transition: string | null;
  severity: Severity | null;
  decision: DeliveryDecisionKind;
  detail: string | null;
  jobId: string | null;
  /**
   * ------------------
   * 判断が生成した場合の、紐付く配信ジョブのステータス。
   * ------------------
   */
  jobStatus: DeliveryJob['status'] | null;
  /**
   * ------------------
   * 紐付くジョブがdry-runとして記録された場合にtrue（実際には未送信）。
   * ------------------
   */
  dryRun: boolean | null;
  createdAt: string;
}

/**
 * ------------------
 * バケットごとに集約した保留中ダイジェスト項目。運用者画面用。
 * ------------------
 */
export interface PendingDigestBucket {
  bucketKey: string;
  sourceId: string;
  /**
   * ------------------
   * バケット内の相異なる種別（初回同期バケットは種別を跨ぐ）。
   * ------------------
   */
  kinds: string[];
  count: number;
  /**
   * ------------------
   * ウィンドウ内で回復/失効した項目（オフセットの組）。
   * ------------------
   */
  offsetCount: number;
  initialSyncCount: number;
  maxCarriedCount: number;
  windowEndsAt: string;
  oldestCreatedAt: string;
}

/**
 * ------------------
 * APIロール。強い順: admin > operator > viewer > anonymous。
 * ------------------
 */
export const ROLES = Object.freeze([
  'admin',
  'operator',
  'viewer',
  'anonymous',
] as const);
/**
 * ------------------
 * APIロール。admin が最強で anonymous が最弱である。
 * ------------------
 */
export type Role = (typeof ROLES)[number];

/**
 * ------------------
 * ロール比較用の数値順位（大きいほど権限が強い）。
 * ------------------
 */
export function roleRank(role: Role): number {
  const index = ROLES.indexOf(role);
  /*
   * ------------------
   * 未知のロールは最弱。indexOf の -1 で最強に化けさせない。
   * ------------------
   */
  return index < 0 ? 0 : ROLES.length - index;
}

/**
 * ------------------
 * 値が既知のAPIロールかどうかを判定する型ガード。
 * ------------------
 */
export function isRole(value: unknown): value is Role {
  return (
    typeof value === 'string' && (ROLES as readonly string[]).includes(value)
  );
}

/**
 * ------------------
 * 承認要求の状態。pending 以外は決定済みとして扱う。
 * ------------------
 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

/**
 * ------------------------------------------------------------------
 * 運用者承認待ちの配信遷移。イベントスナップショットは運用者が確認し、
 * 承認時に配信されるものである。その間に保存済みイベントが変化
 * （または削除）しても同様である。
 * ------------------------------------------------------------------
 */
export interface ApprovalRequest {
  id: string;
  eventId: string;
  sourceId: string;
  kind: Kind;
  transition: Lifecycle;
  severity: Severity;
  initialSync: boolean;
  status: ApprovalStatus;
  /**
   * ------------------
   * 遷移がゲートされた時に取ったイベントスナップショット。
   * ------------------
   */
  event: AtlasEvent;
  createdAt: string;
  /**
   * ------------------
   * null=失効なし（ATLAS_APPROVAL_TTL_SEC=0）。
   * ------------------
   */
  expiresAt: string | null;
  decidedAt: string | null;
  /**
   * ------------------
   * 決定したロール。TTL失効の場合は "system"。
   * ------------------
   */
  decidedByRole: Role | 'system' | null;
  decisionNote: string | null;
}

/**
 * ------------------
 * 生ペイロードのメタデータ（本文は決して含まない）。運用者一覧用。
 * ------------------
 */
export interface RawPayloadMeta {
  id: string;
  sourceId: string;
  fetchedAt: string;
  contentType: string | null;
  /**
   * ------------------
   * 保存本文サイズ（バイト）。ペイロードは保存時に1MB上限。
   * ------------------
   */
  byteLength: number;
}

/**
 * ------------------
 * イベント種別に対するDiscordチャンネル購読（bot配信）。
 * ------------------
 */
export interface DiscordSubscription {
  guildId: string | null;
  channelId: string;
  kind: Kind;
  createdBy: string | null;
  createdAt: string;
}

/* ==============================
   配信時間の実測
   ============================== */
/* ------------------
   遷移1件ごとの到達時刻の記録。情報源時刻（発生／発表）から
   ATLAS検知（内容変更の保存）・配信判定・互換APIのSSE送出までの
   所要時間を種別ごとに集計するための素材である。互換APIへ実際に
   送出されなかった遷移（リスナー不在・重複抑制・互換API無効）は
   compatSentAt が null のまま残る。
   ------------------ */
/**
 * ------------------
 * 配信時間の実測サンプル1件。時刻はいずれもISO 8601（UTC）。
 * ------------------
 */
export interface DeliveryLatencySample {
  id: string;
  eventId: string;
  sourceId: string;
  kind: string;
  transition: string;
  /**
   * ------------------
   * 情報源時刻（発生／発表）。不明な種別・報告ではnull。
   * ------------------
   */
  sourceAt: string | null;
  /**
   * ------------------
   * ATLASが内容変更を検知して保存した時刻（updatedAt）。
   * ------------------
   */
  detectedAt: string;
  /**
   * ------------------
   * 配信判定（即時・集約・抑制等）が確定した時刻。
   * ------------------
   */
  decidedAt: string;
  /**
   * ------------------
   * 互換APIのSSEフレームを最初に送出した時刻。未送出はnull。
   * ------------------
   */
  compatSentAt: string | null;
  createdAt: string;
}

/**
 * ------------------
 * 1段階分の所要時間集計（秒）。サンプルが無い段階はnull。
 * ------------------
 */
export interface LatencyStageStats {
  count: number;
  medianSec: number | null;
  p95Sec: number | null;
  maxSec: number | null;
}

/**
 * ------------------
 * 種別ごとの配信時間集計。段階は情報源時刻を起点とする。
 * ------------------
 */
export interface KindLatencyStats {
  kind: string;
  /**
   * ------------------
   * 集計対象サンプル数（情報源時刻があり妥当な範囲のもの）。
   * ------------------
   */
  samples: number;
  /**
   * ------------------
   * 情報源時刻が無い／範囲外で集計から除いたサンプル数。
   * ------------------
   */
  excluded: number;
  /**
   * ------------------
   * 情報源時刻→検知。
   * ------------------
   */
  detection: LatencyStageStats;
  /**
   * ------------------
   * 情報源時刻→配信判定。
   * ------------------
   */
  decision: LatencyStageStats;
  /**
   * ------------------
   * 情報源時刻→互換API送出。送出されたものだけが対象。
   * ------------------
   */
  compat: LatencyStageStats;
}
