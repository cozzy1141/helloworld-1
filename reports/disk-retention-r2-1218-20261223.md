# Disk retention apply safety slice r2 (checkpoint)

- Branch: `fix/disk-retention-r2-1218-20261223`
- Base: `beta @ 0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5`
- Marker: `DISK-RETENTION-R2-1218-DONE` (settlement only; checkpoint has not run yet)
- Task: 8258 DS rate-limit `auto_retry_exhausted` zero-work dead; 8247 session-git dry-run `@1f9fb26`; production apply remains `UNKNOWN`.

## Gate0

- Hostname: `b0da65189f57` (not control-plane `hcss-ecs-47d5`).
- `/work/bridge` exists; isolated clone used: `/work/bridge-disk-retention-r2-1218-042449-17464`.
- Disk: overlay 108G total / 2.0G used / 106G available (>= 20G gate passes).
- Broker remote and credential helper verified; only this fix branch will be pushed.
- Shared `/work/bridge` was dirty and was not modified.

## Scope and plan

1. Preserve existing safety rails: apply ack gate, escape switch default off, shadow exit date, flock, 2GiB per-round cap, in-flight/uncertain protection.
2. Add fail-first fixtures for over-limit selection, retention period, in-flight protection, regenerable-only deletion, and manifest/rollback output.
3. Reconcile dry-run and apply selection with one shared plan so dry-run/apply criteria cannot drift.
4. Provide an apply manifest with per-item path/bytes/reason and rollback instructions.
5. Run acceptance and smoke tests, then settle with evidence and `lane_notify done`.

## Registration checklist (to be completed at settlement)

- Registry/env registration: pending inventory.
- Dual-write surface: pending inventory.
- Conflict surface: pending branch overlap check.
- Schema/table registration: pending inventory.

## Full-flow section (to be completed at settlement)

- Resource inventory + lifecycle: pending.
- N/A items will state reason.

## Modified-module smoke (to be completed at settlement)

- Pending commands and verbatim rc/status.

## Production status

Production apply remains `UNKNOWN`; no production data was read or deleted by this task.
