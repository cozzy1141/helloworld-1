# Pipeline tables owner B: changes / trains / pipeline_events real writer (2026-12-22)

Lane: `fix-pipeline-tables-owner-b-20261222` (branch `fix/pipeline-tables-owner-b-20261222`)
Marker: `PIPELINE-TABLES-OWNER-B-DONE`
Repo: `bridge`
Base checkpoint: `ea0321c4` (`feat(schema): add timestamp migration for changes/trains/pipeline_events`)
Frozen beta: `176a35c2` untouched; this branch is push-only (no merge to beta/main, no deploy).

## 1. Gate0 (positive checks)

- Host `d07ce4859253`, not control-plane `hcss-ecs-47d5`; `/work` exists and `/work/bridge` is a git repo.
- Worktree `/work/wt-pipeline-tables-owner-b` based on `ea0321c4`; remote routed through `insteadOf` to `code.stickland.top` broker; credentials only via capability broker env (no values read/logged/copied).
- `df` on work volume: 108G size / 106G available before work.
- `lane_notify start` sent before changes; checkpoints pushed and verified with `ls-remote`.

## 2. Schema facts (already in base checkpoint `ea0321c4`, verified here)

- Migration ID `20261221214736_pipeline_tables` (timestamp form, no numeric-version collision); `CurrentSchemaVersion = pipelineTablesSchemaVersion = 14`.
- Tables: `changes`, `trains`, `pipeline_events` (append-only history with `event_id INTEGER PRIMARY KEY AUTOINCREMENT`, `event_key TEXT NOT NULL UNIQUE`, `created_at_ms`), plus supporting indexes.
- `schema_verify.go` registers all three tables; migration downgrade tests in `schema_v9_test.go` drop them and remove ledger row `20261221214736_pipeline_tables`.
- Whole-tree schema tests passed (`go test ./internal/bridgedb -count=1`, rc=0).

## 3. Implementation on this lane

### 3.1 Reusable writer/reader/reconciliation (single source of truth)

`internal/bridgedb/pipeline.go` (new):

- Types `PipelineChange`, `PipelineTrain`, `PipelineEvent`, `PipelineObservation`, `PipelineWriteResult`, `PipelineSnapshot`, `PipelineReconcileResult`; source constant `PipelineSourceOwner = "reconciler-owner"`.
- `RecordPipelineObservation`: one transaction writes/updates `changes` + `trains`, appends history to `pipeline_events`; timestamps never regress (`minPositive64` for created, stale updates ignored); deterministic event keys `owner:change:<id>:observed|update:<digest>`, `owner:train:<id>:observed|update:<digest>`; SHA-256 24-hex digest over old/new material fields.
- `AppendPipelineEvent`: idempotent by `event_key` when content matches; returns `ErrConflict` if the same key is reused with different content, so history cannot be rewritten.
- `GetPipelineChange`, `GetPipelineTrain`, `ListPipelineChanges/Trains/Events`, `PipelineSnapshot` reader API.
- `ReconcilePipeline`: compares `lanes` against projections; detects missing changes/trains, missing change/train observed events, `lanes.state <> changes.state` mismatches, orphan pipeline events; `OK` only when every list is empty.
- Unit tests `internal/bridgedb/pipeline_test.go`: idempotency/no duplicate history, immutable history/conflict on key rewrite, stale timestamp/state never regresses, missing/mismatch reconciliation.

`internal/lanelledger/pipeline.go` (new):

- `materializePipeline` maps each reconciled lane to one observed change (`change_id = lane_id`) and one observed train (`train_id = "train:"+lane_id`), phase fixed to `observed`, source `reconciler-owner`, state = canonical lane state; `deployed_at_ms` set only when lane state is `deployed` (no fabricated merge/deploy semantics).
- Metadata includes dispatch/ticket/session/model/task_class/failure_class.
- Runs `ReconcilePipeline` at the end of the same pass and appends any violation to the tick error list (not silently ignored).

`internal/lanelledger/reconcile.go`: `ReconcileOptions.MaterializePipeline`; `ReconcileLanes` calls `materializePipeline` after queue/binding materialization in the same pass.

### 3.2 Real owner/deploy wiring (not shadow-only wiring)

- `cmd/bridge/reconciler_owner.go`:
  - flag `-materialize-pipeline` default `envBool("BRIDGE_OWNER_PIPELINE", true)`.
  - pass `MaterializePipeline` into `runOwnerReconcile`.
  - shadow tick count loop now covers 7 tables and logs `changes=%d trains=%d pipeline_events=%d`; status JSON counts include the three pipeline tables.
- `deploy/docker/compose.control.yml`: reconciler-owner service comment updated; passes `BRIDGE_OWNER_MATERIALIZE: "${BRIDGE_OWNER_MATERIALIZE:-1}"` and `BRIDGE_OWNER_PIPELINE: "${BRIDGE_OWNER_PIPELINE:-1}"`; healthcheck comment now says seven tables non-empty.
- `deploy/systemd/bridge-reconciler-owner.service`: description updated and `Environment=BRIDGE_OWNER_MATERIALIZE=1`, `Environment=BRIDGE_OWNER_PIPELINE=1`.
- `deploy/docker/entrypoint-reconciler-owner.sh`: documents seven tables; validates both switches (invalid fails rc=2 before bridge start).
- `deploy/docker/healthcheck-reconciler-owner.sh`: default requires positive rows for `lanes`, `lane_events`, `dynconc_ticks`, `dynconc_state`, `changes`, `trains`, `pipeline_events` (plus `dynconc_metrics`); when `BRIDGE_OWNER_PIPELINE` is explicitly off, skips only the three pipeline-table row requirements so the escape switch leaves the container healthy; invalid switch fails closed.
- `deploy/docker/control.env.example`, `deploy/docker/README.control-compose.md`: document the pipeline tables and both escape switches (including healthcheck behavior).
- `deploy/test_reconciler_owner_deploy.py`: pins compose/systemd env, requires pipeline counts in healthcheck good fixture, rejects zero `changes`/`trains`/`pipeline_events`, tests escape-off healthcheck pass and invalid-switch fail-closed, and entrypoint invalid-switch rejections. 12 tests pass.

## 4. Test-first acceptance and module smoke

### 4.1 Go tests (exact commands + raw rc)

```
$ cd /work/wt-pipeline-tables-owner-b
$ go test ./internal/bridgedb ./internal/lanelledger ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb   22.600s
ok  github.com/stickland1101/bridge/internal/lanelledger 8.615s
ok  github.com/stickland1101/bridge/cmd/bridge           61.539s
GO_TEST_RC=0
```

Targeted tests covering this feature:

- `TestPipelineObservationIdempotentAndImmutableHistory` (bridgedb): first write 2 events; replay 0 events; state transition appends 2 new events without changing earlier rows; stale observation ignored; same-key conflict returns `ErrConflict`; final event payload remains original.
- `TestPipelineReconcileDetectsMissingAndStateMismatch` (bridgedb): missing change detected; complete projection OK; lane state change detected as mismatch; transitioned projection OK with 4 events.
- `TestReconcilerOwnerMaterializesPipelineDefaultOnAndIdempotent` (cmd/bridge): cold DB absent + inbox lane -> round 1 writes lanes/changes/trains=1 and 2 events with branch/commit/marker; round 2 same counts and no new history; reconcile OK.
- `TestReconcilerOwnerPipelineEscapeSwitch` (cmd/bridge): `BRIDGE_OWNER_PIPELINE=0` still writes baseline lane row and writes zero pipeline rows.

### 4.2 Whole-tree gate

```
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

### 4.3 Deploy contract test

```
$ python3 deploy/test_reconciler_owner_deploy.py
............
----------------------------------------------------------------------
Ran 12 tests in 3.076s
OK
DEPLOY_TEST_RC=0
```

### 4.4 Real cold-start real-row smoke (empty dir, real entrypoint + binary)

Script: `scripts/pipeline-tables-realrows-coldstart-smoke.sh` (executable).
It starts from an empty temp dir with `bridge.db` absent, runs the real
`deploy/docker/entrypoint-reconciler-owner.sh` with
`BRIDGE_RECONCILER_ONCE=1` and the real built `bridge` binary, reads rows with
`sqlite3`, calls reader `bridge reconciler-owner status -json`, runs the real
healthcheck, then repeats a second owner round and exercises
`BRIDGE_OWNER_PIPELINE=0` on a separate fresh DB.

```
$ bash scripts/pipeline-tables-realrows-coldstart-smoke.sh
SCRIPT_RC=0
fixture_work=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.NFgmOI
db_before=ABSENT
owner_round1_command=deploy/docker/entrypoint-reconciler-owner.sh (BRIDGE_RECONCILER_ONCE=1 env form)
owner_round1_rc=0
--- raw log round1 ---
reconciler-owner: starting mode=shadow db=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.NFgmOI/state/bridge.db interval=60s
reconciler-owner shadow tick: db=/tmp/.pi/agent/sessions/tmp/pipeline-tables-realrows.NFgmOI/state/bridge.db lanes=1 lane_events=1 changes=1 trains=1 pipeline_events=2 tick=dyn-1797892880251-358bb9f43f21 desired=13 clamped=13 errors=0 mode=shadow
--- end raw log round1 ---
round1_count_lanes=1
round1_count_changes=1
round1_count_trains=1
round1_count_pipeline_events=2
round1_row_changes=('lane-pipeline-realrows-20261222', '', 'fix/pipeline-smoke-20261222', 'lane-pipeline-realrows-20261222', '0123456789abcdef0123456789abcdef01234567', 'PIPELINE-SMOKE-DONE', 'running', 'reconciler-owner', ..., ...)
round1_row_trains=('train:lane-pipeline-realrows-20261222', 'lane-pipeline-realrows-20261222', '', 'fix/pipeline-smoke-20261222', 'lane-pipeline-realrows-20261222', '0123456789abcdef0123456789abcdef01234567', 'PIPELINE-SMOKE-DONE', 'running', 'observed', 'reconciler-owner')
round1_rows_pipeline_events=[(1, 'owner:change:lane-pipeline-realrows-20261222:observed', ..., 'change_observed', '', 'running', 'reconciler-owner'), (2, 'owner:train:train:lane-pipeline-realrows-20261222:observed', ..., 'train_observed', '', 'running', 'reconciler-owner')]
owner_round2_command=deploy/docker/entrypoint-reconciler-owner.sh (BRIDGE_RECONCILER_ONCE=1 env form)
owner_round2_rc=0
round2_count_lanes=1
round2_count_changes=1
round2_count_trains=1
round2_count_pipeline_events=2
read_status_counts={'changes': 1, 'dynconc_state': 1, 'dynconc_ticks': 2, 'lane_events': 1, 'lanes': 1, 'pipeline_events': 2, 'trains': 1}
healthcheck_rc=0
escape_command=deploy/docker/entrypoint-reconciler-owner.sh with BRIDGE_OWNER_PIPELINE=0
escape_rc=0
reconciler-owner shadow tick: ... lanes=1 lane_events=1 changes=0 trains=0 pipeline_events=0 ... errors=0 mode=shadow
escape_count_lanes=1
escape_count_changes=0
escape_count_trains=0
escape_count_pipeline_events=0
escape_switch=PASS
escape_healthcheck_rc=0
RESULT=PASS pipeline_tables_realrows_coldstart
```

Existing owner cold-start smoke regression also passed after wiring:

```
$ bash scripts/reconciler-owner-coldstart-smoke.sh
OWNER_COLDSTART_SMOKE_RC=0
resident_alive_after_tick=YES
healthcheck_rc=0
entrypoint_terminated_rc=0
reconciler-owner shadow tick: ... lanes=1 lane_events=1 changes=1 trains=1 pipeline_events=2 ... mode=shadow
count lanes=1
count lane_events=1
count dynconc_ticks=1
count dynconc_state=1
count dynconc_metrics=4
```

## 5. Full-flow section

### Touched resources and failure behavior

| Resource | Touched by | If absent / unavailable |
|---|---|---|
| `changes` / `trains` / `pipeline_events` tables (schema v14, migration `20261221214736_pipeline_tables`) | `RecordPipelineObservation` writes projection + history in one transaction; `PipelineSnapshot`/status read; `ReconcilePipeline` verifies; owner writes every default tick | Schema missing/old -> migration fails or verify fails; reconciliation reports missing tables/mismatches as tick errors; healthcheck fails closed on zero rows. |
| Existing `lanes` table as source truth | `materializePipeline` projects `lane_id`, branch, head, marker, state, timestamps, metadata | If no lanes -> no fabricated pipeline rows; reconciliation checks missing changes/trains per lane. |
| `internal/lanelledger` reconcile pass | `ReconcileLanes` option `MaterializePipeline`, runs after queue/bindings in same pass | Option off via `BRIDGE_OWNER_PIPELINE=0`/flag -> pipeline rows not written; baseline owner still runs. Invalid switch -> entrypoint exits 2 before bridge. |
| Owner CLI/compose/systemd/entrypoint/healthcheck | flag + env wiring, tick/status counts/logs, deploy contract tests | Missing compose env/service/entrypoint/healthcheck -> deploy tests fail; missing/disabled owner leaves zero rows and healthcheck unhealthy (unless deliberately disabled). |
| `pipeline_events` immutability | unique `event_key`, deterministic observed/update keys, conflict on key rewrite, no delete/update API | Duplicate observation is no-op; attempted key rewrite returns `ErrConflict`; history rows remain unchanged (tested). |
| `BRIDGE_OWNER_PIPELINE=0` escape hatch | entrypoint validation + owner flag + healthcheck skip of pipeline row requirement | Explicit off: no pipeline rows, lane baseline still written, healthcheck remains healthy when baseline fresh/nonempty; invalid value fails closed. |
| Existing lane-inbox fixture in smoke | seeds one lane with done event branch/commit/marker/model | Smoke fails if inbox absent/empty; no production rows fabricated. |
| Local git worktree/state volume | branch commits/push; smoke temp DB only | No production `bridge.db` or beta/main touched; deploy/merge explicitly out of scope. |

### PLAN debts

1. **Merge/deploy promotion semantics**: owner currently only observes and writes state/phase=`observed`; promotion of `changes`/`trains` to merged/deployed phases, train ordering and deployment records are not implemented beyond mirroring lane state and `deployed_at_ms` when lane is `deployed`. Decide promotion owner and add tests before claiming end-to-end change/train lifecycle.
2. **Batch-1 delete-merged auto wire-in**: the trusted delete-merged endpoint on a parallel branch previously failed closed for auto mode because no changes/trains schema existed; these tables now exist here, but its auto mode is not wired to `trains` in this lane. A follow-up must add change_id/train_id validation and tests without weakening its repo whitelist/ancestry gates.
3. **Retention/archival policy for append-only history**: `pipeline_events` has no retention/compaction policy; decide whether archive/export is needed separately (never rewrite existing rows).
4. **JSON API/dashboard reader**: current reader is CLI status counts + `PipelineSnapshot` Go API; no HTTP endpoint/UI was requested or added. Add if dash needs list/detail views.
5. **Owner metadata enrichment**: `repo` remains whatever lane truth carries (empty for inbox-only fixtures); if promotion requires repo/PR metadata, fill from a trusted lane/dispatch source rather than guessing in owner.
6. **Healthcheck switch coverage for `BRIDGE_OWNER_MATERIALIZE`**: healthcheck currently checks lane_queue/lane_bindings? It does not require queue/bindings rows (only lanes/lane_events/dynconc/pipeline), so the materialize switch does not affect healthcheck requirements today; if queue/bindings are later made mandatory, add matching escape-aware check just like pipeline.

## 6. New problems

- No unresolved production defects found in this lane.
- Encountered during implementation and fixed in-lane: the initial pipeline healthcheck required the three pipeline tables unconditionally, which would make the deliberate `BRIDGE_OWNER_PIPELINE=0` escape hatch leave the service unhealthy. Fixed in `healthcheck-reconciler-owner.sh` to skip only pipeline row requirements when the switch is explicitly off, with fail-closed invalid values and deploy tests/smoke proving both paths.
- Fixture note: a dispatch-ledger fixture caused legitimate `dispatching -> running` reconciliation state transitions across rounds; the pipeline idempotency test/smoke uses an inbox-only lane so it deterministically proves no duplicate history after convergence.
- No credentials were logged, read, or committed; no anonymous github.com access; no `--no-filter`/`--unshallow`/`--find-object`; no merge to beta/main and no deploy performed.
