# Temp-key conflict redo 1133

- Task marker: `TEMPKEY-CONFLICT-1133-DONE`
- Task: 8228 `fix/tempkey-s3-verify-next-0948-20261223@abe1d5c`; 8240 was skipped by the merge batch and is not part of this payload.
- Baseline: beta `0a6e9500` (`settle(merge-bridge-next-1103): merge 8231+8235 into beta; skip 8228 conflict`)
- Branch: `fix/tempkey-conflict-1133-20261223`
- Payload commit before this report: `0914e6e` (`fix(temp-key): redo S3 verification payload on beta (8228 semantic conflict resolution)`)
- Date: 2026-12-23
- Result: semantic redo on beta; whole-tree gate PASS; real-start temp-key smoke PASS. One first-run readiness flake is recorded as UNKNOWN in "New issues", not promoted to PASS.

## Gate0 and environment

- Executor host is not the control-plane host `hcss-ecs-47d5`; `/work` is present and writable. `df -h /work` -> `overlay 108G 3.4G 105G 4% /` (available >= 20G), so the lane was not refused.
- Isolated worktree with unique suffix: `/work/bridge-tempkey-conflict-1133-034631-18781`, created from `origin/beta` `0a6e950`.
- Session-specific `/tmp` directory: `/tmp/lane-tempkey-conflict-1133-034631-18781` (smoke dirs, logs, registry merge inputs).
- Remote is the broker URL `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; the injected recipe is active:
  - `credential.helper=!cred-git-helper`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf=https://github.com/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf=git@github.com:`
  - plus the same `cnb.cool` rewrites.
- No new clone was needed because the repo was already present. No `--no-filter`, `--unshallow`, `--find-object` or batch blob comparison was used.

## Payload and conflict surface (file by file)

The source branch was not merged. Its payload was applied onto beta, keeping beta's newer work.

### Files that conflicted with beta

| File | Source `abe1d5c` side | Beta `0a6e950` side | Resolution |
|---|---|---|---|
| `docs/lifecycle-registry.md` | +18 temp-key rows: 12 env rows, 1 shadow row, 2 cap rows, 1 dual-write row, 2 kill-switch rows | +2 cred env rows (`BRIDGE_CRED_WINDOW_SOURCE`, `BRIDGE_CRED_LEASE_AUTOSTART`) | 3-way `git merge-file` rc=0, no conflict markers; diff against beta is exactly the 18 source-added rows (verified line-for-line identical). Validator: `GREEN registry=docs/lifecycle-registry.md rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8`, rc=0. |
| `internal/bridgedb/schema_verify.go` | registers `temp_key_pool` and `idx_temp_key_pool_updated` under `20261222185341_temp_key_pool` | registers `channel_probe_ticks`, `channel_probe_results` and 3 indexes under `20261222192632_channel_probe_ticker` | Kept both requirement sets. No timestamp or table name is shared. |
| `internal/bridgedb/schema_v9_test.go` | rollback drops `temp_key_pool` and deletes its migration row | rollback drops `channel_probe_results`/`channel_probe_ticks` and deletes the channel ticker row | Kept both rollback blocks. Channel ticker (newer timestamp) is dropped first, then temp-key, then the v9 tables. |

`internal/bridgedb/migration_ledger.go` was listed as a conflict in the earlier 0548 attempt, but this redo does not modify it: beta's ledger is kept byte-for-byte, so there is no ledger conflict here.

### Files applied from the source branch (no conflict)

- New temp-key core/tests: `internal/bridgedb/migration_20261222185341_temp_key_pool.go`, `internal/bridgedb/temp_key_pool.go`, `internal/bridgedb/temp_key_pool_test.go`, `internal/tempkeygate/gate.go`, `internal/tempkeygate/gate_test.go`, `internal/dash/temp_key_gate.go`, `internal/dash/temp_key_gate_next_test.go`, `internal/dash/temp_key_gate_reconcile_test.go`, `internal/dash/temp_key_gate_test.go`, `internal/dash/temp_keys.go`, `internal/dash/temp_keys_test.go`.
- Real-start smoke scripts: `test/temp_key_gate_auto_smoke.sh`, `test/temp_key_gate_removal_matrix_smoke.sh`, `test/temp_key_gate_smoke.sh`.
- Modified non-conflict files: `cmd/bridge/dash.go` (+2), `internal/dash/dash.go` (+37), `internal/channelhealth/probe.go` (exports `ProbeCandidate` so admission probes use the same chat+tool double-200 contract; no behavior change to the probes).
- Cited evidence kept: `reports/temp-key-s3-autoremove-gate-20261223.md`, because the registry shadow row cites it as evidence.

### Deliberately excluded from the source branch (minimal payload)

- Channel-health S2 classify-shadow: `cmd/bridge/channelhealth.go`, `docs/channel-health-shadow-20261223.md`, `internal/channelhealth/shadow.go`, `internal/channelhealth/shadow_test.go`. It is not used by temp-key S3 verification (temp-key only needs `channelhealth` classification types and the exported probe), and beta already carries newer channel-health gate/ticker work.
- The other 6 temp-key reports are replaced by this settlement report.

## Schema number and applied set

- Applied-set proxy: `origin/beta` `0a6e950` registers these timestamp migrations: `20261221214736_pipeline_tables`, `20261222000000_trunk_queue_gate`, `20261222065500_docs_channel`, `20261222071242_branch_events_sla`, `20261222072121_train_changes`, `20261222180129_task_tracking_state_machine`, `20261222192632_channel_probe_ticker`.
- The actual production DB is not reachable from this executor (no `bridge.db` under `/work`), so the live row list is UNKNOWN; the beta registry is used as the auditable applied-set proxy and this is not claimed as a production PASS.
- `20261222185341_temp_key_pool` is absent from that set and does not collide with any registered identity. It was kept as generated: the migration file says the id is tool-assigned and must never be hand-picked, and renumbering would change identity for any environment that already applied it (immutable history).
- `internal/bridgedb/migration_ledger.go` decides pending work by the applied set (`identity -> checksum`), never by `MAX(version)`. Compatibility versions are allocated from the chronological slot first, then the lowest free slot above the legacy high-water. Out-of-order application is therefore supported.
- Post-merge manifest (`go run ./cmd/bridge-schema manifest`): `current_version 21 legacy_high_water 13 migrations 21`, `unique_ids True`; `20 20261222185341_temp_key_pool`, `21 20261222192632_channel_probe_ticker`.
- Out-of-order case: if production already applied the channel ticker at compatibility version 20, temp-key's canonical slot 20 is occupied, so it takes the lowest free slot 21, which equals `CurrentSchemaVersion=21`; `MAX(version)` does not exceed the binary's high-water. If production has an identity unknown to this binary, the normal `schema_newer` read-only path applies until deploy.

## Registration-surface checklist

| Surface | Status | Evidence |
|---|---|---|
| Registry / env registration | updated | 18 temp-key rows added to `docs/lifecycle-registry.md`; validator GREEN rows=117, rc=0; self-test positive fixture GREEN, rc=0. |
| Dual-write surface | registered, no new one | `temp-key-s3-pool-models-keystore`: pool row is metadata truth, `models.json` is the generated projection, keystore holds the only secret; isolate/retire keeps row+secret, remove deletes all three with rollback. No second dual-write was introduced by this redo. |
| Conflict surface (in-flight / settled-unmerged) | bounded | With beta's settled+merged channel probe ticker (`8240` line): 3 files above. With in-flight `fix/merge-bridge-next-1133-20261223` (cred-flag merged): no file overlap (`reports/cred-flag-next-1048-20261223.md`, `scripts/cred-direct-traffic-sample.py`, `scripts/test-cred-direct-traffic-sample.py`). With settled-unmerged source `fix/tempkey-s3-verify-next-0948-20261223@abe1d5c`: full overlap by design; source branch is kept, not deleted. |
| Schema / table registration | additive | `temp_key_pool` table + `idx_temp_key_pool_updated` in migration `20261222185341_temp_key_pool`, pinned by `schema_verify.go` and the `schema_v9_test.go` rollback. No other table/column. Beta's `channel_probe_*` registration is preserved. |

## Full-flow / resources

| Resource | Lifecycle |
|---|---|
| Worktree `/work/bridge-tempkey-conflict-1133-034631-18781` | Created from `origin/beta`; removed after the branch is pushed and self-checked. |
| Local/remote branch `fix/tempkey-conflict-1133-20261223` | Pushed to origin; not merged to beta/main by this lane and not deleted. |
| Session dir `/tmp/lane-tempkey-conflict-1133-034631-18781` | Evidence logs and throwaway DBs; kept through settlement. |
| Mock upstream + `bridge dash` processes (ports 18867-18869, 18992/18994) | Started by each smoke script, killed by its EXIT trap; `ps` check after runs showed no leftover dash/upstream. |
| Source branch `fix/tempkey-s3-verify-next-0948-20261223` | Kept on origin at `abe1d5c`; no deletion attempted. |
| Long-running daemon / production write | Not applicable: this lane only builds/tests in a throwaway worktree and pushes one fix branch. |

## Modified-module smoke (real commands)

| Module | Exact command | Result (verbatim) |
|---|---|---|
| whole tree build | `go build ./...` | rc=0 |
| whole tree vet | `go vet ./...` | rc=0 (empty log) |
| whole tree test | `go test ./...` | rc=0 |
| bridgedb | `go test ./internal/bridgedb -run 'TestTempKeyPool|TestSchemaV9MigrationAndRollbackOrder|TestSchemaManifest|TestSchemaRegistry' -count=1` | `ok github.com/stickland1101/bridge/internal/bridgedb 1.226s` rc=0 |
| tempkeygate + channelhealth | `go test ./internal/tempkeygate ./internal/channelhealth -count=1` | `ok .../internal/tempkeygate 0.053s`; `ok .../internal/channelhealth 4.170s` rc=0 |
| dash temp-key | `go test ./internal/dash -run 'TempKey' -count=1` | `ok github.com/stickland1101/bridge/internal/dash 15.362s` rc=0 |
| removal matrix (real start) | `SMOKE_DIR=/tmp/lane-tempkey-conflict-1133-034631-18781/smoke-removal bash test/temp_key_gate_removal_matrix_smoke.sh` | `SMOKE_PROBE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_AUTH_ISOLATE_OK rc=0 db_row=true models=false`; `SMOKE_AUTH_GRACE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_QUALITY_ISOLATE_OK rc=0 db_row=true models=false`; `SMOKE_QUALITY_GRACE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_COLDSTART_RECONCILE_OK rc=0 active_restored=true orphan_removed=true`; rc=0 |
| autonomous sweep (real start) | `SMOKE_DIR=/tmp/lane-tempkey-conflict-1133-034631-18781/smoke-auto bash test/temp_key_gate_auto_smoke.sh` | `SMOKE_AUTO_ADD_OK rc=0`; `SMOKE_AUTO_TTL_REMOVE_OK rc=0 waited_ms=500`; `SMOKE_AUTO_MODELS_CLEAN_OK rc=0 temp_provider=false`; rc=0 |
| gate shadow/apply (real start) | `SMOKE_DIR=/tmp/lane-tempkey-conflict-1133-034631-18781/smoke-gate-r2 bash test/temp_key_gate_smoke.sh` | `SMOKE_ADD_OK rc=0`; `SMOKE_SHADOW_OK rc=0 shadow=true applied=false`; `SMOKE_SHADOW_LOG_OK rc=0 delta_ms=86400000`; `SMOKE_APPLY_OK rc=0 applied=true`; `SMOKE_DB_CLEAN_OK rc=0 entries=0`; `SMOKE_MODELS_CLEAN_OK rc=0 temp_provider=false`; rc=0 |
| registry validator | `python3 scripts/validate-lifecycle-registry.py` | `GREEN registry=docs/lifecycle-registry.md rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8` rc=0 |
| registry self-test | `python3 scripts/validate-lifecycle-registry.py --self-test` | negative fixtures print RED as designed; `GREEN positive fixture: 3 rows valid`, rc=0 |
| schema manifest | `go run ./cmd/bridge-schema manifest` | `current_version 21 legacy_high_water 13 migrations 21`; `unique_ids True` |

The first gate-smoke invocation (same command, dir `smoke-gate`) exited rc=22 with a 0-line log before any smoke assertion; a fresh-dir rerun (`smoke-gate-r2`) passed as shown. This is recorded in New issues.

## General engineering rules

| Rule | Application |
|---|---|
| Single source of truth | Migration registry and `schema_verify` remain the single schema truth; beta's ledger file is not forked. |
| Defaults without a finite-only cap | No new default was invented; temp-key TTL/grace/shadow values come from the source payload and stay bounded as registered. |
| Done = merged + deployed + wired + real rows | This lane stops at a pushed fix branch; merge to beta and deploy remain with the next merge batch. UNKNOWN production applied set is not called PASS. |
| Acceptance first | Fail-first fixtures from the source payload are retained; real-start smoke is included, not only unit/build. |
| Whole-tree gate | `go build ./...`, `go vet ./...`, `go test ./...` all rc=0. |
| Immutable history | The generated migration id is kept; beta's applied rows are never rewritten. |
| Shadow has an exit | `temp-key-s3-auto-remove-shadow` keeps its 24h cutover exit and registered expiry. |
| Unified error classification | Existing `channelhealth.Classification` is reused for auth/quota/quality decisions; no parallel classification was added. |

## New issues

- UNKNOWN (not fixed, not promoted to PASS): the first `temp_key_gate_smoke.sh` run exited rc=22 with an empty log. The dash had started, but the readiness `curl -sf /api/state` never succeeded within the script's 12s loop; no smoke assertion had run. A fresh-dir rerun passed all assertions. It did not reproduce in a manual `/api/state` check (HTTP 200) or in the rerun. If it recurs, the script's readiness loop should get bounded diagnostics (last HTTP code/body) rather than a silent rc=22.

## Settlement

- Marker: `TEMPKEY-CONFLICT-1133-DONE`
- Payload head before this report: `0914e6e`.
- This report commit is the pushed head; the final head is reported in the lane settlement message and verified with `git ls-remote` after push.
- Push target is only `fix/tempkey-conflict-1133-20261223`. No push to beta/main, no source-branch deletion.
- After push: `git ls-remote origin refs/heads/fix/tempkey-conflict-1133-20261223` must equal the local head; `lane_notify` kind=done carries branch + marker + commit.
