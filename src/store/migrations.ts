/* ------------------
   DBスキーマのマイグレーション履歴。適用済みバージョンの内容は
   決して変更せず、新しい変更は末尾へ追加する。
   ------------------ */

export const MIGRATIONS: readonly string[] = Object.freeze([
  `
  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    content_hash TEXT NOT NULL,
    source_id TEXT NOT NULL,
    external_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    region TEXT,
    severity TEXT NOT NULL,
    status TEXT NOT NULL,
    magnitude REAL,
    depth_km REAL,
    latitude REAL,
    longitude REAL,
    occurred_at TEXT,
    expires_at TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX idx_events_kind_occurred ON events(kind, occurred_at DESC);
  CREATE INDEX idx_events_source ON events(source_id, last_seen_at DESC);
  CREATE INDEX idx_events_severity ON events(severity, last_seen_at DESC);

  CREATE TABLE source_state (
    source_id TEXT PRIMARY KEY,
    health TEXT NOT NULL DEFAULT 'unknown',
    last_attempt_at TEXT,
    last_success_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error_class TEXT,
    last_error TEXT,
    next_run_at TEXT,
    circuit_open_until TEXT,
    last_item_count INTEGER
  );

  CREATE TABLE raw_payloads (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    content_type TEXT,
    body TEXT NOT NULL
  );
  CREATE INDEX idx_raw_source_time ON raw_payloads(source_id, fetched_at DESC);

  CREATE TABLE delivery_queue (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    transition TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX idx_delivery_due ON delivery_queue(status, next_attempt_at);
  CREATE INDEX idx_delivery_event ON delivery_queue(event_id, channel, created_at DESC);
  `,
  // ------------------
  // v2: 配信スロットリング/ダイジェスト集約。
  // ------------------
  `
  ALTER TABLE delivery_queue ADD COLUMN job_type TEXT NOT NULL DEFAULT 'event';
  ALTER TABLE delivery_queue ADD COLUMN source_id TEXT;
  ALTER TABLE delivery_queue ADD COLUMN immediate INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE delivery_queue ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}';
  CREATE INDEX idx_delivery_source_time ON delivery_queue(source_id, created_at DESC);

  CREATE TABLE delivery_digest_items (
    id TEXT PRIMARY KEY,
    bucket_key TEXT NOT NULL,
    source_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    event_id TEXT NOT NULL,
    transition TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    region TEXT,
    occurred_at TEXT,
    initial_sync INTEGER NOT NULL DEFAULT 0,
    offset_at TEXT,
    carried_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    window_ends_at TEXT NOT NULL,
    digest_job_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_digest_bucket ON delivery_digest_items(bucket_key, status, window_ends_at);
  CREATE INDEX idx_digest_event ON delivery_digest_items(event_id, status);

  CREATE TABLE delivery_decisions (
    id TEXT PRIMARY KEY,
    event_id TEXT,
    source_id TEXT NOT NULL,
    kind TEXT,
    transition TEXT,
    severity TEXT,
    decision TEXT NOT NULL,
    detail TEXT,
    job_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_decisions_time ON delivery_decisions(created_at DESC);
  CREATE INDEX idx_decisions_source ON delivery_decisions(source_id, decision, created_at DESC);
  `,
  // ------------------
  // v3: ゲート付き配信遷移の承認キュー。
  // ------------------
  `
  CREATE TABLE approval_requests (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    transition TEXT NOT NULL,
    severity TEXT NOT NULL,
    initial_sync INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    event_snapshot TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    decided_at TEXT,
    decided_by_role TEXT,
    decision_note TEXT
  );
  CREATE INDEX idx_approvals_status ON approval_requests(status, created_at DESC);
  CREATE INDEX idx_approvals_event ON approval_requests(event_id, status);
  `,
  // ------------------
  // v4: Discord botチャンネル購読。
  // ------------------
  `
  CREATE TABLE discord_subscriptions (
    guild_id TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (guild_id, channel_id, kind)
  );
  CREATE INDEX idx_discord_subs_kind ON discord_subscriptions(kind);
  `,
  // ------------------
  // v5: 経路横断インシデントグループ化（地震/EEW/津波の重複排除）。
  // ------------------
  `
  ALTER TABLE events ADD COLUMN incident_id TEXT;
  ALTER TABLE events ADD COLUMN incident_primary INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE events ADD COLUMN incident_representative INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_events_incident ON events(incident_id);
  CREATE INDEX idx_events_kind_last_seen ON events(kind, last_seen_at DESC);
  `,
  /* ------------------
     v6: 内容変更時刻（updated_at）。last_seen_atから補完する。以後は
     実際の内容/メタデータ/ステータス変更でのみ進むため、下流の利用者は
     key + updatedAtを続報の同一性として使える。

     ------------------ */
  `
  ALTER TABLE events ADD COLUMN updated_at TEXT;
  UPDATE events SET updated_at = last_seen_at;
  CREATE INDEX idx_events_kind_updated ON events(kind, updated_at DESC);
  CREATE INDEX idx_events_updated ON events(updated_at DESC);
  `,
  /* ------------------
     v7: ダイジェストバケットキーの区切りを NUL から '|' へ。
     Node 22 の node:sqlite は TEXT の読み戻しで NUL 以降を
     切り捨てるため、NUL区切りのままでは保留中バケットを
     特定できない。SQLite の replace/substr も NUL 以降を
     扱えないので、source_id・kind・initial_sync から再構成する。
     ------------------ */
  `
  UPDATE delivery_digest_items
     SET bucket_key = CASE WHEN initial_sync = 1
                           THEN source_id || '|__initial__'
                           ELSE source_id || '|' || kind END
   WHERE instr(bucket_key, char(0)) > 0;
  `,
  /* ------------------
     v8: 配信時間の実測サンプル。遷移ごとに情報源時刻・検知時刻・
     配信判定時刻・互換API送出時刻を記録し、種別ごとに集計する。
     保持期間はイベント保持期間と共有し、pruneで削除する。
     ------------------ */
  `
  CREATE TABLE delivery_latency_samples (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    transition TEXT NOT NULL,
    source_at TEXT,
    detected_at TEXT NOT NULL,
    decided_at TEXT NOT NULL,
    compat_sent_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_latency_kind_time ON delivery_latency_samples(kind, created_at DESC);
  CREATE INDEX idx_latency_event ON delivery_latency_samples(event_id, created_at DESC);
  CREATE INDEX idx_latency_created ON delivery_latency_samples(created_at DESC);
  `,
]);
