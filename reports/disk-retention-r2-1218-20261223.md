# Disk retention apply safety slice r2 — settlement

- Branch: `fix/disk-retention-r2-1218-20261223`
- Base: `beta @ 0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5`
- Checkpoint: `b88811e86a26efc247dd2306a91daa85b132cf51` (pushed before implementation, within 30 min)
- Implementation commit: `d6404479ec5f0398614fe3f00ec563c98e007b74`
- Marker: `DISK-RETENTION-R2-1218-DONE` (this settlement)
- Task: 8258 DS rate-limit `auto_retry_exhausted` zero-work dead; 8247 session-git dry-run `@1f9fb26`; production apply remains `UNKNOWN`.

## Gate0

- Checkpoint hostname `b0da65189f57`; resumed session hostname `1ca04747aa65`; neither is control-plane `hcss-ecs-47d5`.
- `/work/bridge` exists; shared `/work/bridge` was dirty and was never modified.
- Isolated clones used: checkpoint `/work/bridge-disk-retention-r2-1218-042449-17464`; resumed work `/work/bridge-disk-retention-r2-1218-045500-7200`; session tmp `/tmp/disk-retention-r2-1218-045500-7200`.
- Disk: overlay 108G total / 3.2G used / 105G available (3%; >= 20G gate passes; checkpoint measurement was 2.0G used / 106G available).
- Broker remote and credential helper verified; only this fix branch was pushed; no push to main/beta; no source branch deleted.
- No production data was read, modified, or deleted by this task.

## Scope and delivered changes

1. Preserved all existing rails: apply ack gate, escape switch default off, shadow exit date, flock, 2GiB per-round cap, in-flight/uncertain protection, archive gzip+index verification, retention exit.
2. Added fail-first fixture `deploy/test_disk_retention_r2_safety.py` covering over-limit selection, retention-period boundaries, in-flight/uncertain protection, regenerable-only allowlist, escape/ack zero-write, manifest preflight failure, and wrapper evidence hash. RED was confirmed before implementation (`--manifest` unrecognized rc=2); fixture is now GREEN.
3. Reconciled dry-run and apply through one shared plan plus a fail-closed allowlist (`APPLY_RULES`) evaluated both before cap and immediately before each delete. Dry-run and apply selected the same paths and equal `reclaimed_bytes` in fixture and CLI smoke.
4. Added `--manifest` to `deploy/disk-retention.py` and `deploy/retention-apply-prod.py`; apply writes atomic 0600 manifest schema `bridge-disk-retention-apply-manifest/v1` with per-item `path/bytes/reason/regenerable/rollback{kind,regenerable,instructions}` and top-level rollback instructions containing `BRIDGE_DISK_RETENTION_DISABLED=1` and `--exit-schedule`. Dry-run/escape/blocked apply/retention-exit never write manifest; manifest preflight failure is rc=2 with zero deletes. Wrapper records manifest path/schema/written/deleted/failed/sha256 in evidence and fails if apply did not produce a manifest.
5. Registered manifest schema/allowlist in `deploy/disk-retention-policy.json` (`apply_manifest`), `docs/disk-retention.md`, `docs/lifecycle-registry.md`, and `Makefile` (`test-disk-retention-r2-safety`, also included in `test-disk-retention`).

## Registration checklist

- **Registry/env registration**: `docs/lifecycle-registry.md` shadow row `disk-retention-dryrun-owner` updated with manifest schema `bridge-disk-retention-apply-manifest/v1`, regenerable-only guard, rollback instructions, and wrapper evidence sha256; env rows `BRIDGE_DISK_RETENTION_APPLY_ACK`, `BRIDGE_DISK_RETENTION_DISABLED`, `BRIDGE_DISK_RETENTION_MAX_RECLAIM_BYTES` remain the registered surface. Existing `BRIDGE_RETENTION_APPLY_DISABLED` and `BRIDGE_DISK_RETENTION_DISABLED_FILE` are honored. No new env variable was introduced. Policy block `apply_manifest` registers schema, `regenerable_only=true`, default filename, allowlist, rollback escape env, and rollback exit command.
- **Dual-write surface**: none added. Existing alert lane dual-write surface `disk-alert-lane-inbox` (`disk-watermark-alerts` governor/disk-retention writers, read-only `internal/diskalert`) is unchanged and registered. Legacy archive/backups/watermark/transcript writers remain retired by `deploy/retention-converge.sh`; manifest and wrapper evidence are single-caller audit outputs (manifest written by `disk-retention.py`, evidence by the wrapper), not a second retention writer.
- **Conflict surface**: base beta `0a6e9500`; overlapping remote branches (compared by tree entries for touched files) are:
  - `fix/disk-session-git-next-1118-20261223 @ 1f9fb26da`: `Makefile`, policy, `disk-retention.py`, docs, lifecycle registry.
  - `fix/disk-session-git-prune-0903-20261223 @ ae4ba5dc4`: policy, `disk-retention.py`, docs, lifecycle registry.
  - `fix/disk-p0-next-1018-20261223 @ df1c0f1dc`: lifecycle registry.
  - `fix/disk-retention-apply-next-0948-20261223 @ 918470d3a`: `disk-retention.py`, docs, lifecycle registry.
  - `fix/disk-retention-apply-r2-20261223 @ daa3e7491`: `Makefile`, policy, `disk-retention.py`, docs, lifecycle registry.
  - `fix/disk-retention-enable-r2-20261223 @ 4e5731de6`: `Makefile`, policy, `disk-retention.py`, docs, lifecycle registry.
  - `fix/disk-retention-prod-gate-20261223 @ 2d56c833c` and `fix/disk-retention-prod-verify-20261222 @ 990f320a3`: `Makefile`, policy, `disk-retention.py`, `retention-apply-prod.py`, docs, lifecycle registry.
  - `fix/disk-retention-apply-gate-20261222 @ ad3f73cae`: same files plus wrapper. Merge/rebase reconciliation with these settled-unmerged/in-flight retention branches is required before landing on beta; this slice did not alter any other branch or shared worktree.
- **Schema/table registration**: new JSON schema `bridge-disk-retention-apply-manifest/v1` is registered in policy `apply_manifest.schema`, `docs/disk-retention.md`, `docs/lifecycle-registry.md` row `disk-retention-dryrun-owner`, and asserted by the new fixture. `retention-apply-evidence/v1` gains additive `manifest` object. No DB schema/table or migration changes: bridge.db maintenance reuses existing `prune-lane-events`, `prune-lane-inbox`, and `checkpoint-wal`; manifest/evidence are atomic JSON files.

## Full-flow section

- **Resource inventory + lifecycle**:
  - `acp-transcripts` / `.pi` sessions: plan (in-flight/retention/period checks) → archive with gzip+index verification → optional critical expired-archive delete after index+gzip verify; manifest rollback `restore-archive` / `restore-expired-archive`.
  - `session-backups`: plan with newest/latest protection and migration gate → trim excess/aged after inode/realpath revalidation; rollback `restore-backup`.
  - `session-git`: plan with settled/merged-or-pushed/keep-per-session/byte-budget/source-gone rules → reclaim after revalidation; rollback `restore-session-git`.
  - `lane-inbox`: plan settled-done/alert/gap/age checks → delete settled directory after snapshot+TOCTOU revalidation; rollback `restore-lane-inbox`.
  - `bridge.db` lane_events/lane_inbox/WAL: plan via existing CLI snapshot/stat → prune/checkpoint only at allowed tier; rollback `restore-bridge-db-backup` / `verify-bridge-db`.
  - `apply manifest` + wrapper `evidence`: preflight → apply deletes → atomic 0600 manifest (per-item path/bytes/reason/rollback) → wrapper evidence with manifest sha256; rollback via escape `BRIDGE_DISK_RETENTION_DISABLED=1`, `--exit-schedule`, and per-item instructions.
  - Existing state/shadow/heartbeat/lock lifecycle unchanged (lock/state/heartbeat only on allowed runs; zero-write escape/gate/exit/blocked paths).
- **N/A**: no new DB tables/migrations (reason: existing bridge.db CLI maintenance only); no image-retention changes (reason: delegated to `deploy/image-retention.py`); no new cron/systemd unit wiring (reason: existing single-writer wiring preserved; this slice adds safety/manifest only); no production apply (reason: task forbids production deletion and control-plane host is not this executor; production apply remains `UNKNOWN`).

## Modified-module smoke

Modified modules: `deploy/disk-retention.py`, `deploy/retention-apply-prod.py`, `deploy/disk-retention-policy.json`, `Makefile`, new fixture `deploy/test_disk_retention_r2_safety.py`; pure docs `docs/disk-retention.md`, `docs/lifecycle-registry.md` (doc-only changes, no runtime smoke required beyond registration/test assertions).

- `deploy/disk-retention.py` CLI dry-run/apply on disposable smoke tree under `/tmp/disk-retention-r2-1218-045500-7200/smoke/tool`:
  - Exact command (dry-run): `python3 deploy/disk-retention.py --config deploy/disk-retention-policy.json --root /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/tree --index /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/index.jsonl --lock /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/lock --state /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/state.json --manifest /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/manifest.json --disabled-file /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/disabled --lane-inbox-root /tmp/disk-retention-r2-1218-045500-7200/smoke/tool/alert-inbox --no-alert --disk-free-gib 8.0`
  - Verbatim status: `rc=0`; summary: `{"actions": 3, "apply_gate": "not-requested", "escape": "off", "halted": false, "manifest_path": "/tmp/disk-retention-r2-1218-045500-7200/smoke/tool/manifest.json", "manifest_written": false, "mode": "dry-run", "reclaimed_bytes": 12276, "skipped": 3, "tier": "critical"}`.
  - Exact command (apply): same command plus `--apply --apply-ack keeper-reviewed-dryrun`; verbatim status: `rc=0`; summary: `{"actions": 3, "apply_gate": "passed", "escape": "off", "guard_blocked": 0, "halted": false, "manifest_deleted_count": 3, "manifest_failed_count": 0, "manifest_path": "/tmp/disk-retention-r2-1218-045500-7200/smoke/tool/manifest.json", "manifest_schema": "bridge-disk-retention-apply-manifest/v1", "manifest_written": true, "mode": "apply", "reclaimed_bytes": 12276, "skipped": 3, "tier": "critical"}`; manifest: `{"deleted_actions": ["archive", "delete-backup", "delete-backup"], "deleted_count": 3, "manifest_mode": "0o600", "mode": "apply", "reclaimed_bytes": 12276, "regenerable_only": true, "rollback_escape": "BRIDGE_DISK_RETENTION_DISABLED=1", "rollback_exit": "python3 deploy/retention-apply-prod.py --exit-schedule", "schema": "bridge-disk-retention-apply-manifest/v1", "tier": "critical"}`.
- `deploy/retention-apply-prod.py` CLI apply on disposable smoke tree `/tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper`:
  - Exact command: `python3 deploy/retention-apply-prod.py --config deploy/disk-retention-policy.json --root /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/tree --index /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/index.jsonl --lock /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/lock --state /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/state.json --manifest /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/manifest.json --disabled-file /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/disabled --lane-inbox-root /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/alert-inbox --no-alert --skip-images --evidence /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/evidence.json --df-path /tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper --disk-free-gib 8.0 --apply --apply-ack keeper-reviewed-dryrun`
  - Verbatim status: `rc=0`; wrapper summary: `{"apply_requested": true, "disk_rc": 0, "escape": "off", "halted": false, "image_rc": 0, "manifest_path": "/tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/manifest.json", "manifest_written": true, "mode": "apply", "reclaimed_bytes": 12276, "wrapper": "retention-apply-prod", "writes": 1}`; evidence manifest: `{"deleted_count": 3, "failed_count": 0, "path": "/tmp/disk-retention-r2-1218-045500-7200/smoke/wrapper/manifest.json", "schema": "bridge-disk-retention-apply-manifest/v1", "sha256": "19c414c12ad2fc8b4e8d1bec31d0c7b5c5ae47fb4cf32b4985c203a72535e857", "written": true}`; evidence `disk_rc=0`.
- Acceptance commands (all verbatim `OK`, `RC=0`):
  - `python3 deploy/test_disk_retention_r2_safety.py` → `Ran 7 tests in 4.214s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention.py` → `Ran 23 tests in 29.096s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention_apply_gate.py` → `Ran 5 tests in 0.887s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention_apply_r2.py` → `Ran 6 tests in 8.847s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention_enable_r2.py` → `Ran 5 tests in 4.101s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention_wiring.py` → `Ran 4 tests in 4.181s` / `OK` / `RC=0`
  - `python3 deploy/test_retention_apply_prod.py` → `Ran 8 tests in 16.472s` / `OK` / `RC=0`
  - `python3 deploy/test_disk_retention_cron_install.py` → `Ran 13 tests in 12.835s` / `OK` / `RC=0`
  - `python3 deploy/test_session_git_prune_acceptance.py` → `Ran 1 test in 1.399s` / `OK` / `RC=0`
  - `make test-disk-retention-r2-safety` → `Ran 7 tests in 10.328s` / `OK` / `RC=0`
  - `make test-retention-apply-prod` → `Ran 8 tests in 20.515s` / `OK` / `RC=0`
  - `make test-disk-retention` (includes new safety fixture) → final fixture `Ran 7 tests in 3.970s` / `OK` / `RC=0`

## Settlement

- New issues: 无。
- Production apply remains `UNKNOWN`; no production data was read or deleted. The deliverable is the reviewed safety slice, fixture coverage, manifest/rollback evidence, and isolated smoke only; production dry-run review/apply enable remains with keeper on the control plane.
- Checkpoint push verified: `git ls-remote origin refs/heads/fix/disk-retention-r2-1218-20261223` returned `b88811e86a26efc247dd2306a91daa85b132cf51`; implementation push `d6404479ec5f0398614fe3f00ec563c98e007b74` ls-remote verified. Final settlement commit is pushed on the same branch and ls-remote self-checked after push; no main/beta push and no branch deletion.
- `DISK-RETENTION-R2-1218-DONE`
