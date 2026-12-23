# Merge bridge next 1233 (20261223)

- Marker: `MERGE-BRIDGE-NEXT-1233-DONE`
- Lane: `merge-bridge-next-1233-20261223`
- Repo: `bridge`; target: `beta`
- Isolated worktree: `/tmp/merge-next-1233-8ee7fd72/wt` (unique suffix `8ee7fd72`)
- Session tmp: `/tmp/merge-next-1233-8ee7fd72`
- Beta at lane start: `75851e64d0c2c4c0a8015aa98f4d10b7d0659c1d`
- Main at lane start: `02af4fc3906491071951aaa20bddd9a6ffafc338` (not merged into beta by this lane)

## Gate0

| Check | Evidence | Verdict |
| --- | --- | --- |
| Host / `/work` | `hostname` = `785dbb5fd424` (not `hcss-ecs-47d5`), but `/work` exists and `/work/bridge` is a valid checkout; the rule accepts either control-plane host or `/work` | PASS |
| Disk | `df -h /work /tmp` -> overlay 108G, 106G available (>= 20G) | PASS |
| Remote + insteadOf | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; rewrites present for `https://github.com/`, `git@github.com:`, `https://cnb.cool/`, `git@cnb.cool:`; `credential.helper=!cred-git-helper` (`file:/tmp/.gitconfig`) | PASS |
| Isolation | worktree with unique suffix under the session `/tmp` dir, created from the existing `/work/bridge` repo; no writes to `/work/bridge` | PASS |
| Credentials | broker rewrite + local helper only; no credential value in logs/report/commits; no anonymous direct GitHub clone | PASS |

## Source branch verification

Heads were checked with `git ls-remote --heads origin <branch>` before fetching and again at settlement; every head matched the requested SHA. Ancestry is against beta `75851e64`. The base repo is shallow (`git rev-parse --is-shallow-repository` = `true`); no `--unshallow`/`--no-filter` was used.

| Source branch | Task | ls-remote head | Ancestor of beta? | Merge base | Unique commits | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| `fix/spawn-count-r2-1148-20261223` | 8252 | `f64e30d3a7d6ed022379da47b7733519461b6f89` | no | `02af4fc3` | 2 | merged as `84aa07a7`; report marker `SPAWN-COUNT-R2-1148-DONE` |
| `fix/tempkey-conflict-1133-20261223` | 8251 | `c7f8a220be3cbe517c50111ae214ef35c4870043` | no | `0a6e9500` | 2 | merged as `ff02ea23`; marker `TEMPKEY-CONFLICT-1133-DONE` |
| `fix/cred-max-source-1148-20261223` | 8253 | `26120f649923d407919e10f36faadb41a48600b1` | no | `02af4fc3` | 3 | skipped: conflicts with beta in `docs/lifecycle-registry.md`; branch preserved |
| `fix/relay-thin-next-1018-20261223` | 8236 | `fffb5dd4441e6997fcb65062e4c40a7d96134c9b` | no | `02af4fc3` | 2 | merged as `8789164c`; marker `RELAY-THIN-NEXT-1018-DONE` |
| `feat/cpa-ds-canary-20261223` | 8259 docs | `13083a8cae499984c89419e586c9a012636a8572` | no | `0a6e9500` | 1 | merged as `bab6a6aa`; docs-only one-line investigation note, no runtime marker |

Explicitly excluded per the lane instruction: 8246 and 8247 (8257 independent audit returned them; a separate repair lane owns them). They were not fetched, merged or deleted here.

Marker/registration completeness was checked in each source report before merging: `reports/spawn-count-r2-1148-20261223.md`, `reports/tempkey-conflict-1133-20261223.md`, `reports/cred-max-source-1148-20261223.md`, `reports/relay-thin-next-1018-20261223.md`. Each has its marker, smoke evidence and registration-surface section; the temp-key and cred reports also carry conflict/schema analysis. The docs branch has no marker by design (one-line note).

## Conflict pre-check

`git merge-tree --write-tree --name-only <base> <branch>` was run per branch before merging and again against the evolving head:

- 8252, 8251, 8236, 8259: `rc=0` (clean).
- 8253: `rc=1`, `CONFLICT (content): Merge conflict in docs/lifecycle-registry.md` (both against beta and after the other merges).

A real `git merge --no-ff` of 8253 was attempted, reported `Auto-merging docs/lifecycle-registry.md` + `CONFLICT`, and was aborted with `git merge --abort` (`rc=0`). Per the lane rule the conflict was not hard-resolved; 8253 stays unmerged for a redo/rebase lane.

## Tests (whole tree)

| Command | Result |
| --- | --- |
| `go build ./...` | PASS, rc=0 (3m17.8s) |
| `go vet ./...` | PASS, rc=0 (1m0.3s) |
| `go test ./...` | FAIL, rc=1: only `internal/server` failed. Affected packages all pass: `cmd/bridge` ok 74.207s, `internal/bridgedb` ok 15.583s, `internal/channelhealth` ok 2.012s, `internal/dash` ok 34.395s, `internal/dashcollect` ok 6.721s, `internal/tempkeygate` ok 0.046s |
| `python3 scripts/validate-lifecycle-registry.py` | GREEN `rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8`, rc=0 |
| `go run ./cmd/bridge-schema manifest` | `current_version 21 legacy_high_water 13 migrations 21`, temp-key at version 20, channel probe at 21, rc=0 |
| `git diff --check origin/beta..HEAD`; `gofmt -l` on changed Go files | rc=0; no gofmt output |

Flake analysis (UNKNOWN is not promoted to PASS):

- `TestRunRecordsTombstoneOnExit` (`orphan_test.go:426`, "残留死干净后墓碑应被摘除") failed in the full run; isolated `-count=3` passed on the merged tree, and the same test fails on the untouched beta baseline when the two process tests are repeated together (`-count=5`): merged FAIL and baseline FAIL both at `orphan_test.go:426`. This is a pre-existing timing flake, not a merge regression.
- `TestDestroyEscapedSkipsLiveSession` (`destroy_test.go:240`) failed once in a later full server run; isolated `-count=10` passed on both merged tree and baseline. Full `internal/server` runs: merged 1 pass / 2 fail, baseline 3 pass. `git diff origin/beta...HEAD -- internal/server` is 0 lines. Verdict: flaky, baseline-comparable, not attributed to the merge.
- Overall test gate verdict: PASS for all affected modules; `internal/server` is UNKNOWN/flaky with baseline evidence, not counted as PASS.

## Smoke (exact command, rc, key output)

### Temp-key gate (8251)

- Command: `SMOKE_DIR=/tmp/merge-next-1233-8ee7fd72/smoke-tempkey-gate-r2 bash test/temp_key_gate_smoke.sh`
- First run in a fresh dir exited `rc=22` with a 0-line log (same first-run readiness flake the source report recorded); fresh-dir rerun:
- Result rc=0: `SMOKE_ADD_OK rc=0`; `SMOKE_SHADOW_OK rc=0 shadow=true applied=false`; `SMOKE_SHADOW_LOG_OK rc=0 delta_ms=86400000`; `SMOKE_APPLY_OK rc=0 applied=true`; `SMOKE_DB_CLEAN_OK rc=0 entries=0`; `SMOKE_MODELS_CLEAN_OK rc=0 temp_provider=false`.

### Temp-key removal matrix (8251)

- Command: `SMOKE_DIR=/tmp/merge-next-1233-8ee7fd72/smoke-tempkey-removal bash test/temp_key_gate_removal_matrix_smoke.sh`
- Result rc=0: `SMOKE_PROBE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_AUTH_ISOLATE_OK rc=0 db_row=true models=false`; `SMOKE_AUTH_GRACE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_QUALITY_ISOLATE_OK rc=0 db_row=true models=false`; `SMOKE_QUALITY_GRACE_REMOVE_OK rc=0 db_row=false models=false`; `SMOKE_COLDSTART_RECONCILE_OK rc=0 active_restored=true orphan_removed=true`.

### Temp-key autonomous sweep (8251)

- Command: `SMOKE_DIR=/tmp/merge-next-1233-8ee7fd72/smoke-tempkey-auto bash test/temp_key_gate_auto_smoke.sh`
- Result rc=0: `SMOKE_AUTO_ADD_OK rc=0`; `SMOKE_AUTO_TTL_REMOVE_OK rc=0 waited_ms=700`; `SMOKE_AUTO_MODELS_CLEAN_OK rc=0 temp_provider=false`.

### Relay thinning / supply UNKNOWN (8236)

Real CLI calls with an isolated HOME and DB (`/tmp/merge-next-1233-8ee7fd72/smoke`):

```
go build -o /tmp/merge-next-1233-8ee7fd72/bridge ./cmd/bridge   # rc=0
HOME=.../home bridge db collect-dash -once -db .../bridge.db -relay-status .../relay-status.json -json   # rc=0
HOME=.../home bridge db supply -json -db .../bridge.db                                                   # rc=0
```

- Round 1 (colab group `18881`, agents=1): supply -> `{"pool":"colab","relay_agents":1,"relay_observed":true,...}`; kaggle/resident `relay_observed:false` with no unobserved alert (never observed).
- Round 2 (colab group removed, kaggle group present): supply -> colab `relay_observed:false` and open alert `pool_relay_unobserved:colab`, summary `colab relay unobserved: agents UNKNOWN (not 0)`; kaggle `relay_agents:1 relay_observed:true`. The total is UNKNOWN, not a summed zero.
- Round 3 (colab + kaggle restored): supply -> colab `relay_agents:2 relay_observed:true`; `pool_relay_unobserved:colab` is gone (closed). rc=0 each round.
- Known carried issue observed: `pool_agents_low:colab` stays open with an old `last_seen_at_ms` while the pool is unobserved (already reported by the source branch).

### Spawn-count acceptance (8252)

- Command: `TMPDIR=/tmp/merge-next-1233-8ee7fd72/spawn-test scripts/acceptance/spawn-p0-canary-count-prep-20261223/run.sh --self-test`
- Result rc=0: 13 subprocess cases, `SELFTEST_SUMMARY cases=13 failed=0`; e.g. `SELFTEST clean20_with_oa PASS got_rc=0 want_rc=0 ... verdict=PASS`, `SELFTEST insufficient_5 PASS got_rc=2 want_rc=2 ... verdict=UNKNOWN`.

### Docs 8259

No smoke applies: the branch changes exactly one documentation line (`docs/investigations/cpa-ds-canary-20261223.md`, 1 insertion) and has no executable/runtime surface. Its content was read after merge; no command exists to reproduce.

### 8253

Not merged (conflict), so no post-merge smoke was run for it. Its source report remains the evidence for the unmerged branch.

## Registration surface (登记面清单)

| Item | Entry |
| --- | --- |
| Registry / env registration | Temp-key adds 18 rows to `docs/lifecycle-registry.md` (12 env, 1 shadow, 2 cap, 1 dual-write, 2 kill-switch). Relay adds only the alert rule string `pool_relay_unobserved` (no new env/CLI). Spawn-count is acceptance-only (no runtime registration). Docs 8259 registers nothing. Post-merge validator: GREEN `rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8`, rc=0. The skipped 8253 would have added `BRIDGE_CRED_WINDOW_TRUTH`, but it is not in this tree. |
| Dual-write surface | Temp-key registers/uses `temp-key-s3-pool-models-keystore` (pool row is metadata truth, `models.json` is generated projection, keystore holds the secret). No new dual-write is introduced by this merge. Relay/cred/spawn/docs: none. |
| Conflict surface | 8253 overlaps beta in `docs/lifecycle-registry.md` and was skipped. No file overlap remained among the merged branches after sequential merges (8252 acceptance scripts, 8251 registry/dash/bridgedb/tempkeygate, 8236 bridgedb supply, 8259 docs/investigations). |
| Schema / table registration | Temp-key adds `temp_key_pool` + `idx_temp_key_pool_updated` under migration `20261222185341_temp_key_pool`, pinned by `schema_verify.go` and the `schema_v9_test.go` rollback; beta's `channel_probe_*` registration is preserved. Manifest: `current_version 21`, unique ids. Relay adds no migration/table/column; it reuses `supply_alerts`/`pool_watermark`. Spawn/docs/cred-skipped: none. |

## Full-flow section (全流程节)

| Resource | Lifecycle | If absent |
| --- | --- | --- |
| Isolated worktree `/tmp/merge-next-1233-8ee7fd72/wt` (plus baseline `/base`) | Created from `/work/bridge` at lane start; kept for evidence; no production path touched | Recreate from the same repo with the recorded beta ref; merge decisions are reproducible from the source SHAs |
| Session tmp dir | Holds test/smoke logs, isolated HOME/DB, built binary | Recreate; nothing outside `/tmp` depends on it |
| `relay-status.json` / isolated DB (`smoke/`) | Synthetic relay snapshots written per round; SQLite DB under the session dir | Missing relay file -> collect-dash records `relay:<path>` skipped and the watermark stores `relay_observed=0` (UNKNOWN, never 0); missing DB -> CLI no-db/stale path |
| Mock upstream + `bridge dash` processes (ports 18867-18869, 18992-18994) | Started by each smoke script and killed by its EXIT trap; post-run `ps`/`ss` showed no leftovers | Scripts create their own throwaway upstream/key; no real credential is read |
| Remote refs | Only `fix/merge-bridge-next-1233-20261223` (own) and later `beta` are pushed; source branches are only deletion targets | 403 deletion denial keeps every source branch (see below) |

Whole-tree gate: `go build`/`go vet` PASS; `go test ./...` PASS except the unchanged `internal/server` flake documented above; registry GREEN; schema manifest consistent.

## Branch deletion attempt

Attempted with the merged-tree `bridge branch cleanup` against the pushed fix branch, never forced:

```
bridge branch cleanup -dir . -source refs/heads/<source> \
  -merged-into refs/heads/fix/merge-bridge-next-1233-20261223 -json
```

| Source branch | merged | Result | Tip before/after |
| --- | --- | --- | --- |
| `fix/spawn-count-r2-1148-20261223` | true | `pending-delete-denied`, `delete-denied`, HTTP 403, rc=4 | `f64e30d3` / `f64e30d3` |
| `fix/tempkey-conflict-1133-20261223` | true | `pending-delete-denied`, `delete-denied`, HTTP 403, rc=4 | `c7f8a220` / `c7f8a220` |
| `fix/relay-thin-next-1018-20261223` | true | `pending-delete-denied`, `delete-denied`, HTTP 403, rc=4 | `fffb5dd4` / `fffb5dd4` |
| `feat/cpa-ds-canary-20261223` | true | `pending-delete-denied`, `delete-denied`, HTTP 403, rc=4 | `13083a8c` / `13083a8c` |

All four returned `denial_code=delete-denied` with `error: RPC failed; HTTP 403 ... send-pack: unexpected disconnect ... Everything up-to-date`. The capability cannot delete refs. Branches are kept; `BRANCH-DELETE-PENDING refs/heads/<branch> code=delete-denied` markers are handed to control-plane cleanup. 8253 was not attempted (not merged).

## New issues

1. **`internal/server` process/tombstone tests are flaky.** `TestRunRecordsTombstoneOnExit` and `TestDestroyEscapedSkipsLiveSession` fail intermittently in full-package runs but pass isolated; the tombstone failure reproduces on the untouched beta baseline under repetition. Impact: merge-gate noise, not a merge regression. Suggestion: serialize those process-tree tests or make their waits deterministic.
2. **Temp-key gate smoke first run exits rc=22 with a 0-line log.** A fresh-dir rerun passes. Same symptom was recorded by the source branch. Impact: smoke retry noise. Suggestion: make the readiness wait fail with a diagnostic log.
3. **8253 `fix/cred-max-source-1148-20261223` conflicts with beta in `docs/lifecycle-registry.md`.** It was skipped, not hard-resolved. Impact: cred MAX truth-source consolidation is not in beta. Suggestion: redo/rebase the registry rows on current beta in a separate lane.
4. **Source-branch deletion remains capability-denied (HTTP 403).** All four merged source branches remain; handed off to control-plane cleanup. This is the known broker limitation, not a new branch state.
5. **Carried from 8236:** `pool_agents_low` stays open while its pool is unobserved (no auto-close/heartbeat until observation returns). Observed in the smoke; not introduced by the merge.

MERGE-BRIDGE-NEXT-1233-DONE
