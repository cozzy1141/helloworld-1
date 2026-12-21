# Queue bindings real rows — 2026-12-22

Task: `fix/queue-bindings-realrows-20261222`
Branch base: `2fc3e39c8fd111998f2e4d8f648d9d6ce2f83f21` (`origin/main`)
Marker: `QUEUE-BINDINGS-REALROWS-DONE`
Scope: resident reconciler-owner writes real `lane_queue` and `lane_bindings`
rows by default, with an explicit escape switch. Branch only; no merge to
`beta`, no deploy, no production write.

## 1. Root cause (evidence, not guess)

Production `bridge.db` had growing `lanes`, `lane_events`, `dynconc_ticks`
(2425 / 11737 / 34 at the 02:21 check) but `lane_queue=0` and
`lane_bindings=0`, so the canary judge stayed `FAIL`/`UNKNOWN`.

1. `lanelledger.ReconcileLanes` only mirrored queue state: `SyncQueueFromUnified`
   reads existing `bridge.db` `lane_queue` rows, and `QueueEntriesFromLegacyStore`
   mirrors legacy queue rows into `lanes`/`lane_events`. Neither path creates a
   row in `bridge.db` `lane_queue`.
2. `bridgedb.EnqueueLane` had **zero production callers** (`rg 'EnqueueLane\('`
   only matched its definition and tests). The `laneq` unified mirror is
   shadow-gated (`UnifiedPath`, `WriteEnabledFor("lane_queue")`,
   `BRIDGE_DB_WRITE=0`, and no `BRIDGE_DB_*` keys in `control.env.example`), so
   even a live legacy enqueue did not produce a unified `lane_queue` row.
3. `mailbox.BindLane` / `RebindLane` had **zero production callers** (only
   tests/scripts/docs). The owner never called the mailbox binding API, so
   `lane_bindings` stayed empty.
4. `scripts/owner-entrypoint-race-a-smoke.sh` manually seeded `lane_queue` and
   `lane_bindings`, masking the missing writer in prior owner smoke proof.

## 2. Fix

Added one owner-side materialization pass, reusing existing modules/APIs without
rewriting them:

- `internal/lanelledger/materialize.go`
  - reads legacy lane-queue tickets read-only and mirrors them with existing
    `bridgedb.UpsertLaneTicket` (`legacy_mirror` authority), preserving
    `ticket_id`/`dispatch_id`.
  - scans the dispatch ledger (`started`/`accepted`/`turn_retry`/`ask`/terminal)
    and materializes observed tickets/dispatch states; no prompt body is stored,
    only existing safe payload fields (`external_id`, `prompt_sha256`).
  - falls back to a lane snapshot when a lane has `dispatch_id` but its dispatch
    ledger is rotated/missing.
  - opens the existing mailbox store on the same DB and writes idempotent
    `BindLane` rows for every reconciled lane, reusing existing metadata lease
    (`lease_id`, `row.Lease`, `lease_host`/`lease`) or a stable
    `reconciler-owner:<lane>` fallback. Existing same-lease bindings are not
    rewritten, so restart does not bump `lease_epoch`.
  - never clobbers native `lane_queue` rows (`EnqueueLane` authority guard).
- `internal/lanelledger/reconcile.go`: new opt-in
  `ReconcileOptions.MaterializeQueueBindings`, invoked at the end of
  `ReconcileLanes` so it sees lanes imported from legacy queue/dispatch/tasks.
- `cmd/bridge/reconciler_owner.go`: `-materialize-queue-bindings` flag and env
  `BRIDGE_OWNER_MATERIALIZE`, **default true**. Escape switch:
  `BRIDGE_OWNER_MATERIALIZE=0` or `-materialize-queue-bindings=false`.
- `internal/mailbox/bindings.go`: exported read-only `LookupBinding` helper for
  idempotency checks.
- `deploy/docker/entrypoint-reconciler-owner.sh`: documentation comment updated
  for the default-on materialization and escape switch.
- `scripts/owner-entrypoint-race-a-smoke.sh`: seed uses `INSERT OR REPLACE` so
  the smoke still tests non-regression now that the owner writes those rows.
- Tests: `cmd/bridge/reconciler_owner_materialize_test.go`,
  `internal/lanelledger/materialize_test.go`.

This is default-on production wiring, not shadow-only behavior.

## 3. Acceptance — RED baseline

Required first failing fixture was committed before the fix:
`7d6fe70 test(queue-bindings): add failing cold-start realrows fixture`.

Baseline binary run (captured in this task before implementation):

```
$ BRIDGE_BIN=/tmp/bridge-queue-bindings-baseline bash scripts/queue-bindings-realrows-coldstart-smoke.sh
fixture_work=/tmp/.pi/agent/sessions/tmp/queue-bindings-realrows.GIlgGG
db_before=ABSENT
owner_round_1_rc=0
reconciler-owner shadow tick: db=.../bridge.db lanes=1 lane_events=1 tick=dyn-... desired=9 clamped=9 errors=0 mode=shadow
count lanes=1
count lane_events=1
count dynconc_ticks=1
count lane_queue=0
count lane_bindings=0
FAIL: lane_queue has 0 rows after one owner round on empty DB
FIXTURE_RC=1
```

This is a real deploy-form entrypoint cold start on an absent DB with one owner
round; `lanes`/`lane_events`/`dynconc_ticks` are real, queue/bindings are zero.

## 4. Acceptance — GREEN after fix

### Real-binary cold-start fixture (required fixture)

```
$ BRIDGE_BIN=/tmp/bridge-queue-bindings-fixed bash scripts/queue-bindings-realrows-coldstart-smoke.sh
fixture_work=/tmp/.pi/agent/sessions/tmp/queue-bindings-realrows.Deqvay
db_before=ABSENT
owner_round_1_rc=0
reconciler-owner: starting mode=shadow db=.../state/bridge.db interval=60s
reconciler-owner shadow tick: db=.../state/bridge.db lanes=1 lane_events=1 tick=dyn-1797878365146-7014b52e3e5c desired=9 clamped=9 errors=0 mode=shadow
count lanes=1
count lane_events=1
count dynconc_ticks=1
count lane_queue=1
count lane_bindings=1
row lane_queue=('disp-queue-realrows-20261222', 'disp-queue-realrows-20261222', 'lane-queue-realrows-20261222', 'dispatched')
row lane_bindings=('lane-queue-realrows-20261222', 'reconciler-owner:lane-queue-realrows-20261222', 1, '')
owner_round_2_rc=0
reconciler-owner: starting mode=shadow db=.../state/bridge.db interval=60s
reconciler-owner shadow tick: db=.../state/bridge.db lanes=1 lane_events=1 tick=dyn-1797878365749-f673f1dc9e8a desired=6 clamped=6 errors=0 mode=shadow
count lanes=1
count lane_events=1
count dynconc_ticks=2
count lane_queue=1
count lane_bindings=1
row lane_bindings_after_restart=('lane-queue-realrows-20261222', 'reconciler-owner:lane-queue-realrows-20261222', 1, '')
RESULT=PASS queue_bindings_realrows_coldstart
FIXTURE_RC=0
```

Restart is idempotent: `lanes`, `lane_events`, `lane_queue`, `lane_bindings`
remain 1 row; `lease_epoch` remains 1; only `dynconc_ticks` advances.

### Whole-tree build/vet

```
$ go build ./...
WHOLE_TREE_BUILD_RC=0

$ go vet ./...
WHOLE_TREE_VET_RC=0
```

### Module real-interface/critical-path checks

```
$ go test ./internal/lanelledger ./internal/mailbox ./internal/bridgedb -count=1
ok  	github.com/stickland1101/bridge/internal/lanelledger	2.632s
ok  	github.com/stickland1101/bridge/internal/mailbox	1.790s
ok  	github.com/stickland1101/bridge/internal/bridgedb	5.613s
CORE_PKG_TESTS_RC=0

$ go test ./cmd/bridge -count=1
ok  	github.com/stickland1101/bridge/cmd/bridge	57.734s
CMD_BRIDGE_TESTS_RC=0

$ go test ./cmd/bridge -run 'TestReconcilerOwner|TestLaneq' -count=1
ok  	github.com/stickland1101/bridge/cmd/bridge	15.791s
CMD_OWNER_TESTS_RC=0
```

New tests cover default-on materialization + restart idempotency, legacy queue
ticket identity preservation, native-row non-clobber, and
`BRIDGE_OWNER_MATERIALIZE=0` escape.

### Existing deploy-form smokes

```
$ BRIDGE_BIN=/tmp/bridge-queue-bindings-fixed bash scripts/reconciler-owner-coldstart-smoke.sh
...
count lanes=1
count lane_events=1
count dynconc_ticks=1
count dynconc_state=1
count dynconc_metrics=4
row lanes=('lane-coldstart-smoke-20261221', 'dispatching', 'external')
row lane_events=('lane-coldstart-smoke-20261221', 'reconcile', 'reconciler-owner', 'unknown: no decisive evidence')
row dynconc_ticks=('dyn-1797878365252-751ad6b124d0', 'shadow', 9, 9)
row dynconc_state(id,target,breaker_level)=(1, 9, 9)
rows dynconc_metrics=[('control', 1, 'proc'), ('demand', 1, 'ledger'), ('inflight', 1, 'lanes'), ('supply', 0, 'unknown')]
COLDSTART_SMOKE_RC=0

$ BRIDGE_BIN=/tmp/bridge-queue-bindings-fixed bash scripts/owner-entrypoint-race-a-smoke.sh
...
count lane_queue=1
count lane_bindings=1
...
restart_idempotent=PASS
disabled_once_rc=0
disabled_healthcheck_rc=0
SMOKE_PASS
OWNER_RACE_A_SMOKE_RC=0

$ BRIDGE_BIN=/tmp/bridge-queue-bindings-fixed bash scripts/laneq-deploy-owner-smoke.sh
...
SMOKE_OK
LANEQ_DEPLOY_OWNER_SMOKE_RC=0

$ python3 -m pytest -q deploy/test_reconciler_owner_deploy.py
11 passed, 5 subtests passed in 1.73s
DEPLOY_PYTEST_RC=0
```

## 5. New-issue section

No new production issue was opened. One test-harness conflict surfaced:
`owner-entrypoint-race-a-smoke.sh` assumed `lane_queue`/`lane_bindings` were
empty before manual seeding; because the owner now writes real rows, its seed
hit `UNIQUE constraint failed: lane_queue.dispatch_id`. Fixed in the same
branch by making the smoke seed `INSERT OR REPLACE` (test fixture only) and
re-ran owner race smoke to `SMOKE_PASS`.

## 6. All-phases / touched resources / what-if-nonexistent / PLAN debts

| Resource | Phase / change | What if nonexistent / missing | Debt -> PLAN |
|---|---|---|---|
| `internal/lanelledger/materialize.go` | New owner materialization pass for legacy queue, dispatch ledger, lane snapshot, and lane bindings. | Missing legacy queue, dispatch ledger, tasks, codeg DB or transcript/inbox all degrade to 0 scanned / source UNKNOWN; missing bridge DB is created/migrated as before. Materialization errors are recorded in reconcile errors, not silently PASSed. | Full-scan legacy/dispatch reads per tick are acceptable now; incremental cursor can be planned if volume grows. |
| `internal/lanelledger/reconcile.go` | Opt-in `MaterializeQueueBindings` option called at end of `ReconcileLanes`. | If unset, behavior stays previous read-only mirror (used by non-owner callers); owner sets it true by default. | Add explicit CLI flag for `lane-ledger reconcile` only if that CLI becomes a production writer. |
| `cmd/bridge/reconciler_owner.go` | Default-on `-materialize-queue-bindings` + `BRIDGE_OWNER_MATERIALIZE` escape. | Missing env = default true (fail-safe production wiring); invalid env falls back to true via `envBool`; `BRIDGE_OWNER_MATERIALIZE=0` or flag false disables materialization only. | Add explicit invalid-value startup error if strict config validation is desired later. |
| `internal/mailbox/bindings.go` | Exported `LookupBinding` read-only helper. | Missing binding = `found=false`; owner inserts epoch 1. | None. |
| `deploy/docker/entrypoint-reconciler-owner.sh` | Comment/doc update for default-on materialization + escape; no new required env var. | Missing file/entrypoint means deploy cannot start owner; existing deploy tests still pass. | Keep compose/env docs in sync in next deploy task (no deploy here). |
| `scripts/owner-entrypoint-race-a-smoke.sh` | Idempotent queue/binding seed for new default-on rows. | Missing script means owner race smoke unavailable; no production dependency. | None. |
| `scripts/queue-bindings-realrows-coldstart-smoke.sh` | Required cold-start realrows fixture (baseline failing, now passing). | Missing script means acceptance regression unguarded; fixture asserts DB starts absent and all five canary tables. | Keep alongside canary judge in merge/deploy batch. |
| `cmd/bridge/reconciler_owner_materialize_test.go`, `internal/lanelledger/materialize_test.go` | Real-binary default/escape/idempotency and legacy/native protection tests. | Missing tests means future shadow-gating regression could return; both are in-tree now. | None. |
| `reports/queue-bindings-realrows-20261222.md` | This settlement report. | Missing report means settlement incomplete. | None. |

PLAN debts to carry into the unified merge/deploy batch:
1. Owner currently materializes queue snapshot rows as `legacy_mirror` via
   `UpsertLaneTicket` (real rows, non-clobbering). A later cutover can switch
   the producer itself to native `EnqueueLane` claims when merge-queue/laneq
   wiring is unified; keep this owner materializer as the fallback until then.
2. Binding fallback lease is stable owner-derived (`reconciler-owner:<lane>`)
   when no lease metadata exists; real dispatch owner should provide real
   lease/session IDs when it starts writing bindings directly.
3. No deploy was performed; production canary remains unverified until this
   branch is merged/deployed by the merge batch. `UNKNOWN` is not `PASS`.
4. `laneq` itself still writes through its legacy SQLite and shadow mirror with
   its own isolation switch; this task intentionally did not rewrite laneq and
   relies on the owner materializing from the read-only legacy queue into
   `bridge.db`. A unified queue cutover must remove that compatibility bridge
   only after native writes are verified.

QUEUE-BINDINGS-REALROWS-DONE
