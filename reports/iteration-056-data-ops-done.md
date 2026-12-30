# GAP-056 remediation report — quota_data pre-aggregation + D1→R2 backup/restore

- Date: 2026-11-29 (UTC)
- Lane: GAP-056 only. No other lane was edited.
- Branch: `migration/colab-20261126`
- Upstream reference: `QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
- Pre-flight remote head: `cd20140280c1525d374c897c956bd59944aab0bc` (not the expected `482950f`; reported before any action). Remote advanced during the session through the GAP-035/other lanes; each batch was rebased onto the then-current head and pushed.

## Pre-existing uncommitted work (preserved, not overwritten)

`/work/newapi` contained leftover uncommitted changes from the failed conv 1110 (ext 01a2261e), including 056 artifacts (`src/quota_data.js`, `src/data_backup.js`, `src/data_ops_metrics.js`, `scripts/restore_drill.mjs`, `tests/test_gap056_data_ops.mjs`, `tmp/gap056-backup-drill.json`) and unrelated GAP-026 P4 files. Nothing in that worktree was overwritten: everything was copied to `/tmp/gap056-preserve/` (tracked patch + staged patch + per-file patches + untracked files), and an isolated worktree `/work/gap056-wt` was created at the actual remote head. Only the 056 artifacts were applied there; unrelated GAP-026 P4 files were deliberately left out.

## Upstream comparison and design decision

Verified against upstream source at the pinned commit (GitHub API/tree + raw file fetch):

- `model/usedata.go`: `QuotaData` columns `user_id, username, model_name, created_at (hour bucket), use_group, token_id, channel_id, node_name, count, quota, token_used, cache_read_tokens, cache_creation_tokens`; `LogQuotaData()` aggregates in an in-process `CacheQuotaData` keyed by those dimensions; `UpdateQuotaData()` flushes via `SaveQuotaDataCache()` every `DataExportInterval`; `increaseQuotaData()` updates counters with `count + ?, quota + ?, ...`.
- `controller/usedata.go`: `/api/data`, `/api/data/self`, `/api/data/users`, `/api/data/flow` read the `quota_data` table with `SUM(...)` / `GROUP BY`, not the raw logs.

**Adopted:** the materialised `quota_data` table with write-time upserts, mirroring upstream's key dimensions and counter semantics. In Workers there is no shared long-lived process memory, so an in-memory cache flushed by a timer would be lost between isolates; `src/quota_data.js` therefore performs one bounded D1 `batch()` upsert in the same write path as `addLog`, `settleLog`, token refund and manual quota adjustment, and reads with upstream-style `SUM/GROUP BY`.

**Not adopted as the primary path:** recomputing dashboards on demand from `logs` (`src/usage_data.js`, `src/rankings.js`). That approach has no per-token/channel/group/node dimensions, cannot include manual adjustments, and turns every dashboard request into an O(logs) scan; it is also incompatible with incremental backup of an aggregated table. Logs remain the audit/source-of-truth and are used by `reconcileQuotaData()` as an independent consistency oracle (compare + rebuild the last two UTC days), which is the deliberate equivalent of upstream's cached counters with a repair path.

### Files and wiring

- `src/quota_data.js`: hour-bucketed upsert statements, `quotaUpsertStatement()` for consume/refund/manual adjustment, dashboard readers (`quotaDataByModel`, `quotaDataByUser`, `quotaDataByUserId`, `quotaFlowData`), username resolved from `users` on read, `checkQuotaDataConsistency()` / `reconcileQuotaData()`.
- `src/db.js`: `addLog`, `settleLog`, quota refund and `setUserQuotaAbsolute` emit the same aggregated statement; `requestId` is now threaded from `routeRequest` → `handleUser` → `adminManageUser`.
- `src/relay/pipeline.js`: billed relay writes carry upstream channel/group/token metadata into the aggregate.
- `src/hotpath_cache.js`: dashboard paths read `quota_data` instead of recomputing from logs.
- `schema.sql` + `scripts/migrate.py`: new tables `quota_data`, `data_ops_metrics` with indexes; idempotent migration for existing deployments.
- `src/data_ops_metrics.js`: bounded in-memory counters flushed by cron into `data_ops_metrics` (request/channel/D1/KV latency quantiles and error rates).
- `src/cron_tasks.js`, `wrangler.toml`, `src/index.js`: GAP-053 registry gains `quota_data_reconcile` (`17 3 * * *`, already present), `d1_r2_backup` (`23 4 * * *`, new) and `ops_metrics_flush` (`* * * * *`); `scheduled()` dispatches all of them; the daily-backup expectation in `tests/test_gap002_wiring.mjs` was updated.

## D1 → R2 backup and restore

- `src/data_backup.js`: `createD1Backup()` takes a canonical, checksummed (sha256) logical dump of `users`, `tokens`, `logs`, `quota_data`, `channels`, `options`, `perf_metrics` (bounded at 200,000 rows/table); `putD1Backup()` writes `d1/<yyyy>/<mm>/newapi-<ts>-<checksum12>.json` plus a `d1/latest.json` manifest to the R2 binding `BACKUPS`; `verifyBackup()` rejects truncated/tampered payloads.
- `scripts/restore_drill.mjs`: offline restore verifier. Reads a backup JSON, recomputes the sha256, recreates `schema.sql` in an isolated SQLite database (or, with `--wrangler-db <name>`, a fresh local D1 via `wrangler d1 execute`), replays `restoreStatements()`, then compares per-table expected/actual row counts and prints a JSON verdict.
- Restore procedure: (1) fetch the verified object with `R2.get(objectKey)` (or `d1/latest.json` to find it), (2) `node scripts/restore_drill.mjs <backup.json>` for a dry-run isolation check, (3) for a real local replay use `--wrangler-db <fresh-db>` after applying `schema.sql`, (4) verify counts/checksum, then switch traffic. The manifest and object key both carry the checksum so a wrong/tampered object is rejected before replay.
- **Drill performed:** `node scripts/restore_drill.mjs tmp/gap056-backup-drill.json` → `ok: true`, mode `isolated-sqlite`, checksum `d12e4c3d3d77eaf50409743a3b296b2d56eddfa549a7710ea4f828e0921ff190`, object `d1/2026/11/newapi-20261129T112121Z-d12e4c3d3d77.json`, every table's expected/actual counts match (including `logs=1`, `quota_data=1`). Full evidence: `reports/gap056-restore-drill.json`. The R2 upload path is covered by a mock `BACKUPS` bucket in the unit suite; no production bucket was touched.

## Test evidence

- `tests/test_gap056_data_ops.mjs`: **12 passed, 0 failed** (schema/migration, write-time upserts for consume/refund/manual adjustment, dashboard reads, username resolution, consistency reconcile, metrics flush, checksum/restore drill, GAP-053 registry, scheduled handlers, request-id wiring).
- `package.json` `test:unit` already contained `tests/test_security.mjs` on the remote baseline — no duplicate entry was added. `tests/test_tasks_video.mjs` was also already present and was not added again. `tests/test_gap056_data_ops.mjs` was appended.
- Full backtest: fresh D1 (`schema.sql` + merged migrations + `seed.py --reset`), local worker on port 8787 with the documented backtest env (`SSRF_ALLOW_PRIVATE_IP=true`, `SSRF_ALLOWED_PORTS=` empty, `COOKIE_SECURE=false`, mock OAuth/e-mail), `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8787` → **1004/1004 passed, 0 failed**.
- Deviations seen during verification were fixed, not ignored: `requestId is not defined` in manual adjustment (newer remote `adminManageUser` signature) and empty dashboard usernames (logs do not carry username) each caused failures; both were fixed and the fresh backtest then reached 1004/1004. An earlier 888/1004 run was traced to missing SSRF backtest env (mock upstream ports rejected), and 900/1004 to the same env; they are configuration, not code regressions. `tests/test_gap029_2fa_admin.mjs` also fails on a clean baseline worktree at `cd20140` (verified before the fixes), so it is baseline-consistent and unrelated to GAP-056.
- `npm run test:unit` on the final code: the native `&&` chain stops at the known baseline-only `tests/test_gap029_2fa_admin.mjs` failure (`after disable: issued v2 sessions are revoked and same-second v1 cookies are stale`). Running every `test:unit` suite with failures recorded instead of short-circuiting gave **1 `FAIL` + 31 `NOT OK`**; the GAP-056 suite at the end of the chain was **12 passed, 0 failed**. A baseline worktree at `cd20140` with the same fresh D1/port/.dev.vars produced **exactly the same 32 failures** (`diff` of the failure-name sets is empty) — they are payment-credential/dev-var gaps and the 2FA timestamp race, not GAP-056 regressions.

## Commits pushed (in order)

1. `721b2fa` feat(gap056): write-time quota_data pre-aggregation and consistency repair
2. `d5fc0f3` feat(gap056): checksummed D1→R2 backup, sampled ops metrics and restore drill
3. `33eb232` fix(gap056): pass request id into manual-adjustment log writer
4. `34e9d5e` fix(gap056): resolve dashboard usernames from users table on read
5. final report commit: the current head of `migration/colab-20261126` (this push). The exact pushed SHA is reported in the completion marker.

No force-push and no pushes to `main`; each batch was `pull --rebase`d onto the current remote head before pushing.

GAP-056-DONE
