# Task-tracking S0 three-rate probe

Fail-first acceptance probe for the S0 "lost task" rates: **orphan rate**,
**skip-no-followup rate**, **spawn-failure rate**. It reads real rows from the
unified `bridge.db` schema and never infers identity from cwd, title or trace.

Branch: `fix/task-tracking-s0-rates-r2-20261223`
Marker: `TASK-TRACKING-S0-RATES-R2-DONE`

## Run

```bash
# current bad shape (expected FAIL on the rate checks)
scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --self-test

# target shape (expected PASS)
scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --target

# read-only query on an existing DB (no seeding)
scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --db /path/to/bridge.db --json
```

`BRIDGE_BIN=/path/to/bridge` reuses a prebuilt binary. Without it the script
builds `./cmd/bridge` in an isolated temp dir, creates a throwaway DB with the
real `bridge db migrate`, seeds rows, then reopens the DB **read-only** for the
measurement. It never reads or writes production state.

Exit codes: `0` all checks PASS, `1` at least one FAIL/UNKNOWN, `2` setup
failure. A zero denominator or missing table is `UNKNOWN` and fails -- it is
never rendered as a vacuous 0% rate.

## Rate definitions

Unit is one `lane_queue` ticket with `queue_kind='lane'` for the first two
rates; all joins use carried identity (`lane_id`, `dispatch_id`, `session_id`).

| rate | numerator | denominator | S0 target |
| --- | --- | --- | --- |
| `orphan_rate` | spawn attempts with empty `lane_id` or no `lanes` row | spawn attempts older than the grace window | `<= 0.02` |
| `skip_no_followup_rate` | skipped tickets with zero follow-up rows | skipped tickets older than the grace window | `<= 0.05` |
| `spawn_failure_rate` | started dispatches without acceptance | started dispatches in the 1h window | `<= 0.30` |

- spawn attempt: `granted_at>0` or `dispatched_at>0` or state in
  `dispatched/completed`; `cancelled/expired` that never granted are not spawns.
- orphan: a `sessions` row is a clue, not an account, so it does not rescue an
  orphan.
- follow-up after a skip: later queued/granted/dispatched ticket, `lane_events`,
  `lane_inbox`, accepted/receipt/turn_end dispatch, session start/heartbeat, or
  a `lanes` row that moved to running/settled/merged/deployed.
- spawn success: `accepted_at>0` or `state='accepted'` (same rule as dynconc
  inflight); failure is the complement. The `0.30` budget is
  `1 - dynconc.Policy.SpawnSuccessFloor` (default `0.70`).

## True-row criteria

1. `criterion.spawn_identity`: every spawn attempt carries a non-empty
   `lane_id`; unjoinable rows are counted and displayed, never dropped.
2. `criterion.orphan_no_lane`: each counted orphan really has no `lanes` row.
3. `criterion.skip_followup`: each counted skip really has zero follow-up rows
   across all six follow-up sources.
4. `criterion.spawn_failure_evidence`: failed/successful dispatches are
   classified by the raw `accepted_at`/`state` fields.
5. `criterion.*_exact` (fixture modes): exact membership, so the criteria are
   proven non-vacuous against decoys (skip with one follow-up event, skip with a
   later queued ticket, skip with a moved lane, accepted dispatch).

## Registration surface

- **registry**: none. No production command, route or metric registry entry is
  added; this is an S0 acceptance-only package.
- **env**: none. `BRIDGE_BIN` is the existing test-wrapper convention, not a
  new runtime setting.
- **double-write surface**: none. The probe opens the DB read-only for every
  measurement; fixtures are written only to a throwaway temp DB.
- **conflict surface**: none. All files are new and self-contained under
  `scripts/acceptance/task-tracking-s0-rates-20261223/` plus the settlement
  report; no shared file is edited and the S1 shadow lane's files are untouched.
- **schema**: none. The probe consumes the existing unified schema
  (`lanes`, `lane_queue`, `lane_events`, `lane_inbox`, `sessions`, `dispatches`)
  read-only; no migration is added.
