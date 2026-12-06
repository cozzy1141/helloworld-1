# Dash nodata fields fix 20261206 — SKELETON CHECKPOINT

- Branch: fix/dash-nodata-fields-20261206
- Base (ls-remote Gate0): main 067535629177905b5d0bd825dbadff720d260dc2
- Status: skeleton pushed before implementation; this file will be completed with per-item evidence, bilateral test reconciliation, backend/hostname and final branch head.

## Fixes (pending)
1. Field-name alignment + contract test
2. Completion-rate percent x100
3. metricFor merge events + params MedianRUL
4. Lease table live-first sorting
5. Empty-pool copy "近24h无会话"
6. Effective-minutes口径复核

## Verification (pending)
- go test ./... bilateral (main vs branch), FAIL-set symmetric difference
