BRANCH-DELETE-TRUE-CONFLICT-R2-20261223-DONE

# Branch-delete true r2: docs/lifecycle-registry.md semantic conflict successor

Lane task 8412, repo `bridge`. This branch is a conflict-resolution successor:
it does not merge directly into `beta` and does not delete the source branch.

- New branch: `fix/branch-delete-true-conflict-r2-20261223`
- Baseline: `origin/beta` = `c4076353` (not merged into)
- Source: `origin/feat/branch-delete-true-20261223` = `a7ec032d`
- Worktree: `/work/bridge-wt-branch-delete-true-conflict-r2-20261223T230842-255672`
- Session dir: `/tmp/bdr2-onElGU`

## Ancestry check (first step)

```
$ git merge-base --is-ancestor origin/beta origin/feat/branch-delete-true-20261223
beta_is_ancestor_of_source=1          # not an ancestor
$ git merge-base --is-ancestor origin/feat/branch-delete-true-20261223 origin/beta
source_is_ancestor_of_beta=1          # not an ancestor
$ git merge-base origin/beta origin/feat/branch-delete-true-20261223
880dd982e6b3e20c828c77f16562098647274e0e
```

The source branch is based on the six-gate branch (`528c8ffb`), which is still
not merged into beta (`git merge-base --is-ancestor 528c8ffb origin/beta` rc=1).
So this is a real two-sided merge, not a fast-forward.

## Conflict resolution

`git merge --no-ff origin/feat/branch-delete-true-20261223` produced exactly one
conflict: `UU docs/lifecycle-registry.md` (the same file named by the task).
All code changes merged cleanly.

The conflicting hunk is the shadow table around:

- `HEAD` (beta): the newer `dash-db-read-shadow` row, which adds
  `scripts/lib/dash_db_read_evidence.py`, `scripts/verify-dash-canary-evidence.sh`
  and the deploy evidence paths.
- source: a new `branch-delete-six-gate-shadow` row inserted before that row;
  its side still carried the older base copy of `dash-db-read-shadow`.

Resolution: keep both registration semantics, with no duplication:

1. `branch-delete-six-gate-shadow` (source side) is kept.
2. `dash-db-read-shadow` is kept once, in the newer beta form (HEAD). The older
   base copy that came along on the source side is dropped; beta's newer row is
   the semantic successor.

`BRIDGE_CRED_DELETE_MERGED`, `BRIDGE_CRED_BRANCH_DELETE_GATE`,
`BRIDGE_CRED_BRANCH_DELETE_TRUE`, `cred-delete-merged-off` and
`cred-branch-delete-true-off` rows merged automatically from the source side.
No conflict semantics were ambiguous, so nothing is marked UNKNOWN.

Final registry diff versus beta contains only source-side additions/updates; the
`dash-db-read-shadow` row is absent from the diff (byte-identical to beta).

## Validator

```
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=119 cap=44 dead-code=7 dual-write=16 kill-switch=27 shadow=17 workaround=8
validator_rc=0
```

## Whole-tree build + vet

```
$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
```

## Affected-module smoke (real start / key path / real interface)

Affected modules: `internal/credbroker` (delete gate + true-delete switch) and
`internal/branchcleanup` (crawl protection mirrors).

Package tests, rc=0:

```
$ go test ./internal/credbroker ./internal/branchcleanup -count=1
ok  github.com/stickland1101/bridge/internal/credbroker  78.821s
ok  github.com/stickland1101/bridge/internal/branchcleanup  3.697s
test_rc=0
```

Real smoke (not unit-only): the real `Server.AdminHandler` starts on a real HTTP
listener, the upstream is a real git smart-HTTP fixture, and the repo is a
synthetic bare repo under `t.TempDir()`; no production branch is touched.

```
$ go test ./internal/credbroker -run 'TestBranchDeleteTrue|TestProtectedDeletePatternsCoverCrawl' -v -count=1
=== RUN   TestBranchDeleteTrueSwitchOffKeepsMergedBranch
--- PASS: TestBranchDeleteTrueSwitchOffKeepsMergedBranch (0.60s)
=== RUN   TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow
--- PASS: TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow (0.49s)
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch
--- PASS: TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch (0.29s)
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/open-pr
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/in-flight
--- PASS: TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch (1.01s)
=== RUN   TestBranchDeleteTrueSwitchEscapeHatch
--- PASS: TestBranchDeleteTrueSwitchEscapeHatch (0.79s)
=== RUN   TestBranchDeleteTrueSwitchOffStillProposes
--- PASS: TestBranchDeleteTrueSwitchOffStillProposes (0.41s)
=== RUN   TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed
--- PASS: TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed (0.70s)
=== RUN   TestProtectedDeletePatternsCoverCrawlAndBackup
--- PASS: TestProtectedDeletePatternsCoverCrawlAndBackup (0.00s)
PASS
ok  github.com/stickland1101/bridge/internal/credbroker  4.312s
smoke_rc=0
```

This integration smoke is the real path: admin HTTP request -> gate evaluation ->
real git ref mutation against the fixture -> post-delete `ls-remote` verify and
audit row. The registry conflict is doc-only; the code smoke above covers the
modules whose behavior this branch brings forward.

## Registration surface

| Surface | Touched | Settlement |
|---|---|---|
| registry / env | yes | `BRIDGE_CRED_BRANCH_DELETE_GATE`, `BRIDGE_CRED_BRANCH_DELETE_TRUE` env rows; `branch-delete-six-gate-shadow` shadow row; `cred-branch-delete-true-off` kill-switch row; updated `BRIDGE_CRED_DELETE_MERGED`/`cred-delete-merged-off` line refs. Validator GREEN (above). |
| double-write | none | One audit sink (`d.audit.Write`) in `internal/credbroker/delete_merged.go`; the post-delete verified row (`use.delete-merged-verified`, line 723-725) is a second row in the same append-only sink, not a second source of truth. |
| overlap with in-flight / settled-unmerged branches | yes, docs only | Unmerged branch-delete family all touch `docs/lifecycle-registry.md` plus `propose.go`/`server.go` (not this branch's code files): `fix/branch-delete-trueswitch-gate-20261223` b7adf837, `fix/branch-delete-shadow-20261223` 8db81ff3, `fix/branch-delete-shadow-r2-20261223` 70607a58, `fix/branch-delete-shadow-apply-20261223` 65c85283, `fix/branch-delete-shadow-cutover-20261223` d4bd0ca0, `fix/branch-delete-merged-gate-20261223` 7d943c28. Source's base `feat/branch-delete-gate-r2-20261223` (528c8ffb) overlaps the same registry/code and is still unmerged. `feat/cred-broker-mirror-singleflight-20261223` overlaps only other credbroker files (`config.go`, `gitmirror*`, `gitrelay*`), not `delete_merged.go`/`delete_gate.go`/`branchcleanup.go`. Registry-row conflicts are expected when these land together; this branch keeps both rows without duplication. |
| schema / table | none | No new table, column, index or migration. Diff contains no `*.sql`/migration/schema files; the gate reads existing `changes`/`lanes` read-only. |

## Push / head

Checkpoint pushed before the settlement report:
`2e61aba8` on `fix/branch-delete-true-conflict-r2-20261223`, baseline `beta`
`c4076353` -> unique commits > 0. The settlement-report commit is pushed after
this file and the upstream head is the authoritative final value
(`git ls-remote origin refs/heads/fix/branch-delete-true-conflict-r2-20261223`).

## New issues

None. No UNKNOWN was needed: the conflict was fully explained by the two sides'
rows and the registry validator is GREEN.
