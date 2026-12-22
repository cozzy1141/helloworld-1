# Task tracking integration S0 acceptance (fail-first)

Date: 2026-12-22
Marker: `TASK-TRACKING-S0-DONE`
Branch: `fix/task-tracking-s0-20261222`

This directory is the **S0 acceptance contract** for PLAN69 task tracking. It is
not an implementation and it adds no shadow state machine. The design is
frozen; the script encodes the smallest DB-level contract the later
implementation must satisfy, and it must fail on today's production shape.

## Run

```bash
# Fail-first self-test: current shape must FAIL, target-shape fixture must PASS.
./scripts/acceptance/task-tracking-s0-20261222/run.sh --self-test

# Read-only check against an existing bridge.db.
./scripts/acceptance/task-tracking-s0-20261222/run.sh \
  --db /path/to/bridge.db --bin /path/to/bridge
```

`--self-test` builds `cmd/bridge` and `cmd/acp-remote`, migrates a throwaway DB
with the real binary, seeds real rows, runs the checks, then applies
`fixtures/target_task_tracking.sql` to a copy to prove every FAIL_TO_PASS check
has a passing path. The fixture is a test double, never a deployment artifact.

Exit codes: `0` pass (or self-test expectations met), `1` at least one FAIL,
`2` setup/build failure.

## Frozen contract asserted (FAIL_TO_PASS)

The task book's S0 slice:

- `tasks.state` is DB-enforced over exactly
  `queued → claimed → running → settled → merged → deployed → canary → done`.
- `task_events` exists with event id, task id, kind, from/to state and created
  time, and is **append-only**: UPDATE and DELETE are blocked by triggers.
- A claim has **token + owner + expiry + epoch** columns, a **UNIQUE**
  active-claim index, and a guard that `running` requires a claim
  (double-run protection).
- A **long-stop SLA** deadline column exists and is indexed.
- A task-tracking migration identity is registered in `schema_migrations`
  **above the legacy high-water** (never reusing a numeric version).

Deliberately not machine-asserted in S0 (no design invented):

- keeper read-only metrics beyond the static no-write check,
- executor demotion to background/attachment,
- PLAN as a DB export,
- the five-phase migration mechanics.

These are recorded as OPEN registration items below. S0 registers them; it does
not design them.

## Pre-fix evidence (real run, current v15 shape)

Command (read-only; DB is a real `bridge db migrate` output):

```bash
./scripts/acceptance/task-tracking-s0-20261222/run.sh \
  --db /tmp/tt-s0-probe/bridge.db --bin /tmp/tt-s0-probe/bridge
```

Verbatim FAIL_TO_PASS output (rc=1):

```
FAIL  task.lifecycle.states                  tasks table state CHECK incomplete: missing=['queued', 'claimed', 'running', 'settled', 'merged', 'deployed', 'canary', 'done'] observed=['active', 'cancelled', 'completed', 'failed', 'starting', 'unknown']
FAIL  task.events.table                      task_events table MISSING (append-only task journal)
FAIL  task.events.append_only                task_events append-only triggers missing: blocked=[] triggers=[]
FAIL  task.claim.columns                     tasks columns=['trace_id', 'source', 'lane_id', 'session_id', 'instance_id', 'state', 'started_at', 'ended_at', 'updated_at', 'exit_code', 'error', 'prompt_ref', 'prompt_sha256', 'metadata_json'] missing claim parts=['token', 'owner', 'expires', 'epoch']
FAIL  task.claim.unique                      no UNIQUE index covering a claim token column on tasks
FAIL  task.claim.running_guard               no CHECK/trigger ties state='running' to a claim
FAIL  task.sla.deadline                      sla/deadline columns=MISSING indexed=NONE
FAIL  task.migration.registered              no task-tracking migration in schema_migrations (max=15)
PASS  p2p.db.health                          bridge db health rc=0 schema=15 binary=15 status=ok
PASS  p2p.rowcounts.readable                 counts={'tasks': 0, 'lane_queue': 0, 'lane_events': 0, 'events': 0, 'pipeline_events': 0, 'lane_bindings': 0, 'relay_agents': 0, 'changes': 0, 'trains': 0, 'train_changes': 0}
PASS  p2p.readonly.no_mutation               DB/WAL unchanged ['/tmp/tt-s0-probe/bridge.db', '/tmp/tt-s0-probe/bridge.db-wal'] (SQLite -shm scratch excluded)
SUMMARY pass=3 fail=8 skip=0 overall=FAIL rc=1
```

The existing `tasks` table is legacy and unused by production code: a
non-test search finds it only in `internal/bridgedb/schema.go` (DDL and
indexes). Real task records today are JSONL written by `internal/tasklog`
(`tasks.jsonl`).

## Self-test evidence (real run)

```bash
./scripts/acceptance/task-tracking-s0-20261222/run.sh --self-test
# SUMMARY pass=7 fail=8 skip=0 overall=FAIL rc=1   (current shape, expected)
# SUMMARY pass=8 fail=0 skip=0 overall=PASS rc=0   (target fixture)
# SELF-TEST current_f2p_fail=8/8 current_p2p_fail=0 target_f2p_fail=0 RESULT=PASS rc=0
```

## PASS_TO_PASS list (must not break)

| check | real probe | observed |
|---|---|---|
| `p2p.db.health` | `bridge db health -db <db> -json` on a migrated DB | rc=0, `status=ok`, schema 15 == binary 15 |
| `p2p.db.migrate_idempotent` | second `bridge db migrate` | rc=0, 15 migration rows unchanged |
| `p2p.rowcounts.preserved` | seed 1 real row in each of `tasks, lane_queue, lane_events, events, pipeline_events, lane_bindings, relay_agents, changes, trains, train_changes`; re-count after all checks | every table keeps exactly 1 row |
| `p2p.legacy_tasks.preserved` | seed legacy `tasks(trace_id='legacy-trace-s0', state='active')`; read it back | row and timestamps unchanged |
| `p2p.spawn.entrypoint` | built `cmd/acp-remote -h` (real binary startup) | rc=0, `Usage of acp-remote:` |
| `p2p.lane_notify.real_write` | real `internal/laneinbox.NotifyLifecycle` start+done via `probe_lane_notify` | rc=0, `done_seq=2`, JSON file on disk with `kind=done` |
| `p2p.keeper.no_task_writes` | static scan of non-test `internal/keepersnap` | no INSERT/UPDATE/DELETE on `tasks`/`task_events` |
| `p2p.readonly.no_mutation` | production mode: size+mtime of DB and WAL before/after | unchanged (SQLite `-shm` is shared-memory scratch, excluded) |

`spawn` and `lane_notify` are probed for real, not as unit/build-only checks:
the spawn probe starts the built `acp-remote` binary, and the lane-notify probe
calls the actual inbox writer and verifies the on-disk event. The row-count
checks use real seeded rows, not synthetic expected constants.

## Registration surface (item by item)

1. **New tables.** `task_events` is ABSENT today and is the one genuinely new
   table in this slice; it must be append-only. `tasks` EXISTS but is a legacy
   shell with a conflicting state CHECK and no claim/SLA columns. It cannot be
   extended by a simple `ALTER` (CHECK constraints are part of the table
   definition); the migration needs a rebuild/copy while preserving legacy
   rows, which is why `p2p.legacy_tasks.preserved` is in the pass-to-pass list.
2. **Schema version conflict with 7895 / schema-v14 @ ac4df1d7.** Current
   high-water is 15 (`20261222072121_train_changes`); v14 is
   `20261221214736_pipeline_tables`. Do not reuse 14, and do not hand-write 16:
   the unified registry derives identities from timestamps. The ac4df1d7 report
   (`reports/schema-v14-unify-20261222.md`) is the precedent for resolving
   timestamp collisions by derived identity. This script reports the observed
   max and requires the new task migration to be above the legacy high-water.
3. **7866 queue surface.** `lane_queue` already carries
   `claim_token_hash`, `lease_expires_at`, `epoch` and `authority`, and
   `ClaimLane` (`internal/bridgedb/store.go:1021`) is the existing claim
   precedent (atomic UPDATE with epoch fencing, `ErrStaleEpoch`). Task claiming
   must be its own table/namespace and must not mutate or overload
   `lane_queue`. The numeric 7866 → branch mapping is UNKNOWN in accessible
   artifacts (`reports/disk-retention-rebase-20261222.md`), not assumed.
4. **7908 interrupt-S0 surface.** Precedent:
   `fix/lane-interrupt-s0-acceptance-20261222`,
   `docs/investigations/20261222/lane-interrupt-rootfix.md`, marker
   `LANE-INTERRUPT-S0-DONE`. It asserts lane claim first=200 / second=409 and
   disposition events in `lane_events`. Task tracking must reuse the same
   epoch-fencing and journal semantics but write its own `task_events`; it must
   not overload `lane_events`.
5. **Keeper / executor / PLAN (OPEN).** Keeper is documented as a read-only
   composite snapshot (`internal/keepersnap`); the static check keeps it that
   way. Executor task records are currently `tasks.jsonl` (`internal/tasklog`);
   demoting the executor to a background/attachment is registered but not
   designed here. PLAN is currently a file input (`PLAN.md` /
   `BRIDGE_PLAN_PATH`, `internal/lanelledger/plan.go`); exporting it from the DB
   is registered but not designed here.

## Files

- `acceptance.py` – all checks; read-only against a supplied DB.
- `run.sh` – wrapper (`BRIDGE_BIN`, `ACP_REMOTE_BIN` optional).
- `probe_lane_notify/main.go` – real lane_notify writer probe.
- `fixtures/target_task_tracking.sql` – self-test target shape only.
