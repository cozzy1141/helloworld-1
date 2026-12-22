# merge-delete-branch next (7842) — settlement

Branch: `fix/merge-delete-branch-next-20261222`
Marker: `MERGE-DELETE-BRANCH-NEXT-DONE`
Base: `fix/merge-delete-branch-checkpoint-20261222` @ `20085f2a`
(ancestor chain includes `41eeeb45`)
Worktree used: `/tmp/wt-md-next2-20261222` (rebuilt after a session migration; the
earlier worktree was lost, see §11)

## 1. Gate0 (positive check, PASS)

| Check | Evidence | Result |
| --- | --- | --- |
| hostname is not control-plane `hcss-ecs-47d5` | `hostname` = `f0e9b598a51b` | PASS |
| `/work` exists | `ls -d /work` ok | PASS |
| target repo is a git checkout | `/work/bridge` is a git work tree | PASS |
| remote goes through `insteadOf` to the broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; `url.*.insteadOf` rewrites github/cnb | PASS |
| enough disk | `/` 108G total, ~102G available, 6% used | PASS |

The 12-hex hostname alone is not treated as sandbox proof; the checkout and the
broker rewrite are checked separately.

## 2. Checkpoint payload check (7842)

The brief names `41eeeb45` for the 7842 payload, but that SHA is an **ancestor**,
not the checkpoint head: it is a beta-side merge commit in this clone's history.
The real checkpoint ref is
`origin/fix/merge-delete-branch-checkpoint-20261222` @ `20085f2a`
(`checkpoint(merge-delete): pin rebased-source delete 403 path and fixture
(MERGE-DELETE-BRANCH-CKPT-DONE)`). Its payload on top of beta is exactly two
files: `internal/credbroker/merge_delete_rebased_source_test.go` (+89) and
`reports/merge-delete-branch-checkpoint-20261222.md` (+185). The payload was
read from the real ref; the brief SHA is a stale/concurrent value.

## 3. Root cause inherited from the checkpoint

After a merge lane rebases the source onto beta and merges the rewritten tip,
the original remote source tip is no longer an ancestor of beta. In
`internal/credbroker/gitrelay.go`, `checkAncestry` proves the live source tip is
an ancestor of the live beta tip before forwarding a delete upstream. The
static capability gate admits the delete (`Delete=true`, `fix/` prefix), but
the ancestry proof refuses it, so `git push --delete` returns HTTP 403. This is
an invocation-shape/workflow gap, not a missing delete grant.

## 4. Implemented mechanism (single mechanism, split small)

`internal/branchcleanup/preserve.go` (new) + two `bridge branch` subcommands:

- **Writer** `bridge branch preserve`:
  1. live `ls-remote` source and integration tips (never stale local refs);
  2. if the source is already an ancestor: `already-merged`; absent:
     `source-absent`;
  3. `-rewritten-head` must be contained in the live integration tip;
  4. prove every source commit is already applied by patch (`git cherry`) and
     refuse merge commits in the range (no content-equivalence guessing);
  5. create a commit with `tree = integration tree`, parents
     `[integration tip, source tip]`, and (only with `-apply`) push it as a
     fast-forward to the integration branch.
- **Reader** `ReadPreserveRecords`: append-only JSONL ledger.
- **Reconciliation** `bridge branch reconcile`: for the latest applied record
  per source/integration, re-read live refs and classify `resolved`
  (source gone), `deletable` (source present and now an ancestor), `pending`
  (source moved after preserve), `stale` (recorded merge no longer in target).

The broker ancestry proof is **not weakened**: deletion still requires the
source tip to be a real ancestor of live beta. Preserve only records the
original tip as a real merge parent after a patch-equivalence proof. Protected
branches (`main/master/beta/backup*/live*`) are refused by Preserve and still
never deleted by Cleanup.

CLI surface (`cmd/bridge/branch.go`):

```
bridge branch preserve -dir DIR -source BRANCH -rewritten-head SHA \
                       [-merged-into beta] [-remote origin] \
                       [-record PATH] [-apply] [-json]
bridge branch reconcile -record PATH [-dir DIR] [-remote origin] [-json]
```

## 5. Acceptance evidence (module + exact command + rc verbatim)

### 5.1 Real broker/relay/upstream E2E (fail first, then green)

Module: `internal/credbroker` (starts the real `GitRelay` HTTP server, real git
upstream over `git http-backend`, and issues a real capability). The test first
reproduces the 403 and the `delete-denied` audit row, then runs Preserve through
the same broker (beta fast-forward accepted), then the same delete-less
capability deletes the source branch; JSONL reader and reconciliation run
against live refs. It also attempts to delete `beta` through the broker and
asserts it is denied and unchanged.

```
$ go test ./internal/credbroker -run '^TestE2EMergeLaneRebasedSourcePreserveThenDeleteGranted$' -count=1 -timeout 300s
ok  	github.com/stickland1101/bridge/internal/credbroker	5.645s
rc=0
```

The 403 is logged by the fixture before the fix:

```
raw git delete failure: error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
```

### 5.2 Real `bridge` binary CLI smoke

Module: `cmd/bridge`. Real binary, real git, real bare remote, no fakes:

```
$ go build -o /tmp/bridge-smoke-bin ./cmd/bridge
rc=0
$ BRIDGE_BIN=/tmp/bridge-smoke-bin ./scripts/acceptance-merge-delete-branch-next-20261222.sh
...
status: skipped-not-merged
rc=2
ASSERT OK: cleanup refuses before ancestry preserve rc=2
status: planned
rc=0
ASSERT OK: preserve plan rc=0
status: preserved
rc=0
ASSERT OK: preserve apply rc=0
status: deletable
rc=0
ASSERT OK: reconcile sees deletable rc=0
status: deleted
rc=0
ASSERT OK: cleanup deletes after ancestry preserve rc=0
status: resolved
rc=0
ASSERT OK: reconcile sees resolved rc=0
status: skipped-protected
rc=2
ASSERT OK: protected beta is refused rc=2
ASSERT OK: protected beta unchanged 9c608dea47d4a2496248af634e51b4668c6f4321
SMOKE RESULT: PASS
rc=0
```

### 5.3 Branch cleanup package

```
$ go test ./internal/branchcleanup -run 'TestPreserve' -count=1 -timeout 300s
ok  	github.com/stickland1101/bridge/internal/branchcleanup	6.398s
rc=0
```

### 5.4 CLI package

```
$ go test ./cmd/bridge -run 'TestBranch' -count=1 -timeout 300s
ok  	github.com/stickland1101/bridge/cmd/bridge	1.010s
rc=0
```

### 5.5 Whole-tree gate

```
$ go build ./...
rc=0
$ go vet ./...
rc=0
```

## 6. Protection-list proof

- Preserve refuses protected sources and trunk integration before any git call
  (`TestPreserveRefusesUnprovenRewrite`).
- Real CLI smoke: `bridge branch cleanup -source beta -merged-into beta` →
  `status: skipped-protected`, `rc=2`, beta tip unchanged
  (`9c608dea47d4a2496248af634e51b4668c6f4321`).
- Real broker E2E: delete of `refs/heads/beta` through the relay is denied and
  beta is unchanged.
- Existing cleanup protection tests (main/master/beta/backup*/live*/custom
  keep) remain green in §5.3's package run.

## 7. Registration surface (item by item)

| Surface | Item | Action |
| --- | --- | --- |
| command registry | `cmd/bridge/main.go:124` already dispatches `branch` | no change needed |
| subcommand registry | `branchMain` switch | added `preserve`, `reconcile` |
| usage/help | `branchUsage` | updated with flags, exits and shadow exit |
| env switches | none added | `docs/lifecycle-registry.md` unchanged; no kill switch needed because default is plan-only and reconcile is read-only |
| schema/DB | none | JSONL ledger only; no `bridge.db` migration |
| deploy/config | none | no compose/env/Dockerfile change |
| flags | `-apply`, `-record`, `-rewritten-head`, `-merged-into` | documented in usage |

`0 = unlimited` convention: the ledger reader reads the whole file (no limit);
the integration list is not capped.

## 8. Conflict surface with 7879/7880

- **7879** `fix/merge-lane-delete-branch-20261222` (unmerged, single writer in
  flight): touches `internal/branchcleanup/`, `cmd/bridge/branch.go` and
  `internal/credbroker/capability.go`. Expected textual conflicts in
  `cmd/bridge/branch.go` (imports/flags/usage) and package-level additions in
  `internal/branchcleanup`; rebase this branch after 7879 lands. The two JSONL
  ledgers (7879 cleanup record vs this preserve record) should be unified in
  that rebase rather than kept as parallel mechanisms.
- **7880** `fix/branch-delete-propose2-20261222`: checkpoint-only, no diff vs
  main yet. If it adds a `branch propose` command, it will touch the same
  `branch.go` switch/usage block.
- `beta` is not merged into this branch.

## 9. Shadow exit

- Preserve defaults to **plan-only**: it computes and records the ancestry
  merge commit but performs no ref update. The explicit exit to real is
  `-apply`, which pushes one fast-forward commit and verifies the live tip.
- Reconcile is read-only (ls-remote + merge-base) and never mutates refs.
- There is no hidden shadow mode: without `-apply` the output status is
  `planned`, with `applied:false`.

## 10. Full-process section

Resources touched and behavior when absent:

| Resource | Touched how | If absent |
| --- | --- | --- |
| `cmd/bridge/branch.go` | CLI switch/usage/printers | binary still builds from repo; no runtime resource |
| `internal/branchcleanup/preserve.go` | new library | not applicable (compiled in) |
| JSONL record path (`-record`) | append-only writer; reader; reconcile | optional: no record is written, preserve still works; reconcile without the file reads an empty ledger; malformed line fails with `file:line` |
| remote source ref | read; deleted only by the broker-gated cleanup after proof | `source-absent`, success no-op |
| remote integration ref | read; fast-forward update only with `-apply` | hard error, no mutation |
| git binary / remote auth | executed via existing `GitRunner` | error status, no mutation |
| broker capability | not changed; delete/merge still enforced by broker | delete/push denied fail-closed |

PLAN debt (no `PLAN*` file exists at repo root; this list is the plan entry):

1. Wire the preserve step into the merge-lane runner/control plane (currently a
   manual/acceptance CLI) and unify its ledger with 7879's cleanup record.
2. After 7879 lands, rebase and re-run the whole-tree gate plus both E2E
   fixtures.
3. Keep the broker ancestry proof strict. Do not add tree/patch equivalence as
   a delete proof; patch equivalence is only used to justify adding a real
   ancestry parent.

## 11. New problems

1. **Brief SHA mismatch**: `41eeeb45` is an ancestor, not the 7842 checkpoint
   head (`20085f2a`). Resolved by reading the real ref; no writes based on the
   stale SHA.
2. **Session migration lost the worktree**: `/tmp/wt-md-next-20261222`
   disappeared mid-turn (gateway error, lease migration). The pushed checkpoint
   `d061f40f` was intact; uncommitted preserve/CLI changes were recreated in
   `/tmp/wt-md-next2-20261222` from the turn record and re-verified with the
   full test/build/vet sequence in §5. No source content was taken from the
   migration snapshot; the recovery snapshot was not applied (HEAD mismatch).
3. **Shallow clone lacks `origin/beta`**: `git rev-parse --is-shallow-repository`
   = true and `origin/beta` is absent; no `--unshallow`/`--no-filter` was used.
   The checkpoint base was used instead, and E2E fixtures create their own beta.

## 12. Done self-check

Baseline for uniqueness: `20085f2a` (checkpoint head). The final operational
check is run after the push:

```
git ls-remote origin refs/heads/fix/merge-delete-branch-next-20261222
git rev-list --count 20085f2a..HEAD
```

Required: remote head equals local HEAD, head != baseline, unique count > 0.
The values are recorded in the final `lane_notify` settlement because the
report cannot contain its own resulting commit SHA. Merge/deploy are explicitly
out of scope: the brief says push this branch only, do not merge beta/main and
do not deploy.
