# Branch-delete propose shadow endpoint (batch 1A continuation of 7856)

- Lane: `fix/branch-delete-propose2-20261222`
- Repo: `bridge`
- Branch: `fix/branch-delete-propose2-20261222`
- Base: `29099487` (merge of PR #59 from beta; lane baseline `6ff16de9`)
- Head at settlement: pushed branch head (see `git ls-remote` self-check below)
- Marker: `BRANCH-DELETE-PROPOSE2-DONE`

## Scope decision

7856 was cancelled as a 5.97 MB repetition with no settlement and must not be
re-dispatched as-is. Its branch `fix/branch-delete-propose-20261222` was checked
first:

```
$ git ls-remote origin 'refs/heads/fix/branch-delete-propose*'
(empty)  rc=0
```

No pushed checkpoint existed, so per the task text this lane does only the
propose endpoint plus the minimal grading mechanism. The existing execute
endpoint was not changed.

A separate re-dispatch of the same cancelled work exists in flight as
`fix/branch-delete-propose-r2-20261222` (its own `/v1/branch-delete/propose`
design); it is a conflict surface, recorded below, not a base for this lane.

## Changes

| File | Change |
|---|---|
| `internal/credbroker/delete_merged.go` | `proposeDeletePath = /v1/delete-merged/propose`, `OpProposeDelete`, coarse `deleteMergedGrade` (eligible, already-absent, stale-head, not-merged, protected, refused, unknown), `proposeDeleteResponse`, `writeProposeDenial`, `ServeProposeHTTP`; execute and propose now share one `serve(w, r, propose)` evaluation so the shadow cannot drift from the real decision. Propose never pushes, never advances a ref, never writes `use.delete-merged` rows and never records the execute backoff. |
| `internal/credbroker/server.go` | Mounts the propose route on `AdminHandler()` only (next to `/v1/delete-merged`). `DataHandler()` stays without it. |
| `internal/credbroker/delete_merged_test.go` | Failing fixtures first: `TestProposeDeleteEligibleNeverDeletesAndMatchesExecute`, `TestProposeDeleteGradesUnmergedStaleProtected`, `TestProposeDeleteRefusedUnknownHasNoSideEffects`, `TestProposeDeleteAdminOnlyAndTrustedCaller`. |

Single source of truth: one `serve()` for both endpoints. `would_delete` is
true only for `grade=eligible`; `unknown` can never read as a pass.

## Verification

### Failing fixtures first

Before the route existed:

```
$ go test ./internal/credbroker -run 'TestProposeDelete' -count=1
--- FAIL: ... propose response is not JSON: invalid character 'p' after top-level value: 404 page not found
```

After the implementation:

```
$ go test ./internal/credbroker -run 'TestProposeDelete|TestDeleteMerged' -count=1
ok  github.com/stickland1101/bridge/internal/credbroker  22.118s

$ go test ./internal/credbroker -count=1 -timeout 15m
ok  github.com/stickland1101/bridge/internal/credbroker  413.555s
```

### Whole-tree gate

```
$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
```

### Real-binary smoke (not unit/build only)

Module: `internal/credbroker` propose endpoint. Binary: real `cmd/cred-broker`
built with `go build -o /tmp/lane-deletepropose2-20261222/bin/cred-broker
./cmd/cred-broker` (build rc=0), called through its real admin unix socket with
`curl --unix-socket ... -X POST`. Upstream fixture: local bare repo served over
smart HTTP (`git http-backend` behind a small ThreadingHTTPServer harness in
`/tmp`; the bridge feature itself is not an external script). Raw log is
committed at `reports/branch-delete-propose2-20261222-smoke.log`.

Exact command shape and key raw outputs:

```
$ curl -sS --max-time 120 --unix-socket /tmp/lane-deletepropose2-20261222/admin.sock \
    -X POST -H 'Content-Type: application/json' \
    http://localhost/v1/delete-merged/propose \
    -d '{"mode":"manual","repo":"stickland1101/bridge","branch":"fix/smoke-merged2","expected_head":"<head>"}'
{"ok":true,"propose":true,"grade":"eligible","would_delete":true,...,
 "head":"b662bbca...","expected_head":"b662bbca...","ancestor_of":"main",
 "merge_base":"b662bbca..."}
rc=0
# ref after propose (twice): b662bbca... (unchanged)

$ .../propose ... branch=fix/smoke-unmerged
{"ok":false,"propose":true,"grade":"not-merged","would_delete":false,...,
 "code":"delete-denied","hint":"source branch is not an ancestor of main or beta; refusing the delete"}
rc=0
# unmerged ref unchanged

$ .../propose ... branch=beta
{"ok":false,"propose":true,"grade":"protected","would_delete":false,...}
rc=0
# beta ref unchanged

$ .../propose ... branch=fix/smoke-merged   (already deleted by execute below)
{"ok":true,"propose":true,"grade":"already-absent","would_delete":false,...}
rc=0

$ .../propose ... (upstream HTTP server stopped)
{"ok":false,"propose":true,"grade":"unknown","would_delete":false,...,
 "code":"upstream-error","hint":"cannot read the upstream refs","retry_after_s":15}
rc=0
# repeated immediately: same unknown, NOT an execute backoff; both calls reached upstream

$ curl ... http://localhost/v1/delete-merged -d '{"mode":"manual",...}'
{"ok":true,"deleted":true,"head":"20e34e22...","ancestor_of":"beta",...}
rc=0
# ref after execute: absent (git rev-parse: unknown revision)
```

Audit evidence from the smoke state dir:

- `use.propose-delete` rows with `decision=propose`, `op=propose-delete`,
  `result=eligible` for the eligible shadow and `grade=` in the detail.
- Exactly one `use.delete-merged` row (`decision=allow`, `result=ok`,
  `grade=eligible`, `ancestry=ancestor-of-beta`) from the execute call.
- Secret leak check: `grep -c 'dummy-upstream-secret-value' state/*.jsonl` -> `0`.

Note on the first propose in the smoke: it returned `grade=unknown` after a
transient upstream read failure, while the following execute of the same branch
succeeded (`grade=eligible`) and the follow-up propose on a second branch
returned `eligible` twice. The `unknown` is reported as `unknown`, not as a
pass.

## Registration surface checklist

| Face | Write? | Evidence / reason |
|---|---|---|
| registry | One reference update only | `docs/lifecycle-registry.md` already registers `BRIDGE_CRED_DELETE_MERGED`; its consumer line reference is updated to the current switch location. No new lifecycle row: propose adds no switch, env, schema or state transition, and is a read-only diagnostic of the existing delete-merged decision, not a rollout shadow with an expiry. |
| env | No new env | Propose reuses `BRIDGE_CRED_DELETE_MERGED`; the same kill switch gates both endpoints before any upstream read. |
| schema | No DB schema change | The new audit event name `use.propose-delete` rides the existing append-only `Event` shape and columns; no migration, no enum/check to extend (no other consumer of the event name exists). |
| dual-write | No new dual-write | Propose rows go through the same single `credSink` path as every cred event (JSONL mirror + unified DB). The propose row is an observation, not a second deletion truth. |
| conflict faces | See below | |

### Conflict faces

- `fix/branch-delete-propose-r2-20261222` (another re-dispatch of 7856): adds
  `internal/credbroker/propose.go` plus 23 lines in `server.go` for a parallel
  `/v1/branch-delete/propose` endpoint gated by its own switch. It does not
  touch `delete_merged.go`, but its `server.go` hunk is adjacent to this
  lane's mount, so a textual conflict is likely and a semantic consolidation
  is needed at merge time. Checked with
  `git diff 29099487 origin/fix/branch-delete-propose-r2-20261222 -- internal/credbroker/`.
- Lanes 7860/7861/7870/7871: no branch or worktree identifiable by those ids
  exists on this host or in remote branch names at check time
  (`git ls-remote origin 'refs/heads/*'` has no such names; only a hash
  substring matched). This is UNKNOWN, not a pass; re-check at merge time.
- `/work/bridge` main worktree: no dirty file touching
  `internal/credbroker/delete_merged.go` or `server.go` at check time.

## Full-process section

Resources touched / needed:

- `/work/branch-delete-propose2-20261222`: isolated worktree. It disappeared in
  session migrations; if absent, recreate with
  `git worktree add <path> fix/branch-delete-propose2-20261222` after fetching
  the remote branch. The remote branch is the only authoritative copy.
- `/tmp/lane-deletepropose2-20261222`: smoke fixture, broker binary, audit state.
  If absent, regenerate from the recipe in this report; nothing authoritative
  lives there.
- Remote branch `fix/branch-delete-propose2-20261222` on the broker remote
  (insteadOf -> `code.stickland.top`). Only this branch was pushed; no merge to
  main, no deploy (per the task instruction).
- Broker admin unix socket + loopback ports 38896/38897 during the smoke; both
  processes were killed afterwards.
- `docs/lifecycle-registry.md` (line reference), `reports/` (this report and the
  raw smoke log).

Credentials: only the broker capability path. The fixture token was a dummy
value passed through the entry's `token_env`; it never appears in the audit
rows, this report or a commit.

Debts recorded for a later lane (no PLAN file exists in this repo; checked, so
the debts live here):

1. Consolidate the two parallel propose endpoints
   (`/v1/delete-merged/propose` here and `/v1/branch-delete/propose` in r2)
   once both land.
2. `GitRelay.runGitTimeout` can outlive its context deadline when a git
   grandchild keeps the stdout/stderr pipe open: observed over dumb HTTP as a
   handler blocked in `Cmd.Wait` -> `awaitGoroutines` well past the 60 s fetch
   timeout. Root cause UNKNOWN; the smoke was moved to smart HTTP. This is
   pre-existing and outside the propose endpoint scope.

## New problems (migrations / environment)

- Four gateway/session-migration errors hit this lane. Two rolled the executor
  back to an older snapshot, removing the `/work` worktree and `/tmp` fixture
  and losing uncommitted edits. Nothing was lost in the final state: the work
  was re-applied and pushed, and the branch is the durable record. Mitigation
  used afterwards: commit and push every checkpoint immediately.
- One smoke push failed with
  `fatal: could not read Username for 'https://github.com'` because the smoke
  had exported a fixture `HOME` without the broker `insteadOf` rewrite. The
  commit was re-pushed with the normal `HOME`: `push_rc=0`. No credential was
  involved or logged.

## Self-check

```
$ git ls-remote origin 'refs/heads/fix/branch-delete-propose2-20261222'
217941cb79b1d2557bb65c649436aa632617ed39  refs/heads/fix/branch-delete-propose2-20261222
```

Head `217941cb` != baseline `29099487`/`6ff16de9`; unique commits on the branch
> 0 (`6ff16de9`, `aa70a751`, `c3fe65e7`, `217941cb`, plus this report commit).
Branch pushed; marker below.

BRANCH-DELETE-PROPOSE2-DONE
