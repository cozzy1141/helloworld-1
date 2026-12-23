# Merge bridge batch r8 (20261223-2233)

- Marker: `MERGE-BRIDGE-R8-20261223-DONE`
- Lane branch: `merge/bridge-batch-r8-20261223-2233`
- Repo: `bridge`; target: `beta`
- Isolated worktree: `/work/bridge-merge-r8-b7e4a1c9/wt` (unique suffix `b7e4a1c9`)
- Session tmp: `/tmp/merge-r8-b7e4a1c9`
- Beta at lane start: `4572fd03410ac65e835f7050135fe40f2479a257`
- Main at lane start: `260b97b7bcaadf379ba75f0093e43fb2a00c8b95` (not merged into beta by this lane)
- Mode: single spawn lane, no same-topic parallel. 8439 r7 NOEXT was cancelled and did not land; it is not part of this batch.

## Gate0

| Check | Evidence | Verdict |
| --- | --- | --- |
| Host / `/work` | `hostname` = `ad3977f46805` (12-hex lease form, not `hcss-ecs-47d5`), but `/work` exists and holds valid checkouts; the rule accepts either control-plane host or `/work` | PASS |
| Disk | `df -h /work` -> overlay 8.0T, 5.6T used, **2.5T available**, 70% (>= 20G) | PASS |
| Remote / insteadOf | Repo config: `origin` fetch = `https://github.com/stickland1101/bridge.git`, `origin` pushurl = broker URL, `credential.helper=!cred-git-helper`. `/tmp/.gitconfig` rewrites `https://github.com/` (and `git@github.com:`) to the broker. A direct `git ls-remote https://github.com/...` with an isolated config (helper only, no insteadOf) failed: `fatal: could not read Username for 'https://github.com': No such device or address`. Fetches therefore used the documented insteadOf fallback; the broker URL was never written as the origin fetch source | PASS (fallback noted) |
| Isolation | Worktree with unique suffix plus a session-only `/tmp` dir; session caches/logs kept there. Untracked `.bridge-preserve/` in the worktree was left untouched and not committed | PASS |
| Credentials | Broker rewrite + local `cred-git-helper` only; no credential value is printed in this report, logs or commits | PASS |

## Pending branch machine gate (double-merge check first)

Every requested head was read with `git ls-remote --heads origin <branch>` before fetching (and the fetch refspec used those exact refs). Beta already contained every branch, so the "head != base" and "unique > 0" merge conditions could not hold for any of them. They were **not merged again**.

| ID | Source branch | Head at lane start | Ancestor of beta? | Merge base | Unique in beta..branch | Marker / smoke section | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 8370 | `feat/transcript-zstd-truncate-20261223` | `8fb8562f1b64f8aa8cd29341db62f0e2e3466b00` | yes | `8fb8562f` (tip) | 0 | marker `TRANSCRIPT-ZSTD-TRUNCATE-20261223-DONE`; smoke `## 真冒烟（不是 unit/build）` | SKIP: already in beta; source branch deleted |
| 8373 | `fix/dash-db-cutover-r4-20261223` | `9664e09ae91c2391649784399e1a98234921dc3d` | yes | `9664e09a` (tip) | 0 | no branch settlement marker / smoke heading at the tip doc | SKIP: already in beta; source branch deleted |
| 8374 | `fix/task-tracking-s1-shadow-diff-r4-20261223` | `f315e79111958d7ed0305279b4783de943c5b9d1` | yes | `f315e791` (tip) | 0 | marker `TASK-S1-SHADOW-DIFF-R4-20261223 DONE`; smoke `## 5. Smoke (exact commands, rc, key output)` | SKIP: already in beta; source branch deleted |
| 8375 | `fix/ancestry-oldheads-20261223` | `fc663e4c25d376dda9ba0fc9308e954d8cc4641f` | yes | `fc663e4c` (tip) | 0 | marker `ANCESTRY-OLDHEADS-20261223-DONE`; smoke `## 9. 冒烟` | SKIP: already in beta; source branch deleted |
| 8376 | `fix/token-missing-helper-r2-20261223` | `b116903ff706182dcb422745238871be77c06ab7` | yes | `b116903f` (tip) | 0 | no report file, marker or smoke section in its two commits | SKIP: already in beta; source branch deleted |

Per the rule "缺一跳过点名不合": 8373 and 8376 would also fail the marker/smoke part of the gate. They are named here and were not merged by this lane. No branch got a PASS merge verdict; an already-contained branch is a skip, not a PASS.

## Conflict pre-check

No merge was attempted because every source was already an ancestor of beta, so no conflict could arise. For the requested 8373/8414 double-merge check: `fix/dash-db-applied-20261223` (`3038dbe0`) is also already in beta, and 8373/8414 overlap on 2 files (`docs/dash-db-read-shadow-20261221.md`, `internal/dash/db_read_shadow.go`). Both are already merged, so there is no pending double merge.

## Tests (whole tree, post-decision tree)

| Command | Result |
| --- | --- |
| `MERGE_GATE_CACHE_DIR=... MERGE_GATE_TMPDIR=... scripts/merge-gate.sh -C .` | PASS: `MERGE_GATE_BUILD_RC=0` / `MERGE_GATE_BUILD_CLASS=PASS`; `MERGE_GATE_VET_RC=0` / `MERGE_GATE_VET_CLASS=PASS`; `MERGE_GATE=PASS` |
| `python3 scripts/validate-lifecycle-registry.py` | GREEN, rc=0: `registry=docs/lifecycle-registry.md rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8` |

No Go source was merged or modified, so there is no merged-module unit-test delta; the only exercised code path is branch cleanup, smoked below.

## Smoke (exact commands, rc, key output)

Real CLI invocation (not unit/build) for every source branch, from the worktree:

```
/tmp/merge-r8-b7e4a1c9/bridge branch cleanup -dir . \
  -source refs/heads/<branch> -merged-into refs/heads/beta -json
```

| Branch | rc | Key output |
| --- | --- | --- |
| `feat/transcript-zstd-truncate-20261223` | 0 | `status=deleted ok=true merged=true deleted=true verified_absent=true pre_delete_tip=8fb8562f` |
| `fix/dash-db-cutover-r4-20261223` | 0 | `status=deleted ok=true merged=true deleted=true verified_absent=true pre_delete_tip=9664e09a` |
| `fix/task-tracking-s1-shadow-diff-r4-20261223` | 0 | `status=deleted ok=true merged=true deleted=true verified_absent=true pre_delete_tip=f315e791` |
| `fix/ancestry-oldheads-20261223` | 0 | `status=deleted ok=true merged=true deleted=true verified_absent=true pre_delete_tip=fc663e4c` |
| `fix/token-missing-helper-r2-20261223` | 0 | `status=deleted ok=true merged=true deleted=true verified_absent=true pre_delete_tip=b116903f` |

Post-delete verification: `git ls-remote origin <all five refs>` returned empty output with rc=0 (all absent). No other module changed, so no other smoke applies.

## Registration surface (登记面清单)

| Item | Entry |
| --- | --- |
| Registry / env registration | **None.** This lane changes only `reports/merge-bridge-batch-r8-20261223-2233.md`; no env var, CLI flag, alert rule or lifecycle row is added. Baseline validator is GREEN (`rows=117 ...`, rc=0). |
| Dual-write surface | **None.** No runtime, DB or model-file write path is touched; no dual-write owner is added or changed. |
| Overlap with in-flight / settled-unmerged branches | **None for this lane** (only a new uniquely named report file). All five pending branches were already contained in beta; 8373 and 8414 overlap on 2 files but both are already merged into beta. 8439 r7 is cancelled/not landed and contributes no files. |
| Schema / table registration | **None.** No migration, table, column or schema-version change; no schema manifest update is needed. |

## Full-flow section (全流程节)

| Resource | Lifecycle | If absent |
| --- | --- | --- |
| Isolated worktree `/work/bridge-merge-r8-b7e4a1c9/wt` | Created from `/work/bridge` at lane start, kept for evidence; no production path touched | Recreate from the same repo and beta ref; decisions are reproducible from the recorded SHAs |
| Session tmp `/tmp/merge-r8-b7e4a1c9` | Holds logs, deletion JSON, gate cache and built `bridge` binary | Recreate; nothing outside `/tmp` depends on it |
| Remote refs | Lane branch pushed as checkpoint; beta pushed once with the report-only fast-forward; five merged source branches deleted | If the beta push fails, the lane branch remains the checkpoint and beta stays at `4572fd03` |
| Deleted source refs | `verified_absent=true` for all five; tips remain reachable from beta history | Recreate from the recorded tip SHAs only if a report needs them |

## Branch deletion attempt

Run with the merged-tree CLI against beta as integration ref, never forced:

| Source branch | Merged into beta | Result | Tip before / after |
| --- | --- | --- | --- |
| `feat/transcript-zstd-truncate-20261223` | true | `deleted`, rc=0, `verified_absent=true` | `8fb8562f` / absent |
| `fix/dash-db-cutover-r4-20261223` | true | `deleted`, rc=0, `verified_absent=true` | `9664e09a` / absent |
| `fix/task-tracking-s1-shadow-diff-r4-20261223` | true | `deleted`, rc=0, `verified_absent=true` | `f315e791` / absent |
| `fix/ancestry-oldheads-20261223` | true | `deleted`, rc=0, `verified_absent=true` | `fc663e4c` / absent |
| `fix/token-missing-helper-r2-20261223` | true | `deleted`, rc=0, `verified_absent=true` | `b116903f` / absent |

Unlike earlier lanes, the broker returned no 403 here: all five deletions succeeded and were verified absent.

## New issues

1. **The pending queue was stale.** All five branches were already ancestors of beta (merged earlier, e.g. the r4 batch), so a lane that merged the list blindly would double-merge. The containment precheck prevented that. Suggestion: pending_review should be re-derived from live ancestry before dispatch.
2. **8373 and 8376 tips lack a settlement marker/smoke section.** The machine gate would skip them on that ground. They are already in beta, so this is a reporting/repair item, not a merge blocker.
3. **Direct GitHub fetch is not usable in this environment without the broker rewrite** (`could not read Username for 'https://github.com'` with helper-only config). This lane used the documented insteadOf fallback; no secret was exposed. Environment note only.

## Settlement

- Merged by this lane: **none** (all five sources were already contained in beta; merging again was refused by the double-merge check).
- Per branch: 8370 **SKIP** (already in beta), 8373 **SKIP** (already in beta), 8374 **SKIP** (already in beta), 8375 **SKIP** (already in beta), 8376 **SKIP** (already in beta). No branch is PASS-by-merge; no branch is UNKNOWN.
- Beta: no code change. The only delta is this report; it is fast-forwarded onto beta and beta is pushed once. Final beta head is the commit carrying this report (fast-forward from `4572fd03`), not a new code head.

MERGE-BRIDGE-R8-20261223-DONE
