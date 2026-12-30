# D1 schema drift: `no such column: deleted_at` aborts deploy-production

Date: 2026-12-07. Branch: `fix/d1-deleted-at-drift-20261207`.
Failing CI: `deploy-production` job, runs 47811609540 and 47812788269
(head 292ddd4). The `ci` job was fully green; only `deploy-production` failed.

## Root cause

`scripts/deploy.sh` step [1/5] runs, in order:

1. `npx wrangler d1 execute newapi-db --remote --file=schema.sql -y`
2. `python3 scripts/migrate.py --remote`

Step 1 died immediately (job ran 18 s) at:

```
no such column: deleted_at at offset 57: SQLITE_ERROR
```

The offending statement is `schema.sql:182`:

```sql
CREATE INDEX IF NOT EXISTS idx_tokens_deleted ON tokens(deleted_at);
```

`deleted_at` starts at byte offset 57 of that statement (1-based, as the
remote D1 error reports it; local wrangler reports the same position as
offset 56, 0-based). Production `tokens` has no `deleted_at` column:
the column was added to the `CREATE TABLE tokens` definition in
`schema.sql`, but `CREATE TABLE IF NOT EXISTS` is a no-op on an existing
table, so it never reaches a pre-existing database. The column is only
added to old tables by `scripts/migrate.py` (`MIGRATIONS` line 101,
`('tokens', 'deleted_at', 'deleted_at INTEGER')`) — which runs *after*
`schema.sql` and therefore never got the chance. Fresh local D1s pass
because their tables are created *with* the column.

A second, latent instance of the same hazard was hiding behind the first:
`schema.sql:286` `CREATE INDEX IF NOT EXISTS idx_channels_tag ON
channels(tag);` — `channels.tag` is likewise only backfilled by
`migrate.py` (line 105). It would have failed with
`no such column: tag` as soon as the `tokens` failure was fixed.
A full audit (all 40 `CREATE INDEX` statements in `schema.sql` crossed
against all 59 `(table, column)` backfills in `migrate.py`) found exactly
these two hazards; every other indexed column is an original table
column, present since the table was created. `schema.sql` contains no
other statement type besides `CREATE TABLE IF NOT EXISTS` and
`CREATE INDEX [UNIQUE] IF NOT EXISTS`, so indexes on backfilled columns
are the only hazard class here. Note `schema.sql` has no
`idx_users_deleted` index (only `migrate.py` does), so `users.deleted_at`
was never at risk from `schema.sql`.

This is the same bug class fixed in v1.18.1, when `idx_logs_channel`
was removed from `schema.sql` for the same reason (see DESIGN.md):
indexes on backfilled columns are created by `migrate.py` after the
backfill, never by `schema.sql`.

## Fix (migration-only, minimal)

`schema.sql` only — removed the two hazard index statements and replaced
each with a comment pointing at `migrate.py`:

- `idx_tokens_deleted` (`tokens.deleted_at`) — already created by
  `migrate.py` `INDEXES` line 388, after the backfill at line 101.
- `idx_channels_tag` (`channels.tag`) — already created by `migrate.py`
  `INDEXES` line 396, after the backfill.

No `DROP`, no data loss, no manual production D1 edits, no change to
`deploy.sh` ordering, no change to `migrate.py`, no change to channel
`base_url` validation or the mock-upstream port fix. Fresh deploys are
unaffected: `schema.sql` still creates the tables with both columns, and
`migrate.py` then no-ops the backfills and creates the indexes.

`tests/test_gap025_channel_fields.mjs` asserted that `schema.sql`
contains `idx_channels_tag ON channels(tag)`; updated that assertion to
the new convention (index must be in `migrate.py`; `schema.sql` must NOT
contain the live `CREATE INDEX` statement). No test asserted
`idx_tokens_deleted` in `schema.sql`.

## Verification (all local, on the control plane)

Repro first, before any fix: built a simulated old production D1 from
`schema.sql` with the `deleted_at` columns (users, tokens), the `tag`
column (channels) and the two hazard indexes stripped, then applied the
*unfixed* `schema.sql` with local wrangler. Reproduced the failure
exactly: `no such column: deleted_at at offset 56: SQLITE_ERROR`
(same statement/column; offset differs by one only because local
wrangler reports 0-based).

Old-DB path (the deploy sequence, fixed files): fresh old D1 →
`schema.sql` applies with 0 errors → `python3 scripts/migrate.py
--local` adds `users.deleted_at`, `tokens.deleted_at`, `channels.tag`
and creates `idx_users_deleted`, `idx_tokens_deleted`,
`idx_channels_tag`; ends `migrations done`, rc=0. Final state verified
by query: all three indexes present, all three columns present.
Idempotency: re-running `migrate.py --local` twice reports all 59
backfills as `exists, skip` and ends `migrations done`, rc=0.

Fresh-DB path: empty D1 → fixed `schema.sql` (0 errors) →
`migrate.py --local` (`migrations done`) → all three indexes present
(`COUNT(*) = 3`) and `tokens.deleted_at` present.

Unit tests: `npm run test:unit` rc=0 (2441 `ok` lines, 0 failures;
GAP-025 17/17 after the test update — it was 16 passed / 1 failed
before the test update, failing only on the moved index assertion).

## CI run

- Run id: TBD (filled after merge — see merge commit)
- Head sha: TBD
- `ci`: TBD
- `deploy-production`: TBD
