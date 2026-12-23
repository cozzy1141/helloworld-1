# Task tracking S2 claim core (r2) settlement

Date: 2026-12-23
Branch: `feat/task-tracking-s2-claim-r2-20261223`
Marker: `TASK-S2-CLAIM-R2-DONE`
Status: **settled, pending review/merge** (not merged to `beta`/`main`, not deployed, flag not turned on)

## Scope (one slice only)

Claim core of the S2 admission path: one winner for concurrent claims of the
same `dedup_key`, fencing token against write-back by an expired holder, and
reclaim of an expired lease. Model selection, admission scoring and the
20-way slot watermark are explicitly out of scope and unchanged.

The earlier attempt for this lane never landed (`8285` successor was
`pending_review` and its spawn died), but the branch itself already held a
pushed fail-first checkpoint and implementation. This session fetched that
branch, verified it, and hardened the replay path (see "This session's delta").

## Reuse (no parallel claim system)

- `internal/bridgedb/task_tracking.go`: `ClaimTask`'s CAS was extracted into
  `claimTaskTx`; both `ClaimTask` and `AdmitTaskClaims` call that one CAS.
- Epoch fencing: `verifyTaskClaim` + the epoch/token-hash CAS in
  `RenewTaskClaim` and `TransitionTask` reject an expired holder's write-back.
- Lease reclaim: existing `ReapExpiredTaskClaims` (CAS advances epoch, clears
  owner/token/expiry) and the expired-claim recovery inside `claimTaskTx`.
- Authority tables `tasks` / `task_events` and the existing
  `events.dedupe_key` UNIQUE ledger (round idempotency), not a new journal.
- `WithTx` on a `_txlock=immediate` SQLite DSN: one writer per DB, so the
  dedup read/claim/record sequence is serialized (single-writer) on top of the
  per-task epoch CAS.
- `docs/lifecycle-registry.md` flag registry for the rollout flag.

## Implementation

- `internal/bridgedb/task_claim_core.go`: `AdmitTaskClaims` with modes
  `off|shadow|claim` (default `off`), `Limit` as a plain row cap (`0` =
  unlimited, no MB/slot estimate), optional `DedupKey`, and shadow JSONL.
  - `off`: no read, no write, no decision.
  - `shadow`: records would-claim decisions to the shadow ledger only; the
    task row is not mutated and nothing is enforced.
  - `claim`: runs the shared CAS; a round with a `DedupKey` is recorded in
    `events.dedupe_key`, and a concurrent/replayed round returns the recorded
    round with `Replayed=true`, `Claimed=0`, every decision `Claimed=false`,
    `Reason=replayed`, and no plaintext token.
- `cmd/bridge/tasks.go`, `cmd/bridge/tasks_db.go`: `bridge tasks db admit`
  with `-claim-mode`, `-claim-cap`, `-dedup-key`, `-claim-shadow-ledger`
  (mode/cap also read `BRIDGE_TASK_CLAIM_MODE` / `BRIDGE_TASK_CLAIM_CAP`).
- Rollout: default off; cutover when 7 shadow days show zero would-claim vs
  claimed divergence and keeper signs off; old flags removed 2026-12-28.
  Registered in `docs/lifecycle-registry.md` as `task-claim-core-flag`.

### This session's delta

Replay decisions previously kept `claimed=true` from the recorded round while
the round counter was zero and the token was stripped. A dispatcher that looked
at the decision instead of the round could double-dispatch on a replay. Replay
now clears `Claimed`, clears the token and sets `Reason=replayed`; the
concurrency test asserts that a replayed round grants nothing.

## Fail-first (RED then GREEN)

Checkpoint commit `b80801b` (test-only, pushed) is RED on the beta tree because
the interface does not exist:

```
$ go test ./internal/bridgedb -run 'TestAdmitTaskClaims' -count=1
internal/bridgedb/task_claim_core_test.go:96:39: undefined: TaskClaimOptions
internal/bridgedb/task_claim_core_test.go:97:9: undefined: TaskClaimModeClaim
internal/bridgedb/task_claim_core_test.go:107:19: s.AdmitTaskClaims undefined (type *Store has no field or method AdmitTaskClaims)
FAIL	github.com/stickland1101/bridge/internal/bridgedb [build failed]
failfirst_rc=1
```

Same fixture GREEN at the implementation head:

```
$ go test ./internal/bridgedb -run 'TestAdmitTaskClaims' -count=1
ok  	github.com/stickland1101/bridge/internal/bridgedb	0.879s
test_rc=0

$ go test ./internal/bridgedb -run 'TestAdmitTaskClaims' -count=1 -race
ok  	github.com/stickland1101/bridge/internal/bridgedb	36.987s
race_rc=0
```

Covered cases: 8 concurrent stores, same dedup key -> exactly one winner,
one claimed decision, one plaintext token, one `task_events` claimed event,
zero double dispatch; expired epoch cannot renew/transition; expired lease is
reaped and re-claimed with a higher epoch; shadow records without mutating;
off is a no-op.

Acceptance script (real CLI, fresh DB, two concurrent processes):

```
$ ./scripts/acceptance/task-tracking-s2-claim-r2-20261223/run.sh /tmp/bridge-s2-bin
PASS cold_start_nothing_claimed
PASS one_winner
PASS one_claimed_event
PASS replay_no_reclaim
PASS shadow_would_claim
PASS shadow_no_mutation
PASS expired_lease_reaped
PASS lease_reclaimed
PASS stale_fence_rejected
SUMMARY pass=9 fail=0 overall=PASS
acceptance_rc=0
```

## Smoke (exact commands, rc and raw output)

Empty-DB cold start:

```
$ /tmp/bridge-s2-bin tasks db admit -claim-mode claim -claim-cap 1 -owner cold -dedup-key cold-1 -db /tmp/s2-smoke2/bridge.db
mode=claim dedup_key=cold-1 replayed=false claimed=0 skipped=0 decisions=0
cold_rc=0
```

Two concurrent CLI admits of one task with the same dedup key:

```
$ /tmp/bridge-s2-bin tasks db create smoke-1 -db /tmp/s2-smoke2/bridge.db   # rc=0
$ /tmp/bridge-s2-bin tasks db admit -claim-mode claim -claim-cap 1 -owner w1 -dedup-key smoke-round -db ... &   # w1
$ /tmp/bridge-s2-bin tasks db admit -claim-mode claim -claim-cap 1 -owner w2 -dedup-key smoke-round -db ... &   # w2
w1_rc=0
mode=claim dedup_key=smoke-round replayed=true claimed=0 skipped=0 decisions=1
task_id=smoke-1 rank=1 claimed=false epoch=1 owner=w2 expires_at=1798032166288 token= reason=replayed
w2_rc=0
mode=claim dedup_key=smoke-round replayed=false claimed=1 skipped=0 decisions=1
task_id=smoke-1 rank=1 claimed=true epoch=1 owner=w2 expires_at=1798032166288 token=f60a707f9c51aad97f4b5f5e464ca6ef87a9428b2aa39b0a reason=
claimed_events=1
```

Only the winner returns a plaintext token; the replayed process reports zero
new claims and no token.

## PASS_TO_PASS and tree checks

```
$ go test ./internal/bridgedb ./internal/lanequeue ./internal/sched -count=1
ok  	github.com/stickland1101/bridge/internal/bridgedb	13.539s
ok  	github.com/stickland1101/bridge/internal/lanequeue	19.143s
ok  	github.com/stickland1101/bridge/internal/sched	4.229s
tests_rc=0

$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
$ gofmt -l <changed files>
(no output)
```

## Clone shape

Session clone `/tmp/bridge-s2-claim-r2`, `--filter=tree:0 --single-branch -b beta`
from origin `https://github.com/stickland1101/bridge.git`, target-repo binding
checked first with `git ls-remote origin beta` -> `b77c10c... refs/heads/beta`.
`/work/bridge` existed but was shallow and on `main` with a main-only fetch
refspec, so the isolated `/tmp` clone was used per keeper rule.

Direct GitHub fetch has no credentials:

```
$ GIT_CONFIG_GLOBAL=/dev/null git ls-remote https://github.com/stickland1101/bridge.git beta
fatal: could not read Username for 'https://github.com': No such device or address
direct_rc=128
```

So this session used the existing global `insteadOf` detour
(`https://github.com/` -> `https://code.stickland.top/v1/cred/v1/git/git/github/`)
for transport, and noted it here. Configured remotes (broker is NOT the fetch
origin in config):

```
origin_url=https://github.com/stickland1101/bridge.git
pushurl=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
$ git remote -v
origin	https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git (fetch) [tree:0]
origin	https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git (push)
```

## Registration surface

1. **DB schema**: none new. No migration, no new table/column/index. Reuses
   `tasks`, `task_events` and the `events.dedupe_key` UNIQUE column.
2. **CLI**: `bridge tasks db admit` plus `-claim-mode`, `-claim-cap`,
   `-dedup-key`, `-claim-shadow-ledger`.
3. **Environment**: `BRIDGE_TASK_CLAIM_MODE` (default off),
   `BRIDGE_TASK_CLAIM_CAP` (default 0 = unlimited).
4. **Flag registry**: `docs/lifecycle-registry.md` row `task-claim-core-flag`
   (shadow stage, cutover condition, removal date 2026-12-28).
5. **Acceptance asset**: `scripts/acceptance/task-tracking-s2-claim-r2-20261223/run.sh`.
6. **Deploy/service config**: none changed; no flag enabled, no deploy.

## New problems

None blocking. One operational note: `/work/bridge` is a shallow checkout on
`main` with `remote.origin.fetch=+refs/heads/main:...`, so beta work must use an
isolated clone (or add an explicit fetch refspec); this session did not modify
that shared checkout. Replay semantics were hardened as described above.

## Self-check

Only `feat/task-tracking-s2-claim-r2-20261223` is pushed. No merge to `beta` or
`main`, no branch deletion, no deploy, no flag turned on. Remote head is
verified with `git ls-remote origin refs/heads/feat/task-tracking-s2-claim-r2-20261223`
after the push.

TASK-S2-CLAIM-R2-DONE
