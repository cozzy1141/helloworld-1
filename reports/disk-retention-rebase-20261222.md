# Disk retention rebase onto current beta (2026-12-22)

- Lane/branch: `fix/disk-retention-rebase-20261222` (`fix/disk-retention-apply-gate-20261222` rebased onto current `beta`)
- Marker: `DISK-RETENTION-APPLY-GATE-DONE`
- Repo: `bridge`; base `origin/beta @ 75575532305fb7573db9ad8bc67519dc871732fa`
- Lineage: `75575532` (origin/beta) → `04c35da0` (`test(retention): red fixtures for shadow expiry contradiction and apply unreachable`) → `614f6f4e8be20f8bb6af9601f0e80cf90990b62b` (`feat(retention): enable gated apply wiring, single writer, 2026-12-28 exit`, 24 files +501/−245), implementation head pushed to `origin/fix/disk-retention-rebase-20261222`; report commit follows on the same branch.
- Scope: rebase/conflict resolution only; preserve both the retention apply-gate/single-writer work and beta's collect-install-fail-loud + single-truth shadow exit date. Pushed only this branch; **NOT merged into `beta`**, no `main`, no deploy, no production data paths touched, no production `--apply` run.

## 0. Gate0 / isolation

- `hostname` = `9ab6c235d2ed`, not control-plane `hcss-ecs-47d5`; `/work` exists and `/work/bridge` is a git repo.
- `df -h /work`: overlay `108G` size, `107G` available (`2%`), sufficient.
- Remote rewrite verified in global/repo config: `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` covers `https://github.com/` and `git@github.com:`; `origin` is the broker URL. Credentials were supplied by the capability broker/cred helper only; no values copied into logs, report, or commits.
- Isolated worktree: `/work/bridge-disk-retention-rebase-20261222-d0fed73b` on branch `fix/disk-retention-rebase-20261222`; temp dir `/tmp/disk-retention-rebase-d0fed73b`. Shared checkout `/work/bridge` was left untouched (still on `main` `2909948`).
- Fetch quirk: shared checkout has main-only `remote.origin.fetch`; used explicit refspecs for `beta` and source branch, no `--no-filter`/`--unshallow`/`--find-object`, no bulk blob comparison.

## 1. Red-first conflict reproduction and resolution

### 1.1 Fixture before/after conflict

Original source branch before merging beta (baseline fixture green):

```text
$ python3 deploy/test_disk_retention_apply_gate.py
Ran 5 tests in 0.444s
OK
RC=0
```

After `git merge --no-commit --no-ff origin/beta` (conflict state, before resolution), exact fixture result:

```text
$ python3 deploy/test_disk_retention_apply_gate.py
test_cli_and_installer_remain_safe_dry_run_defaults ... FAIL
test_shadow_exit_date_matches_registry_hard_expiry_and_24h_exit ... ERROR
Ran 5 tests in 0.351s
FAILED (failures=1, errors=1)
RC=1
```

The failure was the merged `deploy/disk-retention.py` syntax (`<<<<<<< HEAD` at line 1341) and the empty/incorrect `shadow.exit_date` path; merge was aborted after capturing the repro, then resolved by rebase (`git rebase origin/beta`).

### 1.2 Conflict-surface items (4 files) and exact resolutions

| File | Conflict | Resolution |
|---|---|---|
| `deploy/disk-retention-policy.json` | beta short `cutover_condition` vs source long condition | Kept beta's `shadow.exit_date="2026-12-28"` and `apply_gate` (`enabled=true`, `ack=keeper-reviewed-dryrun`); took source's expanded `cutover_condition` containing `≤24h` first-apply verification/rollback and `hard exit 2026-12-28` no-open-ended-shadow wording. |
| `deploy/disk-retention.py` | beta `shadow.get("exit_date", "2026-12-28")` vs source `shadow.get("exit_date", "")` | Kept beta's `2026-12-28` default (removes empty-string contradiction bug surface); retained source apply-gate/single-writer logic. |
| `docs/disk-retention.md` | beta single-line shadow row vs source `2026-12-28` no-extension / `≤24h` row | Took source's `2026-12-28` row and `≤24h` cutover/rollback wording; verified no `2026-12-29` stale value. |
| `docs/lifecycle-registry.md` | beta `production apply NOT enabled` row vs source `production apply enabled` row | Took source's `production apply enabled` row; normalized expiry wording to `matches this hard expiry, no extension`. Registry retains `Expires=2026-12-28` and `≤24h` rollback/verification conditions. |

Auto-merged beta work preserved without changing it: `deploy/collect-dash-cron/install.sh` fail-loud install behavior and `deploy/test_collect_dash_cron_install.py` (including crontab dual-write detection), plus beta's `2026-12-28` single-truth updates in policy/python/docs/registry. Post-resolution checks: `JSON_OK`, `PY_OK`, no conflict markers, `git diff --check` rc=0; stale-pattern scan over `deploy docs scripts Makefile` found `2026-12-29`/`production apply NOT enabled` only inside `deploy/test_disk_retention_apply_gate.py` negative assertions (no runtime/doc occurrences).

## 2. Rebase result and verification

### 2.1 Apply-gate contract fixture (post-rebase)

```text
$ python3 deploy/test_disk_retention_apply_gate.py
test_cli_and_installer_remain_safe_dry_run_defaults ... ok
test_legacy_scheduled_apply_writers_are_retired ... ok
test_production_apply_wiring_is_check_in_and_deploy_reachable ... ok
test_shadow_exit_date_matches_registry_hard_expiry_and_24h_exit ... ok
test_watermark_governor_does_not_double_write_archive_or_tmp ... ok
Ran 5 tests in 0.428s
OK
APPLYGATE_RC=0
```

### 2.2 Whole-tree Go gate + related package tests

Go version: `go1.27.5`.

```text
$ go build ./...
GO_BUILD_RC=0
$ go vet ./...
GO_VET_RC=0
$ go test ./internal/diskalert ./internal/bridgedb ./cmd/bridge ./internal/sched
ok   github.com/stickland1101/bridge/internal/diskalert   0.082s
ok   github.com/stickland1101/bridge/internal/bridgedb    25.529s
ok   github.com/stickland1101/bridge/cmd/bridge           98.905s
ok   github.com/stickland1101/bridge/internal/sched       6.203s
GO_TEST_REL_RC=0
```

### 2.3 Python retention/suite modules (all rc=0)

| Module command | Verbatim summary |
|---|---|
| `python3 deploy/test_disk_retention_apply_gate.py` | `Ran 5 tests in 0.428s` / `OK` / rc=0 |
| `python3 deploy/test_disk_retention.py` | `Ran 19 tests in 383.344s` / `OK` / rc=0 |
| `python3 deploy/test_disk_retention_cron_install.py` | `Ran 12 tests in 10.835s` / `OK` / rc=0 |
| `python3 deploy/test_disk_retention_wiring.py` | `Ran 4 tests in 4.259s` / `OK` / rc=0 |
| `python3 deploy/test_disk_watermark_governor.py` | `Ran 10 tests in 0.487s` / `OK` / rc=0 |
| `python3 deploy/test_session_backups_retention.py` | `Ran 12 tests in 0.942s` / `OK` / rc=0 |
| `python3 deploy/test_session_archive_retention.py` | `Ran 5 tests in 0.156s` / `OK` / rc=0 |
| `python3 deploy/test_transcript_retention.py` | `Ran 16 tests in 0.136s` / `OK` / rc=0 |
| `python3 deploy/test_image_retention.py` | `Ran 5 tests in 3.306s` / `OK` / rc=0 |
| `python3 deploy/test_collect_dash_cron_install.py` | `Ran 13 tests in 0.679s` / `OK` / rc=0 |
| `python3 deploy/test_disk_memory_governance.py` | `Ran 18 tests in 0.058s` / `OK` / rc=0 |
| `python3 scripts/validate-lifecycle-registry.py` | `GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8` / rc=0 |

### 2.4 Real binary smoke: apply-gate critical path

Built real binary from the rebased tree:

```text
$ go build -o /tmp/disk-retention-rebase-d0fed73b/bridge ./cmd/bridge
BUILD_RC=0
$ sha256sum /tmp/disk-retention-rebase-d0fed73b/bridge
8e895306995e0dedfdab0613a221a3cc8ed995f9faf32648649cbdd0590a1c56
$ stat -c '%s %n' /tmp/disk-retention-rebase-d0fed73b/bridge
30453582 /tmp/disk-retention-rebase-d0fed73b/bridge
```

Isolated fixture (`/tmp/disk-retention-rebase-d0fed73b/smoke-report` and `smoke-block`; only temp tree, no production paths):

```text
$ python3 /tmp/disk-retention-rebase-d0fed73b/make_fixture.py /tmp/disk-retention-rebase-d0fed73b/smoke-report /tmp/disk-retention-rebase-d0fed73b/bridge
FIXTURE_OK /tmp/disk-retention-rebase-d0fed73b/smoke-report/tree wal_bytes 41232
```

Fixture contents: settled old transcript + recent in-flight transcript; 5 session-backup dirs with `SETTLED-SESSIONS-MIGRATED`; old/recent/alert lane dirs; real-schema `bridge.db` migrated with `bridge db migrate -json` and an uncheckpointed WAL (41,232 bytes) with old+recent `lane_events`/`lane_inbox` rows.

Direct real-binary read-only CLI dry-runs (on untouched `smoke-block` fixture):

```text
$ /tmp/disk-retention-rebase-d0fed73b/bridge db -db /tmp/disk-retention-rebase-d0fed73b/smoke-block/tree/bridge.db prune-lane-inbox -dry-run -json
...
"deleted_by_age": 3, "remaining": 2, "bytes_estimated": 60
RC=0

$ /tmp/disk-retention-rebase-d0fed73b/bridge db -db /tmp/disk-retention-rebase-d0fed73b/smoke-block/tree/bridge.db prune-lane-events -dry-run -json
...
"deleted_by_age": 4, "remaining": 3, "bytes_estimated": 1690
RC=0

$ /tmp/disk-retention-rebase-d0fed73b/bridge db -db /tmp/disk-retention-rebase-d0fed73b/smoke-block/tree/bridge.db checkpoint-wal -wal-mode TRUNCATE -dry-run -json
...
"wal_bytes_before": 41232, "wal_bytes_after": 41232, "bytes_freed": 0
RC=0
DB_BEFORE=9353deffec37c51445d0117dc24ce9de42a2f9c7ba7e4915a2d57fc8dc993c50
DB_AFTER=9353deffec37c51445d0117dc24ce9de42a2f9c7ba7e4915a2d57fc8dc993c50
```

Unified retention dry-run (exact command from `/work/bridge-disk-retention-rebase-20261222-d0fed73b`):

```text
$ python3 deploy/disk-retention.py \
  --root /tmp/disk-retention-rebase-d0fed73b/smoke-report/tree \
  --index /tmp/disk-retention-rebase-d0fed73b/smoke-report/index.jsonl \
  --lock /tmp/disk-retention-rebase-d0fed73b/smoke-report/lock \
  --state /tmp/disk-retention-rebase-d0fed73b/smoke-report/state.json \
  --heartbeat /tmp/disk-retention-rebase-d0fed73b/smoke-report/heartbeat.json \
  --disk-free-gib 8.0 \
  --lane-inbox-root /tmp/disk-retention-rebase-d0fed73b/smoke-report/alert-inbox \
  --bridge-bin /tmp/disk-retention-rebase-d0fed73b/bridge \
  --shadow-records /tmp/disk-retention-rebase-d0fed73b/smoke-report/shadow.json
DRY_RC=0
DRY_DB_BEFORE=db668f73e0cc9c536cfaa5cab7c95fc2bf7d00e88d53a94e6c201004e1237014
DRY_DB_AFTER=db668f73e0cc9c536cfaa5cab7c95fc2bf7d00e88d53a94e6c201004e1237014
DRY_TREE_BEFORE=94d7695c07475f5d5e567875e533714659045adb65f45774e962eebdb9ca9ed9
DRY_TREE_AFTER=94d7695c07475f5d5e567875e533714659045adb65f45774e962eebdb9ca9ed9
DRY_SUMMARY {'mode': 'dry-run', 'tier': 'critical', 'actions': 7, 'reclaimed_bytes': 52024, 'errors': 0, 'halted': False, 'apply_gate': 'not-requested', 'shadow_exit_date': '2026-12-28', 'shadow_would_delete_count': 7, 'shadow_would_reclaim_bytes': 52024}
SHADOW_RECORD {'schema': 'bridge-disk-retention-shadow/v1', 'mode': 'dry-run', 'exit_date': '2026-12-28', 'would_delete_count': 7, 'would_reclaim_bytes': 52024}
```

Apply-gate refusal (fresh clean fixture `smoke-block`, missing ack and wrong ack; exact command form as above with `--apply` / `--apply-ack wrong-ack`):

```text
$ python3 deploy/disk-retention.py --root .../smoke-block/tree --index .../smoke-block/index.jsonl \
  --lock .../smoke-block/lock --state .../smoke-block/state.json --heartbeat .../smoke-block/heartbeat.json \
  --disk-free-gib 8.0 --lane-inbox-root .../smoke-block/alert-inbox --bridge-bin .../bridge \
  --shadow-records .../smoke-block/shadow.json --apply
BLOCKED_MISSING_RC=2
{"env": "env:BRIDGE_DISK_RETENTION_APPLY_ACK", "event": "apply_gate", "reason": "missing-ack", "state": "blocked"}
{'event': 'summary', 'mode': 'dry-run', 'halted': True, 'actions': 0, 'reclaimed_bytes': 0, 'apply_gate': 'blocked', 'apply_gate_reason': 'missing-ack', 'apply_gate_source': 'env:BRIDGE_DISK_RETENTION_APPLY_ACK'}
BLOCKED_MISSING_TREE_BEFORE=6fe694c52045a548eb86e739355c8b12ecd956e207a14ee71c127edf407507f3
BLOCKED_MISSING_TREE_AFTER=6fe694c52045a548eb86e739355c8b12ecd956e207a14ee71c127edf407507f3
ZERO_WRITE_lock / ZERO_WRITE_state.json / ZERO_WRITE_heartbeat.json / ZERO_WRITE_shadow.json

$ ... same command with --apply --apply-ack wrong-ack
BLOCKED_WRONG_RC=2
{"env": "cli:--apply-ack", "event": "apply_gate", "reason": "ack-mismatch", "state": "blocked"}
{'event': 'summary', 'mode': 'dry-run', 'halted': True, 'actions': 0, 'reclaimed_bytes': 0, 'apply_gate': 'blocked', 'apply_gate_reason': 'ack-mismatch', 'apply_gate_source': 'cli:--apply-ack'}
ZERO_WRITE_lock / ZERO_WRITE_state.json / ZERO_WRITE_heartbeat.json / ZERO_WRITE_shadow.json
```

Apply with valid ack (same fixture, second command with `--apply --apply-ack keeper-reviewed-dryrun`):

```text
$ python3 deploy/disk-retention.py --root .../smoke-report/tree --index .../smoke-report/index.jsonl \
  --lock .../smoke-report/lock --state .../smoke-report/state.json --heartbeat .../smoke-report/heartbeat.json \
  --disk-free-gib 8.0 --lane-inbox-root .../smoke-report/alert-inbox --bridge-bin .../bridge \
  --apply --apply-ack keeper-reviewed-dryrun
APPLY_RC=0
APPLY_SUMMARY {'mode': 'apply', 'tier': 'critical', 'actions': 7, 'reclaimed_bytes': 52024, 'errors': 0, 'halted': False, 'apply_gate': 'passed', 'apply_gate_source': 'cli:--apply-ack', 'shadow_exit_date': '2026-12-28', 'skipped': 7}
transcripts after: inflight.jsonl settled-old.jsonl.gz
backups after: 20261219-000000 20261220-000000 20261221-000000 SETTLED-SESSIONS-MIGRATED
lane-inbox after: disk-watermark-alerts lane-done-recent lane-start-old
DB_COUNTS lane_events 3 lane_inbox 2
OLD_COUNTS old_events 0 old_inbox 0
DB_SIDE -wal False / DB_SIDE -shm False
DB_SIZE 933888
```

Idempotence second apply:

```text
$ python3 deploy/disk-retention.py ... --apply --apply-ack keeper-reviewed-dryrun
APPLY2_RC=0
APPLY2_SUMMARY {'mode': 'apply', 'tier': 'critical', 'actions': 0, 'reclaimed_bytes': 0, 'errors': 0, 'halted': False, 'apply_gate': 'passed', 'skipped': 8}
```

## 3. Registry / env / schema / dual-write / conflict-surface checklist

- **Registry**: `docs/lifecycle-registry.md` `disk-retention-dryrun-owner` row updated to `production apply enabled ...`, `Expires=2026-12-28`, expiry note `policy shadow.exit_date=2026-12-28 matches this hard expiry, no extension`; validator rc=0 (`rows=105 cap=42 ...`). No `2026-12-29` runtime/doc value remains.
- **Env**: existing `BRIDGE_DISK_RETENTION_APPLY_ACK` gate plus registry entries in branch for `BRIDGE_DISK_RETENTION_DISABLED`, `BRIDGE_DISK_RETENTION_MAX_RECLAIM_BYTES`, `BRIDGE_DISK_GOVERNOR_DISABLED`, `BRIDGE_SESSION_ARCHIVE_DISABLED`; `deploy/docker/control.env.example` documents the apply ack and escape switch. No credential values recorded.
- **Schema**: no new table, no schema version bump, no migration; `bridge.db` commands reuse existing `lane_events`/`lane_inbox` schema and `PRAGMA wal_checkpoint(TRUNCATE)`.
- **Dual-write**: `deploy/disk-retention.py` is the sole destructive retention writer; legacy archive/backups/watermark/transcript `--apply` schedules are retired and converged by new `deploy/retention-converge.sh`; watermark governor only alerts/delegates with no double write. Collect crontab manual dual-write detection from beta is preserved; deleting manual crontab entries remains owner `keeper` debt.
- **Conflict surface with in-flight lanes 7866/7867/7860/7861**: accessible text/state artifacts (`reports/`, `tasks.jsonl`, `dispatches.jsonl`, `dispatch-decision.log`, `sessions.jsonl`, `lane-inbox/*.json`, `lane-queue.db`) contain no mapping from those numeric IDs to branches; only repo hit is unrelated `internal/client/client_test.go:107` port `7860`. The `merge-bridge-batch-1418` report similarly records numeric in-flight mapping as UNKNOWN. Therefore per-lane conflict check for `7866/7867/7860/7861` is **UNKNOWN, not PASS**; the four conflict files above are the complete observed conflict surface for 7831 against `beta@75575532`, and the next merge batch must re-run `merge-tree` against any newly identified branches before merging. Remote branch list was also scanned for same-date retention/lifecycle/disk topics; no other branch was rewritten or touched.

## 4. Full-flow resources, absent-path behavior, PLAN debts

| Resource | Touched | If absent / behavior |
|---|---|---|
| Isolated worktree `/work/bridge-disk-retention-rebase-20261222-d0fed73b` + branch `fix/disk-retention-rebase-20261222` | Yes (worktree only) | Recreate from pushed branch; shared `/work/bridge` was not changed |
| Temp dir `/tmp/disk-retention-rebase-d0fed73b` (binary, fixture scripts, smoke-report/smoke-block, logs) | Yes | Smoke is reproducible from commands in §2.4; no production dependency |
| Repo files in 24-file rebase diff + this report | Yes (branch commit) | Missing conflict files would reproduce red fixture rc=1; missing report means settlement incomplete |
| Shared `/work/bridge` checkout | **No** (left on `main` `2909948`) | No impact; lane isolation preserved |
| Production cron/systemd/state/data paths | **No** | No production writes or deletes; production cutover/rollback remains keeper-owned |
| Remote branch `origin/fix/disk-retention-rebase-20261222` | Push only | Self-check `git ls-remote` shows head `614f6f4e8be20f8bb6af9601f0e80cf90990b62b`; `git rev-list --count origin/beta..HEAD` = 2 implementation commits (before report commit), base `beta=75575532` |

PLAN debts:
1. Separate single-writer merge into `beta` is intentionally **not done** by this lane; merge owner must verify latest `beta` and merge this branch.
2. Production retention cutover is not performed/deployed here. Keeper still owns shadow review, `BRIDGE_DISK_RETENTION_APPLY_ACK` cutover, `install.sh --check --apply --apply-ack --require-fresh`, `≤24h` post-apply verification/rollback, and hard exit `2026-12-28`.
3. Numeric in-flight conflict mapping for `7866/7867/7860/7861` is UNKNOWN; next merge batch must map/re-run `merge-tree` before combining.
4. Beta's collect-crontab manual dual-write cleanup remains owner `keeper` debt (detection/alerting added, no automatic deletion).
5. MCP `workspace_*`/`lane_notify` calls intermittently timed out at 60s during this lane; writes later verified persisted. Keep retrying/verifying lane-inbox files rather than assuming a timed-out write was lost.

## 5. New issues

- MCP `workspace_read`/`workspace_grep`/`workspace_list`/`lane_notify` returned `MCP request timed out after 60000ms` for several calls during the rebase/smoke window. Later recovery confirmed the lane-inbox files `1-start-20261222T072358Z.json` and `2-milestone-20261222T072358Z.json` were actually written despite timeouts; operations should verify state after timeout.
- Numeric in-flight lane mapping for `7866/7867/7860/7861` is unavailable in accessible artifacts (documented as UNKNOWN debt above, not treated as PASS).
- No new production-side issue observed; no production path was modified or deleted.
