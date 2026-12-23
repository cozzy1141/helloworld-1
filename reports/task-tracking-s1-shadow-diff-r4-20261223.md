# Task tracking S1: shadow-diff r4 (real writer/reader/reconcile + declared exit)

Date: 2026-12-23
Branch: `fix/task-tracking-s1-shadow-diff-r4-20261223@db38721`
Marker: `TASK-S1-SHADOW-DIFF-R4-20261223 DONE`
Status: **已结算待合 (settled, pending merge)**. Only this fix branch was
pushed; no merge, no deploy, no branch deletion. The keeper merges.

`db38721` is the implementation checkpoint pushed before this report. The
report commit sits on top of it on the same branch; the final pushed head is
recorded in the `lane_notify` done event.

## 0. Gate0 / isolated environment

| Check | Evidence | Result |
| --- | --- | --- |
| sandbox | executor hostname `9123dd933b75` is a 12-hex container id and is **not** used as sole sandbox proof. `workspace_info` reports control_host `hcss-ecs-47d5`, remote_root `/work/bridge`; `/work` exists and is writable | PASS |
| disk | `df -h /work` -> overlay 108G, 107G available, 2% used (>= 2G) | PASS |
| isolated checkout | independent worktree `/work/bridge-tts1diff1223-r4`, unique suffix; session temp `$TMPDIR/tts1diff1223-r4` (`TMPDIR=/tmp/.pi/agent/sessions/tmp`); the shared `/work/bridge` checkout was not used for changes | PASS |
| base | `/work/bridge` at `main@880dd98`; predecessor r3 fetched at `fix/task-tracking-s1-shadow-diff-r3-20261223@5fd5d2a` | PASS |
| remote | `origin` fetch/push = broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; no anonymous github.com clone; credential never written to a log/report | PASS |
| forbidden git modes | no `--no-filter`, `--unshallow`, `--find-object`, no bulk blob compare; tree:0 fetch of the single predecessor branch | PASS |

## 1. Attribution of the predecessor tasks (先核归因)

| Task | Evidence | Attribution |
| --- | --- | --- |
| r3 `s1-shadow-diff` | branch head `5fd5d2a`; skeleton only: `shadow.go`, `shadow_test.go`, fixtures, `run.sh`; no writer/reader/ledger/exit | **continued**, not duplicated |
| r2 `s1-shadow-diff` | branch head `af64008`; report says settled pending merge; its contract script targets the production views | settled, its contract was read and not reopened |
| schema-shadow | branch head `0509916`; settled | untouched |
| state-machine | branch head `f67929a`; settled implementation | read as the authority projection; untouched |
| S1 investigation | `docs/investigations/20261222/task-tracking-s0.md` | read for the shadow contract |

## 2. What this lane adds

The r3 skeleton had a pure diff and fixtures. r4 completes it with the real
observation path:

| Piece | Where | Evidence |
| --- | --- | --- |
| pure diff, completed | `internal/taskshadow/shadow.go` | MATCH / STATE_MISMATCH / ONLY_IN_PLAN / ONLY_IN_DB / STALE / UNKNOWN; duplicate ids or missing attempts/epoch are UNKNOWN; deterministic row order |
| authority projection | `ReadAuthority` in `internal/taskshadow/ledger.go` | real `tasks` table: `task_id`, `state`, `attempts`, `epoch`, `updated_at`; digest over the projection |
| observation writer | `WriteObservations` | append-only journal, all-or-nothing, never updates a row |
| observation reader | `LatestObservations` | latest unretracted row per task; raw rows and retractions are counted separately |
| reconciliation | `Reconcile` | repairs divergent and stale observations; lists orphans and retracts them only with `-retract-orphans` (append-only retraction, no delete) |
| exit decision + receipt | `EvaluateExit`, `RecordReceipt`, `InitPlan`, `PurgeDue` | blockers named in the reason; receipt append-only; plan cannot be extended in place |
| product interface | `cmd/bridge/tasks_shadow.go` | `bridge tasks db shadow run|read|reconcile|exit|purge` |
| acceptance | `scripts/acceptance/task-tracking-s1-shadow-diff-r4-20261223/` | fail-first, 27 checks, negative controls |

**Attempts is declared, not assumed.** The current authority has no dedicated
`attempts` column, so the projection reports `attempts_source=epoch_projection`
(each successful claim advances `epoch`). If a dedicated column appears it is
read first. Absent on both sides stays UNKNOWN; it is never coerced to zero.

**No authority write.** The authority is opened read-only (`bridgedb.Options{ReadOnly: true}`).
Every CLI action re-reads the projection and asserts the digest is unchanged;
a mismatch is an error, not a warning.

## 3. Shadow exit written down (not just recorded)

A shadow may exit to authority cutover only when the whole reconciled set is:

1. **zero DIFF** -- no `STATE_MISMATCH`, `ONLY_IN_PLAN`, `ONLY_IN_DB`;
2. **zero UNKNOWN** -- no duplicate id, no missing `state`/`attempts`/`epoch`,
   no unparsable record;
3. **zero STALE** -- the latest observation is at least as new as the authority
   row it describes;
4. **no dual write** -- authority digest identical before and after every
   shadow operation;
5. **a named owner**;
6. **`cutover_at` and `delete_at` inside `(now, now+24h]`**, with
   `delete_at >= cutover_at`.

Defaults are `cutover = now+1h`, `delete = now+2h`. The 24h cap is enforced at
declaration (`InitPlan`) and at decision (`EvaluateExit`). The decision is
stored as an append-only receipt with `can_exit` and every blocker reason.
An existing plan cannot be silently changed or extended; a new lifetime needs
a new ledger. The whole shadow file is purged only after its delete date **and**
a clean receipt; an expired shadow without a clean receipt is an error.

## 4. Acceptance (fail-first)

The r3 skeleton was red before any r4 code:

```
$ go test ./internal/taskshadow        # at r3 5fd5d2a
--- FAIL: TestShadowDiffFixture
    shadow_test.go:28: LoadRecords(plan.json): taskshadow: LoadRecords not implemented
--- FAIL: TestShadowDiffEmptyIsExplicitZero
    shadow_test.go:77: LoadRecords(empty.json): taskshadow: LoadRecords not implemented
FAIL	github.com/stickland1101/bridge/internal/taskshadow	0.006s
rc=1
```

Phase 0 of the acceptance keeps that property against the real DB: with no
observations the reader is RED (`only_in_plan=2`, `can_exit=false`, rc=1).
Absence is never a zero diff.

Final run of the r4 script (real CLI, real migrated SQLite, fresh temp dir):

```
$ ./scripts/acceptance/task-tracking-s1-shadow-diff-r4-20261223/run.sh
== go test ./internal/taskshadow
ok  	github.com/stickland1101/bridge/internal/taskshadow	0.157s
PASS fail_first.no_observations_is_red rc=1 only_in_plan=2 can_exit=False
PASS shadow.run_rc0
PASS shadow.writer_real_rows written=2
PASS shadow.reader_diff_zero match=2 unknown=0 stale=0
PASS shadow.exit_declared
PASS shadow.exit_within_24h cutover_at=... delete_at=... decided_at=...
PASS shadow.plan_owner_and_dates
PASS shadow.authority_unchanged
PASS shadow.receipt_recorded
PASS shadow.plan_restated_not_changed
PASS negative.divergence_blocks reason='DIFF:1'
PASS reconcile.repairs_divergence repaired=1 ok=True
PASS negative.orphan_explicit
PASS reconcile.retracts_orphan
PASS negative.orphan_cleared
PASS append_only.raw_kept_after_retract raw=9 retractions=1
PASS negative.stale_blocks
PASS reconcile.refreshes_stale
PASS window.read_blocks_over_24h reason='CUTOVER_WINDOW DELETE_WINDOW'
PASS window.declare_rejected_over_24h
PASS path.missing_shadow_is_error
PASS purge.run_clean
PASS purge.not_before_delete
PASS purge.after_delete file=gone
PASS purge.idempotent_when_absent file=gone
PASS secret.no_claim_material
PASS authority.stable_digest e79686288de5 == e79686288de5
SUMMARY pass=27 fail=0 overall=PASS
rc=0
```

## 5. Smoke (exact commands, rc, key output)

Every changed surface was really run, not only built:

```
$ go build -o /tmp/.../bridge ./cmd/bridge
rc=0
$ bridge db migrate -db /tmp/.../authority.db -json | jq -c .health
{"status":"ok","schema_version":21,"binary_schema_version":21,"path":"/tmp/.../authority.db","instance_id":"...","role":"db-cli","source":"bridge"}
rc=0
$ bridge tasks db create t1 -title "task one" -db ...        # cold start
$ bridge tasks db claim t1 -owner lane-r4 -ttl 30m -db ...
$ bridge tasks db start t1 -owner lane-r4 -token <redacted> -epoch 1 -db ...
$ bridge tasks db create t2 -title "task two" -db ...
$ bridge tasks db shadow run -db ... -shadow /tmp/.../shadow.db -owner lane-r4 \
    -cutover-at 2026-12-23T13:21:15Z -delete-at 2026-12-23T14:21:15Z -json | jq -c ...
{"written":2,"diff":{"ok":true,"match":2,"only_in_plan":0,"only_in_db":0,"state_mismatch":0,"stale":0,"unknown":0},
 "exit":{"can_exit":true,"reason":""},"authority_unchanged":true,"receipt_id":1}
rc=0
$ bridge tasks db shadow read -db ... -shadow /tmp/.../shadow.db -json | jq -c ...
{"diff":{"ok":true,"match":2},"exit":{"can_exit":true,"reason":""},"authority_unchanged":true}
rc=0
```

The negative controls in section 4 were also real CLI/DB runs: tampered
observation -> `DIFF:1` rc=1; orphan -> rc=1 then retracted; stale -> rc=1
then refreshed; >24h window -> rc=1; purge before delete -> `purged=false`;
purge after delete -> `purged=true` and the file is gone.

## 6. Whole-tree gate

```
$ go build ./...
rc=0
$ go vet ./...
rc=0
$ go test -p 1 ./...
rc=0
```

A parallel `go test ./...` hits a pre-existing load-sensitive flake in
`cmd/acp-remote` (`TestMigrationProbeTransientThenRecovers`); see section 8.
`gofmt -l` is clean on every touched file.

## 7. Registration surfaces

| Surface | This lane |
| --- | --- |
| registry | **none** -- no lifecycle row, service or registry entry; one existing CLI subcommand (`tasks db`) gains a `shadow` action |
| env | **none** -- owner/dates are CLI flags (`-shadow`, `-owner`, `-cutover-at`, `-delete-at`, `-reconcile`, `-retract-orphans`); no new runtime switch |
| dual-write | **none** -- observations/receipts live in a separate SQLite file; the authority digest is asserted unchanged |
| conflict surface | `tasks` authority vs shadow observation ledger; PLAN projection vs diff criteria; explicit `ONLY_IN_DB` vs an inner-join drop; exit receipt vs diff |
| schema/table registration | **none** on the bridge DB -- no DDL, view, trigger or migration; the shadow schema is private to `internal/taskshadow` |
| shadow / dual-write / temp artifacts | path under the session temp dir (`validateShadowPath`), owner via `-owner`, cutover/delete <=24h, purge after clean receipt + delete date |

## 8. New problems

1. **Pre-existing flake, not caused here.** `go test ./...` (parallel packages)
   failed `cmd/acp-remote` `TestMigrationProbeTransientThenRecovers`
   (expected log `MIGRATE-PRESERVE-ISO-UNREACHABLE`, got a cwd-gate line).
   The test passes 3/3 standalone and `go test -p 1 ./...` is green. It is a
   timing/load flake in an unrelated package; this lane did not touch it.
2. **Latest-observation retraction semantics.** Retracting the latest
   observation for a task hides that task from `task_observation_latest`
   instead of falling back to the previous row. This is intentional for orphan
   retraction (the task no longer has an authority row) and is append-only,
   but it is a behavior worth knowing before adding general retractions.
3. **Attempts projection.** Until the authority has a dedicated `attempts`
   column, `attempts_source=epoch_projection` is the only honest source. It is
   declared in every report, not inferred.

## 9. Not done here

No merge, deploy, registry change, branch deletion or production cutover. The
r2 contract script still targets the not-yet-merged production views; this lane
does not reopen it. The keeper merges this branch.
