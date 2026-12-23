# S1 shadow-diff r4 acceptance (writer -> reader -> reconcile, declared exit)

Fail-first acceptance for the S1 shadow of task tracking. It does not re-open
the settled schema-shadow contract
(`fix/task-tracking-s1-schema-shadow-20261223@0509916`), the state-machine
implementation (`feat/task-tracking-state-machine-20261223@f67929a`) or the r2
contract script (`scripts/acceptance/task-tracking-s1-shadow-diff-20261223/`).
It continues the r3 pure-diff skeleton
(`fix/task-tracking-s1-shadow-diff-r3-20261223@5fd5d2a`) with the missing
writer, reader, reconciliation, real-row evidence and exit.

```sh
./run.sh                 # build ./cmd/bridge, run every phase
./run.sh --bin /path/to/bridge
```

Phases (all against a real migrated SQLite DB and the real CLI):

| Phase | What is proven |
| --- | --- |
| 0 (fail-first) | With no observations the reader is RED (`only_in_plan=2`, `can_exit=false`, rc=1) -- absence is never a zero diff. |
| 1 | The writer appends real observation rows, the reader finds `diff=0`, and the exit opens with cutover/delete dates inside 24h. The declared plan cannot be silently changed by a second run. |
| 2 | A divergent observation blocks the exit (`DIFF:1`); reconcile appends a repair and the diff returns to zero. |
| 3 | An orphan observation is an explicit `ONLY_IN_DB` row; reconcile retracts it with an append-only retraction (the raw observation row is kept). |
| 4 | A stale observation blocks; reconcile refreshes it. |
| 5 | A cutover/delete beyond 24h is blocked on read and refused at declaration; a missing `-shadow` path is an error. |
| 6 | Purge is refused before the delete date and without a clean exit receipt; after both it removes the whole shadow file. |

## Shadow exit (written down)

A shadow may exit to authority cutover only when the whole reconciled set is:

1. zero `DIFF` rows -- no `STATE_MISMATCH`, `ONLY_IN_PLAN`, `ONLY_IN_DB`;
2. zero `UNKNOWN` rows -- no duplicate id, no missing `state`/`attempts`/`epoch`,
   no unparsable record;
3. zero `STALE` rows -- the latest observation is at least as new as the
   authority row it describes;
4. no dual write -- the authority digest is identical before and after every
   shadow operation (the shadow reader/writer never mutates `tasks`);
5. a named `owner`;
6. `cutover_at` and `delete_at` both inside `(now, now+24h]`, with
   `delete_at >= cutover_at`.

The decision is recorded as an append-only receipt (`can_exit` plus the reason
naming every blocker). Defaults are `cutover = now+1h` and `delete = now+2h`;
the 24h cap is enforced both at declaration (`InitPlan`) and at decision
(`EvaluateExit`). A shadow is deleted as a whole file only after its delete
date *and* a clean receipt; an expired shadow without a clean receipt is an
error, never a silent delete. The window cannot be extended in place: a new
lifetime requires a new ledger.

Absence of the shadow surface is `UNKNOWN`, not a zero diff.

## Honest limits

- The current `tasks` authority has no dedicated `attempts` column. The
  authority projection therefore declares `attempts_source=epoch_projection`
  (each successful claim advances `epoch`). A dedicated attempts column is
  read first when it exists. This projection is recorded, not assumed.
- An observation with no authority row is `ONLY_IN_DB` in the pure diff. It is
  explicit and blocks the exit exactly like the target contract's
  `UNKNOWN/orphan_observation`; nothing is dropped by an inner join.
- The shadow ledger lives in a separate SQLite file below the session temp
  directory, guarded by `validateShadowPath`. No production table, view,
  trigger or migration is added by this lane.

## Registration surface

| Surface | This lane |
| --- | --- |
| registry | none -- no lifecycle row, service or env var; one existing CLI subcommand (`tasks db shadow`) gains actions |
| env | none -- owner/dates are CLI flags (`-shadow`, `-owner`, `-cutover-at`, `-delete-at`, `-reconcile`, `-retract-orphans`); no new runtime switch |
| dual-write | none -- shadow observations/receipts live in a separate DB; the authority digest is asserted unchanged |
| conflict surface | `tasks` authority vs shadow observation ledger; PLAN projection vs diff criteria; explicit `ONLY_IN_DB` vs inner-join drop; exit receipt vs diff |
| schema | none -- no DDL on the bridge DB; the shadow DB schema is private to `internal/taskshadow` |
| shadow / expiry / owner | this README plus `-owner`/`-cutover-at`/`-delete-at`; receipt + purge enforce the 24h exit |
