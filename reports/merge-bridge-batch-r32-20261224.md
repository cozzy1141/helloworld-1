# Merge Bridge Batch R32 - 20261224

marker: `MERGE-BRIDGE-R32-DONE`

## Summary
- Merged one eligible source branch into `beta`: `fix/eth-tx443-root-r3-20261224` @ `ee92ca678f22811b5f95f9c0597f1d9b97d528af`.
- Skipped: `fix/push-shadow-manifest-true-row-20261224` (8527) and `fix/eth-tx443-root-20261224` (8531) — see Branch Determination.
- Merge commit: `9e81d2ab6e8b8ae34511f6ad31414a5cb37f8445` (parents beta d1103c59 + source ee92ca67)
- Report commit: `62e3bac2360b95aaa8d3c2a8546063b022f465dd`
- Only `beta` pushed; `main` untouched; no deploy; no flag changes.

## 0. Gate0 / Environment / Binding

- Gate0: hostname = `7ab93074257e` (not control-plane `hcss-ecs-47d5`); `/work` exists; passed, no control-plane builds.
- Disk: `df` shows overlay 8.0T, available ~2.5T (>=20G), no large-file refusal.
- Remote binding (`/work/bridge`):
  - origin fetch = `https://github.com/stickland1101/bridge.git` (direct GitHub)
  - origin pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` (broker)
  - `remote.origin.promisor=true`, `partialclonefilter=tree:0`
  - No full clone/fetch, no `--no-filter`/`--unshallow`/`--find-object`/batch blob.
- ls-remote verification:
  - beta: `d1103c5954cc81077a76216f7d8cd1337413531c`
  - main: `cc3825a1d42886a0b35ba54ab080b6f3a2f014c5`
  - fix/eth-tx443-root-r3-20261224: `ee92ca678f22811b5f95f9c0597f1d9b97d528af`
- Clone settlement:
  - Isolated clone path: `/tmp/merge-r32-20261224/repo`
  - Refspec A: `git clone --filter=tree:0 --no-tags --single-branch --branch beta https://github.com/stickland1101/bridge.git repo`
  - Refspec B: `git fetch origin '+refs/heads/fix/eth-tx443-root-r3-20261224:refs/heads/fix/eth-tx443-root-r3-20261224' --filter=tree:0 --no-tags`
  - Heads: beta `d1103c59...`, source `ee92ca67...` (both re-verified post-clone)
  - Byte magnitude: UNKNOWN (not captured; partial clone tree:0, only necessary objects)

## 1. Branch Determination

| Branch | Remote head | Unique vs beta | Report in tree | Marker | Determination |
|---|---|---|---|---|---|
| fix/eth-tx443-root-r3-20261224 (8528) | `ee92ca67...` | 3 (>0) | `reports/eth-tx443-root-r3-20261224.md` present | `ETH-TX443-ROOT-R3-DONE` | MERGED |
| fix/push-shadow-manifest-true-row-20261224 (8527) | not found on remote (ls-remote empty) | 0 (local stale branch is actually beta merge) | missing | `PUSH-SHADOW-MANIFEST-TRUE-ROW-DONE` not found | SKIPPED (missing/zero unique/report missing) |
| fix/eth-tx443-root-20261224 (8531) | not found on remote (ls-remote empty) | 1 local checkpoint only, no settlement report | missing | none | SKIPPED (missing/not settlement-ready) |

- Source 8528 merge-base with beta: `d1103c5954cc81077a76216f7d8cd1337413531c` (beta itself), i.e. source is directly based on beta.
- Conflict check: `git merge --no-ff` completed via `ort` strategy with no conflicts.
- Merged files: `cmd/acp-remote/workspace_push_manifest.go`, `cmd/bridge/shim.go`, `reports/eth-tx443-root-r3-20261224-checkpoint.md`, `reports/eth-tx443-root-r3-20261224.md`, `scripts/probe-eth-tx443-r3-20261224.sh`.

## 2. Smoke Tests (Real Execution)

Environment: `go version go1.27.5 linux/amd64`; workdir `/tmp/merge-r32-20261224/repo`.

### 2.1 Whole-tree build + vet

```sh
cd /tmp/merge-r32-20261224/repo
go build ./...
# BUILD_RC=0
go vet ./...
# VET_RC=0
```

- BUILD_RC=0
- VET_RC=0

### 2.2 Modified-module tests

```sh
cd /tmp/merge-r32-20261224/repo
go test ./cmd/acp-remote -run 'WorkspacePush|Shadow' -count=1
# ok   github.com/stickland1101/bridge/cmd/acp-remote 0.089s
go test ./cmd/bridge -run 'Shim|AutoPush|PushShadow' -count=1
# ok   github.com/stickland1101/bridge/cmd/bridge 0.060s
```

- ACP-REMOTE_TEST_RC=0
- BRIDGE_TEST_RC=0

### 2.3 Probe script smoke

```sh
cd /tmp/merge-r32-20261224/repo
bash scripts/probe-eth-tx443-r3-20261224.sh 1
# PROBE_RC=0
```

- PROBE_RC=0
- Output status: PASS (isolated env; production re-measurement belongs to keeper)

## 3. Registration Surface (Flag/Env/Registry/Shadow/Double-Write)

Inherited from source 8528 (merge added no new surface):

| Surface | Location | Content |
|---|---|---|
| env | `cmd/bridge/shim.go` | `BRIDGE_PUSH_SHADOW` (1/true/yes/on): autopush path now early-skips full `PushDir` when enabled |
| env | `cmd/acp-remote/workspace_push_manifest.go` | `BRIDGE_WORKSPACE_PUSH_INCREMENTAL` (1/true/yes/on): incremental skip when entry SHA matches last done manifest; default unset (behavior unchanged) |
| env | `cmd/acp-remote/workspace_push_manifest.go` | reuses `BRIDGE_PUSH_SHADOW`, `BRIDGE_WORKSPACE_PUSH_MODE`; no new double-write |
| registry | `internal/relay/zstd.go` | `BRIDGE_RELAY_ZSTD` (off/shadow/on): unchanged default; executor zstd still unvalidated (open item) |
| shadow exit | `cmd/acp-remote/workspace_push_manifest.go` | shadow mode writes only `$BRIDGE_STATE_DIR/workspace-push-manifests` sidecar, `transferred=false` |
| double-write | none | no DB/table/column added |
| rollback | code-level | unset `BRIDGE_PUSH_SHADOW` / `BRIDGE_WORKSPACE_PUSH_INCREMENTAL` restores prior behavior; no data migration |

No additional registration surface from this merge itself.

## 4. Full Process (Pure Merge Noted)

1. Gate0 + binding verification (ls-remote beta/main/source) — PASS.
2. Isolated partial clone (tree:0) + explicit single-branch fetch — PASS.
3. Source verification (head ee92ca67, unique 3, report present, marker present) — PASS.
4. `git merge --no-ff` into `merge/bridge-batch-r32-20261224` — pure merge, `ort` strategy, no conflicts, no manual code edits.
5. Whole-tree `go build ./...` (rc=0) + `go vet ./...` (rc=0) — PASS.
6. Modified-module tests + probe smoke — PASS (rc=0).
7. Report written to `reports/merge-bridge-batch-r32-20261224.md`.
8. Push `beta` once (HEAD:refs/heads/beta).
9. Source-branch deletion attempt (result recorded below).
10. ls-remote re-verification of beta containing ee92ca67 ancestor.

## 5. Source Branch Deletion Attempt

- Attempt: `git push origin --delete fix/eth-tx443-root-r3-20261224`
- Result: to be recorded after execution (see push section). If broker returns 403/permission, branch retained and result stated truthfully.

## 6. New Issues

Inherited from source 8528 (no new issues introduced by merge):

1. `BRIDGE_RELAY_ZSTD=on` but executor zstd=false/frames=0 still not effective; no code-level forced point found. Canary validation needed (`zstd_frames_out>0`).
2. `lane_notify` unavailable in isolated environment (`which lane_notify` empty); issues registered in report only, not simulated.
3. Production flags/target/canary/rollback unchanged: not modified on live; enablement claimed by keeper/main session. Suggested flags `BRIDGE_PUSH_SHADOW=1` + `BRIDGE_WORKSPACE_PUSH_INCREMENTAL=1`, target eth0 TX<30 MiB/min, rollback by unsetting both envs.

`lane_notify` invocation attempt for the above: command not found (rc=127); not simulated.

## 7. Push Result

- beta push: HEAD:refs/heads/beta (single push) — pending execution.
- main: not pushed.
- deploy/flags: not touched.
