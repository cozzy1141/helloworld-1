# Resume stdin-offset fix (2939) → main — merge & deploy report (2026-12-05)

Lane: bridge repo **unique main-writer (serial)**. Session resumed after gateway/turn interruption.
Remote: `https://github.com/stickland1101/bridge.git`
Branch merged: `fix/resume-stdin-offset-20261204` (pre-merge head `0b95d52`; rebased checkpoint `bc802cc`).

## 0. Gate0 (hard gate) — PASS
- credentials present at `~/.config/git/credentials` (value never printed), helper=store.
- `git ls-remote` rc=**0**; read back: `main=4da252d`, `fix/resume-stdin-offset-20261204=bc802cc`
  → branch head == my rebase checkpoint (no foreign writes / no dual-writer), main == expected `4da252d`.

## 1. Baseline (origin/main @ 4da252d)
- `go test ./... -count=1` → rc=0, **47 packages ok, 0 FAIL**.
- Failing set: **∅**.

## 2. Rebase onto origin/main
- merge-base was `9098aa2`; rebased 8 fix commits onto `4da252d`.
- **Zero conflicts** — file sets disjoint: fix touches `cmd/acp-remote`, `internal/proto`, `internal/server`, `internal/sessionclient`; main advanced only `internal/dash`, `internal/sched`, `cmd/bridge`, reports.
- Rebased branch checkpoint pushed → `bc802cc` (read back verified).

## 3. Branch full test vs baseline
- Branch `bc802cc`: `go test ./... -count=1` → rc=0, **47 packages ok, 0 FAIL**.
- **Failing-set symmetric difference vs baseline = 0** (both empty; ok-package sets identical, 47==47).
- Targeted resume/stdin-offset & migration-budget tests: **70 PASS / 0 FAIL**, incl.:
  - `TestMigrationGetsFreshBudgetAfterSecondLeaseDies` (budget reset per interrupted round)
  - `TestPumpRetryBudgetResetsAfterResume`
  - `TestPumpTakeoverStdinAckAndOffsetGap` (stdin offset gap → reload load_session + ACK offset)
  - `TestMigrationRetriesSessionLoadTimeout`, `TestMigrationLoadRetryKeepsLegalParams`,
    `TestMigrationLoadPhaseStaysWithinBudget`, `TestMigrationLoadBudgetFitsDeadline`

## 4. Merge to main
- PENDING

## 5. Deploy (GHCR image + acp-remote ×9 caches)
- PENDING

## 6. Fault-injection / smoke acceptance
- PENDING

## 7. Cache sha reconciliation & cleanup
- PENDING
