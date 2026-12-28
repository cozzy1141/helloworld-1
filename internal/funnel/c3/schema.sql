-- C3 true-row verifier verdicts. One row per evidence hash:
-- same evidence, same verdict, issued once (carryover never recounts).
CREATE TABLE IF NOT EXISTS c3_verdicts (
  evidence_hash TEXT PRIMARY KEY,
  head_sha      TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('deliverable','blocked','unverified')),
  reasons       TEXT NOT NULL,
  issued_at     TEXT NOT NULL
);
