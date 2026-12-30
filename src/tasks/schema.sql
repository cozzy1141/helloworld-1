-- newapi · iteration D: asynchronous tasks (video generation, task plugins)
--
-- Mirrors upstream new-api model/task.go (`tasks`) plus the artifact rows the
-- /v1/tasks/{id}/artifacts endpoints serve. Table names follow the iteration
-- brief: `task` and `task_artifact`.
--
-- Apply with:
--   wrangler d1 execute newapi-db --local  --file=src/tasks/schema.sql
--   wrangler d1 execute newapi-db --remote --file=src/tasks/schema.sql
-- Every statement is idempotent (IF NOT EXISTS). src/tasks/store.js carries the
-- same statements (TASK_SCHEMA_STATEMENTS) and applies them lazily on first
-- use, so a database that has not been migrated yet still works.
--
-- status: NOT_START | SUBMITTED | QUEUED | IN_PROGRESS | SUCCESS | FAILURE
--         (upstream model.TaskStatus*)
-- billing_state: none | reserved | charged | released | refunded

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

-- GAP-002: consecutive upstream poll failures (upstream
-- PrivateData.PollFailures / TASK_POLL_MAX_FAILURES). Reset by every readable
-- poll answer, reaching the limit fails the task and refunds it. Added after
-- the table already shipped in iteration D, so it is an idempotent ALTER that
-- the store applies lazily. The CREATE TABLE above does not carry it (an
-- existing table would not get the column from IF NOT EXISTS).
ALTER TABLE task ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0;
