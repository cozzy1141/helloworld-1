#!/usr/bin/env python3
"""Idempotent D1 schema migrations for existing databases.

`schema.sql` uses CREATE TABLE IF NOT EXISTS, so adding a column to a CREATE
statement does NOT upgrade an already-existing table. This helper applies
ALTER TABLE migrations only when the target column is missing, and is safe to
run repeatedly (local and remote).

Usage:
  python3 scripts/migrate.py --local
  python3 scripts/migrate.py --remote   # needs CF token/account env
"""
import argparse, json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WRANGLER = os.path.join(ROOT, 'node_modules', '.bin', 'wrangler')

# (table, column, column DDL fragment for ALTER TABLE ADD COLUMN)
MIGRATIONS = [
    ('tokens', 'expired_time', 'expired_time INTEGER NOT NULL DEFAULT -1'),
    # Iteration 15: token-level IP allowlist (upstream tokens.allow_ips).
    ('tokens', 'allow_ips', "allow_ips TEXT NOT NULL DEFAULT ''"),
    # Iteration 16: allow API-key holders to query their owner's user quota via
    # GET /api/usage/token/. Upstream keeps legacy rows opted out (DEFAULT 0)
    # while new tokens explicitly set 1 in db.createToken.
    ('tokens', 'allow_user_quota_query', 'allow_user_quota_query INTEGER NOT NULL DEFAULT 0'),
    # Iteration 21: token-level billing group (upstream tokens.group). Empty
    # inherits the owner's group, so existing tokens keep their old behaviour.
    ('tokens', 'group_name', "group_name TEXT NOT NULL DEFAULT ''"),
    # Iteration 10: users gain a billing group (upstream users.group).
    ('users', 'group_name', "group_name TEXT NOT NULL DEFAULT 'default'"),
    # GAP-030: upstream model/user.go User fields. Every scalar keeps a safe
    # legacy default ('' / 0 / 1 / '{}'); deleted_at stays nullable because
    # NULL is the "not soft-deleted" sentinel used by every query.
    ('users', 'display_name', "display_name TEXT NOT NULL DEFAULT ''"),
    ('users', 'remark', "remark TEXT NOT NULL DEFAULT ''"),
    ('users', 'setting', "setting TEXT NOT NULL DEFAULT '{}'"),
    ('users', 'inviter_id', 'inviter_id INTEGER NOT NULL DEFAULT 0'),
    ('users', 'last_login_at', 'last_login_at INTEGER NOT NULL DEFAULT 0'),
    ('users', 'auth_version', 'auth_version INTEGER NOT NULL DEFAULT 1'),
    # GAP-021(new-api): version pinned on each server-side session row.
    ('sessions', 'auth_version', 'auth_version INTEGER NOT NULL DEFAULT 1'),
    ('users', 'deleted_at', 'deleted_at INTEGER'),
    ('users', 'stripe_customer', "stripe_customer TEXT NOT NULL DEFAULT ''"),
    ('users', 'discord_id', "discord_id TEXT NOT NULL DEFAULT ''"),
    ('users', 'oidc_id', "oidc_id TEXT NOT NULL DEFAULT ''"),
    ('users', 'wechat_id', "wechat_id TEXT NOT NULL DEFAULT ''"),
    ('users', 'telegram_id', "telegram_id TEXT NOT NULL DEFAULT ''"),
    ('users', 'linux_do_id', "linux_do_id TEXT NOT NULL DEFAULT ''"),
    # Iteration 8: redemption codes gain expiry + creator, and adopt upstream
    # status codes (1=enabled, 2=disabled, 3=used).
    ('redemptions', 'expired_time', 'expired_time INTEGER NOT NULL DEFAULT 0'),
    ('redemptions', 'user_id', 'user_id INTEGER NOT NULL DEFAULT 0'),
    # Iteration 17: upstream logs.channel_id so admin log audit can filter and
    # aggregate spend per upstream channel. Legacy rows are "direct" (0).
    ('logs', 'channel_id', 'channel_id INTEGER NOT NULL DEFAULT 0'),
    # Iteration 25: dashboard cache analytics (upstream quota_data.cache_*).
    # Legacy logs keep 0, which the aggregation reports as "no cache data".
    ('logs', 'cache_read_tokens', 'cache_read_tokens INTEGER NOT NULL DEFAULT 0'),
    ('logs', 'cache_creation_tokens', 'cache_creation_tokens INTEGER NOT NULL DEFAULT 0'),
    # Iteration 26: request correlation (upstream logs.request_id /
    # upstream_request_id). Legacy rows keep '' so the filter simply never
    # matches them; new requests always write both columns.
    ('logs', 'request_id', "request_id TEXT NOT NULL DEFAULT ''"),
    ('logs', 'upstream_request_id', "upstream_request_id TEXT NOT NULL DEFAULT ''"),
    # GAP-031: upstream model/log.go fields. Legacy consume rows keep 0/0/'/'{}'
    # (no timing/stream flag/IP, empty metadata) instead of being rewritten.
    ('logs', 'use_time', 'use_time INTEGER NOT NULL DEFAULT 0'),
    ('logs', 'is_stream', 'is_stream INTEGER NOT NULL DEFAULT 0'),
    ('logs', 'ip', "ip TEXT NOT NULL DEFAULT ''"),
    ('logs', 'other', "other TEXT NOT NULL DEFAULT '{}'"),
    # Iteration 23: channel health telemetry (upstream controller/channel-test.go
    # and controller/channel-billing.go). Existing rows keep 0/'' => "never
    # tested / unknown balance", which the admin API reports as such.
    ('channels', 'test_model', "test_model TEXT NOT NULL DEFAULT ''"),
    ('channels', 'tested_at', 'tested_at INTEGER NOT NULL DEFAULT 0'),
    ('channels', 'response_time', 'response_time INTEGER NOT NULL DEFAULT 0'),
    ('channels', 'balance', 'balance REAL NOT NULL DEFAULT 0'),
    ('channels', 'balance_updated_at', 'balance_updated_at INTEGER NOT NULL DEFAULT 0'),
    ('channels', 'balance_error', "balance_error TEXT NOT NULL DEFAULT ''"),
    # Iteration 28: multi-key channel pools (upstream ChannelInfo.IsMultiKey /
    # MultiKeyStatusList / MultiKeyMode). Existing keys already use one key per
    # line, so a legacy row with newlines becomes a random-mode pool without
    # rewriting its key; old single-key rows keep their behaviour.
    ('channels', 'multi_key_mode', "multi_key_mode TEXT NOT NULL DEFAULT 'random'"),
    ('channels', 'multi_key_status', "multi_key_status TEXT NOT NULL DEFAULT '{}'"),
    ('channels', 'multi_key_polling_index', 'multi_key_polling_index INTEGER NOT NULL DEFAULT 0'),
    # Iteration 34: token supplement (upstream tokens.accessed_time /
    # model_limits_enabled / cross_group_retry + key_full for key recovery).
    # Legacy rows keep 0/'' => "never used", limits disabled by default and no
    # recoverable key, which the two key routes report explicitly.
    # GAP-034 remediation: key_full now holds AES-GCM ciphertext (prefixed
    # `enc:v1:`) instead of a plaintext sk- key; key_search_prefix keeps the
    # masked prefix for LIKE searches; deleted_at matches upstream GORM soft
    # delete (NULL = live). All three are idempotent and non-destructive.
    ('tokens', 'accessed_time', 'accessed_time INTEGER NOT NULL DEFAULT 0'),
    ('tokens', 'cross_group_retry', 'cross_group_retry INTEGER NOT NULL DEFAULT 0'),
    ('tokens', 'model_limits_enabled', 'model_limits_enabled INTEGER NOT NULL DEFAULT 0'),
    ('tokens', 'key_full', "key_full TEXT NOT NULL DEFAULT ''"),
    ('tokens', 'key_search_prefix', "key_search_prefix TEXT NOT NULL DEFAULT ''"),
    ('tokens', 'deleted_at', 'deleted_at INTEGER'),
    # GAP-025: upstream model/channel.go Channel fields. Each ALTER is guarded
    # by pragma_table_info above, so a legacy D1 database upgrades in place
    # without rewriting a single existing row. First batch: tag + settings.
    ('channels', 'tag', "tag TEXT NOT NULL DEFAULT ''"),
    ('channels', 'setting', "setting TEXT NOT NULL DEFAULT '{}'"),
    ('channels', 'settings', "settings TEXT NOT NULL DEFAULT '{}'"),
    ('channels', 'other', "other TEXT NOT NULL DEFAULT ''"),
    # Second batch: auto-ban and relay status-code mapping.
    ('channels', 'auto_ban', 'auto_ban INTEGER NOT NULL DEFAULT 1'),
    ('channels', 'status_code_mapping', "status_code_mapping TEXT NOT NULL DEFAULT ''"),
    # Remaining Channel fields. used_quota/test_time are server-managed, not
    # admin-writable; legacy rows start at 0 (never tested / no spend).
    ('channels', 'param_override', "param_override TEXT NOT NULL DEFAULT ''"),
    ('channels', 'header_override', "header_override TEXT NOT NULL DEFAULT ''"),
    ('channels', 'other_info', "other_info TEXT NOT NULL DEFAULT ''"),
    ('channels', 'channel_info', "channel_info TEXT NOT NULL DEFAULT '{}'"),
    ('channels', 'used_quota', 'used_quota INTEGER NOT NULL DEFAULT 0'),
    ('channels', 'openai_organization', "openai_organization TEXT NOT NULL DEFAULT ''"),
    ('channels', 'test_time', 'test_time INTEGER NOT NULL DEFAULT 0'),
    # GAP-002: task rows created by the first iteration-D deploy do not have
    # the consecutive-poll-failure counter.
    ('task', 'poll_failures', 'poll_failures INTEGER NOT NULL DEFAULT 0'),
]

# Iteration 22: tables introduced after the initial schema. CREATE TABLE IF
# NOT EXISTS is idempotent, so deploy-over-existing-DB is safe.
TABLES = [
    # GAP-021(new-api): server-side session inventory used by refresh/logout
    # and the session list/revoke endpoints. Fresh DBs get this from schema.sql.
    """CREATE TABLE IF NOT EXISTS sessions (
         sid           TEXT PRIMARY KEY,
         user_id       INTEGER NOT NULL,
         ip            TEXT NOT NULL DEFAULT '',
         ua            TEXT NOT NULL DEFAULT '',
         created_at    INTEGER NOT NULL,
         last_active   INTEGER NOT NULL,
         revoked       INTEGER NOT NULL DEFAULT 0,
         auth_version  INTEGER NOT NULL DEFAULT 1
       )""",
    """CREATE TABLE IF NOT EXISTS model_rate_limits (
         key             TEXT PRIMARY KEY,
         window_start    INTEGER NOT NULL,
         total_count     INTEGER NOT NULL DEFAULT 0,
         success_count   INTEGER NOT NULL DEFAULT 0
       )""",
    # Iteration 26: NDJSON log export lock (one export per user at a time).
    """CREATE TABLE IF NOT EXISTS log_export_locks (
         user_id       INTEGER PRIMARY KEY,
         token         TEXT NOT NULL,
         acquired_at   INTEGER NOT NULL,
         expires_at    INTEGER NOT NULL
       )""",
    # GAP-052: per-token Auto group override. Schema.sql creates the same
    # table on fresh databases; this upgrades existing D1 databases in place.
    """CREATE TABLE IF NOT EXISTS token_auto_groups (
         token_id INTEGER PRIMARY KEY,
         enabled INTEGER NOT NULL DEFAULT 1,
         groups TEXT NOT NULL DEFAULT '[]',
         rules TEXT NOT NULL DEFAULT '[]',
         cross_group_retry INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL DEFAULT 0
       )""",
    # GAP-001: async task + artifact tables (src/tasks/schema.sql). Fresh DBs
    # already get them from schema.sql; this upgrades databases created before
    # the task router was wired. poll_failures is added below for legacy rows.
    """CREATE TABLE IF NOT EXISTS task (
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
         poll_failures    INTEGER NOT NULL DEFAULT 0,
         timeout_at       INTEGER NOT NULL DEFAULT 0,
         created_at       INTEGER NOT NULL,
         updated_at       INTEGER NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS task_artifact (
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
       )""",
    # GAP-050: materialised channel x model x group capability index. Fresh
    # databases get it from schema.sql; existing ones get it here.
    """CREATE TABLE IF NOT EXISTS abilities (
         \"group\"     TEXT NOT NULL DEFAULT 'default',
         model        TEXT NOT NULL,
         channel_id   INTEGER NOT NULL,
         enabled      INTEGER NOT NULL DEFAULT 1,
         priority     INTEGER NOT NULL DEFAULT 0,
         weight       INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (\"group\", model, channel_id)
       )""",
    # GAP-053: cron registry state + execution ledger (fresh DBs get these
    # from schema.sql; deployed databases are upgraded here).
    """CREATE TABLE IF NOT EXISTS cron_task_state (
         name        TEXT PRIMARY KEY,
         enabled     INTEGER NOT NULL DEFAULT 1,
         last_run_at INTEGER NOT NULL DEFAULT 0,
         last_status TEXT NOT NULL DEFAULT '',
         updated_at  INTEGER NOT NULL DEFAULT 0
       )""",
    """CREATE TABLE IF NOT EXISTS cron_task_runs (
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
       )""",
    """CREATE TABLE IF NOT EXISTS cron_usage_daily (
         day               INTEGER NOT NULL,
         model_name        TEXT NOT NULL DEFAULT '',
         group_name        TEXT NOT NULL DEFAULT '',
         request_count     INTEGER NOT NULL DEFAULT 0,
         quota             INTEGER NOT NULL DEFAULT 0,
         prompt_tokens     INTEGER NOT NULL DEFAULT 0,
         completion_tokens INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (day, model_name, group_name)
       )""",
    # GAP-056: upstream-model quota_data pre-aggregation. Existing databases
    # are backfilled once by DATA_MIGRATIONS below; fresh ones get the rows
    # from schema.sql plus the write-time upserts.
    """CREATE TABLE IF NOT EXISTS quota_data (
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
       )""",
    # GAP-056 cron lane: cron-owned hourly replica + flow view. The existing
    # write-time quota_data above is untouched; all DDL is IF NOT EXISTS.
    """CREATE TABLE IF NOT EXISTS quota_data_hourly (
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
       )""",
    """CREATE TABLE IF NOT EXISTS quota_data_flow (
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
       )""",
    """CREATE TABLE IF NOT EXISTS quota_preagg_stage (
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
       )""",
    """CREATE TABLE IF NOT EXISTS quota_preagg_state (
         name       TEXT PRIMARY KEY,
         value      TEXT NOT NULL DEFAULT '',
         updated_at INTEGER NOT NULL DEFAULT 0
       )""",
    """CREATE TABLE IF NOT EXISTS data_ops_metrics (
         bucket_ts INTEGER NOT NULL,
         metric    TEXT NOT NULL,
         dimension TEXT NOT NULL DEFAULT '',
         samples   INTEGER NOT NULL DEFAULT 0,
         successes INTEGER NOT NULL DEFAULT 0,
         sum_ms    REAL NOT NULL DEFAULT 0,
         max_ms    REAL NOT NULL DEFAULT 0,
         histogram TEXT NOT NULL DEFAULT '[]',
         PRIMARY KEY (bucket_ts, metric, dimension)
       )""",
]

# Indexes added after the columns above. Every statement is idempotent, so
# re-running the migration (or deploying over an existing DB) is safe.
INDEXES = [
    'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked, created_at DESC)',
    # GAP-053: one running row per task, plus ledger lookups.
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_task_runs_running ON cron_task_runs(name) WHERE status = 'running'",
    'CREATE INDEX IF NOT EXISTS idx_cron_task_runs_name_time ON cron_task_runs(name, started_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_cron_task_runs_status ON cron_task_runs(status, started_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_cron_usage_daily_day ON cron_usage_daily(day)',
    'CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_logs_channel ON logs(channel_id)',
    'CREATE INDEX IF NOT EXISTS idx_logs_token ON logs(token_id)',
    'CREATE INDEX IF NOT EXISTS idx_logs_user_time ON logs(user_id, created_at)',
    # Iteration 25: dashboard aggregation scans one time window and groups by
    # model, so (created_at, model_name) keeps the range scan + grouping local.
    'CREATE INDEX IF NOT EXISTS idx_logs_created_model ON logs(created_at, model_name)',
    'CREATE INDEX IF NOT EXISTS idx_model_rate_limits_window ON model_rate_limits(window_start)',
    # Iteration 26: exact request-id lookup (support correlation) + lock TTL
    # cleanup. Both idempotent.
    'CREATE INDEX IF NOT EXISTS idx_logs_request_id ON logs(request_id)',
    # GAP-031: upstream Log.Ip is indexed for IP-scoped log searches.
    'CREATE INDEX IF NOT EXISTS idx_logs_ip ON logs(ip)',
    'CREATE INDEX IF NOT EXISTS idx_log_export_locks_expires ON log_export_locks(expires_at)',
    # GAP-030: the upstream User struct indexes every name/identity lookup
    # column. All statements are idempotent.
    'CREATE INDEX IF NOT EXISTS idx_users_display_name ON users(display_name)',
    'CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)',
    'CREATE INDEX IF NOT EXISTS idx_users_inviter ON users(inviter_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_deleted ON users(deleted_at)',
    # GAP-034: soft-deleted tokens are excluded from every lookup; index keeps
    # the `deleted_at IS NULL` scans cheap.
    'CREATE INDEX IF NOT EXISTS idx_tokens_deleted ON tokens(deleted_at)',
    'CREATE INDEX IF NOT EXISTS idx_users_discord ON users(discord_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_oidc ON users(oidc_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_wechat ON users(wechat_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_telegram ON users(telegram_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_linux_do ON users(linux_do_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_stripe ON users(stripe_customer)',
    # GAP-025: Channel.Tag is indexed upstream (tag-mode list / batch edit).
    'CREATE INDEX IF NOT EXISTS idx_channels_tag ON channels(tag)',
    # GAP-001: task ownership / due-poll / upstream-id lookups.
    'CREATE INDEX IF NOT EXISTS idx_task_user ON task(user_id, id)',
    'CREATE INDEX IF NOT EXISTS idx_task_poll ON task(status, next_poll_at)',
    'CREATE INDEX IF NOT EXISTS idx_task_upstream ON task(upstream_task_id)',
    'CREATE INDEX IF NOT EXISTS idx_task_artifact_task ON task_artifact(task_id, id)',
    # GAP-050: (group, model, enabled) prefix + priority/weight ordering; the
    # second index keeps per-channel updates (delete + reinsert) cheap.
    'CREATE INDEX IF NOT EXISTS idx_abilities_lookup ON abilities("group", model, enabled, priority DESC, weight DESC)',
    'CREATE INDEX IF NOT EXISTS idx_abilities_channel ON abilities(channel_id)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_day ON quota_data(day)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_hour ON quota_data(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_user ON quota_data(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_model ON quota_data(model_name)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_hour ON quota_data_hourly(hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_model ON quota_data_hourly(model_name, hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_user ON quota_data_hourly(user_id, hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_flow_hour ON quota_data_flow(hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_quota_data_flow_user ON quota_data_flow(user_id, hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_quota_preagg_stage_hour ON quota_preagg_stage(hour_bucket)',
    'CREATE INDEX IF NOT EXISTS idx_data_ops_metrics_window ON data_ops_metrics(bucket_ts, metric)',
]

# One-time data migrations guarded by a marker row in `options`. Upstream
# status 3 = used; legacy CF data used status 2 for "used". After adding the
# new columns, convert legacy used codes so search/filters show them correctly.
# Guarded by marker so a legitimately created status=2 (disabled) code added
# later is never touched.
DATA_MIGRATIONS = [
    (
        'migration:redemption_status_v3',
        "UPDATE redemptions SET status = 3 WHERE status = 2 AND redeemed_by IS NOT NULL;",
    ),
    (
        'migration:g056_quota_data_backfill',
        """INSERT INTO quota_data
             (day, created_at, user_id, username, channel_id, channel_name, model_name,
              token_id, token_name, group_name, node_name,
              count, quota, token_used, cache_read_tokens, cache_creation_tokens)
           SELECT created_at - (created_at % 86400), created_at - (created_at % 3600),
                  user_id,
                  COALESCE((SELECT username FROM users WHERE id = logs.user_id), ''),
                  channel_id, '', model_name, COALESCE(token_id, 0),
                  COALESCE(token_name, ''), COALESCE(group_name, 'default'), '',
                  SUM(CASE WHEN type = 2 THEN 1 ELSE 0 END),
                  SUM(CASE WHEN type = 6 THEN -ABS(quota) ELSE quota END),
                  SUM(CASE WHEN type = 2 THEN prompt_tokens + completion_tokens ELSE 0 END),
                  SUM(CASE WHEN type = 2 THEN cache_read_tokens ELSE 0 END),
                  SUM(CASE WHEN type = 2 THEN cache_creation_tokens ELSE 0 END)
             FROM logs WHERE type IN (2, 3, 6)
            GROUP BY (created_at - (created_at % 86400)), (created_at - (created_at % 3600)),
                     user_id, channel_id, model_name, token_id, group_name;""",
    ),
]

# GAP-050: expand the existing channel configuration into abilities. The SQL
# text above cannot split the comma-separated `models` column, so this import
# is done in Python with an options marker. It is idempotent and rewrites only
# the abilities rows owned by each existing channel.
ABILITY_IMPORT_MARKER = 'migration:g050_abilities_import'


def import_abilities(scope):
    rows = d1(scope, '--command',
              'SELECT id, models, group_name, status, priority, weight FROM channels')
    channels = []
    for block in rows:
        for row in block.get('results', []):
            if 'id' in row:
                channels.append(row)
    statements = ["DELETE FROM abilities"]
    for ch in channels:
        cid = int(ch['id'])
        enabled = 1 if int(ch.get('status') or 0) == 1 else 0
        priority = int(ch.get('priority') or 0)
        weight = int(ch.get('weight') or 0)
        group = str(ch.get('group_name') or 'default') or 'default'
        models = [m.strip() for m in str(ch.get('models') or '').split(',') if m.strip()]
        if not models:
            models = ['*']  # wildcard channel (empty models list)
        for model in dict.fromkeys(models):
            statements.append(
                "INSERT OR REPLACE INTO abilities (\"group\", model, channel_id, enabled, priority, weight) "
                "VALUES ('{}', '{}', {}, {}, {}, {})".format(
                    group.replace("'", "''"), model.replace("'", "''"),
                    cid, enabled, priority, weight))
    # Chunked so a large channel table cannot exceed the D1 statement limit.
    for i in range(0, len(statements), 50):
        chunk = statements[i:i + 50]
        d1(scope, '--command', '; '.join(chunk))
    return len(channels)


def d1(scope, *args):
    """Run a wrangler d1 execute command; return parsed JSON results list."""
    cmd = [WRANGLER, 'd1', 'execute', 'newapi-db', '--json',
           '--' + scope, *args, '-y']
    env = os.environ.copy()
    proc = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise SystemExit(f'wrangler d1 failed: {proc.stderr or proc.stdout}')
    out = proc.stdout.strip()
    # wrangler prints the JSON array (sometimes with a leading log line)
    start = out.find('[')
    if start < 0:
        return []
    try:
        return json.loads(out[start:])
    except json.JSONDecodeError:
        return []


def columns(scope, table):
    res = d1(scope, '--command', f"SELECT name FROM pragma_table_info('{table}')")
    names = set()
    for block in res:
        for row in block.get('results', []):
            if 'name' in row:
                names.add(str(row['name']))
    return names


def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument('--local', action='store_true')
    g.add_argument('--remote', action='store_true')
    args = ap.parse_args()
    scope = 'local' if args.local else 'remote'
    print(f'==> migrate D1 [{scope}]')
    for sql in TABLES:
        print(f'   table: {sql.split("EXISTS", 1)[-1].split("(", 1)[0].strip()}')
        d1(scope, '--command', sql)
    for table, col, ddl in MIGRATIONS:
        cols = columns(scope, table)
        if col in cols:
            print(f'   {table}.{col} exists, skip')
            continue
        print(f'   adding {table}.{col} ...')
        d1(scope, '--command', f'ALTER TABLE {table} ADD COLUMN {ddl}')
        after = columns(scope, table)
        if col not in after:
            raise SystemExit(f'FAILED to add {table}.{col}')
        print(f'   {table}.{col} added OK')

    # Indexes (idempotent) — see INDEXES above.
    for sql in INDEXES:
        print(f'   index: {sql.split(" ", 5)[-1]}')
        d1(scope, '--command', sql)

    # One-time data migrations, each guarded by an options marker.
    for marker, sql in DATA_MIGRATIONS:
        applied = d1(scope, '--command',
                     f"SELECT value FROM options WHERE key = '{marker}'")
        already = any(row.get('value') is not None
                      for block in applied for row in block.get('results', []))
        if already:
            print(f'   {marker} already applied, skip')
            continue
        print(f'   applying {marker} ...')
        d1(scope, '--command', sql)
        d1(scope, '--command',
           f"INSERT OR REPLACE INTO options (key, value) VALUES ('{marker}', '1')")
        print(f'   {marker} done')

    applied = d1(scope, '--command',
                 f"SELECT value FROM options WHERE key = '{ABILITY_IMPORT_MARKER}'")
    already = any(row.get('value') is not None
                  for block in applied for row in block.get('results', []))
    if already:
        print(f'   {ABILITY_IMPORT_MARKER} already applied, skip')
    else:
        print('   importing channels -> abilities ...')
        count = import_abilities(scope)
        d1(scope, '--command',
           f"INSERT OR REPLACE INTO options (key, value) VALUES ('{ABILITY_IMPORT_MARKER}', '1')")
        print(f'   abilities imported from {count} channels')
    print('==> migrations done')


if __name__ == '__main__':
    main()
