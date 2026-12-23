# dash DB cutover successor r3

- lane: r3 (successor of 8276 / r2-1303)
- branch: `fix/dash-db-cutover-r3-20261223`
- marker: `DASH-DB-CUTOVER-R3-20261223-DONE`
- final head: self-checked with `git ls-remote origin refs/heads/fix/dash-db-cutover-r3-20261223` after the report push (see settlement message)
- clone form: session-isolated `/tmp/bridge-r3`, partial clone `--filter=blob:none`
  - `origin` fetch: `https://github.com/stickland1101/bridge.git` (task-mandated direct spelling)
  - `origin` pushurl: `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` (broker, keeps ref_allow)
  - this executor's global git config has `url.<broker>.insteadOf=https://github.com/`; fetch therefore resolves through the broker as an environment workaround. The repo origin is NOT hardcoded to the broker.

## Gate0

- `workspace_info` reports control host `hcss-ecs-47d5`, executor path map `/home/collin -> /work`, `/work` present.
- This session's container hostname is an executor-side container id, not the control host; no BLOCKED condition because `/work` is present and `hcss-ecs-47d5` is the reported control host.
- `git ls-remote origin refs/heads/beta` => rc=0, `b77c10c901bb472b61c5e870a2e4dfaee8ce73c5` (no 403).

## 0. Predecessor check / reuse

- 8276 `fix/dash-db-cutover-r2-1303-20261223` head `8f2364c3`: only one commit, `reports/dash-db-cutover-r2-1303-20261223.md` checkpoint draft; no code to reuse.
- 8271 `fix/dash-applied-fix-r2-1233-20261223` head `0eee34b6`: applied-evidence fail-closed fixes, deploy switch wiring, evidence classifier and registry entry.
- Reused 8271 by merging it into this branch (merge commit `6c24d2e8`). Only conflict was `docs/lifecycle-registry.md`; resolved to the 8271 superset (adds `scripts/lib/dash_db_read_evidence.py` and `scripts/verify-dash-canary-evidence.sh` evidence refs). No predecessor work was redone.

## 1. Defect and fix: online is a health fact, not a config fact

- `internal/dash/db_read_shadow.go` built DB backends with `backendFromComponent`, where `OK = r.State == "active"` and `Fresh` is hardcoded true.
- `internal/dashcollect/collect.go` reads only `backends.json` and writes every configured backend as `State: "active"`. The DB therefore reported `components_online == components_total` (colab 10/10, kaggle 7/7) while legacy online came from probe/provider health (colab 5, kaggle 0).
- Fix: before counting, apply the same `overlayColabProviderStatus` used by the legacy card path, then use `aggregateOverviewWith` for dedupe / `overviewPoolOf` attribution. Both sides now share one online truth and one pool breakdown.
- Freshness single truth: `DBReadShadowFreshnessMaxAgeS` is derived from `providerStatusStaleAfter` instead of a second independent `300` literal.
- `internal/dash/dash.go` passes `c.snap.Providers` into the shadow report.

## 2. Registration surface

| Surface | Result |
|---|---|
| lifecycle registry | no new row/type; `dash-db-read-shadow` already registered (merged 8271 entry) |
| env | none added |
| deploy switches | none added (8271 wiring reused) |
| schema | none |
| shadow type | none added |

Modified Go files: `internal/dash/db_read_shadow.go`, `internal/dash/dash.go`, `internal/dash/db_read_shadow_test.go`, `internal/dash/db_read_applied_r2_test.go`.
New test: `TestDBReadShadowProviderStatusIsOnlineTruth` proves an active DB row with provider `state=offline` is not counted online.

## 3. Smoke / acceptance (exact command + rc)

```
$ go test ./internal/dash -run 'TestDBReadShadow' -count=1
ok ... rc=0

$ go test ./internal/dashcollect ./internal/bridgedb -count=1
ok ... rc=0

$ go test ./internal/dash -count=1
--- FAIL: TestDashRefreshDoesNotRescanTasklog
FAIL rc=1   # pre-existing on base 8f2364c3, same failure in a detached worktree

$ bash scripts/verify-dash-shadow-diff-convergence.sh
snapshot_status=match pools={"colab":"match","kaggle":"match","local":"match"}
DIFF_VERIFY_RC=0 rc=0

$ DASH_DB_READ_NOW_DATE=2026-12-28 bash scripts/verify-dash-shadow-diff-convergence.sh
shadow_integrity=OK applied=True read_only=True status=match pools=3
snapshot_status=match pools={"colab":"match","kaggle":"match","local":"match"}
DIFF_VERIFY_RC=0 rc=0   # DB read enabled: applied=true backtest, per-pool breakdown matches legacy

$ bash scripts/verify-dash-cutover-applied.sh
marker_integrity=OK applied=True reason=enabled
PASS applied=true and marker present
PASS rollback applied=false reason=rollback_disabled
APPLIED_VERIFY_RC=0 rc=0
```

## 4. New issues / residual risk

- `TestDashRefreshDoesNotRescanTasklog` fails identically on the untouched base (`origin/dash-r2-8276`); unrelated to this change.
- The DB online fix overlays colab/kaggle provider-status health. The `local` pool has no provider-status file; if local online ever diverges in production, `dashcollect` must ingest a local health source (or the read side must expose one) rather than reverting to `state=active`.
- Provider-status staleness is still governed by the legacy overlay behavior; the freshness constant is now shared but the overlay does not discard old provider files. This keeps DB and legacy equal by construction, which is the cutover requirement.
