# Pipeline queue/union merge settlement — 2026-12-22

Marker: `PIPELINE-QUEUE-UNION-DONE`
Lane: `fix/pipeline-queue-union-20261222`

## Goal and result

Resolve the P0 owner reconciliation conflict between:

- `7727` `fix/queue-bindings-prod-rows-20261222` @ `febb697fab28f527cee82ed3109e2997e1b40543`
- `7741` `fix/pipeline-tables-owner-b-20261222` @ `1db40fb33f6e42aa149efd2903f658b7968851d5`
- Registry consistency branch `7761` `fix/lifecycle-registry-audit-fix-20261222` @ `782416fe6d086ead63060113aedc86313a10ab63`

The branch is based on `febb697f`, merges `1db40fb3` with `--no-ff` in an isolated worktree, and then merges `782416fe` cleanly for `docs/lifecycle-registry.md` registry consistency. The owner now writes the semantic union: `lanes`, `lane_events`, `lane_queue`, `lane_bindings`, `dynconc_ticks`, `dynconc_state`, `dynconc_metrics`, `changes`, `trains`, `pipeline_events`. Both escape switches (`BRIDGE_OWNER_MATERIALIZE=0` and `BRIDGE_OWNER_PIPELINE=0`) survive independently.

Only `fix/pipeline-queue-union-20261222` was pushed. No deploy, no push to `beta`/`main`.

## Gate0

Exact check performed in the isolated worktree container:

```sh
hostname
test -d /work && echo /work_exists
git -C /work/bridge rev-parse --is-inside-work-tree
df -h /work
git -C /work/bridge config --get-regexp '^url\..*\.insteadof$'
git -C /work/bridge remote get-url origin
```

Observed output:

```text
hostname=dc3824eeca06
/work_exists
true
overlay         108G  3.7G  105G   4% /
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
```

Verdict: PASS. Hostname is not the control-plane `hcss-ecs-47d5`, `/work` exists and `/work/bridge` is a git repository, the GitHub remote is broker-rewritten via `insteadOf` to `code.stickland.top`, and disk has 105G available. No anonymous direct github.com access or credential value logging/copying was used.

## Conflict resolution (semantic union)

The isolated worktree merge conflicted in exactly eight reconciler-owner files; both branches' behavior was kept in every file.

1. `cmd/bridge/reconciler_owner.go`: both flags (`-materialize-queue-bindings` / `-materialize-pipeline`) and both env defaults survive; status counts include queue/bindings, pipeline three tables, and `dynconc_metrics` (`lanes`, `lane_events`, `lane_queue`, `lane_bindings`, `dynconc_ticks`, `dynconc_state`, `dynconc_metrics`, `changes`, `trains`, `pipeline_events`) in JSON and text output.
2. `deploy/docker/entrypoint-reconciler-owner.sh`: validates both `BRIDGE_OWNER_MATERIALIZE` and `BRIDGE_OWNER_PIPELINE` fail-closed, maps them to both CLI flags, logs `materialize=%s pipeline=%s`.
3. `deploy/docker/healthcheck-reconciler-owner.sh`: parses/enforces both switches; checks `lane_queue`/`lane_bindings` when materialize is required and `changes`/`trains`/`pipeline_events` when pipeline is required; each escape only relaxes its own tables; invalid switch values fail closed.
4. `deploy/systemd/bridge-reconciler-owner.service`: Description covers the union table set and both `Environment=BRIDGE_OWNER_MATERIALIZE=1` and `Environment=BRIDGE_OWNER_PIPELINE=1` are present.
5. `deploy/docker/compose.control.yml`: deduplicated `BRIDGE_OWNER_MATERIALIZE` and retained/added `BRIDGE_OWNER_PIPELINE: "${BRIDGE_OWNER_PIPELINE:-1}"`.
6. `deploy/docker/control.env.example`: documents both escape switches.
7. `deploy/docker/README.control-compose.md`: documents the union table set and both escapes/healthy-idle behavior.
8. `deploy/test_reconciler_owner_deploy.py`: asserts both switches in compose/systemd/env docs, CLI flags, `pipeline=false` escape, invalid values for both switches, and zero-row rejection for queue/bindings plus all three pipeline tables.

Additional union-support changes:

- Regenerated `deploy/docker/containers.spec.json` with `python3 deploy/generate_container_spec.py` so the spec includes both env keys and a current content hash.
- Extended `scripts/reconciler-owner-coldstart-smoke.sh` to check all ten union tables.
- Extended `scripts/pipeline-tables-realrows-coldstart-smoke.sh` with a dispatch ledger fixture so the default dual-writer path writes real `lane_queue`/`lane_bindings` rows too, and asserts pipeline escape zero writes.
- Merged `7761` (`782416fe`) for registry documentation consistency; `reports/lifecycle-registry-audit-fix-20261222.md` and `reports/lifecycle-registry-env-b-20261222.md` are present from that branch.

## Acceptance gates — exact commands and return codes

All commands run in `/work/bridge-wt-union` at code commit `9a02ebc79764114355e94400e870d06076ca3352` (the settlement report commit is added after this verification).

### Whole-tree build/vet and key package tests

```sh
go build ./...
# rc=0

go vet ./...
# rc=0

go test ./cmd/bridge ./internal/bridgedb ./internal/lanelledger
# rc=0
# ok  github.com/stickland1101/bridge/cmd/bridge        57.998s
# ok  github.com/stickland1101/bridge/internal/bridgedb (cached)
# ok  github.com/stickland1101/bridge/internal/lanelledger (cached)
```

### Deploy form / generated spec / entrypoint contract tests

```sh
python3 deploy/test_reconciler_owner_deploy.py
# rc=0
# Ran 17 tests in 1.752s
# OK

python3 deploy/test_deploy_agent.py
# rc=0
# Ran 19 tests in 1.074s
# OK

python3 deploy/test_owner_entrypoint_race_a.py
# rc=0
# Ran 8 tests in 0.560s
# OK
```

### Cold-start real-row smokes (real binary / entrypoint / healthcheck)

```sh
bash scripts/queue-bindings-realrows-coldstart-smoke.sh
# rc=0
# RESULT=PASS queue_bindings_realrows_coldstart
# rows: lane_queue=('disp-queue-realrows-20261222', 'disp-queue-realrows-20261222', 'lane-queue-realrows-20261222', 'dispatched')
#       lane_bindings=('lane-queue-realrows-20261222', 'reconciler-owner:lane-queue-realrows-20261222', 1, '')
# restart keeps lane_queue=1 lane_bindings=1 lease_epoch=1 (no duplicates)

bash scripts/reconciler-owner-coldstart-smoke.sh
# rc=0
# entrypoint_default_resident_pid=... resident_alive_after_tick=YES healthcheck_rc=0 entrypoint_terminated_rc=0
# counts: lanes=1 lane_events=1 lane_queue=1 lane_bindings=1 dynconc_ticks=1
#         dynconc_state=1 dynconc_metrics=4 changes=1 trains=1 pipeline_events=2
# real rows printed for all ten tables

bash scripts/queue-bindings-prod-rows-deploy-smoke.sh
# rc=0
# PASS compose/systemd/containers.spec/docs materialize assertions
# entrypoint[on]_rc=0 counts[on] lanes/events/ticks/queue/bindings >=1
# entrypoint[off]_rc=0 counts[off] lane_queue=0 lane_bindings=0
# healthcheck[on_zero_queue]_rc=1 fail-closed; healthcheck[off_zero_queue]_rc=0 healthy-idle
# RESULT=PASS queue_bindings_deploy_contract

bash scripts/pipeline-tables-realrows-coldstart-smoke.sh
# rc=0
# owner round1 rc=0 -> empty DB produces real lanes/lane_events/lane_queue/lane_bindings/
#   dynconc_ticks/dynconc_state/dynconc_metrics/changes/trains/pipeline_events rows
# read_status_counts=10 keys all >=1 (lanes=1 lane_events=1 lane_queue=1 lane_bindings=1
#   dynconc_ticks=4 dynconc_state=1 dynconc_metrics=16 changes=1 trains=1 pipeline_events=4)
# healthcheck_rc=0
# escape_command=entrypoint with BRIDGE_OWNER_PIPELINE=0
# escape_rc=0 escape_count_lane_queue=1 escape_count_lane_bindings=1
# escape_count_changes=0 escape_count_trains=0 escape_count_pipeline_events=0 escape_switch=PASS
# RESULT=PASS pipeline_tables_realrows_coldstart
```

Exact pipeline smoke observed escape log line:

```text
reconciler-owner: starting mode=shadow db=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.yizMUA/escape/state/bridge.db interval=60s materialize=true pipeline=false
reconciler-owner shadow tick: db=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.yizMUA/escape/state/bridge.db lanes=1 lane_events=1 changes=0 trains=0 pipeline_events=0 tick=dyn-1797900777103-31fb29f551ac desired=13 clamped=13 errors=0 mode=shadow
```

## ls-remote self-check

Command and observed output at code commit `9a02ebc7` before this report commit:

```sh
git ls-remote origin refs/heads/fix/pipeline-queue-union-20261222 \
  refs/heads/fix/queue-bindings-prod-rows-20261222 \
  refs/heads/fix/pipeline-tables-owner-b-20261222 \
  refs/heads/fix/lifecycle-registry-audit-fix-20261222
# 782416fe6d086ead63060113aedc86313a10ab63	refs/heads/fix/lifecycle-registry-audit-fix-20261222
# 9a02ebc79764114355e94400e870d06076ca3352	refs/heads/fix/pipeline-queue-union-20261222
# 1db40fb33f6e42aa149efd2903f658b7968851d5	refs/heads/fix/pipeline-tables-owner-b-20261222
# febb697fab28f527cee82ed3109e2997e1b40543	refs/heads/fix/queue-bindings-prod-rows-20261222
```

Self-check: pushed head `9a02ebc7` != base `febb697f`; `git rev-list --count febb697f..HEAD` = `11` (>0 unique commits); two merge commits (`fad11c98` for 7741 and `66d9d5e6` for 7761) are in history. The settlement-report commit adds one more unique commit; the final pushed head is re-checked with the same command after the report push.

## Modified-module smoke summary (real start, key paths, real interfaces)

- Real owner process started via `deploy/docker/entrypoint-reconciler-owner.sh` both `-once` and resident modes; resident stayed alive, healthcheck returned rc=0, SIGTERM cleanup returned rc=0.
- Real SQLite writes verified by direct queries for all ten tables, including both previously conflicting writer outputs (`lane_queue`/`lane_bindings` and `changes`/`trains`/`pipeline_events` plus `dynconc_metrics`).
- Real status reader (`bridge reconciler-owner status -json`) returned `status=ok`, `fresh=true`, and all ten counts >=1.
- Real healthcheck fail-closed on missing queue/bindings or pipeline rows and healthy-idle with the corresponding escape switch.
- Real CLI/deploy interfaces exercised by Python tests for compose/systemd/containers.spec/env docs/CLI flag mapping.

## New problems

1. **Dual-writer one-time feedback transition (observed, contained).** With both writers on, the first tick materializes `lane_queue`/`lane_bindings`; on the next tick `SyncQueueFromUnified` reads that owner-written queue row and mirrors `ticket_id`/`model` metadata into the lane, producing one `change_updated` and one `train_updated` pipeline event (`pipeline_events` 2 -> 4). Cardinality stays 1/1/1, event keys are unique, and round3/round4 are exact no-ops. The pipeline smoke now asserts cardinality plus round3/round4 stability instead of falsely assuming round2 is the first stable tick. This is a product/contract debt: the Go unit fixture uses a missing dispatch ledger and therefore does not cover the both-writers same-lane feedback path.
2. **Owner status count list omitted `dynconc_metrics`.** Although the healthcheck and requirement expect `dynconc_metrics`, both original branches omitted it from the status `counts` map/print. Fixed in the union commit (`9a02ebc7`) and verified by the pipeline smoke JSON/count check.
3. **Pipeline smoke fixture timestamp/state issue.** The original old timestamp fixture triggered zombie/stalled transitions and the single done inbox event left the lane in a state that caused non-idempotent pipeline updates. Added a milestone event with current-time dispatch fixture and verified convergence (see above).
4. **Broker push transient HTTP 502.** The first push through the broker returned HTTP 502; a retry succeeded (`66d9d5e6..9a02ebc7` pushed later as well). No credential values were logged or copied.
5. **Prior session migration damage to old worktree.** The earlier `/work/bridge-wt-union` lost its `.git` (only `.bridge-preserve/8aa4c52e/` remained, with a suspicious whole-file-removal `work.patch`). It was not trusted or force-applied; a fresh isolated worktree was created from `/work/bridge` and remote branch heads, and the union was rebuilt cleanly. The `.bridge-preserve` bundle was left untouched.
6. **No top-level PLAN file.** Only `docs/codeg-spec-credential-cleanup-plan-20261221.md` and `reports/dash-three-pool-implementation-plan-20261203.md` exist; neither was modified.

## Resources touched / What if absent / Debts into PLAN

### Resources touched

- `/work/bridge-wt-union`: isolated worktree on `fix/pipeline-queue-union-20261222`; source of commits `fad11c98`, `66d9d5e6`, `9a02ebc7`, and this report commit.
- `/work/bridge`: main repository used only for worktree operations/local refs/fetch; no beta/main push, no deploy.
- Broker-backed remote `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; only the task branch was pushed.
- Existing `.bridge-preserve` recovery directory left untouched.
- Temporary fixture directories under `/tmp/.pi/agent/sessions/tmp/` and logs under `/tmp/gate-*.log`, `/tmp/smoke-*.log` (disposable test artifacts).
- New report file `reports/pipeline-queue-union-20261222.md` (this file). No credentials/secrets written to repo, logs, or report.

### What if absent

- **Capability broker/credentials absent**: fetch/push must fail closed; never fall back to anonymous direct github.com. Locally committed work remains recoverable from the worktree/branch until broker access returns.
- **Isolated worktree absent or lost again**: recreate from `/work/bridge` with `git fetch origin` for the three branch heads and `git worktree add -b fix/pipeline-queue-union-20261222`; do not blindly apply `.bridge-preserve/*/work.patch` because its headers can represent whole-file removals from a missing-`.git` workspace.
- **`/work/bridge` missing or not a git repo**: Gate0 must BLOCK with zero writes and lane notification; do not attempt to reconstruct from an arbitrary directory.
- **Go/Python/SQLite toolchain absent**: acceptance cannot be claimed; mark UNKNOWN, do not substitute PASS.

### Debts into PLAN

1. Add a Go integration test covering default dual materialization on a single fixture with dispatch ledger + inbox, explicitly documenting/accepting or eliminating the one-time `SyncQueueFromUnified` metadata feedback update. If product wants strict tick2+ stability, adjust owner materialization/metadata sync so materialized queue rows do not cause lane metadata rewrite after first tick.
2. Keep status-reader consumers/docs aligned with the now-enforced `dynconc_metrics` count key (owner JSON/text status, healthcheck, deploy tests).
3. Reconcile historical branch reports (`reports/pipeline-tables-owner-b-20261222.md`, `reports/queue-bindings-prod-rows-20261222.md`) with the union behavior (both writers on by default, dual escapes) when next updating lifecycle documentation; 7761 registry docs are already merged here.
4. No top-level PLAN file exists in this repo; if the project adopts one, carry the above items plus the worktree recovery/preservation note into it.
