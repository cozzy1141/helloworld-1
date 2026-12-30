-- newapi · Cloudflare D1 schema
-- Iteration 1: users / sessions(KV) / tokens / logs / redemptions / pricing cache

CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  username        TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  email           TEXT NOT NULL DEFAULT '',
  role            INTEGER NOT NULL DEFAULT 1,          -- 1=user, 10=admin
  status          INTEGER NOT NULL DEFAULT 1,          -- 1=active, 2=banned
  -- Iteration 10: billing group (upstream users.group). Drives group_ratio.
  group_name      TEXT NOT NULL DEFAULT 'default',
  quota           INTEGER NOT NULL DEFAULT 0,          -- remaining quota units
  used_quota      INTEGER NOT NULL DEFAULT 0,
  request_count   INTEGER NOT NULL DEFAULT 0,
  aff_code        TEXT NOT NULL DEFAULT '',
  aff_count       INTEGER NOT NULL DEFAULT 0,
  aff_quota       INTEGER NOT NULL DEFAULT 0,
  aff_history_quota INTEGER NOT NULL DEFAULT 0,
  github_id       TEXT NOT NULL DEFAULT '',
  -- GAP-030: upstream model/user.go User fields. Scalar columns use NOT NULL
  -- DEFAULT so legacy rows keep working; deleted_at is nullable (NULL = live,
  -- unix seconds = soft-deleted) and auth_version pins sessions for
  -- invalidation. OAuth identity columns are indexed by the migration.
  display_name    TEXT NOT NULL DEFAULT '',
  remark          TEXT NOT NULL DEFAULT '',
  setting         TEXT NOT NULL DEFAULT '{}',
  inviter_id      INTEGER NOT NULL DEFAULT 0,
  last_login_at   INTEGER NOT NULL DEFAULT 0,
  auth_version    INTEGER NOT NULL DEFAULT 1,
  deleted_at      INTEGER,
  stripe_customer TEXT NOT NULL DEFAULT '',
  discord_id      TEXT NOT NULL DEFAULT '',
  oidc_id         TEXT NOT NULL DEFAULT '',
  wechat_id       TEXT NOT NULL DEFAULT '',
  telegram_id     TEXT NOT NULL DEFAULT '',
  linux_do_id     TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- GAP-021(new-api): server-side sessions. `auth_version` is the pinned user
-- version at issuance; a password/auth change revokes other rows and advances
-- the current one. Indexed by user so list/revoke queries never scan the table.
CREATE TABLE IF NOT EXISTS sessions (
  sid           TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  ip            TEXT NOT NULL DEFAULT '',
  ua            TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  last_active   INTEGER NOT NULL,
  revoked       INTEGER NOT NULL DEFAULT 0,
  auth_version  INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked, created_at DESC);

CREATE TABLE IF NOT EXISTS tokens (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL,
  name            TEXT NOT NULL,
  key_hash        TEXT NOT NULL UNIQUE,                -- sha256 of the sk- key
  key_prefix      TEXT NOT NULL,                       -- sk-xxxx…last4 for display
  status          INTEGER NOT NULL DEFAULT 1,
  remain_quota    INTEGER NOT NULL DEFAULT -1,         -- -1 unlimited
  used_quota      INTEGER NOT NULL DEFAULT 0,
  unlimited_quota INTEGER NOT NULL DEFAULT 1,
  model_limits    TEXT NOT NULL DEFAULT '',            -- comma separated model names
  allow_ips       TEXT NOT NULL DEFAULT '',            -- newline/comma separated IPs or CIDRs (upstream tokens.allow_ips)
  -- Iteration 21: token-level billing group (upstream tokens.group). Empty
  -- means "inherit the owner's group" and keeps every legacy token valid.
  group_name      TEXT NOT NULL DEFAULT '',
  expired_time    INTEGER NOT NULL DEFAULT -1,         -- unix seconds; -1 = never expires
  allow_user_quota_query INTEGER NOT NULL DEFAULT 1,   -- upstream tokens.allow_user_quota_query (new tokens allow; legacy rows opted out via migration)
  -- Iteration 34: token supplement (upstream tokens.accessed_time /
  -- model_limits_enabled / cross_group_retry). key_full stores an AES-GCM
  -- sealed copy of the sk- key (never plaintext) so GET /api/token/:id/key and
  -- batch/keys can answer; rows created before GAP-034 remediation keep ''
  -- ("不可找回"). key_search_prefix is the first 20 characters of the key,
  -- matching the already-displayed masked prefix, so LIKE searches keep working
  -- without scanning ciphertext.
  accessed_time   INTEGER NOT NULL DEFAULT 0,
  cross_group_retry INTEGER NOT NULL DEFAULT 0,
  model_limits_enabled INTEGER NOT NULL DEFAULT 0,
  key_full        TEXT NOT NULL DEFAULT '',
  key_search_prefix TEXT NOT NULL DEFAULT '',
  -- GAP-034: upstream model.Token has gorm.DeletedAt. NULL = live; deleted
  -- rows stay for audit/retention but are invisible to every token lookup.
  deleted_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- GAP-052: per-token Auto group override (upstream tokens.auto_groups text
-- column, normalised into a typed row). enabled = -1 means "inherit the
-- global switch", 0 is an explicit token-level kill switch, 1 opts in.
-- groups is the ordered whitelist; rules is a JSON array of validated
-- {source, field, pattern, groups, priority, min_priority, enabled} objects.
CREATE TABLE IF NOT EXISTS token_auto_groups (
  token_id INTEGER PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  groups TEXT NOT NULL DEFAULT '[]',
  rules TEXT NOT NULL DEFAULT '[]',
  cross_group_retry INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL,
  token_id        INTEGER,
  token_name      TEXT NOT NULL DEFAULT '',
  model_name      TEXT NOT NULL DEFAULT '',
  type            INTEGER NOT NULL DEFAULT 2,          -- 2=consumption
  content         TEXT NOT NULL DEFAULT '',
  quota           INTEGER NOT NULL DEFAULT 0,
  prompt_tokens   INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  group_name      TEXT NOT NULL DEFAULT 'default',
  -- Iteration 17: upstream logs.channel_id, so admin audit can filter/aggregate
  -- spend per upstream channel (0 = direct upstream / no channel).
  channel_id      INTEGER NOT NULL DEFAULT 0,
  -- Iteration 25: cache token breakdown, mirroring the cache_read_tokens /
  -- cache_creation_tokens fields of upstream quota_data (upstream sources them
  -- from other.cache_tokens). Powers the dashboard's cache-hit analytics.
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  -- Iteration 26: request correlation (upstream logs.request_id /
  -- upstream_request_id). request_id is minted per Worker request and returned
  -- as X-Oneapi-Request-Id; upstream_request_id is the provider's echo. Support
  -- can now take the id from a client error report and find the exact log row.
  request_id            TEXT NOT NULL DEFAULT '',
  upstream_request_id   TEXT NOT NULL DEFAULT '',
  -- GAP-031: upstream model/log.go fields. use_time is the elapsed relay
  -- seconds, is_stream is 0/1 (projected as a JSON bool on the read side),
  -- ip is only filled when the user opted into record_ip_log, and other is a
  -- JSON object of scoped metadata (upstream LogOther). Legacy rows keep the
  -- defaults below, so every query still returns all four keys.
  use_time              INTEGER NOT NULL DEFAULT 0,
  is_stream             INTEGER NOT NULL DEFAULT 0,
  ip                    TEXT NOT NULL DEFAULT '',
  other                 TEXT NOT NULL DEFAULT '{}'
);

-- Iteration 8: redemption codes now mirror upstream model/redemption.go.
-- Status codes follow upstream common/constants.go: 1=enabled, 2=disabled,
-- 3=used (legacy CF data used 2=used; migrate.py converts it once).
-- expired_time: unix seconds; 0 = never expires (upstream semantics).
-- user_id: administrator who generated the batch.
CREATE TABLE IF NOT EXISTS redemptions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  code            TEXT NOT NULL UNIQUE,
  quota           INTEGER NOT NULL,
  status          INTEGER NOT NULL DEFAULT 1,          -- 1=enabled, 2=disabled, 3=used
  expired_time    INTEGER NOT NULL DEFAULT 0,          -- 0 = never expires
  user_id         INTEGER NOT NULL DEFAULT 0,          -- creator admin id
  redeemed_by     INTEGER,
  redeemed_at     INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS options (
  key             TEXT PRIMARY KEY,
  value           TEXT NOT NULL
);

-- Iteration 4: append-only administrator operation audit trail.
CREATE TABLE IF NOT EXISTS admin_audit (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  operator_id     INTEGER NOT NULL,
  operator_role   INTEGER NOT NULL,
  action          TEXT NOT NULL,
  target_id       INTEGER,
  detail          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_tokens_keyhash ON tokens(key_hash);
-- idx_tokens_deleted lives in scripts/migrate.py (INDEXES), NOT here.
-- schema.sql runs BEFORE migrate.py, and on a pre-existing DB the tokens
-- table has no deleted_at column yet (it is backfilled by migrate.py),
-- so creating this index here fails with "no such column: deleted_at"
-- and aborts the whole deploy (2026-12-07, run 47812788269). Same
-- pattern as the v1.18.1 idx_logs_channel removal (see DESIGN.md).
CREATE INDEX IF NOT EXISTS idx_logs_user ON logs(user_id);
CREATE INDEX IF NOT EXISTS idx_logs_user_time ON logs(user_id, created_at);
-- Iteration 17: admin log audit + retention cleanup indexes. created_at drives
-- the time-range filters and the batched "older than" delete; token_id drives
-- the per-token view. idx_logs_channel is created by scripts/migrate.py AFTER
-- the channel_id ALTER, otherwise `wrangler d1 execute --file=schema.sql`
-- fails on legacy databases that predate the column.
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);
-- Iteration 25: dashboard aggregation scans one time window and groups by
-- model, so (created_at, model_name) keeps the range scan + grouping local.
CREATE INDEX IF NOT EXISTS idx_logs_created_model ON logs(created_at, model_name);
CREATE INDEX IF NOT EXISTS idx_logs_token ON logs(token_id);
-- Iteration 26: logs.request_id index is created by scripts/migrate.py, not
-- here: on an existing database schema.sql runs BEFORE the column migration, so
-- an index over the new column would abort the deploy (no such column). Fresh
-- installs get it from migrate.py immediately after; keep the two in sync.
CREATE INDEX IF NOT EXISTS idx_redemptions_code ON redemptions(code);
-- Iteration 5: daily check-in ledger. The composite UNIQUE constraint is the
-- concurrency-safe guard: INSERT OR IGNORE gives one award per user per day.
CREATE TABLE IF NOT EXISTS checkins (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL,
  checkin_date    TEXT NOT NULL,                       -- UTC YYYY-MM-DD
  quota_awarded   INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  UNIQUE(user_id, checkin_date)
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_time ON admin_audit(created_at);
CREATE INDEX IF NOT EXISTS idx_checkins_user_date ON checkins(user_id, checkin_date);

-- Iteration 7: TOTP two-factor authentication. One row per user; backup codes
-- are stored as {hash, used, used_at} JSON (hash = SHA-256 of normalized code).
-- is_enabled gates enrollment; failed_attempts/locked_until implement lockout.
CREATE TABLE IF NOT EXISTS twofa (
  user_id         INTEGER PRIMARY KEY,
  secret          TEXT NOT NULL,
  is_enabled      INTEGER NOT NULL DEFAULT 0,
  backup_codes    TEXT NOT NULL DEFAULT '[]',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Iteration 9 (channels): LLM upstream channels — the core of New API's
-- multi-channel relay. Fields mirror upstream model.Channel (type/key/status/
-- weight/priority/base_url/models/group/model_mapping). `key` stores the
-- upstream API key and is never returned in plaintext by the API (masked).
-- `status`: 1=enabled, 2=disabled. `weight`: 0 means "auto" (equal weighting).
CREATE TABLE IF NOT EXISTS channels (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  type            INTEGER NOT NULL DEFAULT 1,          -- 1=OpenAI compatible
  key             TEXT NOT NULL DEFAULT '',            -- upstream API key (masked on read)
  base_url        TEXT NOT NULL DEFAULT '',            -- upstream base URL; empty => global UPSTREAM/echo
  models          TEXT NOT NULL DEFAULT '',            -- comma-separated model names; empty => all
  group_name      TEXT NOT NULL DEFAULT 'default',     -- upstream `group`
  weight          INTEGER NOT NULL DEFAULT 0,          -- 0 = auto/equal
  priority        INTEGER NOT NULL DEFAULT 0,          -- higher wins; only top tier is selected
  status          INTEGER NOT NULL DEFAULT 1,          -- 1=enabled, 2=disabled, 3=auto-disabled
  model_mapping   TEXT NOT NULL DEFAULT '',            -- JSON {alias: real_model}
  remark          TEXT NOT NULL DEFAULT '',
  -- GAP-025 · upstream model/channel.go Channel fields. Non-null defaults keep
  -- rows written by older deployments readable without a data rewrite.
  -- First batch: tag (GAP-005/006 tag-mode) and the three setting columns.
  tag             TEXT NOT NULL DEFAULT '',            -- upstream `tag` (indexed)
  setting         TEXT NOT NULL DEFAULT '{}',          -- JSON dto.ChannelSettings
  settings        TEXT NOT NULL DEFAULT '{}',          -- JSON dto.ChannelOtherSettings
  other           TEXT NOT NULL DEFAULT '',            -- legacy free-form/JSON string
  -- Second batch: auto-ban switch and relay error-code mapping.
  auto_ban        INTEGER NOT NULL DEFAULT 1,          -- upstream GetAutoBan
  status_code_mapping TEXT NOT NULL DEFAULT '',        -- JSON {429: 200}, varchar(1024)
  -- Remaining upstream fields. used_quota/test_time are server-managed.
  param_override  TEXT NOT NULL DEFAULT '',            -- JSON request-parameter overrides
  header_override TEXT NOT NULL DEFAULT '',            -- JSON upstream header overrides
  other_info      TEXT NOT NULL DEFAULT '',            -- JSON channel status metadata
  channel_info    TEXT NOT NULL DEFAULT '{}',          -- JSON upstream ChannelInfo
  used_quota      INTEGER NOT NULL DEFAULT 0,          -- accumulated channel spend
  openai_organization TEXT NOT NULL DEFAULT '',        -- upstream OpenAI-Organization
  test_time       INTEGER NOT NULL DEFAULT 0,          -- unix seconds of last probe
  -- Iteration 23: upstream channel health telemetry. test_model/tested_at/
  -- response_time come from channel-test.go, balance* from channel-billing.go.
  test_model      TEXT NOT NULL DEFAULT '',            -- last model used by a probe
  tested_at       INTEGER NOT NULL DEFAULT 0,          -- unix seconds of last probe
  response_time   INTEGER NOT NULL DEFAULT 0,          -- last probe latency in ms
  balance         REAL NOT NULL DEFAULT 0,             -- USD, hard_limit - usage
  balance_updated_at INTEGER NOT NULL DEFAULT 0,       -- unix seconds
  balance_error   TEXT NOT NULL DEFAULT '',            -- last balance failure
  -- Iteration 28: multi-key pool (upstream ChannelInfo.IsMultiKey). Keys are
  -- newline-separated in `key`; disabled state and the polling cursor live here.
  multi_key_mode  TEXT NOT NULL DEFAULT 'random',        -- random | polling
  multi_key_status TEXT NOT NULL DEFAULT '{}',           -- JSON {index:{status,reason,time}}
  multi_key_polling_index INTEGER NOT NULL DEFAULT 0,    -- next index for polling mode
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_channels_status ON channels(status);
CREATE INDEX IF NOT EXISTS idx_channels_group ON channels(group_name, status);
-- GAP-025: upstream Channel.Tag carries a gorm index; tag-mode list/search
-- and batch tag operations query it directly.
-- idx_channels_tag lives in scripts/migrate.py (INDEXES), NOT here.
-- Same hazard as idx_tokens_deleted above: channels.tag is backfilled
-- by migrate.py, so on a pre-existing DB this index statement would
-- fail with "no such column: tag" once the tokens failure is fixed.

-- GAP-050: the (group, model, channel_id) capability index. Upstream New API
-- keeps this as `abilities` (model/ability.go); every channel/model/group
-- edge is materialised here so the hot relay path queries a narrow indexed
-- range instead of scanning the whole channels table. `enabled` mirrors
-- channels.status = 1. A channel with an empty `models` list (legacy "all
-- models") is represented by the reserved model '*'; every other model is
-- stored verbatim. `"group"` is quoted because GROUP is an SQL keyword.
CREATE TABLE IF NOT EXISTS abilities (
  "group"     TEXT NOT NULL DEFAULT 'default',
  model        TEXT NOT NULL,
  channel_id   INTEGER NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  priority     INTEGER NOT NULL DEFAULT 0,
  weight       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("group", model, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_abilities_lookup
  ON abilities("group", model, enabled, priority DESC, weight DESC);
CREATE INDEX IF NOT EXISTS idx_abilities_channel ON abilities(channel_id);

-- Iteration 15 (email verification + password recovery): one-time codes/tokens
-- for proving ownership of an email on registration and password reset.
-- Mirrors upstream verification-code / password-reset records. `code_hash` is
-- SHA-256 of the code (never plaintext); purpose='register'|'reset';
-- expires_at unix seconds; `used` is the atomic single-use guard (0/1).
CREATE TABLE IF NOT EXISTS verification_codes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email           TEXT NOT NULL,
  code_hash       TEXT NOT NULL,
  purpose         TEXT NOT NULL,                       -- 'register' | 'reset'
  expires_at      INTEGER NOT NULL,                    -- unix seconds
  used            INTEGER NOT NULL DEFAULT 0,          -- 0=active, 1=consumed
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_verification_lookup ON verification_codes(email, purpose, code_hash, used);

-- Iteration 19: authentication failure rate limiting (upstream
-- middleware.CriticalRateLimit, 20 failures / 20 min / IP). Cloudflare has no
-- Redis, so the fixed-window counter lives in D1. One row per
-- (scope, client IP, identifier); a successful authentication deletes it, and
-- the daily cron trigger purges expired windows.
CREATE TABLE IF NOT EXISTS auth_failures (
  key             TEXT PRIMARY KEY,
  window_start    INTEGER NOT NULL,
  count           INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_auth_failures_window ON auth_failures(window_start);

-- Iteration 22: model request rate limiting (upstream
-- setting/rate_limit.go + middleware/model-rate-limit.go). Cloudflare has no
-- Redis, so the fixed-window counters live in D1. One row per subject (user id,
-- optionally group-scoped) and window; total_count is bumped at admission,
-- success_count is reserved at admission and released if the request fails.
CREATE TABLE IF NOT EXISTS model_rate_limits (
  key             TEXT PRIMARY KEY,
  window_start    INTEGER NOT NULL,
  total_count     INTEGER NOT NULL DEFAULT 0,
  success_count   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_model_rate_limits_window ON model_rate_limits(window_start);

-- Iteration 26: NDJSON log export lock (upstream service.AcquireLogExportLock).
-- D1 is the only store with an atomic conditional write in this stack, so the
-- "one export per user" claim lives here. `token` prevents a late finisher from
-- deleting a lock another request has since acquired; `expires_at` recovers
-- locks left behind by a crashed isolate.
CREATE TABLE IF NOT EXISTS log_export_locks (
  user_id       INTEGER PRIMARY KEY,
  token         TEXT NOT NULL,
  acquired_at   INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_log_export_locks_expires ON log_export_locks(expires_at);

-- GAP-039: upstream system tasks (model/system_task.go) and system instances
-- (model/system_instance.go). D1 is the only shared store, so the task row
-- doubles as its own lease: a pending row is claimed with a conditional UPDATE
-- and active_key (unique when set) enforces one active task per type.
CREATE TABLE IF NOT EXISTS system_tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL UNIQUE,
  type        TEXT NOT NULL,
  status      TEXT NOT NULL,                           -- pending|running|succeeded|failed
  active_key  TEXT,                                    -- NULL once finished
  payload     TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT '',
  result      TEXT NOT NULL DEFAULT '',
  error       TEXT NOT NULL DEFAULT '',
  locked_by   TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_system_tasks_active_key
  ON system_tasks(active_key) WHERE active_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_system_tasks_type_id ON system_tasks(type, id);
CREATE INDEX IF NOT EXISTS idx_system_tasks_status ON system_tasks(status);

-- One row per Worker node (NODE_NAME or colo); online when last_seen_at is
-- within 90 seconds. Workers have no multi-node sync topics, so only the
-- heartbeat/listing half of upstream system_info is populated.
CREATE TABLE IF NOT EXISTS system_instances (
  node_name    TEXT PRIMARY KEY,
  info         TEXT NOT NULL DEFAULT '',
  started_at   INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_system_instances_seen ON system_instances(last_seen_at);

-- GAP-040: install marker (upstream model.Setup). A row means the system was
-- initialized; the absence of a row plus the absence of any role=100 user is
-- the only state in which POST /api/setup may create a root.
CREATE TABLE IF NOT EXISTS setups (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  version        TEXT NOT NULL,
  initialized_at INTEGER NOT NULL
);

-- GAP-040: upstream perf_metrics buckets (pkg/perf_metrics). One row per
-- (model, group, hour). This port has no in-process recorder yet, so the
-- public/perf endpoints read whatever administrators or future relays write.
CREATE TABLE IF NOT EXISTS perf_metrics (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  model_name       TEXT NOT NULL DEFAULT '',
  "group"          TEXT NOT NULL DEFAULT '',
  bucket_ts        INTEGER NOT NULL DEFAULT 0,
  request_count    INTEGER NOT NULL DEFAULT 0,
  success_count    INTEGER NOT NULL DEFAULT 0,
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  ttft_sum_ms      INTEGER NOT NULL DEFAULT 0,
  ttft_count       INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  generation_ms    INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_perf_model_group_bucket
  ON perf_metrics(model_name, "group", bucket_ts);
CREATE INDEX IF NOT EXISTS idx_perf_bucket_ts ON perf_metrics(bucket_ts);

-- GAP-056: write-time quota pre-aggregation (upstream model/usedata.go).
-- One row per day/hour/user/channel/model/token/group; count/tokens come from
-- consume logs only, quota is signed (refunds subtract, manual adjustments
-- add their signed delta). /api/data/* reads this table, never raw logs.
CREATE TABLE IF NOT EXISTS quota_data (
  day                   INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,
  user_id               INTEGER NOT NULL DEFAULT 0,
  username              TEXT NOT NULL DEFAULT '',
  channel_id            INTEGER NOT NULL DEFAULT 0,
  channel_name          TEXT NOT NULL DEFAULT '',
  model_name            TEXT NOT NULL DEFAULT '',
  token_id              INTEGER NOT NULL DEFAULT 0,
  token_name            TEXT NOT NULL DEFAULT '',
  group_name            TEXT NOT NULL DEFAULT '',
  node_name             TEXT NOT NULL DEFAULT '',
  count                 INTEGER NOT NULL DEFAULT 0,
  quota                 INTEGER NOT NULL DEFAULT 0,
  token_used            INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, created_at, user_id, channel_id, model_name, token_id, group_name)
);
CREATE INDEX IF NOT EXISTS idx_quota_data_day ON quota_data(day);
CREATE INDEX IF NOT EXISTS idx_quota_data_hour ON quota_data(created_at);
CREATE INDEX IF NOT EXISTS idx_quota_data_user ON quota_data(user_id);
CREATE INDEX IF NOT EXISTS idx_quota_data_model ON quota_data(model_name);

-- GAP-056 (cron lane): hourly buckets materialised from `logs` by the minute
-- cron. The write-time `quota_data` above is already in use and cannot be
-- redefined in place, so the cron-owned replica gets its own table. Every
-- column required by upstream QuotaDataItem is present; the composite primary
-- key identifies exactly one (hour, model, user, channel, token, group) row.
-- `quota_data_flow` is the matching token/group/channel replica.
CREATE TABLE IF NOT EXISTS quota_data_hourly (
  hour_bucket           INTEGER NOT NULL,
  model_name            TEXT NOT NULL DEFAULT '',
  user_id               INTEGER NOT NULL DEFAULT 0,
  username              TEXT NOT NULL DEFAULT '',
  channel_id            INTEGER NOT NULL DEFAULT 0,
  channel_name          TEXT NOT NULL DEFAULT '',
  token_id              INTEGER NOT NULL DEFAULT 0,
  token_name            TEXT NOT NULL DEFAULT '',
  group_name            TEXT NOT NULL DEFAULT '',
  node_name             TEXT NOT NULL DEFAULT '',
  count                 INTEGER NOT NULL DEFAULT 0,
  quota                 INTEGER NOT NULL DEFAULT 0,
  token_used            INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour_bucket, model_name, user_id, channel_id, token_id, group_name)
);
CREATE TABLE IF NOT EXISTS quota_data_flow (
  hour_bucket  INTEGER NOT NULL,
  user_id      INTEGER NOT NULL DEFAULT 0,
  username     TEXT NOT NULL DEFAULT '',
  token_id     INTEGER NOT NULL DEFAULT 0,
  token_name   TEXT NOT NULL DEFAULT '',
  use_group    TEXT NOT NULL DEFAULT '',
  channel_id   INTEGER NOT NULL DEFAULT 0,
  channel_name TEXT NOT NULL DEFAULT '',
  model_name   TEXT NOT NULL DEFAULT '',
  count        INTEGER NOT NULL DEFAULT 0,
  quota        INTEGER NOT NULL DEFAULT 0,
  token_used   INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour_bucket, user_id, token_id, use_group, channel_id, model_name)
);
CREATE TABLE IF NOT EXISTS quota_preagg_stage (
  hour_bucket           INTEGER NOT NULL,
  model_name            TEXT NOT NULL DEFAULT '',
  user_id               INTEGER NOT NULL DEFAULT 0,
  username              TEXT NOT NULL DEFAULT '',
  channel_id            INTEGER NOT NULL DEFAULT 0,
  channel_name          TEXT NOT NULL DEFAULT '',
  token_id              INTEGER NOT NULL DEFAULT 0,
  token_name            TEXT NOT NULL DEFAULT '',
  group_name            TEXT NOT NULL DEFAULT '',
  node_name             TEXT NOT NULL DEFAULT '',
  count                 INTEGER NOT NULL DEFAULT 0,
  quota                 INTEGER NOT NULL DEFAULT 0,
  token_used            INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour_bucket, model_name, user_id, channel_id, token_id, group_name)
);
CREATE TABLE IF NOT EXISTS quota_preagg_state (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_hour ON quota_data_hourly(hour_bucket);
CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_model ON quota_data_hourly(model_name, hour_bucket);
CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_user ON quota_data_hourly(user_id, hour_bucket);
CREATE INDEX IF NOT EXISTS idx_quota_data_flow_hour ON quota_data_flow(hour_bucket);
CREATE INDEX IF NOT EXISTS idx_quota_data_flow_user ON quota_data_flow(user_id, hour_bucket);
CREATE INDEX IF NOT EXISTS idx_quota_preagg_stage_hour ON quota_preagg_stage(hour_bucket);

-- GAP-056: sampled async operational metrics (hourly buckets). Hot path only
-- increments in-memory counters; GAP-053's minute cron flushes them here.
CREATE TABLE IF NOT EXISTS data_ops_metrics (
  bucket_ts INTEGER NOT NULL,
  metric    TEXT NOT NULL,
  dimension TEXT NOT NULL DEFAULT '',
  samples   INTEGER NOT NULL DEFAULT 0,
  successes INTEGER NOT NULL DEFAULT 0,
  sum_ms    REAL NOT NULL DEFAULT 0,
  max_ms    REAL NOT NULL DEFAULT 0,
  histogram TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (bucket_ts, metric, dimension)
);
CREATE INDEX IF NOT EXISTS idx_data_ops_metrics_window ON data_ops_metrics(bucket_ts, metric);

-- GAP-001: asynchronous task + artifact tables (src/tasks/schema.sql). The
-- store also creates them lazily; deploying the DDL here means a fresh DB has
-- the tables before the first task request. `scripts/migrate.py` adds
-- `poll_failures` to databases created before GAP-002; a fresh schema gets it
-- on the first task request via store.ensureTaskSchema (idempotent ALTER), so
-- this file stays re-runnable.
CREATE TABLE IF NOT EXISTS task (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id          TEXT NOT NULL UNIQUE,
  platform         TEXT NOT NULL DEFAULT '',
  action           TEXT NOT NULL DEFAULT 'generate',
  user_id          INTEGER NOT NULL,
  token_id         INTEGER NOT NULL DEFAULT 0,
  token_name       TEXT NOT NULL DEFAULT '',
  group_name       TEXT NOT NULL DEFAULT 'default',
  group_ratio      REAL NOT NULL DEFAULT 1,
  channel_id       INTEGER NOT NULL DEFAULT 0,
  key_index        INTEGER NOT NULL DEFAULT -1,
  model_name       TEXT NOT NULL DEFAULT '',
  upstream_model   TEXT NOT NULL DEFAULT '',
  upstream_wire    TEXT NOT NULL DEFAULT '',
  upstream_task_id TEXT NOT NULL DEFAULT '',
  parent_task_id   TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'NOT_START',
  progress         INTEGER NOT NULL DEFAULT 0,
  fail_reason      TEXT NOT NULL DEFAULT '',
  quota            INTEGER NOT NULL DEFAULT 0,
  refunded_quota   INTEGER NOT NULL DEFAULT 0,
  billing_state    TEXT NOT NULL DEFAULT 'none',
  request_id       TEXT NOT NULL DEFAULT '',
  properties       TEXT NOT NULL DEFAULT '{}',
  data             TEXT NOT NULL DEFAULT '{}',
  submit_time      INTEGER NOT NULL DEFAULT 0,
  start_time       INTEGER NOT NULL DEFAULT 0,
  finish_time      INTEGER NOT NULL DEFAULT 0,
  next_poll_at     INTEGER NOT NULL DEFAULT 0,
  poll_count       INTEGER NOT NULL DEFAULT 0,
  timeout_at       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_user ON task(user_id, id);
CREATE INDEX IF NOT EXISTS idx_task_poll ON task(status, next_poll_at);
CREATE INDEX IF NOT EXISTS idx_task_upstream ON task(upstream_task_id);

CREATE TABLE IF NOT EXISTS task_artifact (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_id      TEXT NOT NULL UNIQUE,
  task_id          TEXT NOT NULL,
  user_id          INTEGER NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'video',
  content_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
  filename         TEXT NOT NULL DEFAULT '',
  url              TEXT NOT NULL DEFAULT '',
  auth_required    INTEGER NOT NULL DEFAULT 0,
  inline_data      TEXT NOT NULL DEFAULT '',
  size_bytes       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_artifact_task ON task_artifact(task_id, id);

-- GAP-053: cron task registry state + one execution record per run. The
-- partial unique index is the Workers equivalent of upstream's per-task
-- system_task_locks: only one invocation may own a running task.
CREATE TABLE IF NOT EXISTS cron_task_state (
  name        TEXT PRIMARY KEY,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER NOT NULL DEFAULT 0,
  last_status TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cron_task_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  cron          TEXT NOT NULL DEFAULT '',
  trigger       TEXT NOT NULL DEFAULT 'cron',
  status        TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  affected_rows INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_task_runs_running
  ON cron_task_runs(name) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_cron_task_runs_name_time
  ON cron_task_runs(name, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_task_runs_status
  ON cron_task_runs(status, started_at DESC);

-- GAP-053: daily materialisation of the previous UTC day's consumption logs.
CREATE TABLE IF NOT EXISTS cron_usage_daily (
  day               INTEGER NOT NULL,
  model_name        TEXT NOT NULL DEFAULT '',
  group_name        TEXT NOT NULL DEFAULT '',
  request_count     INTEGER NOT NULL DEFAULT 0,
  quota             INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model_name, group_name)
);

CREATE INDEX IF NOT EXISTS idx_cron_usage_daily_day ON cron_usage_daily(day);
