TRUNK-WIRING-VERIFY-DONE

# Trunk / merge-queue wiring verification and bisect kick port (2026-12-24)

- Lane: `trunk-wiring-verify-20261224`
- Branch: `fix/trunk-wiring-verify-20261224`
- Date: 2026-12-24 UTC (trunk retirement day)
- Baseline remote heads:
  - `beta` = `1ffacc8f7cee57c6939e1dce9fd8510312988333`
  - `main` = `4a29a5f0895c122442adfda7ff089e9c22168bde`
  - `git diff --stat beta main` is empty; both tree hashes are
    `d68cc2bf335bd83dd4d3e1ee573ec8f97a5f6af8`. Any beta verdict below also
    applies to `main` unless stated otherwise.
- Code commit on this branch: `5ddd7531c` (`feat(trunk): wire RED-train bisect
  kick into bridge trunk gate`).
- Settlement commit: this report; final pushed head is verified by
  `git ls-remote` after push and recorded in `lane_notify(done)`.

## Verdict summary

| # | Item | In beta/main? | Entry/config consumed? | Real execution evidence | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | `8065@dc02120` identity/linkage | n/a | n/a | No `8065` branch/commit/report reference; only SHA prefix matches `dc0212077` | **UNKNOWN** |
| 2 | Admin `POST /v1/land` (`dc0212077` / `c7e602017`) | **No** (`beta=N`, `main=N`) | No `/v1/land` route in beta admin handler | `git grep`/`git cat-file` + merge-tree simulation only; not run on beta | **FAIL (unwired)** |
| 3 | RED-train bisect kick (`dc0212077` content) | **No** in beta/main | Not in beta; **now wired on this lane branch** (`5ddd7531c`) | Unit test + real RED-train smoke, 3 `gate_runs` rows | **FAIL in beta; PASS on lane branch** |
| 4 | Composite-gate land push (`c78c8cd5a`) | **Yes** (`beta=Y`, `main=Y`) | `-land-push` / `-land-remote` + `TRUNK_LAND_ENABLED` / `TRUNK_LAND_REAL` consumed | Real 4-run CLI smoke; real bare-remote `main` push (`8bf68fc2` -> `729a0328`) | **PASS** |
| 5 | `bridge trunk gate/form` entry + `gate_runs` / `branch_refs` rows | **Yes** | CLI dispatch, flags, DB methods called | Real binary build, `go test`, smoke DB rows, `trunk form` JSON | **PASS** (CLI path) |
| 6 | Automation caller for trunk gate (scheduler/reconciler/deploy) | **No** | Only manual CLI; no script/unit/deploy caller | `git grep` across beta tree; existing report lists auto-trigger as debt | **FAIL (manual-only)** |
| 7 | Merge queue (`internal/mergequeue`, `cmd/bridge/mergeq.go`) | **No** (`beta=N`, `main=N`) | Absent; only unmerged branches | Static ancestry/tree inspection; branch tests not re-run here | **FAIL (unwired)** |
| 8 | Queue-bindings / pipeline materialization (`reconciler-owner`) | **Yes** | `BRIDGE_OWNER_MATERIALIZE` / `PIPELINE` / `TASKS` consumed | Real cold-start + deploy-contract smokes; real rows incl. 4 `pipeline_events` | **PASS (with coldstart-script caveat)** |
| 9 | Trunk docs channel (`bridge docs gate` / `internal/trunkdocs`) | **Yes** | `cmdDocs` -> `runDocsGate` -> `trunkdocs.Evaluate` | Real fixture run returned `verdict=downgrade`, rc=3 | **PASS (entry wired)** |
| 10 | `internal/credbroker/trainresolve.go` (existing broker lookup) | **Yes** | Used by `promote.go` and `delete_merged.go` | Static call-site evidence only | **PASS (existing non-land path)** |

## Gate0 / isolation

- Hostname `iZt4ne9ksbcci0hfki66o3Z`; `/work/bridge` is a git work tree on a
  different dirty branch (`feat/bridge-push-manifest-flag-20261223`) and was not
  modified.
- Remote access used the existing broker `insteadOf`/`pushInsteadOf`; direct
  `github.com` fetch failed with `could not read Username for
  'https://github.com'` and was not retried with credentials.
- Isolated worktree: `/tmp/trunk-wiring-verify-20261224.DFaGoP/wt`, branch
  `fix/trunk-wiring-verify-20261224` at `1ffacc8f7`. No `beta`/`main` push, no
  branch deletion, no credential values in logs/reports/commits.
- Disk was tight (`/` 20G, ~853M available, 96% used; `/tmp` tmpfs 1.8G). Build
  caches/temp stayed under the lane dir. No full-repo fetch/unshallow was done.

## 1. `8065@dc02120` linkage — UNKNOWN

- `git ls-remote origin | grep -Ei 'trunk|merge|queue|8065'` found no branch
  containing `8065`; the candidate branch by SHA prefix is
  `feat/trunk-admin-land-20261223` = `dc0212077` (full
  `dc0212077...`, report marker `TRUNK-ADMIN-LAND-DONE`).
- `git show dc0212077:reports/trunk-admin-land-20261223.md | grep -n 8065`
  returned nothing. `git grep -n 8065 1ffacc8f7` returned only incidental
  hashes/paths (e.g. `reports/acp-remote-0127-release-20261207.md:137`,
  `reports/branch-cleanup30-20261220.tsv:74`,
  `reports/merge-bridge-batch-cz-20261220.md:28`), none related to this item.
- Therefore the textual link "8065 == dc02120" is **not verified**. The commit
  content of `dc0212077` is verified below; treat the 8065 label as UNKNOWN.

## 2. Admin `POST /v1/land` (`dc0212077` / `c7e602017`) — FAIL (unwired in beta/main)

Ancestry:

```
$ git merge-base --is-ancestor dc0212077 1ffacc8f7 && echo Y || echo N
N
$ git merge-base --is-ancestor dc0212077 4a29a5f08 && echo Y || echo N
N
$ git cat-file -e 1ffacc8f7:internal/credbroker/land.go && echo PRESENT || echo ABSENT
ABSENT
$ git cat-file -e 4a29a5f08:internal/credbroker/land.go && echo PRESENT || echo ABSENT
ABSENT
```

No admin land route is mounted in beta:

- `internal/credbroker/server.go:247-290` (`AdminHandler`) mounts health,
  capability, AI, delete-merged, promote, keystore and lease routes; no
  `/v1/land`.
- `cmd/cred-broker/main.go:96` constructs `credbroker.NewServer(...)`;
  `:278` serves `srv.AdminHandler()` on the admin socket and `:279` serves
  `srv.DataHandler()`.
- `git grep -nE '/v1/land|landPath|newLand|Land \*Land' 1ffacc8f7 --
  internal/credbroker cmd` returned no matches.
- `internal/credbroker/trainresolve.go` **is** present and used by
  `internal/credbroker/promote.go:72` and
  `internal/credbroker/delete_merged.go:106` via `DefaultTrainLookup`; this is
  existing promote/delete-merged behavior, not trunk land.

Merge simulation (read-only, no worktree change):

```
$ git merge-tree --write-tree --no-messages 1ffacc8f7 dc0212077
d34b8e9512c3548c8cba83c1e31e32bd130b7250
rc=0
```

The merged tree contains `cmd/bridge/trunk_land.go` (so it does **not** revert
`c78c8cd5a`'s land-push wiring), retains `-land-push` at merged
`cmd/bridge/trunk.go:182`, and adds `internal/credbroker/land.go`,
`Land *Land` / `newLand` / `landPath` in `internal/credbroker/server.go:42,71,282`.
So the earlier stale-base "would delete trunk_land.go" concern is **not** a
merge-conflict/revert hazard; the actual blockers are:

1. The branch is unmerged (`dc0212077` not ancestor of beta/main), with a
   three-dot diff of 8 files / 1478 insertions (admin land + bisect + branch
   cleanup + tests + report) relative to beta.
2. It was tested on its older base (`fd61be569` is an ancestor of beta, but
   beta has 358 commits after it). The merged tree was not compiled/tested in
   this lane.
3. Its `cmd/bridge/trunk.go`, `internal/trunk/gate.go`, `trunk_test.go` hunks
   duplicate the bisect kick wiring ported by this lane (`5ddd7531c`); when
   landing it, keep one copy (rebase or drop duplicate hunks).

Minimal wiring plan (not done here — large, broker admin change):
- Rebase/merge `feat/trunk-admin-land-20261223` onto beta after coordinating
  the bisect hunk duplication; resolve and compile.
- Run `go test ./internal/credbroker ./internal/trunk ./cmd/bridge` on the
  merged tree, including `TestLand*`.
- Deploy the broker with the admin route; verify `/v1/land` is admin-socket
  only, 403 for lane tokens, shadow `would-land` with default-off switches,
  and real fast-forward only with both `TRUNK_LAND_ENABLED=1` and
  `TRUNK_LAND_REAL=1` on a fixture upstream.

## 3. RED-train bisect kick — FAIL in beta/main, wired on this branch

Beta/main status: `cmd/bridge/trunk.go` has no bisect block and
`internal/trunk/gate.go` has no `ApplyBisectResult`; `dc0212077` is not an
ancestor of either head (see item 2). This was an unwired, reachable, small
change, so it was ported directly on this lane branch (mirroring the bisect
hunks of `c7e602017` without the admin-land/DB/server parts):

- `internal/trunk/gate.go:192` adds
  `ApplyBisectResult(changes []Change, kicked []Change) []Change` (kicked ->
  `GATE_RED`; IN_TRAIN/GATE_RED -> `QUEUED`; copies slice, does not mutate input).
- `cmd/bridge/trunk.go:274-327` adds RED-only bisect in `cmdTrunkGate`:
  subset candidates via `trunk.BuildCandidate`, same `CommandRunner`, subset
  `trunk.Evaluate`, `trunk.BisectRed`, `trunk.ApplyBisectResult`. JSON gains
  `bisect:{state,kicked,requeued,error,changes}`; text prints `TRUNK_BISECT`,
  `TRUNK_KICKED`, `TRUNK_KICKED_CHANGE`, `TRUNK_KICKED_BRANCH`,
  `TRUNK_REQUEUED` (or `TRUNK_BISECT_ERROR`).
- `internal/trunk/trunk_test.go:373` adds
  `TestApplyBisectResultKicksRedRequeuesHealthyWithoutMutatingInput`.

Real verification on this branch:

```
$ go test ./internal/trunk -run 'TestBisectRed|TestApplyBisectResult' -count=1 -v
--- PASS: TestBisectRedKicksOnlyOffendingChange (0.00s)
--- PASS: TestApplyBisectResultKicksRedRequeuesHealthyWithoutMutatingInput (0.00s)
PASS
ok  github.com/stickland1101/bridge/internal/trunk  0.005s

$ go build -o .../bin/bridge ./cmd/bridge
BUILD_RC=0
$ go test ./cmd/bridge -run 'TestTrunk' -count=1 -v
PASS
ok  github.com/stickland1101/bridge/cmd/bridge  0.492s
```

Real RED-train smoke (`$LANE/smoke-bisect`, fixture repo with `main`,
`chg-good` (`good.txt`), `chg-bad` (`bad.txt`), `chg-good2` (`good2.txt`);
gate script returns RED when `bad.txt` is present):

```
$ .../bin/bridge trunk gate -repo work/repo -main-ref main \
    -change good=chg-good -change bad=chg-bad -change good2=chg-good2 \
    -gate ./gate.sh -gate-name merge-gate -db db-text.sqlite
TRUNK_GATE=RED
TRUNK_RUNNER=merge-gate
TRUNK_RUN_ID=gate-c379208e82ed7bbb9739f245
TRUNK_TREE=17aaa3d94a495f0abebd11fad85042f0227fe9e2
TRUNK_PARENT=247af03b17cef5befc2e60844361e3de4a359092
TRUNK_HEAD=ad8ac0b23e5dacb23b4c92ac3d1c0322cb4e3a87
TRUNK_BISECT=kicked
TRUNK_KICKED=bad
TRUNK_KICKED_CHANGE=bad
TRUNK_KICKED_BRANCH=chg-bad
TRUNK_REQUEUED=good,good2
exit code: 1
```

JSON run (same fixture, separate DB) produced:

```
gate.verdict=RED
bisect.state=kicked
bisect.kicked=[('bad','chg-bad')]
bisect.requeued=['good','good2']
bisect.changes=[('good','QUEUED'),('bad','GATE_RED'),('good2','QUEUED')]
exit code: 1
```

Both `smoke-bisect/db-text.sqlite` and `smoke-bisect/db-json.sqlite` contain
three `gate_runs` rows proving the whole-train RED, subset RED, and subset
GREEN runs were persisted:

```
('RED',   'merge-gate', '17aaa3d94a49')
('RED',   'merge-gate', '0e220bcf06d9')
('GREEN', 'merge-gate', 'd155a5f5d25d')
```

`branch_refs` in each DB has one observed row
`('stickland1101/bridge','main','247af03b17ce','')` with an empty lock after
release. This proves the modified module (`ApplyBisectResult` + bisect block)
really executes through the real binary; it does not prove the full-repo
`scripts/merge-gate.sh` gate (see limitations).

## 4. Composite-gate land push (`c78c8cd5a`) — PASS in beta/main

Ancestry: `c78c8cd5a` is an ancestor of both `beta` and `main` (`Y/Y`). Code is
in beta at:

- `cmd/bridge/trunk.go:182-183` (`-land-push` default false, `-land-remote`
  default `origin`), `:269-279` (arms push only when `trunkLandPushArmed` and
  passes `trunkLandPush(...)` into `trunk.DecideLand`).
- `cmd/bridge/trunk_land.go:14` (`trunkLandEnv` copies only
  `TRUNK_LAND_ENABLED` / `TRUNK_LAND_REAL`), `:31`
  (`trunkLandPushArmed` requires `-land-push` and `main`/`refs/heads/main`),
  `:61` (`trunkLandPush` only pushes `refs/heads/main` for the whitelisted
  logical repo with `--force-with-lease` and re-reads the remote tip).

Real 4-run smoke in `$LANE/smoke` (real `bridge` binary, real fixture git
remote `smoke/remote.git`; `gate.sh` returns `MERGE_GATE=PASS`):

```
run1 default:
TRUNK_GATE=GREEN
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=land-disabled
TRUNK_PUSHED=false

run2 TRUNK_LAND_ENABLED=1 only:
TRUNK_GATE=GREEN
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=
TRUNK_PUSHED=false

run3 TRUNK_LAND_ENABLED=1 TRUNK_LAND_REAL=1, no -land-push:
TRUNK_GATE=GREEN
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=push-failed
TRUNK_PUSHED=false

run4 both env + -land-push:
TRUNK_GATE=GREEN
TRUNK_DECISION=pushed
TRUNK_DECISION_MODE=real
TRUNK_DECISION_CODE=
TRUNK_PUSHED=true
```

Remote main in the fixture before run4:
`8bf68fc2d4cd88789132a01862034b8c6f7e3ce7`; after run4:
`729a032886440eff79010a69c778105b150d34a8` (equals run2/run3/run4
`TRUNK_HEAD`; verified again with
`git -C smoke/remote.git rev-parse refs/heads/main`).
Each `smoke/db1..4.sqlite` has one `gate_runs` row (GREEN, tree
`0c970a2902cf5dd7c9f865de946399b3b0e8ac75`) and one `branch_refs` row
(`('stickland1101/bridge','refs/heads/main','8bf68fc2d4cd','')`).
This is real local-remote execution, not a production `main` push.

## 5. `bridge trunk gate/form` entry and DB rows — PASS (CLI path)

- Dispatch: `cmd/bridge/main.go:132-133` `case "trunk": cmdTrunk(...)`.
- Entry functions: `cmd/bridge/trunk.go:35` (`cmdTrunk`), `:98`
  (`cmdTrunkForm`), `:171` (`cmdTrunkGate`); flags `-name`, `-gate`,
  `-gate-arg`, `-gate-name`, `-gate-timeout`, `-db`, `-train-id`, `-shadow`,
  `-land-push`, `-land-remote`, `-json` at `:172-187`.
- DB wiring: `cmd/bridge/trunk.go:135` `LatestTrunkGateRunByTree`, `:146`
  `RecordTrunkGateRun`, `:231` `AcquireTrunkBranchLock`, `:238`
  `ReleaseTrunkBranchLock`, `:244` `UpsertTrunkBranchRef`; implementations at
  `internal/bridgedb/trunk_gate.go:128,171,227,261,193`; schema
  `internal/bridgedb/migration_20261222000000_trunk_queue_gate.go:10,31`
  (`gate_runs`, `branch_refs`).
- Real tests (pre-port beta): `go test ./internal/trunk -count=1` ok;
  `go test ./internal/bridgedb -run 'TestTrunk' -count=1 -v` 3 PASS
  (`TestTrunkGateRunRecordIsImmutableAndLookupByTree`,
  `TestTrunkBranchLockIsSingleOwnerAndCAS`,
  `TestTrunkBranchRefObservationPreservesLock`);
  `go test ./cmd/bridge -run 'TestTrunkLand' -count=1 -v` 6 PASS.
- Real `trunk form` output:
  `{"formed":true,"train":{"train_id":"train:bridge:a:1","repo":"bridge","reason":"oldest-age","changes":[{"change_id":"a","branch":"chg-a","state":"QUEUED"}],"created_at_ms":1798074094079}}`.
- Real DB evidence is the `gate_runs` / `branch_refs` rows from the item 4 and
  item 3 smokes above.

## 6. Automation caller for trunk gate — FAIL (manual CLI only)

`git grep -nE 'trunk gate|trunk form|TRUNK_LAND_ENABLED|trunkLandPush' 1ffacc8f7
-- scripts deploy docs cmd` returns only `cmd/bridge/trunk.go` and
`cmd/bridge/trunk_land*.go`; no scheduler, reconciler, systemd unit, compose
entry or script invokes `bridge trunk gate`/`form`. `internal/trunk` non-test
callers are only `cmd/bridge/trunk.go`, `cmd/bridge/trunk_land.go` and
`cmd/bridge/docs.go` (docs imports `internal/trunkdocs`, not the gate).
The existing beta report `reports/trunk-gate-rebase-20261222.md:236-260`
explicitly lists admin `/v1/land`, reconciler auto-trigger, periodic
`branch_refs` refresh and real FF runbook as outstanding debts.

Minimal wiring plan (not done here — ops/design change):
- Add one reconciler-owner/scheduler step that forms a train from
  `changes/trains` and calls `bridge trunk gate -shadow` (default) on a timer,
  writing `gate_runs`/`branch_refs`.
- Add a healthcheck for stale `branch_refs`/missing `gate_runs` (fail closed).
- Keep real landing off by default; arm `-land-push` only in a dedicated
  runbook/deployment with `TRUNK_LAND_ENABLED=1` and `TRUNK_LAND_REAL=1`.
- Add an end-to-end script test that runs the scheduler step against a fixture
  remote (similar to the smoke in item 4).

## 7. Merge queue (`internal/mergequeue`, `cmd/bridge/mergeq.go`) — FAIL (unwired)

Ancestry: `fc83e001d`, `73a4f0966`, `4c4253f5c`, `b535f3445`, `b7c5594ef`
are all `beta=N`, `main=N`. Beta/main tree checks:

```
$ git cat-file -e 1ffacc8f7:internal/mergequeue
fatal: path 'internal/mergequeue' does not exist in '1ffacc8f7'
$ git cat-file -e 1ffacc8f7:cmd/bridge/mergeq.go && echo PRESENT || echo ABSENT
ABSENT
$ git grep -nE 'mergequeue|mergeq|merge_queue|MergeQueue' 1ffacc8f7 -- \
    cmd internal deploy scripts docs README.md
(no matches; rc=1)
```

Branches holding the unmerged work:

- `fix/merge-queue-serial-20261221` head `b535f3445` (parent `6f9138a5`):
  three-dot diff vs beta is 8 files / 3189 insertions — `cmd/bridge/main.go`
  (+3), `cmd/bridge/mergeq.go` (+339), `internal/mergequeue/{gate,run,store}.go`
  + `mergequeue_test.go`, `scripts/test-merge-queue.sh` (+178), and report
  `reports/merge-queue-serial-20261221.md`. Its report says state used the
  legacy lane-queue DB location.
- `fix/merge-queue-bridgedb2-20261221` head `b7c5594ef` (parent `73a4f0966`,
  `feat(mergequeue): move merge queue state into unified bridge.db`):
  three-dot diff vs beta is 25 files / 3989 insertions (includes
  `internal/mergequeue/unified_store_test.go`, store moved to unified
  `bridge.db`).
- `fix/merge-queue-bindings-20261222` head `4c4253f5c` is **docs-only**
  (parent `f21ea6496`; tree has no `internal/mergequeue` or `cmd/bridge/mergeq.go`);
  its three-dot diff vs beta is only `reports/merge-queue-bindings-20261222.md`.
  Do not conflate it with the queue-bindings materialization in beta (item 8).

Minimal wiring plan (not done here — large, unmerged):
- Pick the unified-DB branch (`fix/merge-queue-bridgedb2-20261221`) as the
  canonical source; rebase/merge onto current beta (merge-base `402346e6` is
  old; expect conflicts with newer pipeline/schema code).
- Add `mergeq` dispatch to `cmd/bridge/main.go`; verify `schema_verify.go` and
  migrations include the merge-queue tables in the unified DB.
- Run `scripts/test-merge-queue.sh` and a real binary smoke on the rebased tree;
  verify gate rows and state transitions, not just unit tests.
- Retire/close the stale serial/bindings branches after landing.

## 8. Queue-bindings / pipeline materialization — PASS (with caveat)

This is distinct from trunk gate/land; it is already in beta and really writes
rows through `reconciler-owner`:

- `cmd/bridge/reconciler_owner.go:112` (`-materialize-queue-bindings`, env
  `BRIDGE_OWNER_MATERIALIZE`, default true), `:116`
  (`-materialize-pipeline`, `BRIDGE_OWNER_PIPELINE`, default true), `:120`
  (`-materialize-tasks`, `BRIDGE_OWNER_TASKS`, default true); options passed at
  `:325-327`.
- `internal/lanelledger/reconcile.go:66,71,75` options, consumed at
  `:310,313,316`; `AppendLaneEvent` at `:549,591,726,838`.
- Real deploy-contract smoke:
  `BRIDGE_BIN=.../bin/bridge bash scripts/queue-bindings-prod-rows-deploy-smoke.sh`
  -> rc=0, `RESULT=PASS queue_bindings_deploy_contract` (includes
  `BRIDGE_OWNER_MATERIALIZE=0` escape producing `lane_queue=0 lane_bindings=0`
  while ticks continue, and healthcheck fail-closed on zero rows).
- Real cold-start smoke on empty DB
  (`scripts/queue-bindings-realrows-coldstart-smoke.sh`):
  round 1 rc=0 with `lanes=1 lane_events=1 dynconc_ticks=1 lane_queue=1
  lane_bindings=1`, row details:
  `lane_queue=('disp-queue-realrows-20261222','disp-queue-realrows-20261222','lane-queue-realrows-20261222','dispatched')`,
  `lane_bindings=('lane-queue-realrows-20261222','reconciler-owner:lane-queue-realrows-20261222',1,'')`.
  Round 2 rc=0 for the owner process; `lane_queue` and `lane_bindings` stayed
  at 1/1 and `lease_epoch` stayed 1, and the DB contains 4 `pipeline_events`
  rows (`change_observed`, `train_observed`, `change_updated`,
  `train_updated`) plus 1 each of `changes`, `trains`, `train_changes`.
- **Caveat / new problem:** the cold-start script itself exits rc=1 at its
  strict restart check because a second append-only `lane_events` row was
  added (`lane_events=2`, `dynconc_ticks=2`, `pipeline_events=4`,
  `task_events=2`), while `lane_queue`/`lane_bindings` remained 1/1:

```
FAIL: restart duplicated lanes/lane_events:
{'lanes': 1, 'lane_events': 2, 'dynconc_ticks': 2, 'lane_queue': 1, 'lane_bindings': 1}
```

  This is either an outdated script assertion (events are append-only history)
  or an unintended per-tick event duplication; it does not change the fact
  that the materialization wiring writes real `lane_queue`/`lane_bindings`/
  `pipeline_events` rows, but the script must not be treated as green CI until
  this is resolved.

## 9. Trunk docs channel — PASS (entry wired)

- `cmd/bridge/main.go:110-111` dispatches `docs`; `cmd/bridge/docs.go:29-45`
  dispatches `gate` to `cmdDocsGate`, `:204` `runDocsGate`, `:250`
  `trunkdocs.Evaluate`; verdict handling `:272-274`.
- Real fixture smoke (`$LANE/smoke-docs`, branch `docchg` adds
  `docs/smoke-doc.md`): `bridge docs gate -dir ... -base main -head docchg -json`
  -> rc=3, `verdict=downgrade`, `reason=outside-whitelist: docs/smoke-doc.md`,
  checks `paths` failed and other checks ran. This proves the docs gate entry
  point and `trunkdocs.Evaluate` execute; it is a downgrade (not a light pass)
  because the fixture path is outside the docs whitelist.

## 10. Existing `trainresolve` path — PASS (non-land context)

`internal/credbroker/trainresolve.go` is present in both beta and main, and
`DefaultTrainLookup` is called by `internal/credbroker/promote.go:72` and
`internal/credbroker/delete_merged.go:106`. This is a working existing broker
lookup, but it is **not** evidence that the trunk admin land route is wired;
that route remains absent (item 2).

## New problems / blockers

1. **`8065@dc02120` linkage unverified**: no branch/commit/report text
   references `8065`; only `dc0212077` matches the SHA prefix. Needs owner
   confirmation.
2. **Admin `/v1/land` stranded unmerged**: `feat/trunk-admin-land-20261223`
   (`dc0212077`) is not in beta/main; merge-tree simulation is clean, but the
   merged tree was not built/tested on beta, and its bisect hunks overlap this
   lane's port (`5ddd7531c`) and need deduplication.
3. **Merge queue stranded unmerged**: `internal/mergequeue` / `mergeq` exist
   only on stale branches (`b535f3445`, `b7c5594ef`), not in beta/main; the
   `fix/merge-queue-bindings-20261222` branch is docs-only.
4. **No automation caller for trunk gate**: `bridge trunk gate` is manual CLI
   only; no scheduler/reconciler/deploy hook exists (matches the known debt in
   `reports/trunk-gate-rebase-20261222.md:236-260`).
5. **Coldstart smoke script rc=1**: strict `lane_events==1` assertion fails
   after restart because a second append-only event is written; deploy-contract
   smoke is rc=0 PASS. Needs decision/fix in the script or reconciler.
6. **Disk headroom**: `/` was at ~96% (853M free). Full-repo
   `scripts/merge-gate.sh` (`go build ./...` + `go vet ./...`) was **not** run
   in this lane; only targeted builds/tests and fixture gate commands were run.

## What was actually changed on this branch

Commit `5ddd7531c` (3 files, +123/-2):
- `internal/trunk/gate.go`: add `ApplyBisectResult`.
- `cmd/bridge/trunk.go`: RED-only bisect block + JSON/text output.
- `internal/trunk/trunk_test.go`: add non-mutating kick/requeue unit test.

No admin land, mergequeue, scheduler, or DB migration changes were made here.
This report is added in the following commit on
`fix/trunk-wiring-verify-20261224`.

## Verification limits (honest scope)

- Real execution: built `./cmd/bridge` binary from this branch; ran
  `go test ./internal/trunk`, `go test ./cmd/bridge -run 'TestTrunk'`,
  `go test ./internal/bridgedb -run 'TestTrunk'` (pre-port, unaffected), and
  real CLI smokes with fixture git repos/bare remote (composite land, bisect,
  docs gate) and real reconciler-owner smokes (queue bindings).
- Fixture gate scripts were used for the composite/bisect smokes to exercise
  PASS/RED paths deterministically; the default `scripts/merge-gate.sh`
  (`cmd/bridge/trunk.go:176`) was not executed against the full bridge tree
  because of disk headroom.
- `dc0212077` merged tree and the mergequeue branches were inspected
  statically/merge-tree only; their tests were not re-run on beta in this
  lane. Those are reported as FAIL/unwired with explicit plans, not as verified.
- Only `fix/trunk-wiring-verify-20261224` is pushed; `beta` and `main` were
  never pushed.
