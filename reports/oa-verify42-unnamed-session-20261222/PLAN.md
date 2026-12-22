# OA-VERIFY42-UNNAMED-SESSION PLAN

- Lane: `fix/oa-verify42-unnamed-session-20261222`
- Marker: `OA-VERIFY42-UNNAMED-DONE`
- Repo: one-agent (`/work/one-agent`, isolated worktree `/tmp/oa-verify42-unnamed-session-20261222/worktree`)
- Baseline: `main` = `23ff809384ffc82627dfff762010bbb14c7f2ed3` (same tree as `origin/beta` = `66bb65b`; do not merge/write beta or main)
- Task: VERIFY42 未命名会话刷新重复（PLAN §7，勿与 7815 VERIFY46 stale entry 重复）：先红复现、单真相源去重、整树门、真浏览器关键页刷新冒烟，只推本支。
- Scope: one-agent only; no deploy, no merge into main/beta.

## Baseline finding

Current baseline already contains the VERIFY42-NEW-01 fix merged via
`66bb65b Merge fix/oa-verify42-unnamed-dup-20261222 (832e8e2) into beta`:
`src/app/wave3-app.tsx` boot-register block persists
`sessionStore.writeActiveId(activeSessionId)` after saving the unnamed boot
record. That active id is the single source of truth for reopening the same row
on reload (id-based dedup/restore; deliberately not title-based dedup).

This lane independently proves the fixture is red on a pre-fix fixture (isolated
`/tmp/.../prefix` worktree at `main` 23ff809 with only the merged boot
`writeActiveId(activeSessionId)` line removed; the historical `b8a5bda` object
was observed red before the gateway session migration, and the committed repro
log is this reproducible reverse-patch fixture) and green on this branch, adds
an independent real-DOM guard, runs repo-equivalent gates, and performs a real
Worker + Chromium key-page refresh smoke.

Residual found and fixed in this branch: the merged active-id fix persists the
id, but an untouched unnamed boot record is header-only (0 entries), so
`gateway.restore(lastId)` returns `PARSE_FAILED / NO_ENTRIES` and the refresh
left the sidebar row inactive while boot minted a fresh ghost id. The boot
restore branch now reopens the exact mirrored unnamed row for that empty-record
case (`openSessionRecord(mirroredBoot)`), making id-based single-source-of-truth
restoration actually active. Covered by the guard's `active === true` check.

## Surfaces checked (registration / conflict / dual-write)

- registry/env: no package registry entry or runtime env var added; `package.json`
  / `package-lock.json` unchanged except local node_modules install.
- schema: `schema.sql` is D1 logs only; session history remains client-local,
  no server schema/migration.
- dual-write: unnamed boot session stays localStorage-mirror-only
  (`SessionStore.save` + `ACTIVE_SESSION_KEY`) by contract; real turns/new task
  may also write durable history. No new dual-write path introduced.
- conflict surface: checked 7815 `fix/oa-verify46-stale-entry-20261222` (report
  only under `reports/oa-verify46-stale-entry-20261222/`, no src/test overlap)
  and pre-existing merged `reports/oa-verify42-unnamed-dup-20261222/` (not
  edited). New files use this lane's distinct directory/names.

## Acceptance

- Fixture first red on pre-fix fixture (unnamed refresh produces
  `before=1 after=2`), green on this branch.
- Independent real-DOM guard
  `tests/oa_verify42_unnamed_session_20261222.test.tsx` +
  `tests/run_oa_verify42_unnamed_session_20261222.sh` -> rc=0, including 3
  reloads keep one unnamed row and new-task path still keeps two legitimate rows.
- `npm run typecheck:app` -> rc=0.
- `bash scripts/build-wave3-release.sh --check` -> rc=0.
- `bash tests/run_oa_wave3_full_suite.sh` -> rc=0.
- Real Worker + Chromium smoke opens key page and refreshes; exact commands,
  raw results/rc in REPORT.
- Only this branch pushed; `ls-remote` head differs from baseline with unique commits.

## Process / resources / debts

- Resources touched: git worktree + branch, `node_modules` (npm ci), `/tmp`
  wrangler state, `/tmp` browser install/evidence, this report directory.
- Missing resource handling: checkout missing -> verify insteadOf/isolated clone;
  still unreachable -> blocked zero write. npm/Chromium unavailable -> record
  UNKNOWN/blocked, never fake PASS. Broker credentials never read/echoed.
- Debts (into PLAN): merge/deploy/canary out of scope (UNKNOWN); historical
  unnamed duplicate rows created before fix are not auto-cleaned (separate
  evaluation); pre-existing `reports/oa-verify42-unnamed-dup-20261222/` remains
  immutable history and is not rewritten; pre-existing whole-tree script tsc
  warnings remain (overall script rc=0, `typecheck:app` rc=0); historical
  unnamed duplicate rows are not auto-cleaned; merge/deploy remains out of scope.
