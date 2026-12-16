# Merge Bridge Beta18 — lane-mergebridge181345

Marker: `MERGE-BRIDGE-BETA18-1345-DONE`
Date (UTC): 2026-12-16
Repository: `stickland1101/bridge`
Target branch: `beta`
Initial observed beta at task start: `faf48f5` (advanced concurrently several times; final merge base `b79f2d5`).
`main` remained untouched at `ad49480`.

## 1. Gate0 / environment

- Executor hostname: `cc61fe157537` (executor id; not treated as control-plane proof by itself).
- `/work` exists; isolated worktree: `/work/bridge-lane-mergebridge181345-uniq`.
- Origin resolves through the capability broker to `stickland1101/bridge`:
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`.
- Disk availability on `/work`: 106 GiB (>= 20 GiB).
- Session tmp: `/tmp/lane-mergebridge181345/`.
- Gate0 positive pass. No anonymous clone; all repository access via capability broker.

## 2. Input branches

| Branch | Verified head | Result |
| --- | --- | --- |
| `fix/cred-events-unified-db-v2-20261216` | `7146803` | MERGED |
| `fix/attempt-epoch-fencing-20261216` | `eb1db30` | SKIPPED — CONFLICT (not forced) |
| `fix/wip-checkpoint-template-20261216` | `d344372` | MERGED |
| `fix/mcp-relay-conn-limit-20261216` | `bc76a00` | ALREADY MERGED (ancestor of base `b79f2d5`) |

All source branch heads were re-verified with `ls-remote` before and after the merge pass.

## 3. Merge sequence on beta `b79f2d5`

Worktree recreated at `origin/beta` = `b79f2d5` (after concurrent beta advances from the
initial `faf48f5`).

1. `fix/cred-events-unified-db-v2-20261216` @ `7146803`
   - Clean merge; merge commit `ac09e91`.
   - Adds credential events/capabilities store with spool fallback, unified DB sink wiring
     into broker/lease watcher/dash, tests, and branch report.
2. `fix/attempt-epoch-fencing-20261216` @ `eb1db30`
   - **CONFLICT**, merge aborted (`git merge --abort`), branch skipped and not forced.
   - Conflict files:
     - `internal/bridgedb/store.go`
     - `internal/lanequeue/store.go`
   - Merge base: `ce5feeb`.
   - The source branch was not pushed and was not deleted.
3. `fix/wip-checkpoint-template-20261216` @ `d344372`
   - Clean merge; merge commit `c64891b`.
   - Adds WIP checkpoint taskbook template, validator, Python tests, docs, and report.
4. `fix/mcp-relay-conn-limit-20261216` @ `bc76a00`
   - Already an ancestor of beta `b79f2d5`; no additional merge commit required.

Merged beta tip before this report commit: `c64891b9e255c80328020433602f2f7668a0f190`.

## 4. Build and tests

Run on the merged worktree (all required checks passed):

| Check | Result |
| --- | --- |
| `go build -p 2 ./...` | PASS (`rc=0`) |
| `go test -count=1 ./internal/credbroker ./internal/credevents ./internal/credtools ./internal/dash ./internal/lanequeue ./internal/bridgedb ./internal/docbundle` | PASS — all 7 packages ok |
| `python3 -m pytest -q deploy/test_codeg_mcp_relay_lifecycle.py` | PASS — 12 passed |
| `python3 -m pytest -q deploy/test_codeg_mcp_relay_conn_limit.py` | PASS — 15 passed |
| `python3 deploy/test_codeg_mcp_relay_filter.py` | PASS — `FAILS: []` |
| `python3 -m pytest -q deploy/test_codeg_mcp_relay_memtune.py` | PASS — 4 passed |
| `python3 deploy/test_codeg_mcp_relay_sandbox.py` | PASS — `FAILS: []` |
| `python3 -m pytest -q deploy/test_mcp_relay_override_persist.py` | PASS — 17 passed |
| `python3 -m pytest -q tests/test_wip_checkpoint_template.py` | PASS — 7 passed |
| `python3 scripts/validate-wip-checkpoint-template.py` | PASS |

## 5. Push / verification

- Single fast-forward beta update from `b79f2d5` to this report commit, pushed through the
  capability broker only; no force push, no push to `main`.
- Because the worktree is a `tree:0` partial clone, normal push pack generation reused
  promisor delta bases and produced a thin pack that the broker refused
  (`non-fast-forward: received pack cannot be verified`). The update was therefore sent
  with a self-contained pack generated without delta reuse (`--no-thin --no-reuse-delta
  --window=0 --depth=0`) via the broker `git-receive-pack` endpoint, preserving the exact
  fast-forward commit objects.
- Post-push `ls-remote origin refs/heads/beta` verified the pushed head (see final
  settlement message). `main` remains `ad49480`.

## 6. Source branch cleanup

Attempted deletion of merged source branches only:
`fix/cred-events-unified-db-v2-20261216`, `fix/wip-checkpoint-template-20261216`,
`fix/mcp-relay-conn-limit-20261216`. If the broker answers `403 delete-denied`,
branches are retained and a `BRANCH-DELETE-PENDING` milestone is emitted.
`fix/attempt-epoch-fencing-20261216` is retained because it conflicted and was skipped.

## 7. Constraints observed

- No force push; no push to `main`; capability broker only; no anonymous clone.
- No deploy/restart/config changes and no control-plane edits.
- No forbidden git operations (`--no-filter`, `--unshallow`, `--find-object`, batch blob
  compare).

## 8. New issues

None outstanding. (The partial-clone thin-pack push rejection above was resolved within
this lane using a self-contained pack; no blocking issue remains.)
