# Unified retention R2 checkpoint slice (8419 successor)

- Branch: `feat/unified-retention-r2-20261224`
- Head: `02e7f3b622d4782eb34572b74207ae948da48f26` (pushed; ls-remote verified)
- Marker: **UNIFIED-RETENTION-R2-DONE**
- Timestamp: 2026-12-23T18:07Z (control-plane lease clock; branch name is the task date)
- Result: checkpoint pushed. No retention policy value, cron line, systemd unit or DB schema was changed by this slice.

## Gate0 / repo binding

| Check | Result |
|---|---|
| hostname | `62588b9c1c8d` — 12-hex lease form, not `hcss-ecs-47d5`; `/work` exists, so not BLOCKED |
| workdir | `/work/bridge` exists and is the `bridge` repo |
| remotes | `origin` fetch = `https://github.com/stickland1101/bridge.git`; pushurl = broker `https://code.stickland.top/.../bridge.git` |
| beta (actual) | `86012460893000e4766c1aac93080b35afddefae` — task book said `beta9c1b8307`; **beta moved, actual ls-remote wins** |
| main (actual) | `e41229e3b6a0c9ff48067226d2f4c49fa8eef390` — matches task book |
| push scope | only `feat/unified-retention-r2-20261224`; beta/main untouched |

## 8419 original branch check

`git ls-remote` before any work: `refs/heads/feat/unified-retention-20261223 = 22f8aad4bd03e9f893de34f4eee123db44ff8693`.

- Unique vs beta: `1 70` (`22f8aad4` unique; beta 70 ahead). So the branch has its own commit and was continued, not recreated.
- Commit `22f8aad4` = `feat(retention): unify growth sources under one owner`, 4 files / +2169 −47:
  `deploy/disk-retention-policy.json`, `deploy/disk-retention.py`, `deploy/retention_unified.py` (new), `deploy/test_unified_retention.py` (new).
- Integrity check: `python3 deploy/test_unified_retention.py` → `Ran 6 tests ... OK` rc=0; no `UNIFIED-RETENTION` marker exists in that commit, so the successor slice adds the checkpoint registration/report.
- Fetch/refspec: no fetch was needed this session (head already local); remote head was confirmed by `ls-remote`. Single-branch refspec would be `+refs/heads/feat/unified-retention-20261223:refs/remotes/origin/feat/unified-retention-20261223` with `tree:0`. Transfer byte magnitude this session: **UNKNOWN** (no blob transfer; existing objects reused).

## This checkpoint

Commits on the branch not in beta (2):

```
02e7f3b6 checkpoint(retention): register five legacy hand cron surfaces
22f8aad4 feat(retention): unify growth sources under one owner
```

Files added/changed by `02e7f3b6` (4 files, +409):

- `deploy/retention-surface-manifest.json` — data-only registry of the five cron.d writers named by `deploy/retention-converge.sh`, each with installed path, repo source, owner, watermark role, exit and control-plane state (`UNKNOWN`, not visible from this executor).
- `deploy/retention-surface-check.py` — read-only validator. rc=0 when the manifest matches the converge list, repo cron sources and policy; rc=2 on drift/missing manifest. It never installs, removes or edits a schedule.
- `deploy/test_retention_surface_manifest.py` — fail-first/pass-to-pass checks.
- `docs/disk-retention.md` — 5-line note that the manifest is data-only.

The five registered surfaces are exactly the `CRONS=` list in `deploy/retention-converge.sh`:
`bridge-session-archive-retention`, `bridge-session-backups-retention`,
`bridge-disk-watermark-governor`, `bridge-transcript-retention`,
`bridge-transcript-archive`.

## 登记面清单

| Required item | Registration |
|---|---|
| registry/env | New data schema `bridge-retention-surface-manifest/v1` (JSON only, documented in `docs/disk-retention.md`). No new env var. Referenced existing envs: `BRIDGE_DISK_RETENTION_APPLY_ACK`, `BRIDGE_DISK_RETENTION_DISABLED`, `BRIDGE_DISK_GOVERNOR_DISABLED`. |
| 双写面 | Registered, not created: (1) legacy hand cron vs unified `deploy/disk-retention.py` schedule; (2) `disk-watermark-alerts` lane-inbox vs status-file fallback; (3) `retention_audit` DB rows vs manifest JSON. `changes_live_cron_behavior=false`; checker is read-only. |
| 与在飞/已结算未合支文件重叠 | New manifest/checker/test paths: no other ref has them (`git log --all -- <paths>` empty). `docs/disk-retention.md` is also touched by unmerged refs (e.g. `origin/fix/merge-conflict-8380-8266-20261223`, `origin/fix/disk-session-git-next-1118-20261223`, `origin/fix/disk-retention-apply-gate-20261222`); our edit is a 5-line addition in the converge section, no conflict resolution performed. |
| schema/table | No DB schema/table added or changed. `retention_audit` (from 8419) remains the only retention audit table; this slice adds a JSON document schema only. |

## Fail-first evidence

Before the manifest existed (checker + test already written):

```
Ran 6 tests in 0.183s
FAILED (failures=1, errors=3)
retention-surface-check: FAIL: cannot read .../retention-surface-manifest.json
```

After adding the manifest:

```
Ran 6 tests in 0.184s
OK
retention-surface-check: PASS  (rc=0)
```

## 修改模块冒烟 / verification

| Module | Exact command | rc / result |
|---|---|---|
| manifest checker (real CLI) | `python3 deploy/retention-surface-check.py` | rc=0; `PASS`; 5 legacy hand crons; watermark low<9.5GiB critical<8.5GiB; exit hard=2026-12-28 review=2026-12-24; owner=`keeper/main-session (hcss-ecs-47d5 control-plane owner)`; `changes_live_cron_behavior: false` |
| unified retention (real dry-run run) | `python3 deploy/disk-retention.py --transcripts-root <tmp>/transcripts --pi-root <tmp>/pi --backups-root <tmp>/backups --session-git-root <tmp>/session-git --index <tmp>/index.jsonl --lock <tmp>/lock --state <tmp>/state --disk-path / --disk-free-bytes 20000000000 --manifest <tmp>/manifest.json --shadow-records <tmp>/shadow.json --lane-inbox-root <tmp>/lane-inbox --bridge-db <tmp>/bridge.db --codeg-db <tmp>/missing-codeg.db --no-alert` | rc=0; summary `mode=dry-run tier=normal actions=0 reclaimed_bytes=0 halted=false`; manifest schema `bridge-retention-manifest/v1`; shadow exit `2026-12-28` |
| retention unit suites | `test_unified_retention.py` 6 OK; `test_retention_surface_manifest.py` 6 OK; `test_disk_retention.py` 23 OK; `test_disk_retention_apply_gate.py` 5 OK; `test_disk_retention_apply_r2.py` 6 OK; `test_disk_retention_wiring.py` 4 OK; `test_disk_retention_cron_install.py` 13 OK; `test_session_archive_retention.py` 5 OK; `test_session_backups_retention.py` 12 OK; `test_disk_watermark_governor.py` 10 OK; `test_image_retention.py` 5 OK; `test_transcript_retention.py` 16 OK; `test_retention_apply_prod.py` 8 OK | all rc=0 |
| whole tree build | `go build ./...` | rc=0 (go1.27.5) |
| whole tree vet | `go vet ./...` | rc=0 |

## 新问题

无。No blocked lane notification was needed. Control-plane live `/etc/cron.d` and crontab remain **UNKNOWN** from this executor and are registered as such in the manifest; keeper verification is the exit condition, not a new blocker.
