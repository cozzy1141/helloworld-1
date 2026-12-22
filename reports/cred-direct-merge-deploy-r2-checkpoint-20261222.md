# cred direct merge/deploy R2 — checkpoint (2026-12-22 15:51Z)

- Lane: `fix/cred-direct-merge-deploy-r2-20261222`; isolated clone `/work/bridge-cred-merge-r2`; session tmp `/tmp/cred-direct-merge-r2-20261222`.
- Gate0: PASS (`/work/bridge` git repo, remote rewritten to `code.stickland.top` broker via insteadOf, free disk ~106G at start).
- Settled + smoke-complete candidates merged locally (not yet on beta):
  - `fix/cred-traffic-verify-20261222` @ `50e064f` (8002) -> local merge `69a0fc6`.
  - `fix/cred-traffic-bytes-s0-20261222` @ `76c4860` (8001) -> local merge `92951e0`.
  - `fix/cred-direct-s0-verify-20261222` @ `7588abd` (cred-direct S0 verify docs) -> local merge `d5fe0f5`.
- Full-tree `go build ./...` on merged tree: rc=0 (476s, 2 vCPU shared host).
- `fix/cred-direct-s1-mint-r2-20261222` (7997 redo) was pushed at `31297bd` during this checkpoint; audit/merge/smoke pending.
- `origin/beta` advanced to `6fb0e266` by a concurrent merge lane; must re-integrate latest beta before the single beta push.
- Status: checkpoint only; final report, smoke matrix, PR/deploy/registry checklist, beta push and `CRED-DIRECT-MERGE-DEPLOY-R2-DONE` pending.
