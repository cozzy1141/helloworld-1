-- one-agent · pi-log v1 · D1 表结构
-- 幂等：可重复执行。所有查询均走参数化 SQL，索引覆盖时间/链路/级别/类型/路由。

CREATE TABLE IF NOT EXISTS logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms           INTEGER NOT NULL,
  ts              TEXT    NOT NULL,
  trace_id        TEXT    NOT NULL,
  span_id         TEXT,
  parent_span_id  TEXT,
  level           TEXT    NOT NULL,
  kind            TEXT    NOT NULL,
  service         TEXT,
  env             TEXT,
  route           TEXT,
  method          TEXT,
  status          INTEGER,
  dur_ms          INTEGER,
  msg             TEXT,
  attrs           TEXT,
  err             TEXT,
  colo            TEXT,
  ray             TEXT,
  client_hash     TEXT,
  ingest_src      TEXT,
  ua              TEXT,
  v               INTEGER DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_logs_ts     ON logs(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_logs_trace  ON logs(trace_id);
CREATE INDEX IF NOT EXISTS idx_logs_level  ON logs(level, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_logs_kind   ON logs(kind, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_logs_route  ON logs(route, ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_logs_src    ON logs(ingest_src, ts_ms DESC);
