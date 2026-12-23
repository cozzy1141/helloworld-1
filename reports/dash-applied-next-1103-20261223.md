# dash applied/diff/timer evidence closure (1103)

- Branch: `fix/dash-applied-next-1103-20261223`
- Base: `origin/fix/dash-applied-check-0848-20261223` @ `f2699408`
- Marker: `DASH-APPLIED-NEXT-1103-DONE`
- Repo: `bridge`

## Gate0 / environment

- Control host identity from `workspace_info`: `control_host=hcss-ecs-47d5`; `/work` present; `df -h` free 107G (>20G).
- This session ran in the control-plane executor (`hostname=b4fd8789666a`, container), not on a random host.
- The previous turn was cut by a gateway/session migration. `/work/bridge` was restored from the control-plane snapshot; this lane's work was redone in a fresh isolated clone `/tmp/lane-1103-d3bXAV/bridge` using the injected `insteadOf` broker rewrite and credential helper. No direct anonymous GitHub clone.

## What changed

The applied/diff/timer decision path already existed and its three acceptance scripts passed on the predecessor branch. The missing piece was a single read-only evidence classifier that can answer, from the control host's state dir, whether the disk evidence actually supports `applied=true`, diff convergence and a running scheduler effect. This lane adds that classifier instead of duplicating the existing dash-level checks:

- `scripts/dash-db-read-cutover-status.sh`: still prints the switch state; when the state dir exists it now also classifies the persisted marker, the last shadow-ledger row, the collect log age and installed unit files. Evidence is advisory unless `--require-evidence`; `UNKNOWN` is never a pass, and the old `--require-enabled`/`--no-evidence` contract is preserved.
- `scripts/lib/dash_db_read_evidence.py`: read-only classifier. PASS requires marker `applied=true`, a fresh `match` ledger row for colab/kaggle/local, and a fresh collect log. Contradictions are FAIL; missing/stale evidence is UNKNOWN. It never starts dash and never opens `bridge.db`.
- `scripts/verify-dash-canary-evidence.sh`: fail-first acceptance for the classifier: positive PASS, false marker -> UNKNOWN, diff ledger -> FAIL, stale ledger -> UNKNOWN, empty state -> UNKNOWN.

## Smoke test (real invocation, exact commands)

Build:

```
$ GOMAXPROCS=4 TMPDIR=/tmp/lane-1103-d3bXAV/tmp go build -o /tmp/lane-1103-d3bXAV/bin/bridge ./cmd/bridge
BUILD_RC=0
```

New evidence acceptance:

```
$ TMPDIR=/tmp/lane-1103-d3bXAV/tmp bash scripts/verify-dash-canary-evidence.sh
EVIDENCE_RC=0
== positive: applied=true + fresh match ledger + fresh collect log ==
evidence marker=present
evidence applied=true
evidence ledger_status=match
evidence timer=running_effect_observed
EVIDENCE_STATUS=PASS
case=positive rc=0 want_rc=0
== applied=false marker is UNKNOWN, not PASS ==
evidence applied=false
EVIDENCE_STATUS=UNKNOWN
case=applied_false rc=2 want_rc=2
== diff ledger is FAIL ==
evidence ledger_status=diff
EVIDENCE_STATUS=FAIL
case=ledger_diff rc=1 want_rc=1
== stale match ledger is UNKNOWN ==
evidence ledger_status=match
EVIDENCE_STATUS=UNKNOWN
case=ledger_stale rc=2 want_rc=2
== empty state dir is UNKNOWN ==
evidence marker=absent
evidence timer=UNKNOWN
EVIDENCE_STATUS=UNKNOWN
case=empty rc=2 want_rc=2
RESULT=PASS dash_canary_evidence
```

Existing dash-level verifiers (same binary, cold-start fixtures):

```
$ BRIDGE_BIN=/tmp/lane-1103-d3bXAV/bin/bridge bash scripts/verify-dash-cutover-applied.sh
APPLIED_RC=0
shadow_integrity=OK applied=True read_only=True status=match pools=3
marker_integrity=OK applied=True reason=enabled
PASS applied=true and marker present
PASS rollback applied=false reason=rollback_disabled

$ BRIDGE_BIN=/tmp/lane-1103-d3bXAV/bin/bridge bash scripts/verify-dash-shadow-diff-convergence.sh
DIFF_RC=0
snapshot_status=match pools={"colab": "match", "kaggle": "match", "local": "match"}
ledger_integrity=OK rows=1
PASS shadow converged to match

$ BRIDGE_BIN=/tmp/lane-1103-d3bXAV/bin/bridge bash scripts/verify-collect-dash-timer-solidify.sh
TIMER_RC=0
SUMMARY pass=7 fail=0 unknown=6
production_scheduler_state=UNKNOWN (lease cannot read the host timer/cron)
TIMER_VERIFY_RC=0
```

The timer verifier's `UNKNOWN` rows are relay observation and `dash.api` (no URL in the lease); they are not counted as PASS.

## Production read-only evidence (via workspace MCP)

Paths are the control host's `/home/collin/.local/state/bridge` (mapped through the workspace server):

| Item | Observed | Classification |
|---|---|---|
| `dash-db-read-applied.json` | absent | applied is not persisted true; a compliant dash only sets true after a successful marker write |
| `dash-db-read-shadow.jsonl` | absent | diff convergence UNKNOWN (no ledger) |
| `collect-dash.cron.log` | 518866 bytes, mtime 2026-12-23 03:39, fresh | timer/cron *effect* is running |
| scheduler mechanism | `~/.config/systemd/user` absent; `/etc/cron.d` not readable in the workspace sandbox | UNKNOWN (systemd vs cron not proven) |
| `dash-history.jsonl` / `dash.log` | mtime 2026-12-16 / 2026-11-21 | dash itself may not be running; cannot be settled from files alone |
| `dash.env` | absent | DB-read switches stay at deploy defaults (OFF) |

Also, the review-date gate is `2026-12-28` and today is `2026-12-23`, so `applied=true` is intentionally not legitimate in production yet; the fixture proof uses `DASH_DB_READ_NOW_DATE=2026-12-28` only for the lease.

## Registration surface

- Env/registry: no new variable. Existing reads: `BRIDGE_DASH_DB_READ_ENABLE`, `BRIDGE_DASH_DB_READ_DISABLED`, `DASH_DB_READ_NOW_DATE`, `BRIDGE_STATE_DIR` (optional evidence dir), `HOME` for default paths.
- Dual-write surface: none added. The classifier is read-only and does not touch `bridge.db` or the legacy JSON sources.
- Conflict surface: none. `BRIDGE_DASH_DB_READ_DISABLED` still wins in the switch state; evidence only reports.
- Schema: no migration, no table/column change.
- Deploy forms: unchanged in this lane; they were already wired by predecessor `64bdd074`.
- Files: `scripts/dash-db-read-cutover-status.sh` (extended), `scripts/lib/dash_db_read_evidence.py` (new), `scripts/verify-dash-canary-evidence.sh` (new), this report.

## Full-flow section

- Resources: `python3`, a shell, the built `bridge` binary for the dash-level verifiers; `systemctl` is optional and only queried for the timer's active state. Missing `systemctl`/units/logs classify as UNKNOWN, never PASS. Missing `python3` fails the scripts loudly.
- Whole-tree gate: `go test ./internal/dash ./cmd/bridge` -> `GOTEST_RC=0` (`ok internal/dash 34.6s`, `ok cmd/bridge 89.9s`); `deploy/test_collect_dash_cron_install.py` passed inside the timer verifier. Only shell/Python scripts changed, so no new Go compilation surface was introduced.
- Not done in this lane: no production write, no dash restart, no switch flip. Production activation remains a deploy action after the 2026-12-28 review.

## New issues

1. Production has no applied marker and no shadow ledger, so applied/diff cannot be proven there; the fresh collect log only proves the scheduler effect. Owner action: run `scripts/dash-db-read-cutover-status.sh --require-evidence` on the control host after 2026-12-28.
2. `collect-dash.cron.log` shows `events=4096` on every recent round (the `sessionlog.ReadTailChecked(path, 4096)` tail cap), so older session events are never imported. This is a finite cap worth an owner decision, not silently treated as complete.
3. The same log still shows occasional `supply:bridgedb: begin tx: database is locked (5) (SQLITE_BUSY)` skips, and earlier segments contain `JSON payload exceeds 16384 bytes` / `database is locked` errors. Current tail is not error-free, so the writer contention is not fully gone.
4. `dash-history.jsonl` has not been written since 2026-12-16; if dash is supposed to be running, that is a separate availability issue (not proven down from files alone).

## Settlement

- Marker: `DASH-APPLIED-NEXT-1103-DONE`
- Branch head self-check: `git ls-remote origin refs/heads/fix/dash-applied-next-1103-20261223` (see final message for the exact sha)
- No push to `main`/`beta`; no branch deleted.
- `UNKNOWN` items above are explicitly not counted as PASS.
