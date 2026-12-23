# Merge bridge next 1133 (20261223)

- Marker: `MERGE-BRIDGE-NEXT-1133-DONE`
- Lane branch: `fix/merge-bridge-next-1133-20261223`
- Batch source: 8238 `fix/cred-flag-next-1048-20261223@a102a06`
- Target: `beta`
- Beta at lane start: `0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5` (own `ls-remote`, matches task value)
- Source head: `a102a06d634fa2384fdf3e8f36f5023be0652798` (own `ls-remote`)

## Gate0

- Host: `77974224cf8b`，不是控制面主机 `hcss-ecs-47d5`；`/work` 存在。
- Disk: `df -h /work` -> `108G` total, `107G` available (`>= 20G`)，重活租约通过。
- Isolation: worktree `/work/bridge-merge-1133-034134-8847`（唯一后缀），会话临时目录 `/tmp/bridge-merge-1133-034134-8847`。
- Result: not blocked, zero-write BLOCKED path not taken.

## Source branch verification

Heads read by `git ls-remote` before fetch. `git merge-base` = `02af4fc3906491071951aaa20bddd9a6ffafc338` (= deployed main).

| Source branch | ls-remote head | Head != beta | Unique commits vs beta | Marker / smoke section | Conflict prediction | Decision |
|---|---|---|---|---|---|---|
| `fix/cred-flag-next-1048-20261223` (8238) | `a102a06d634fa2384fdf3e8f36f5023be0652798` | yes (`a102a06` != `0a6e950`) | 2 (`4e784ca`, `a102a06`) | `CRED-FLAG-NEXT-1048-DONE`；报告 §4 smoke 在 | `git merge-tree --write-tree --name-only origin/beta origin/fix/...` rc=0, no conflict paths; the 3 added paths are absent in beta | **MERGE** |

- Beta had 44 commits not in source, so the merge is a real merge commit (not fast-forward); that is expected for a batch merge. No conflict, no forced resolution.

## Merge

- Pre-merge HEAD: `0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5`
- `git merge --no-edit origin/fix/cred-flag-next-1048-20261223` -> rc=0, "Merge made by the 'ort' strategy."
- Merge commit: `63b47147e106d40833aede867a7cd4a98c07bda7`
- Post-merge content check for the 3 source files: `git diff --stat origin/fix/cred-flag-next-1048-20261223 HEAD -- <3 files>` -> empty, rc=0 (merged content equals source content).

## Whole-tree gate

| Command | rc | Result |
|---|---|---|
| `go build ./...` | 0 | PASS |
| `go vet ./...` | 0 | PASS |
| `git diff --check` | 0 | PASS |
| `go test ./... -count=1` (run 1) | 1 | FAIL `cmd/acp-remote` `TestDeferredSessionNewFrameIsSingleLineNDJSON` (TempDir RemoveAll cleanup: directory not empty); FAIL `internal/server` `TestSnapshotSessionTreeIncludesSelfGroupedDescendant` (expected 2 pgids, got 1) |
| `go test ./... -count=1` (run 2) | 1 | FAIL `cmd/acp-remote` `TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled` (same-cause alert count) |
| `go test ./... -count=1` (run 3) | 0 | PASS (no FAIL) |
| baseline beta `go test ./... -count=1` | 0 | PASS |
| failed tests isolated rerun (`-count=1` / `-count=3`) | 0 | PASS on merged tree and on beta baseline |

Verdict: **FLAKY, not a deterministic PASS**. Three different timing/cleanup-sensitive tests failed intermittently and each passed on rerun; the merge adds only one report and two Python scripts (no Go code), so this is not caused by this merge. Recorded truthfully as a pre-existing flake, not hand-waved to green.

## Smoke (modified module, real run)

Module: cred direct traffic sampler (`scripts/cred-direct-traffic-sample.py`, `scripts/test-cred-direct-traffic-sample.py`). Exact commands and verbatim rc/status:

```text
$ python3 -m py_compile scripts/cred-direct-traffic-sample.py scripts/test-cred-direct-traffic-sample.py
PYCOMPILE_RC=0

$ python3 scripts/test-cred-direct-traffic-sample.py
case format                       samples=4 rc=0
case evaluator-pass               STATUS=PASS rc=0
case missing-iface                rc=2
case counter-reset                reset-kept rc=0
case arg-errors                   all rc=2
TRAFFIC_SAMPLE_TEST_PASS cases=5
UNIT_RC=0
```

Real sampler -> existing evaluator (fake sysfs, static counters; proves the counting chain, not production traffic):

```text
$ mkdir -p "$T/net/eth0/statistics"; printf 10485760 > "$T/net/eth0/statistics/rx_bytes"; printf 2097152 > "$T/net/eth0/statistics/tx_bytes"
$ python3 scripts/cred-direct-traffic-sample.py --sysfs-root "$T/net" --samples 10 --interval 1 --out "$T/eth0.log"
SAMPLER_RC=0
$ python3 scripts/cred-direct-traffic-evidence.py "$T/eth0.log"
STATUS=PASS reason=samples<=target 10/10 (need 8), remainder<96.0 True
baseline=rate-limited target_mib_per_min=9.60 cap_mib_per_min=96.00 samples=10 pass_samples=10
...
mean_rx=0.0 median_rx=0.0 mean_tx=0.0 median_tx=0.0
EVIDENCE_RC=0
```

Supporting registry validator (unchanged registry): `python3 scripts/validate-lifecycle-registry.py` -> `GREEN registry=docs/lifecycle-registry.md rows=111 cap=42 dead-code=7 dual-write=15 kill-switch=24 shadow=15 workaround=8`, rc=0.

## Registration surface

| Surface | Registration | Reason |
|---|---|---|
| registry / env | **none** | No broker entry, route, registry key, capability or env var added. The two scripts are developer/ops tools, not a runtime surface. |
| dual-write | **none** | No production DB/keystore/config/audit writes. Sampler only reads sysfs and writes a local evidence file; tests use temp dirs. |
| conflict surface | **none (new files only)** | Only `scripts/cred-direct-traffic-sample.py`, `scripts/test-cred-direct-traffic-sample.py`, `reports/cred-flag-next-1048-20261223.md` are added. In-flight/settled-unmerged branches 8198/8210/8227 touch `internal/credbroker|credtools|credgate`, other scripts/docs; no path overlap. 8228 tempkey conflict is out of this batch (separate lane). |
| schema / table | **none** | No DB migration, table/index/column change, JSON schema, config schema or API wire change. Evidence log is the existing text format. |

## Full process section

Resources and lifecycle:

- Worktree: `/work/bridge-merge-1133-034134-8847` on `fix/merge-bridge-next-1133-20261223` (from `origin/beta`). Kept until settlement push, then removable.
- Baseline verification worktree: `/work/bridge-baseline-1133-034134-8847` (detached at `origin/beta`, used only to compare flaky tests). Removed after settlement.
- Session temp: `/tmp/bridge-merge-1133-034134-8847` (logs + fake-sysfs smoke). Session-scoped, removed after settlement.
- Git refs fetched: `origin/beta`, `origin/fix/cred-flag-next-1048-20261223` (depth 100 on the existing shallow clone). Go build/test cache reused.
- No production service, DB, lease or network endpoint was started or changed. Service lifecycle is **not applicable**: this batch changes no runtime service config; the only exercised module is a standalone sampler run against fake sysfs.

## Branch deletion attempt

- **Not attempted, by explicit task rule** (`不删源支`). No remote delete call was made, so there is no 403 to list. Source branch `fix/cred-flag-next-1048-20261223` remains at `a102a06d634fa2384fdf3e8f36f5023be0652798`.

## New issues

1. Flaky tests in `cmd/acp-remote` / `internal/server` as listed in the whole-tree gate. Intermittent on both merged tree and beta baseline; needs a separate flake-fix lane. Not caused by this merge.
2. 8228 tempkey conflict is out of this batch, handled by another lane.

## Beta push

- Immediately before push: `git ls-remote origin refs/heads/beta` must still be `0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5`; if moved, abandon (no force push).
- Push lane branch, then one fast-forward `git push origin HEAD:beta`.
- After push: `git ls-remote --heads origin beta fix/merge-bridge-next-1133-20261223` self-check; actual heads recorded in `lane_notify` done.
- `main` is not pushed. No source branch is deleted.

MERGE-BRIDGE-NEXT-1133-DONE
