-- Delivery Kernel: C1 evidence dedup + C7 bounded-round items.
CREATE TABLE IF NOT EXISTS kernel_evidence (
  hash          TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  payload       TEXT NOT NULL,
  registered_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kernel_items (
  id          TEXT PRIMARY KEY,
  state       TEXT NOT NULL CHECK (state IN ('deliverable','blocked','unverified')),
  round       INTEGER NOT NULL CHECK (round BETWEEN 0 AND 3),
  last_handle TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL,
  owner       TEXT NOT NULL DEFAULT '',   -- v2 B4-5: blocked must be nameable
  deadline    TEXT NOT NULL DEFAULT '',
  reasons     TEXT NOT NULL DEFAULT '[]', -- JSON array, keeper点名源
  blocked_by  TEXT NOT NULL DEFAULT '',   -- v2 B4-4 dependency wait
  generation  INTEGER NOT NULL DEFAULT 0  -- v2 B4-2 successor generation
);
