# next-train merge 7773: relay-keepersnap rebase -> beta (2026-12-22)

Marker: `NEXT-TRAIN-MERGE-7773-BETA-DONE`
Task branch: `fix/next-train-merge-7773-beta-20261222`
Source branch: `fix/relay-keepersnap-rebase-beta-20261222` @ `dcf085492d4c729e175e1fbe1eefc7f001184587`
Beta baseline at start (09:35 CST `ls-remote`): `462076fd3fa94b035dac883eac5568881a7828cf`
Beta merge commit pushed: `33067f60b15e6a505a152db720b2d34bec367fa5`

Verdict: **PASS** (beta new head contains `dcf0854`; whole tree build/vet/tests green;
post-merge real cold-start smokes rc=0). Not merged to `main`; not deployed.

## 1. Gate0 positive checks

```text
hostname=e5193a88cdbd                 # != control-plane hcss-ecs-47d5
/work/bridge                          # exists and git work tree=true
origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
insteadOf: https://github.com/ -> https://code.stickland.top/v1/cred/v1/git/git/github/
df /work/bridge: 107G available (2% used)
```

No anonymous direct github.com access. Credentials stayed behind the broker helper;
no credential value was read, logged, copied into this report, or committed.
No `--no-filter` / `--unshallow` / `--find-object` / bulk blob comparison was used.

## 2. Pre-merge verification and conflict pre-check

```text
git ls-remote origin refs/heads/beta refs/heads/fix/relay-keepersnap-rebase-beta-20261222
462076fd3fa94b035dac883eac5568881a7828cf refs/heads/beta
dcf085492d4c729e175e1fbe1eefc7f001184587 refs/heads/fix/relay-keepersnap-rebase-beta-20261222

merge-base = ea2d3d7a0d556e9bfc79392f667b5f140f3518d0
source unique commits (origin/beta..source) = 10 (>0)
git merge-base --is-ancestor dcf0854 origin/fix/... ; rc=0
git merge-tree --write-tree origin/beta origin/fix/... ; rc=0 (no textual conflicts)
```

Source smoke section was present and executable: `scripts/relay-agents-realrows-coldstart-smoke.sh`
and `scripts/acceptance/disk-alert-multiwriter-20261222/smoke.sh`, documented in
`reports/relay-keepersnap-rebase-beta-20261222.md` §5.

Semantic union preserved both sides:
- `docs/lifecycle-registry.md` auto-merged cleanly; beta rows retained
  (`reconciler-owner-shadow-tick`, `owner-materialize-queue-bindings-off`,
  `owner-pipeline-off`, `migration-alert-off`, etc.) and source rows retained
  (`relay-status-json-vs-relay-agents-db`, `disk-alert-lane-inbox`,
  `disk-alert-status-file-fallback`). Validator green, 102 rows.
- `internal/supplyread/supplyread.go` retains beta stale-supply contract
  (`StatusStale`; stale => explicit UNKNOWN, no counts) and source
  `RelayAgentsSummary`/`ReadRelayAgents` freshness rows.
- `internal/keepersnap/keepersnap.go` retains beta stale-watermark check plus
  source `DiskAlert` and `RelayAgents` snapshot paths.
- `internal/diskalert/*` retains multiwriter status reconciliation; both
  multiwriter smoke cases pass.

## 3. Merge and push evidence

```text
git checkout -b fix/next-train-merge-7773-beta-20261222 origin/beta
git merge --no-ff --no-edit -m "merge(beta): fix/relay-keepersnap-rebase-beta-20261222 (7773)" origin/fix/relay-keepersnap-rebase-beta-20261222
merge_rc=0
local merge head=33067f60b15e6a505a152db720b2d34bec367fa5

git push origin HEAD:refs/heads/beta
   462076f..33067f6  HEAD -> beta
PUSH_BETA_RC=0

git ls-remote origin refs/heads/beta
33067f60b15e6a505a152db720b2d34bec367fa5 refs/heads/beta
git merge-base --is-ancestor dcf085492d4c729e175e1fbe1eefc7f001184587 33067f60b15e6a505a152db720b2d34bec367fa5
ANCESTOR_DCF0854_RC=0
git merge-base --is-ancestor 462076fd3fa94b035dac883eac5568881a7828cf 33067f60b15e6a505a152db720b2d34bec367fa5
ANCESTOR_BETA_BASELINE_RC=0
```

Beta was pushed exactly once. Task branch checkpoint `33067f6` was pushed first within
the 15-minute window; task branch report commit is pushed separately and is not a
second beta push.

## 4. Whole-tree gate and package tests (post-merge)

```text
cd /work/bridge
go build ./...                                      # BUILD_RC=0
go vet ./...                                        # VET_RC=0
go test ./internal/keepersnap ./internal/diskalert ./internal/supplyread ./internal/bridgedb ./internal/laneinbox ./internal/lanelledger -count=1
# ok keepersnap, diskalert, supplyread, bridgedb, laneinbox, lanelledger ; TEST_CORE_RC=0
go test ./cmd/bridge ./internal/dash -count=1       # TEST_UI_RC=0
python3 -m unittest deploy.test_disk_retention deploy.test_disk_watermark_governor
# Ran 23 tests ... OK ; PY_DISK_TESTS_RC=0
python3 scripts/validate-lifecycle-registry.py
# GREEN registry=docs/lifecycle-registry.md rows=102 cap=42 dead-code=7 dual-write=13 kill-switch=18 shadow=14 workaround=8 ; VALIDATOR_RC=0
python3 scripts/validate-lifecycle-registry.py --self-test
# RED fixtures rejected, GREEN positive fixture ; VALIDATOR_SELFTEST_RC=0
```

## 5. Modified-module real cold-start smokes (exact command + raw rc)

All smokes use real built binaries / real entrypoint / real DB/CLI interfaces on fresh
temp directories; no production state was touched.

### 5.1 relay_agents true rows (modified relay/db/supplyread/keepersnap/dash path)
Module: `bridge db collect-dash` -> unified DB `relay_agents` -> `bridge snapshot` ->
`keepersnap.Collect` -> `supplyread.ReadRelayAgents`.

Command: `bash scripts/relay-agents-realrows-coldstart-smoke.sh`

```text
db_before=ABSENT
collect_round_1_rc=0
count relay_groups=3
count relay_agents=5
count pool_watermark=3
relay_agents_by_pool={"colab": 2, "kaggle": 1, "resident": 2}
reader relay_agents=... "status": "ok", "total": 5 ...
collect_round_2_rc=0
count_after_restart relay_agents=5
stale_reader relay_agents=... "status": "stale" (no counts)
prune_real={"deleted": 5, "remaining": 0}
post_prune_reader={"status": "no_data"}
RESULT=PASS relay_agents_realrows_coldstart
RELAY_AGENTS_SMOKE_RC=0
```

### 5.2 disk-alert multiwriter (modified diskalert/keepersnap/snapshot path)
Module: `bridge snapshot` -> `keepersnap.Collect` -> `diskalert.ReadConfig` ->
lane/status-file reconciliation.

Command: `bash scripts/acceptance/disk-alert-multiwriter-20261222/smoke.sh`

```text
build_rc=0
case=multiwriter-status-done snapshot_rc=0
case=multiwriter-status-done state=critical source=lane-inbox fallback=None reconciled=None latest_seq=2 marker=DISK-WATERMARK-CRITICAL-ALERT
assert_rc=0
case=same-writer-recovery-fallback snapshot_rc=0
case=same-writer-recovery-fallback state=ok source=status-file-recovery fallback=None reconciled=True latest_seq=1 marker=DISK-WATERMARK-RECOVERED
assert_rc=0
SMOKE_RC=0
DISK_MULTIWRITER_SMOKE_RC=0
```

### 5.3 owner cold-start real rows (beta owner/pipeline + merged tree)
Module: real `deploy/docker/entrypoint-reconciler-owner.sh` resident start -> real
`bridge` binary -> healthcheck -> DB table row verification.

Command: `bash scripts/reconciler-owner-coldstart-smoke.sh`

```text
db_before=ABSENT
resident_alive_after_tick=YES
healthcheck_rc=0
entrypoint_terminated_rc=0
counts: lanes=1 lane_events=1 lane_queue=1 lane_bindings=1 dynconc_ticks=1 dynconc_state=1 dynconc_metrics=4 changes=1 trains=1 pipeline_events=2
OWNER_COLDSTART_SMOKE_RC=0
```

### 5.4 pipeline cold-start real rows + escape switch
Module: `deploy/docker/entrypoint-reconciler-owner.sh` (`BRIDGE_RECONCILER_ONCE=1`)
-> real `bridge reconciler-owner status -json` / healthcheck; `BRIDGE_OWNER_PIPELINE=0`
escape on fresh DB.

Command: `bash scripts/pipeline-tables-realrows-coldstart-smoke.sh`

```text
owner_round1_rc=0
round1_count_lanes=1 lane_events=1 lane_queue=1 lane_bindings=1 changes=1 trains=1 pipeline_events=2
owner_round2_rc=0 owner_round3_rc=0 owner_round4_rc=0
read_status_counts={'changes': 1, ..., 'pipeline_events': 4, 'trains': 1}
healthcheck_rc=0
escape_command=deploy/docker/entrypoint-reconciler-owner.sh with BRIDGE_OWNER_PIPELINE=0
escape_rc=0 escape_count_changes=0 escape_count_trains=0 escape_count_pipeline_events=0
escape_switch=PASS
RESULT=PASS pipeline_tables_realrows_coldstart
PIPELINE_COLDSTART_SMOKE_RC=0
```

### 5.5 Next-train acceptance self-test (beta batch-2 schema integration)
Command: `python3 scripts/acceptance-next-train-20261222.py --self-test`

```text
SHAPE_A_CURRENT_PRODUCTION_RC=1   # designed: missing real rows => FAIL, not PASS
SHAPE_B_REAL_ROWS_RC=0            # 17 PASS / 0 FAIL / 0 UNKNOWN
SELFTEST=PASS acceptance_first_rc=1 real_rows_rc=0
ACCEPTANCE_SELFTEST_RC=0
```

## 6. Source branch deletion attempt (truthful result)

Command: `git push origin --delete fix/relay-keepersnap-rebase-beta-20261222`

```text
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
 - [deleted]         fix/relay-keepersnap-rebase-beta-20261222
DELETE_SOURCE_RC=0
```

Expected 403 was **not** observed: the broker accepted the delete and the branch is
gone from `ls-remote`. Reported as observed fact.

## 7. 全流程节 (resources / missing behavior / debts)

| Resource | Touched / action | If missing or unreadable |
|---|---|---|
| `/work/bridge` | Gate0 read/check + merge/test/smoke worktree | Missing or not git repo -> Gate0 BLOCKED, zero writes |
| broker `insteadOf` / `origin` | fetch beta/source, push task branch + beta once | Missing rewrite -> add GitHub->broker rewrite then isolated clone verify; still unreachable -> BLOCKED zero-write |
| `origin/beta` | pushed once `462076f..33067f6`; no force | If moved before push -> stop/reconcile against observed head; never force |
| `fix/next-train-merge-7773-beta-20261222` | checkpoint + settlement report branch | Push failure -> retry once, keep local immutable history, report blocked if still failing |
| `fix/relay-keepersnap-rebase-beta-20261222` | merge source; deletion attempted | Delete rc=0 (not 403); remote now absent |
| `docs/lifecycle-registry.md` | semantic union both sides | Validator RED -> fix before done; missing -> restore from source/beta, never drop rows |
| temp smoke fixtures under `/tmp/.pi/agent/sessions/tmp` | owner/relay_agents/disk/pipeline cold-start | Missing toolchain (Go/Python/SQLite) -> UNKNOWN, never PASS |
| unified DB `relay_agents` / disk alert lane/status file | read/write only in temp smoke fixtures | Missing/stale -> `no_data`/`stale`/UNKNOWN, no synthetic 0 |
| production deploy / `main` | untouched | Out of scope; not merged, not deployed |

Debts into PLAN: repo has no standalone PLAN file. The inherited source-lane debt
(passive `immutable=1` readers cannot see uncheckpointed WAL frames of a long-lived
writer) remains documented in `reports/relay-agents-realrows-20261222.md` §4; no new
unpaid debt was introduced by this merge. Registry cutover/expiry contracts are
registered in `docs/lifecycle-registry.md`.

## 8. 新问题

No blocking new issue. One factual deviation from the task's expected 403: source
branch deletion succeeded with rc=0 and the branch is gone. No production failure or
new regression observed; all post-merge smokes and tests are rc=0.
