BRANCH-DELETE-TRUE-DONE

# Merged-only true-delete switch (second lock on the six-gate path)

Lane task: `BRANCH-DELETE-TRUE-DONE`, repo `bridge`, branch
`feat/branch-delete-true-20261223`.

**Status: BLOCKED-DEP.** The prerequisite six-gate branch
`feat/branch-delete-gate-r2-20261223` (`528c8ffb`) is **not merged into beta**
(beta head `bf580c5c` at settlement time; `git merge-base --is-ancestor
528c8ffb bf580c5c` -> not merged). This branch is therefore based on the
gate-r2 head, not on beta and not on main, and does **not** double-merge the
gate. Once gate-r2 is merged, this branch can be rebased/merged on top.

- Branch: `feat/branch-delete-true-20261223`
- Base: `feat/branch-delete-gate-r2-20261223` = `528c8ffb`
- Worktree: `/work/bridge-bdtrue-20261223-a3f9` (isolated suffix; shared
  checkout untouched)
- Session dir: `/tmp/bdtrue-20261223-a3f9`

## What changed

The trusted `/v1/delete-merged` execute path already proves ancestry, protects
integration refs, runs the six gates and re-reads the upstream ref after the
push. This lane adds the second, independent lock that arms the real delete and
records the post-delete observation as its own audit row.

| File | Change |
|---|---|
| `internal/credbroker/delete_merged.go` | `EnvBranchDeleteTrue` / `BRIDGE_CRED_BRANCH_DELETE_TRUE` (default OFF), `branchDeleteTrueSwitchOn` (only `1/true/yes/on/execute` arm it), enforce-path refusal before mutation, `post=` audit detail, `use.delete-merged-verified` row after a fresh `ls-remote` says the ref is absent |
| `internal/credbroker/capability.go` | protected delete list gains `crawl`, `crawl/*`, `crawl-*`, `crawl_*` |
| `internal/branchcleanup/branchcleanup.go` | keep patterns mirror the same crawl protection |
| `internal/credbroker/delete_true_test.go` (new) | 8 acceptance fixtures (fail-first; see below) |
| `internal/credbroker/delete_gate_test.go` | enforce all-pass fixture now arms the true switch |
| `internal/credbroker/broker_ref_delete_test.go` | mirror test covers crawl refs |
| `docs/lifecycle-registry.md` | env row + permanent kill-switch row |

No new route, no new table, no DDL, no parallel delete system.

## Two locks

| `BRIDGE_CRED_BRANCH_DELETE_GATE` | `BRIDGE_CRED_BRANCH_DELETE_TRUE` | Execute result |
|---|---|---|
| shadow (default) | unset/off | legacy delete, gate verdict audited only |
| shadow | on | legacy delete, gate verdict audited only (the true lock only guards the enforce path; it never weakens a gate) |
| enforce | unset/off | **delete-denied** after the full gate verdict, reason `true-switch-off`, ref untouched |
| enforce | on | true-delete path: every gate must pass, then ancestry, push, and post-delete `ls-remote` verification |

The true switch is default OFF and an unrecognized value stays OFF. With the
gate enforcing, an unarmed switch fails closed before the push. The existing
`BRIDGE_CRED_DELETE_MERGED` kill switch still denies earlier.

## Merge-only and protection

- Ancestry is proven against the live `main`/`beta` tips before any mutation;
  an unmerged branch is denied and kept
  (`TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch`).
- `main`, `master`, `beta`, `crawl*`, `backup*`, `live*` remain in the static
  protected delete list; `beta` is also rejected by the source-ref policy.
- Open-PR (`changes`) and in-flight (`lanes`) rows are read read-only from
  `BRIDGE_DB`; with both locks on they deny even a merged branch
  (`TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch`).
- After the push, a fresh `ls-remote` is the only thing that can produce the
  verified row. A ref recreated by a racing hook yields `upstream-error` with
  `post=still-present`, never a success
  (`TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed`).

## Registration surface

| Surface | Touched | Settlement |
|---|---|---|
| env | yes | `BRIDGE_CRED_BRANCH_DELETE_TRUE` registered in the `docs/lifecycle-registry.md` env table (default, consumer file:line). No deploy/systemd/compose env file change: the broker reads process env per request. |
| registry / lifecycle | yes | permanent kill-switch row `cred-branch-delete-true-off`, owner `cred-broker`, monthly drill, expiry `2026-12-28`. Validator: `GREEN registry=docs/lifecycle-registry.md rows=119 cap=44 dead-code=7 dual-write=16 kill-switch=27 shadow=17 workaround=8`, rc=0. |
| schema / migration | none | No new table, column, index or migration. The gate already reads existing `changes`/`lanes` read-only; this switch adds no storage. |
| API surface | none | Same admin-socket `/v1/delete-merged`; the only new event name is the audit row `use.delete-merged-verified`. |
| double-write | none | One audit sink (`d.audit.Write`). The verified row is a second row in the same append-only sink, not a second source of truth; the response still comes from the same post-delete read. |
| file overlap | none | The only overlapping branch-delete ref on origin is gate-r2, which is this branch's base (settled-unmerged, not merged to beta). `/work/bridge` dirty files do not touch `delete_merged.go`, `delete_gate.go`, `capability.go`, `branchcleanup.go` or `lifecycle-registry.md`. |

## Acceptance: fail first, then green

The same acceptance file was run on the base commit before the implementation:

```
# base: 528c8ffb docs(reports): settle six-gate branch-delete r2 with smoke evidence
$ go test ./internal/credbroker -run 'TestBranchDeleteTrue|TestProtectedDeletePatternsCoverCrawl' -count=1
--- FAIL: TestBranchDeleteTrueSwitchOffKeepsMergedBranch
    true switch off: status=200 body=map[... deleted:true ...]
--- FAIL: TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow
    no post-delete verified audit row
--- FAIL: TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/open-pr
    open-pr: status=200 body=map[... deleted:true ...]
--- FAIL: TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/in-flight
    in-flight: status=200 body=map[... deleted:true ...]
--- FAIL: TestBranchDeleteTrueSwitchEscapeHatch
    escape hatch: status=200 body=map[... deleted:true ...]
--- FAIL: TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed
    post-verify deny row missing post=still-present
--- FAIL: TestProtectedDeletePatternsCoverCrawlAndBackup
    "refs/heads/crawl" must be protected from deletion
FAIL
rc=1
```

Full log: `reports/branch-delete-true-20261223-fail-first.log`.

## Smoke

Module `internal/credbroker`: the real `Server.AdminHandler` is started on a
real HTTP listener, the upstream is a real git smart-HTTP fixture, and the
repo is a synthetic bare repo under `t.TempDir()`. No production branch is
touched.

```
$ go test ./internal/credbroker -run 'TestBranchDeleteTrue|TestProtectedDeletePatternsCoverCrawl' -v -count=1
=== RUN   TestBranchDeleteTrueSwitchOffKeepsMergedBranch
--- PASS: TestBranchDeleteTrueSwitchOffKeepsMergedBranch (0.50s)
=== RUN   TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow
--- PASS: TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow (0.41s)
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch
--- PASS: TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch (0.25s)
=== RUN   TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch
    --- PASS: TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/open-pr (0.31s)
    --- PASS: TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch/in-flight (0.32s)
=== RUN   TestBranchDeleteTrueSwitchEscapeHatch
--- PASS: TestBranchDeleteTrueSwitchEscapeHatch (0.69s)
=== RUN   TestBranchDeleteTrueSwitchOffStillProposes
--- PASS: TestBranchDeleteTrueSwitchOffStillProposes (0.34s)
=== RUN   TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed
--- PASS: TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed (0.41s)
=== RUN   TestProtectedDeletePatternsCoverCrawlAndBackup
--- PASS: TestProtectedDeletePatternsCoverCrawlAndBackup (0.00s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	3.321s
rc=0
```

Full log: `reports/branch-delete-true-20261223-smoke.log`.

## Whole-tree gates

```
$ go test ./internal/credbroker -count=1 -timeout 20m
ok  	github.com/stickland1101/bridge/internal/credbroker	60.354s

$ go test ./internal/branchcleanup -count=1
ok  	github.com/stickland1101/bridge/internal/branchcleanup	2.052s

$ go build ./...
build_rc=0

$ go vet ./internal/credbroker ./internal/branchcleanup
vet_rc=0

$ python3 scripts/validate-lifecycle-registry.py docs/lifecycle-registry.md
GREEN registry=docs/lifecycle-registry.md rows=119 cap=44 dead-code=7 dual-write=16 kill-switch=27 shadow=17 workaround=8
rc=0
```

## New issues

None blocking.

- Operational note: `GATE=enforce` with `TRUE` unset now denies **all** real
  deletes (fail closed), including clean merged branches. Arm both in the same
  change window; rollback is `TRUE=off` or `GATE=shadow`.
- In the default shadow mode `TRUE` has no effect on the legacy delete. This is
  deliberate (it never weakens a gate), but it means the true switch alone does
  not stop the pre-existing shadow delete; only `GATE=enforce` reaches the
  guarded path.
- Maintenance note: the protected names live in two manually mirrored lists
  (`protectedDeletePatterns`, `defaultKeepPatterns`) covered by
  `TestProtectedDeletePatternsMirrorBranchCleanup`; crawl was added to both.
  A future protection change must update both.

## Self-check

Branch pushed to the broker push URL; code checkpoint plus this report commit
over gate-r2 `528c8ffb`. Task branch only; no push to `main`, no merge into
`beta` (BLOCKED-DEP). Marker is on line 1.
