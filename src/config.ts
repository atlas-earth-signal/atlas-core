import {canonicalKind, isSeverity, SEVERITIES} from './types.ts';
import type {Kind, Severity} from './types.ts';

/**
 * ------------------
 * 環境変数から解析済みの実行時設定。生成は parseConfig のみが行う。
 * ------------------
 */
export interface AtlasConfig {
  host: string;
  port: number;
  dbPath: string;
  adminToken: string | null;
  /**
   * ------------------
   * RBACトークン。各16文字以上、全て相異なる。未設定=そのロールは利用不可。
   * ------------------
   */
  operatorToken: string | null;
  viewerToken: string | null;
  /**
   * ------------------------------------------------------------------
   * 承認ゲート: 種別が列挙され（空=全種別）、深刻度が
   * approvalMinSeverity以上（null=全て）の遷移は、配信前に運用者の
   * 承認を待つ。両方未設定=ゲートなし。
   * ------------------------------------------------------------------
   */
  approvalKinds: Kind[];
  approvalMinSeverity: Severity | null;
  /**
   * ------------------
   * 保留中の承認はこの秒数後に失効する。0=失効しない。
   * ------------------
   */
  approvalTtlSec: number;
  /**
   * ------------------
   * 空=認証情報不要な実装済み全ソース。
   * ------------------
   */
  enabledSources: string[];
  deliveryMode: 'dry-run' | 'live';
  webhookUrl: string | null;
  discordWebhookUrl: string | null;
  deliveryCooldownSec: number;
  deliveryMaxAttempts: number;
  deliveryMinSeverity: Severity;
  /**
   * ------------------
   * ダイジェスト集約+ソース別レート制限（既定オン）。
   * ------------------
   */
  deliveryAggregation: boolean;
  /**
   * ------------------
   * この深刻度以上では集約を迂回して即時配信する。
   * ------------------
   */
  deliveryImmediateSeverity: Severity;
  /**
   * ------------------
   * ソース×種別ごとの集約ウィンドウ（秒）。
   * ------------------
   */
  deliveryDigestWindowSec: number;
  /**
   * ------------------
   * 1つのダイジェストに載せる代表例の数。
   * ------------------
   */
  deliveryDigestMaxExamples: number;
  /**
   * ------------------
   * レートウィンドウあたりソースごとの非即時配信上限。0=無制限。
   * ------------------
   */
  deliveryRateLimitCount: number;
  deliveryRateLimitWindowSec: number;
  /**
   * ------------------
   * バケットあたり保留中ダイジェスト項目の上限。0=無制限。
   * ------------------
   */
  deliveryDigestMaxPending: number;
  /**
   * ------------------
   * これより古いダイジェストをレート制限を迂回して強制送出する。0=しない。
   * ------------------
   */
  deliveryDigestMaxAgeSec: number;
  /**
   * ------------------
   * 初回同期の滞留分の扱い: ソースごとに1ダイジェスト、無音、または通常。
   * ------------------
   */
  deliveryInitialSync: 'digest' | 'silent' | 'normal';
  /**
   * ------------------
   * ダイジェストから参照される任意のコンソールベースURL。
   * ------------------
   */
  consoleUrl: string | null;
  /**
   * ---------------------------------------------------------------
   * Discord配信へ速報画像カードを添付する（既定オフ）。
   * PNGを優先（Discordインラインプレビュー）。SVGはフォールバック。
   * ---------------------------------------------------------------
   */
  flashImageAttach: boolean;
  /**
   * ------------------
   * PNGラスタライズ: auto（試行しSVGへフォールバック）またはoff。
   * ------------------
   */
  flashImagePng: 'auto' | 'off';
  /**
   * ------------------
   * PNG描画用CJKフォントのファイル/ディレクトリ。null=自動検出。
   * ------------------
   */
  flashFontPath: string | null;
  /**
   * ------------------
   * Discord botトークン: チャンネル別購読の配信を有効化する。
   * ------------------
   */
  discordBotToken: string | null;
  /**
   * ------------------
   * Discordアプリケーション公開鍵（hex）: interactionsエンドポイントを有効化する。
   * ------------------
   */
  discordPublicKey: string | null;
  /**
   * ------------------
   * Discordアプリケーションid（コマンド登録の参照用）。
   * ------------------
   */
  discordApplicationId: string | null;
  /*
   * ------------------
   * Discordライブ投稿先チャンネルid。botトークンと併せて有効化。
   * ------------------
   */
  discordLiveChannelId: string | null;
  discordLiveIntervalSec: number;
  /*
   * ------------------
   * Discordボイス読み上げ先（ギルドidとボイスチャンネルid）。
   * ------------------
   */
  discordGuildId: string | null;
  discordVoiceChannelId: string | null;
  retentionEventDays: number;
  retentionRawDays: number;
  /* ------------------
     ソースごとに保持する生ペイロードの最新件数（0=件数制限なし）。
     大きな一覧を高頻度で取得する経路では日数保持だけではDBが際限なく
     膨らむため、再処理に必要な直近分だけへ絞るための上限。
     ------------------ */
  retentionRawPerSource: number;
  /**
   * ------------------
   * コンソール地図タイル（既定オン。off=自前描画の模式図のみ）。
   * ------------------
   */
  mapTilesEnabled: boolean;
  /**
   * ------------------
   * 既定タイルレイヤー: gsi-pale | gsi-std | osm | custom | self-hosted。
   * ------------------
   */
  mapTileLayer: 'gsi-pale' | 'gsi-std' | 'osm' | 'custom' | 'self-hosted';
  /**
   * ------------------
   * 自己ホストタイルソース: XYZタイルディレクトリまたは.mbtilesファイル。
   * ------------------
   */
  mapTileSource: string | null;
  /**
   * ------------------
   * 自己ホストレイヤーの帰属表示（MBTilesメタデータを上書き）。
   * ------------------
   */
  mapTileSourceAttribution: string | null;
  /**
   * ------------------
   * {z}/{x}/{y} を含むカスタムタイルURLテンプレート（custom時は必須）。
   * ------------------
   */
  mapTileUrl: string | null;
  /**
   * ------------------
   * カスタムレイヤーに表示する帰属テキスト。
   * ------------------
   */
  mapTileAttribution: string | null;
  /**
   * ----------------------------------------------------------------
   * 公開面ポリシー（docs/source-coverage.md参照）:
   * corsOrigins空=CORS無効（同一オリジンのみ）。
   * publicSources/internalSourcesはソースのカタログ既定の可視性を
   * 明示的に上書きする（opt-inソースは有効化しても既定では内部用）。
   * publicEewは公開面でのEEWを制御する
   * （off=非表示、summary=表示項目のみ、full=保存どおり）。
   * ----------------------------------------------------------------
   */
  corsOrigins: string[];
  publicSources: string[];
  internalSources: string[];
  publicEew: 'off' | 'summary' | 'full';
  /**
   * ------------------
   * ETagとともに通知する公開GETキャッシュ寿命（秒）。
   * ------------------
   */
  publicCacheMaxAgeSec: number;
  /**
   * ------------------
   * IPごとの公開面レート制限。0=無制限。
   * ------------------
   */
  publicRateLimitCount: number;
  publicRateLimitWindowSec: number;
  /**
   * ------------------
   * SSE再生用リングバッファサイズ（メッセージ数）。0=再生なし。
   * ------------------
   */
  sseReplayBufferSize: number;
  /**
   * ------------------
   * 公開レート制限のクライアントIPにX-Forwarded-Forを信頼する。
   * ------------------
   */
  trustProxy: boolean;
  /**
   * ----------------------------------------------------------------
   * アクティブ集合の閉鎖（既定オン）: カタログ項目がアクティブ集合を
   * 宣言するポーリングソースは、正常に読み取れた一覧から消えた
   * イベントを解決/失効させる。off=不在では決して閉じない
   * （キルスイッチ。docs/source-coverage.md参照）。
   * ----------------------------------------------------------------
   */
  activeSetClosure: boolean;
  /**
   * -------------------------------------------------------------
   * 経路横断のインシデント重複排除（既定オン）: 複数経路からの同一
   * 地震/EEW/津波は1回だけ配信・表示され、ソースは集約される。
   * off=各経路の報告は独立する
   * （キルスイッチ。docs/source-coverage.md参照）。
   * -------------------------------------------------------------
   */
  incidentDedup: boolean;
  /* ------------------
     a2s互換API面（docs/compat-api.md）。ATLAS_COMPAT_API=onでない限り
     無効。各名前付きクライアントは自身のベアラートークン、EEWモード、
     明示許可された内部ソース、マスター許可リスト、1分あたりの
     レート制限を持つ。
     トークン値はこのメモリ内設定にのみ存在し、ログにもデータベースにも
     決して記録・保存されない。
     ------------------ */
  compatApi: boolean;
  compatClients: CompatClientConfig[];
  compatRateLimitPerMin: number;
  compatMasterDir: string | null;
  compatMasterInternal: string[];
  compatAllowAnonymous: boolean;
  compatAnonymousRateLimitPerMin: number;
  cwaApiKey: string | null;
  dmdssApiKey: string | null;
  /**
   * ------------------
   * ATLAS_DMDSS_CLASSIFICATIONSの生値。ingestが解析する。
   * ------------------
   */
  dmdssClassifications: string | null;
}

/*
 * ------------------
 * 互換APIクライアント設定
 * ------------------
 */
export interface CompatClientConfig {
  name: string;
  token: string;
  eewMode: 'off' | 'summary' | 'full';
  /*
   * ------------------
   * 明示許可された内部経路
   * ------------------
   */
  sources: string[];
  /*
   * ------------------
   * null は内部専用を除く全マスター
   * ------------------
   */
  masters: string[] | null;
  rateLimitPerMin: number;
}

/**
 * ------------------
 * 設定検証の失敗。全問題を problems に列挙し、起動を止める。
 * ------------------
 */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid configuration:\n- ${problems.join('\n- ')}`);
    this.problems = problems;
  }
}

/* ------------------
   整数は10進表記のみ受け付ける。Number() 任せだと "0x10" や
   "1e3"、空白混じり、精度を失う巨大値まで通ってしまう。
   上限は日付・タイマー計算が溢れない範囲に収める。
   ------------------ */
const MAX_CONFIG_INT = 1_000_000_000;

function int(
  env: Record<string, string | undefined>,
  key: string,
  def: number,
  problems: string[],
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return def;
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_CONFIG_INT) {
    problems.push(
      `${key} must be a non-negative integer, got ${JSON.stringify(raw)}`,
    );
    return def;
  }
  return n;
}

/*
 * ------------------
 * on/off（true/falseも可）フラグ。既定値を引数で受ける。
 * ------------------
 */
function boolFlag(
  env: Record<string, string | undefined>,
  key: string,
  def: boolean,
  problems: string[],
): boolean {
  const raw = env[key]?.trim().toLowerCase() || (def ? 'on' : 'off');
  if (!['on', 'off', 'true', 'false'].includes(raw)) {
    problems.push(`${key} must be "on" or "off"`);
    return def;
  }
  return raw === 'on' || raw === 'true';
}

/*
 * ------------------
 * 列挙値。問題文字列は呼び出し側の従来文面をそのまま使う。
 * ------------------
 */
function enumValue<T extends string>(
  env: Record<string, string | undefined>,
  key: string,
  allowed: readonly T[],
  def: T,
  problem: string,
  problems: string[],
  lowerCase = false,
): T {
  const raw0 = env[key]?.trim() || def;
  const raw = lowerCase ? raw0.toLowerCase() : raw0;
  if (!(allowed as readonly string[]).includes(raw)) {
    problems.push(problem);
    return def;
  }
  return raw as T;
}

/*
 * ------------------
 * カンマ区切りid一覧（空白除去・重複排除・順序保持）。
 * ------------------
 */
function idList(
  env: Record<string, string | undefined>,
  key: string,
): string[] {
  const out: string[] = [];
  for (const id of (env[key] ?? '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function url(
  env: Record<string, string | undefined>,
  key: string,
  problems: string[],
): string | null {
  const raw = env[key]?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      throw new Error('protocol');
    return raw;
  } catch {
    problems.push(`${key} must be an http(s) URL`);
    return null;
  }
}

/* ------------------
   ループバック判定。大文字の LOCALHOST や 127.0.0.0/8 全体も
   ループバックであり、adminトークン必須の対象にしない。
   ------------------ */
function isLoopbackHost(host: string): boolean {
  const h = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  return (
    h === 'localhost' ||
    h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

/**
 * ------------------
 * 設定を解析・検証する。全問題を列挙して即時失敗する。
 * ------------------
 */
export function parseConfig(
  env: Record<string, string | undefined>,
): AtlasConfig {
  const problems: string[] = [];
  const host = env.ATLAS_HOST?.trim() || '127.0.0.1';
  const port = int(env, 'ATLAS_PORT', 8787, problems);
  if (port > 65535) problems.push('ATLAS_PORT must be <= 65535');
  const adminToken = env.ATLAS_ADMIN_TOKEN?.trim() || null;
  const operatorToken = env.ATLAS_OPERATOR_TOKEN?.trim() || null;
  const viewerToken = env.ATLAS_VIEWER_TOKEN?.trim() || null;
  if (!isLoopbackHost(host) && !adminToken) {
    problems.push(
      'ATLAS_ADMIN_TOKEN is required when ATLAS_HOST is not loopback',
    );
  }
  for (const [key, token] of [
    ['ATLAS_ADMIN_TOKEN', adminToken],
    ['ATLAS_OPERATOR_TOKEN', operatorToken],
    ['ATLAS_VIEWER_TOKEN', viewerToken],
  ] as const) {
    if (token && token.length < 16) {
      problems.push(`${key} must be at least 16 characters`);
    }
  }
  const setTokens = [adminToken, operatorToken, viewerToken].filter(Boolean);
  if (new Set(setTokens).size !== setTokens.length) {
    problems.push(
      'ATLAS_ADMIN_TOKEN, ATLAS_OPERATOR_TOKEN and ATLAS_VIEWER_TOKEN must be distinct',
    );
  }
  const approvalKinds: Kind[] = [];
  for (const raw of (env.ATLAS_APPROVAL_KINDS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)) {
    const kind = canonicalKind(raw);
    if (!kind)
      problems.push(
        `ATLAS_APPROVAL_KINDS contains unknown kind ${JSON.stringify(raw)}`,
      );
    else if (!approvalKinds.includes(kind)) approvalKinds.push(kind);
  }
  const approvalMinSevRaw = env.ATLAS_APPROVAL_MIN_SEVERITY?.trim() || null;
  if (approvalMinSevRaw && !isSeverity(approvalMinSevRaw)) {
    problems.push(
      `ATLAS_APPROVAL_MIN_SEVERITY must be one of ${SEVERITIES.join('|')}`,
    );
  }
  const deliveryMode = enumValue(
    env,
    'ATLAS_DELIVERY_MODE',
    ['dry-run', 'live'] as const,
    'dry-run',
    'ATLAS_DELIVERY_MODE must be "dry-run" or "live"',
    problems,
  );
  const webhookUrl = url(env, 'ATLAS_WEBHOOK_URL', problems);
  const discordWebhookUrl = url(env, 'ATLAS_DISCORD_WEBHOOK_URL', problems);
  const discordBotToken = env.ATLAS_DISCORD_BOT_TOKEN?.trim() || null;
  if (
    deliveryMode === 'live' &&
    !webhookUrl &&
    !discordWebhookUrl &&
    !discordBotToken
  ) {
    problems.push(
      'ATLAS_DELIVERY_MODE=live requires ATLAS_WEBHOOK_URL, ATLAS_DISCORD_WEBHOOK_URL and/or ATLAS_DISCORD_BOT_TOKEN',
    );
  }
  const flashImageAttach = boolFlag(
    env,
    'ATLAS_FLASH_IMAGE_ATTACH',
    false,
    problems,
  );
  const flashImagePng = enumValue(
    env,
    'ATLAS_FLASH_IMAGE_PNG',
    ['auto', 'off'] as const,
    'auto',
    'ATLAS_FLASH_IMAGE_PNG must be "auto" or "off"',
    problems,
    true,
  );
  const discordPublicKey =
    env.ATLAS_DISCORD_PUBLIC_KEY?.trim().toLowerCase() || null;
  if (discordPublicKey && !/^[0-9a-f]{64}$/.test(discordPublicKey)) {
    problems.push('ATLAS_DISCORD_PUBLIC_KEY must be 64 hex characters');
  }
  const discordApplicationId = env.ATLAS_DISCORD_APPLICATION_ID?.trim() || null;
  if (discordApplicationId && !/^\d+$/.test(discordApplicationId)) {
    problems.push('ATLAS_DISCORD_APPLICATION_ID must be numeric');
  }
  const deliveryMinSeverity = enumValue(
    env,
    'ATLAS_DELIVERY_MIN_SEVERITY',
    SEVERITIES,
    'medium',
    `ATLAS_DELIVERY_MIN_SEVERITY must be one of ${SEVERITIES.join('|')}`,
    problems,
  );
  const deliveryImmediateSeverity = enumValue(
    env,
    'ATLAS_DELIVERY_IMMEDIATE_SEVERITY',
    SEVERITIES,
    'high',
    `ATLAS_DELIVERY_IMMEDIATE_SEVERITY must be one of ${SEVERITIES.join('|')}`,
    problems,
  );
  const deliveryAggregation = boolFlag(
    env,
    'ATLAS_DELIVERY_AGGREGATION',
    true,
    problems,
  );
  const mapTilesEnabled = boolFlag(env, 'ATLAS_MAP_TILES', true, problems);
  const mapTileSource = env.ATLAS_MAP_TILE_SOURCE?.trim() || null;
  const mapTileSourceAttribution =
    env.ATLAS_MAP_TILE_SOURCE_ATTRIBUTION?.trim() || null;
  if (mapTileSourceAttribution && mapTileSourceAttribution.length > 200) {
    problems.push(
      'ATLAS_MAP_TILE_SOURCE_ATTRIBUTION must be at most 200 characters',
    );
  }
  // -----------------------------------------------------------
  // 自己ホストソースを設定すると、それが既定レイヤーになる。ただし
  // 運用者が明示的に他を選んだ場合は除く。
  // -----------------------------------------------------------
  const mapTileLayer = enumValue(
    env,
    'ATLAS_MAP_TILE_LAYER',
    ['gsi-pale', 'gsi-std', 'osm', 'custom', 'self-hosted'] as const,
    mapTileSource ? 'self-hosted' : 'gsi-pale',
    'ATLAS_MAP_TILE_LAYER must be "gsi-pale", "gsi-std", "osm", "custom", or "self-hosted"',
    problems,
  );
  if (mapTileLayer === 'self-hosted' && !mapTileSource) {
    problems.push(
      'ATLAS_MAP_TILE_LAYER=self-hosted requires ATLAS_MAP_TILE_SOURCE',
    );
  }
  const mapTileUrl = env.ATLAS_MAP_TILE_URL?.trim() || null;
  if (mapTileUrl) {
    const probe = mapTileUrl
      .replaceAll('{z}', '5')
      .replaceAll('{x}', '27')
      .replaceAll('{y}', '12');
    let ok = ['{z}', '{x}', '{y}'].every(p => mapTileUrl.includes(p));
    try {
      const u = new URL(probe);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') ok = false;
    } catch {
      ok = false;
    }
    if (!ok)
      problems.push(
        'ATLAS_MAP_TILE_URL must be an http(s) URL template containing {z}, {x} and {y}',
      );
  }
  if (mapTileLayer === 'custom' && !mapTileUrl) {
    problems.push('ATLAS_MAP_TILE_LAYER=custom requires ATLAS_MAP_TILE_URL');
  }
  const mapTileAttribution = env.ATLAS_MAP_TILE_ATTRIBUTION?.trim() || null;
  if (mapTileAttribution && mapTileAttribution.length > 200) {
    problems.push('ATLAS_MAP_TILE_ATTRIBUTION must be at most 200 characters');
  }
  const corsOrigins: string[] = [];
  for (const raw of (env.ATLAS_CORS_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)) {
    if (raw === '*') {
      problems.push('ATLAS_CORS_ORIGINS must list explicit origins, not "*"');
      continue;
    }
    try {
      const u = new URL(raw);
      if (
        (u.protocol !== 'https:' && u.protocol !== 'http:') ||
        u.pathname !== '/' ||
        u.search ||
        u.hash ||
        u.username ||
        u.password
      ) {
        throw new Error('origin');
      }
      if (!corsOrigins.includes(u.origin)) corsOrigins.push(u.origin);
    } catch {
      problems.push(
        `ATLAS_CORS_ORIGINS contains invalid origin ${JSON.stringify(raw)} ` +
          '(expected e.g. https://example.com, no path)',
      );
    }
  }
  const publicSources = idList(env, 'ATLAS_PUBLIC_SOURCES');
  const internalSources = idList(env, 'ATLAS_INTERNAL_SOURCES');
  for (const id of publicSources) {
    if (internalSources.includes(id)) {
      problems.push(
        `${id} is listed in both ATLAS_PUBLIC_SOURCES and ATLAS_INTERNAL_SOURCES`,
      );
    }
  }
  const activeSetClosure = boolFlag(
    env,
    'ATLAS_ACTIVE_SET_CLOSURE',
    true,
    problems,
  );
  const incidentDedup = boolFlag(env, 'ATLAS_INCIDENT_DEDUP', true, problems);
  const trustProxy = boolFlag(env, 'ATLAS_TRUST_PROXY', false, problems);
  const publicEew = enumValue(
    env,
    'ATLAS_PUBLIC_EEW',
    ['off', 'summary', 'full'] as const,
    'summary',
    'ATLAS_PUBLIC_EEW must be "off", "summary", or "full"',
    problems,
    true,
  );
  const deliveryInitialSync = enumValue(
    env,
    'ATLAS_DELIVERY_INITIAL_SYNC',
    ['digest', 'silent', 'normal'] as const,
    'digest',
    'ATLAS_DELIVERY_INITIAL_SYNC must be "digest", "silent", or "normal"',
    problems,
  );
  /*
   * ------------------
   * 互換API設定の解析
   * ------------------
   */
  const compatApi = boolFlag(env, 'ATLAS_COMPAT_API', false, problems);
  const compatRateLimitPerMin = int(
    env,
    'ATLAS_COMPAT_RATE_LIMIT_PER_MIN',
    60,
    problems,
  );
  const compatAllowAnonymous = boolFlag(
    env,
    'ATLAS_COMPAT_ALLOW_ANONYMOUS',
    false,
    problems,
  );
  const compatClients: CompatClientConfig[] = [];
  const compatNames = idList(env, 'ATLAS_COMPAT_CLIENTS');
  for (const name of compatNames) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      problems.push(
        `ATLAS_COMPAT_CLIENTS contains invalid client name ${JSON.stringify(name)} ` +
          '(lowercase letters, digits and hyphens)',
      );
      continue;
    }
    const suffix = name.toUpperCase().replaceAll('-', '_');
    const token = env[`ATLAS_COMPAT_TOKEN_${suffix}`]?.trim() || null;
    if (!token) {
      problems.push(
        `ATLAS_COMPAT_TOKEN_${suffix} is required for compat client ${name}`,
      );
      continue;
    }
    if (token.length < 16) {
      problems.push(
        `ATLAS_COMPAT_TOKEN_${suffix} must be at least 16 characters`,
      );
    }
    const eewMode = enumValue(
      env,
      `ATLAS_COMPAT_EEW_${suffix}`,
      ['off', 'summary', 'full'] as const,
      'summary',
      `ATLAS_COMPAT_EEW_${suffix} must be "off", "summary", or "full"`,
      problems,
      true,
    );
    const mastersRaw = env[`ATLAS_COMPAT_MASTERS_${suffix}`];
    compatClients.push({
      name,
      token,
      eewMode,
      sources: idList(env, `ATLAS_COMPAT_SOURCES_${suffix}`),
      masters:
        mastersRaw === undefined
          ? null
          : idList(env, `ATLAS_COMPAT_MASTERS_${suffix}`),
      rateLimitPerMin: int(
        env,
        `ATLAS_COMPAT_RATE_LIMIT_${suffix}`,
        compatRateLimitPerMin,
        problems,
      ),
    });
  }
  const compatTokens = compatClients.map(c => c.token);
  if (new Set(compatTokens).size !== compatTokens.length) {
    problems.push('compat client tokens must be distinct per client');
  }
  for (const client of compatClients) {
    if ([adminToken, operatorToken, viewerToken].includes(client.token)) {
      problems.push(
        `compat client ${client.name} token must differ from the ` +
          'admin/operator/viewer tokens',
      );
    }
  }
  if (compatApi && !compatClients.length && !compatAllowAnonymous) {
    problems.push(
      'ATLAS_COMPAT_API=on requires at least one client in ' +
        'ATLAS_COMPAT_CLIENTS (or ATLAS_COMPAT_ALLOW_ANONYMOUS=on)',
    );
  }
  const cfg: AtlasConfig = {
    host,
    port,
    dbPath: env.ATLAS_DB_PATH?.trim() || './atlas.db',
    adminToken,
    operatorToken,
    viewerToken,
    approvalKinds,
    approvalMinSeverity: isSeverity(approvalMinSevRaw)
      ? approvalMinSevRaw
      : null,
    approvalTtlSec: int(env, 'ATLAS_APPROVAL_TTL_SEC', 86400, problems),
    enabledSources: idList(env, 'ATLAS_SOURCES'),
    deliveryMode,
    webhookUrl,
    discordWebhookUrl,
    deliveryCooldownSec: int(
      env,
      'ATLAS_DELIVERY_COOLDOWN_SEC',
      1800,
      problems,
    ),
    deliveryMaxAttempts: Math.max(
      1,
      int(env, 'ATLAS_DELIVERY_MAX_ATTEMPTS', 5, problems),
    ),
    deliveryMinSeverity,
    deliveryAggregation,
    deliveryImmediateSeverity,
    deliveryDigestWindowSec: int(
      env,
      'ATLAS_DELIVERY_DIGEST_WINDOW_SEC',
      60,
      problems,
    ),
    deliveryDigestMaxExamples: Math.max(
      1,
      int(env, 'ATLAS_DELIVERY_DIGEST_MAX_EXAMPLES', 5, problems),
    ),
    deliveryRateLimitCount: int(
      env,
      'ATLAS_DELIVERY_RATE_LIMIT_COUNT',
      5,
      problems,
    ),
    deliveryRateLimitWindowSec: Math.max(
      1,
      int(env, 'ATLAS_DELIVERY_RATE_LIMIT_WINDOW_SEC', 600, problems),
    ),
    deliveryDigestMaxPending: int(
      env,
      'ATLAS_DELIVERY_DIGEST_MAX_PENDING',
      5000,
      problems,
    ),
    deliveryDigestMaxAgeSec: int(
      env,
      'ATLAS_DELIVERY_DIGEST_MAX_AGE_SEC',
      3600,
      problems,
    ),
    deliveryInitialSync,
    consoleUrl: url(env, 'ATLAS_CONSOLE_URL', problems),
    flashImageAttach,
    flashImagePng,
    flashFontPath: env.ATLAS_FLASH_FONT_PATH?.trim() || null,
    discordBotToken,
    discordPublicKey,
    discordApplicationId,
    discordLiveChannelId: env.ATLAS_DISCORD_LIVE_CHANNEL_ID?.trim() || null,
    discordLiveIntervalSec: Math.max(
      15,
      int(env, 'ATLAS_DISCORD_LIVE_INTERVAL_SEC', 30, problems),
    ),
    discordGuildId: env.ATLAS_DISCORD_GUILD_ID?.trim() || null,
    discordVoiceChannelId: env.ATLAS_DISCORD_VOICE_CHANNEL_ID?.trim() || null,
    mapTilesEnabled,
    mapTileLayer,
    mapTileUrl,
    mapTileAttribution,
    mapTileSource,
    mapTileSourceAttribution,
    corsOrigins,
    publicSources,
    internalSources,
    publicEew,
    publicCacheMaxAgeSec: int(
      env,
      'ATLAS_PUBLIC_CACHE_MAX_AGE_SEC',
      15,
      problems,
    ),
    publicRateLimitCount: int(
      env,
      'ATLAS_PUBLIC_RATE_LIMIT_COUNT',
      600,
      problems,
    ),
    publicRateLimitWindowSec: Math.max(
      1,
      int(env, 'ATLAS_PUBLIC_RATE_LIMIT_WINDOW_SEC', 60, problems),
    ),
    sseReplayBufferSize: int(env, 'ATLAS_SSE_REPLAY_BUFFER', 500, problems),
    trustProxy,
    activeSetClosure,
    incidentDedup,
    compatApi,
    compatClients,
    compatRateLimitPerMin,
    compatMasterDir: env.ATLAS_MASTER_DIR?.trim() || null,
    compatMasterInternal: idList(env, 'ATLAS_COMPAT_MASTER_INTERNAL'),
    compatAllowAnonymous,
    compatAnonymousRateLimitPerMin: int(
      env,
      'ATLAS_COMPAT_ANONYMOUS_RATE_LIMIT_PER_MIN',
      60,
      problems,
    ),
    retentionEventDays: int(env, 'ATLAS_RETENTION_EVENT_DAYS', 90, problems),
    retentionRawDays: int(env, 'ATLAS_RETENTION_RAW_DAYS', 30, problems),
    retentionRawPerSource: int(
      env,
      'ATLAS_RETENTION_RAW_PER_SOURCE',
      0,
      problems,
    ),
    cwaApiKey: env.ATLAS_CWA_API_KEY?.trim() || null,
    dmdssApiKey: env.ATLAS_DMDSS_API_KEY?.trim() || null,
    dmdssClassifications: env.ATLAS_DMDSS_CLASSIFICATIONS?.trim() || null,
  };
  if (problems.length) throw new ConfigError(problems);
  return cfg;
}
