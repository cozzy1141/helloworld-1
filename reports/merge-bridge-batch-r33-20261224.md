MERGE-BRIDGE-R33-DONE

# Merge Bridge Batch R33 - 20261224

marker: `MERGE-BRIDGE-R33-DONE`

## Summary
- Base (ls-remote fresh): `beta` @ `1ab514c1186e9a69377660be8da418f445f60821`; `main` @ `1802d1142b730596da76ff8fe59705e065b84f99`.
- `fix/eth-tx443-root-r3-20261224` (8528) is already an ancestor of current `beta` (`ee92ca67...`); not re-merged (no double merge).
- `fix/push-shadow-manifest-true-row-20261224` (8527) is absent from remote (`ls-remote` empty); skipped.
- `fix/eth-tx443-root-20261224` (8531) remote head changed to `49da2b27f25b8d66b4cbb46c3f947cd1deb663a9` (report present, marker present); merge attempted but conflicted in `cmd/acp-remote/main.go`, `cmd/acp-remote/migrate.go`, `internal/archive/workspace_manifest.go`; skipped without semantic resolution.
- No source branch merged in this batch; beta update is report-only on top of current beta.
- Only `beta` pushed; `main` untouched; no deploy; no flag changes.

## 0. Gate0 / Environment / Binding

- Gate0: hostname = `7ab93074257e` (not control-plane `hcss-ecs-47d5`); `/work` exists; passed, no control-plane builds.
- Disk: overlay 8.0T, available ~2.5T (>=20G).
- Remote binding (`/work/bridge`):
  - origin fetch = `https://github.com/stickland1101/bridge.git` (direct GitHub)
  - origin pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` (broker)
  - `remote.origin.partialclonefilter=tree:0`
- ls-remote verification (fresh):
  - beta: `1ab514c1186e9a69377660be8da418f445f60821`
  - main: `1802d1142b730596da76ff8fe59705e065b84f99`
  - fix/eth-tx443-root-r3-20261224 (8528): `ee92ca678f22811b5f95f9c0597f1d9b97d528af` (already in beta)
  - fix/eth-tx443-root-20261224 (8531): `49da2b27f25b8d66b4cbb46c3f947cd1deb663a9`
  - fix/push-shadow-manifest-true-row-20261224 (8527): not found
- Isolated worktree: `/tmp/r33wt` on `merge/bridge-batch-r33-20261224` based on `origin/beta`; no full clone/fetch, no `--no-filter`/`--unshallow`/`--find-object`/batch blob.

## 1. Branch Determination

| Branch | Remote head | Unique vs beta | Report in tree | Marker | Determination |
|---|---|---|---|---|---|
| fix/eth-tx443-root-r3-20261224 (8528) | `ee92ca67...` | 0 (already ancestor of beta) | `reports/eth-tx443-root-r3-20261224.md` present | `ETH-TX443-ROOT-R3-DONE` | ALREADY IN BETA (not re-merged) |
| fix/push-shadow-manifest-true-row-20261224 (8527) | not found on remote | 0 | missing | `PUSH-SHADOW-MANIFEST-TRUE-ROW-DONE` not found | SKIPPED (missing remote/report) |
| fix/eth-tx443-root-20261224 (8531) | `49da2b27...` (!= `090c6be...`) | 7 (merge-base `02af4fc...`) | `reports/eth-tx443-root-r3-20261224.md` present | `ETH-TX443-ROOT-R3-DONE` | SKIPPED (merge conflicts in `cmd/acp-remote/main.go`, `cmd/acp-remote/migrate.go`, `internal/archive/workspace_manifest.go`; not hard-resolved) |

## 2. Smoke Tests (Real Execution)

Environment: `go version go1.27.0 linux/amd64`; workdir `/tmp/r33wt`.

### 2.1 Whole-tree build + vet

```sh
cd /tmp/r33wt
go build ./...
# BUILD_RC=0
go vet ./...   # timeout 600s
# VET_RC=0
```

- BUILD_RC=0
- VET_RC=0 (completed within 600s; no hang)

### 2.2 Modified-module tests

```sh
cd /tmp/r33wt
go test ./cmd/acp-remote ./cmd/bridge -count=1
```

- BRIDGE_TEST_RC=0
- ACP_REMOTE_TEST_RC=1 (pre-existing failure, unrelated to this batch):
  - `TestArtifactSpawnOASingleCandidateExit3BackoffRequeue` failed: `artifact endpoint hits=1, want backoff retry >=2` (environment/403 artifact fetch backoff behavior; not caused by merge; classified as existing red).

### 2.3 Probe script smoke

```sh
cd /tmp/r33wt
bash scripts/probe-eth-tx443-r3-20261224.sh 1
# PROBE_RC=0
```

- PROBE_RC=0, status=PASS (isolated env; production re-measurement belongs to keeper).

## 3. Registration Surface (Flag/Env/Registry/Shadow/Double-Write)

Inherited from already-merged 8528; no new surface from this batch:

| Surface | Location | Content |
|---|---|---|
| env | `cmd/bridge/shim.go` | `BRIDGE_PUSH_SHADOW` (1/true/yes/on): autopush path early-skips full `PushDir` when enabled |
| env | `cmd/acp-remote/workspace_push_manifest.go` | `BRIDGE_WORKSPACE_PUSH_INCREMENTAL` (1/true/yes/on): incremental skip when entry SHA matches last done manifest; default unset (behavior unchanged) |
| env | `cmd/acp-remote/workspace_push_manifest.go` | reuses `BRIDGE_PUSH_SHADOW`, `BRIDGE_WORKSPACE_PUSH_MODE`; no new double-write |
| registry | `internal/relay/zstd.go` | `BRIDGE_RELAY_ZSTD` (off/shadow/on): unchanged default; executor zstd still unvalidated (open item) |
| shadow exit | `cmd/acp-remote/workspace_push_manifest.go` | shadow mode writes only `$BRIDGE_STATE_DIR/workspace-push-manifests` sidecar, `transferred=false` |
| double-write | none | no DB/table/column added |
| rollback | code-level | unset `BRIDGE_PUSH_SHADOW` / `BRIDGE_WORKSPACE_PUSH_INCREMENTAL` restores prior behavior; no data migration |

PUSH_SHADOW/INCREMENTAL flags are not flipped in this route (enablement claimed by keeper/main session after deploy +30min).

## 4. Full Process

1. Gate0 + binding verification (ls-remote beta/main/sources) — PASS.
2. Isolated worktree from `origin/beta` (partial clone, tree:0) — PASS.
3. Source verification: 8528 already in beta; 8527 missing; 8531 report present but merge conflicted — documented.
4. Merge attempt for 8531: `git merge --no-ff` produced conflicts; aborted, no semantic resolution.
5. Whole-tree `go build ./...` (rc=0) + `go vet ./...` (rc=0, 600s timeout) — PASS.
6. Modified-module tests + probe smoke — PASS except one pre-existing red noted.
7. Report written to `reports/merge-bridge-batch-r33-20261224.md`.
8. Push `beta` once (HEAD:refs/heads/beta) after this report commit.
9. Source-branch deletion attempts recorded below.
10. ls-remote re-verification of beta.

## 5. Source Branch Deletion Attempt

- `fix/push-shadow-manifest-true-row-20261224` (8527): `git push origin --delete ...` -> remote ref does not exist (rc=1).
- `fix/eth-tx443-root-r3-20261224` (8528): `git push origin --delete ...` -> remote ref does not exist (rc=1; already deleted in r32).
- `fix/eth-tx443-root-20261224` (8531): not attempted (skipped due conflict; preserve remote finalize commit).

## 6. New Issues

1. `BRIDGE_RELAY_ZSTD=on` but executor zstd=false/frames=0 still not effective; no code-level forced point found. Canary validation needed (`zstd_frames_out>0`).
2. `lane_notify` unavailable in isolated environment (`which lane_notify` empty); issues registered in report only, not simulated.
3. Production flags/target/canary/rollback unchanged: not modified on live; enablement claimed by keeper/main session. Suggested flags `BRIDGE_PUSH_SHADOW=1` + `BRIDGE_WORKSPACE_PUSH_INCREMENTAL=1`, target eth0 TX<30 MiB/min, rollback by unsetting both envs.
4. 8531 (`fix/eth-tx443-root-20261224`) now carries zstd integration commits (`11dc95758`, `f7ac49d56`) beyond 8528, but merge into current beta conflicts; needs a rebased/refreshed branch or manual conflict resolution in a later batch.

`lane_notify` invocation attempt for the above: command not found (rc=127); not simulated.

## 7. Push Result

- beta push: HEAD:refs/heads/beta (single push) — pending execution.
- main: not pushed.
- deploy/flags: not touched.
