# S0 three-rate wiring acceptance (one slice)

Fail-first acceptance and runtime proof for wiring the settled S0 three-rate
definitions (`fix/task-tracking-s0-rates-r2-20261223@ed5fcde`) into a single
writer / reader / reconciliation path.

- Branch: `fix/task-tracking-s0-wire-0803-20261223`
- Marker: `TASK-TRACKING-S0-WIRE-0803-DONE`
- Base: `ed5fcde` (the settled three-rate probe)
- S1 is out of scope: this slice never writes `tasks`, `task_events`,
  `task_observations` or the S1 shadow views.

## Run

```bash
# red before the writer, green after it, and UNKNOWN stays UNKNOWN
./run.sh --self-test

# target shape only (expect PASS)
./run.sh --target

# pre-writer state only (expect FAIL)
./run.sh --red

# copy an existing DB, then red + wire on the copy; the source is untouched
./run.sh --db /path/to/bridge.db

# reuse a prebuilt binary
BRIDGE_BIN=/path/to/bridge ./run.sh --self-test
```

Exit codes: `0` expectation met, `1` check failed, `2` setup failure. A
zero denominator or missing source is `UNKNOWN` with a reason and `rate=null`,
never a vacuous `0%`.

## Wiring contract

| Surface | Implementation | Check |
| --- | --- | --- |
| writer | `bridge task-rates wire/write` → `internal/taskrates.Write` → production `bridgedb.Store.AppendEvent` | one `events` row per observation; ledger delta equals newly written rows |
| reader | `bridge task-rates read` → `internal/taskrates.ReadLatest` → `QueryEvents` | newest row per rate, foreign dedupe key or bad payload is an error |
| reconcile | `internal/taskrates.Reconcile`, executed by `wire` in the same batch | every expected rate is `MATCH`; missing is `UNKNOWN`, extra is `orphan_observation` |
| dedupe | `events.dedupe_key` UNIQUE; key is `task-rate:<rate>:<window>:<status>:<num>:<den>:<source-fp>` | replay appends zero rows and the ledger count does not move |
| real row / UNKNOWN | `Observation.Validate` | `OK` needs a positive denominator and exact rate; `UNKNOWN` needs `rate=null` and a reason |
| no S1 write | protected-table counts before/after | `tasks/task_events/task_observations/shadow/lane_*` unchanged |

The rate arithmetic itself is not reimplemented here: `wire_rates.py` loads
`../task-tracking-s0-rates-20261223/three_rates.py` and reuses its real-row
classifiers (`spawn_rows`, `skip_rows`, `spawn_failure_rows`).

The writer uses the existing append-only event ledger rather than creating a
second rate table. That keeps one dedupe authority, needs no migration, and
leaves the S1 task journal untouched. A later S1 unification can import these
`task-rate:` events without a dual write.

## Registration surface

- **registry**: one CLI subcommand, `bridge task-rates` (`wire|write|read|reconcile`).
  No lifecycle-registry env/cap row is added.
- **env**: none. `BRIDGE_DB` is reused through `bridgedb.DefaultPath()`; no new
  runtime switch.
- **double-write**: none. There is one writer (`internal/taskrates.Write`) into
  one ledger (`events`); the reader never writes.
- **conflict surface**: `events.dedupe_key` namespace only. Rate keys use
  `task-rate:`; the S1 task journal uses its own `task:` namespace and is not
  touched.
- **schema**: none. No migration or DDL; the target is the existing v18
  `events` table (`dedupe_key TEXT UNIQUE`).
