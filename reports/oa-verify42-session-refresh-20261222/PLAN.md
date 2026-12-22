# OA-VERIFY42-SESSION-REFRESH PLAN

- Lane: `fix/oa-verify42-session-refresh-20261222`
- Marker: `OA-VERIFY42-SESSION-REFRESH-DONE`
- Repo: one-agent (`/work/one-agent`)
- Worktree: `/work/one-agent/.worktrees/fix-oa-verify42-session-refresh-20261222`
- Baseline: `origin/beta` = `66bb65b` (same tree as `origin/main` = `23ff809`; do not merge into beta/main)
- Task: VERIFY42 未命名会话刷新重复: 定位根因修复, 真浏览器冒烟关键页

## Baseline finding (PLAN line 25 root cause)

The baseline tree already contains the VERIFY42-NEW-01 fix merged via
`66bb65b Merge fix/oa-verify42-unnamed-dup-20261222 (832e8e2) into beta`:
`src/app/wave3-app.tsx` boot-register block calls
`sessionStore.writeActiveId(activeSessionId)` after `sessionStore.save(record)`
(line ~910), so the next load restores the same row instead of minting a new
random boot id and adding one unnamed row per refresh.

This lane re-verifies the root cause and adds an independent regression guard
plus real-browser smoke on the current baseline. If the guard fails on a
baseline without the active-id write, that confirms the root cause; no
redundant source rewrite is made when the baseline is already fixed.

## Surfaces checked (registry / env / dual-write / schema / conflict)

- registry: `package.json` + `package-lock.json` only; no custom package
  registry entry / service registry file; npm ci uses default registry.
- env: no `.env` / `.dev.vars` committed; runtime config in `wrangler.toml`
  `[vars]`; secrets stay broker-injected, never read/echoed.
- dual-write: browser session persistence writes localStorage mirror
  (`SessionStore.save`) + active id (`ACTIVE_SESSION_KEY`), and durable
  history (`history.save`, IndexedDB/localStorage fallback) on real turns/new
  task; unnamed boot session stays mirror-only by contract.
- schema: `schema.sql` only defines D1 `logs` table/indexes; session history
  has no server/D1 schema (client-local only), so no migration.
- conflict surface: `src/app/wave3-app.tsx` boot restore effect and
  `src/app/sessionStore.ts` active-id key; prior fix already merged into beta,
  no concurrent edits in this lane.

## Acceptance

- New real-DOM guard `tests/oa_verify42_session_refresh_20261222.test.tsx`
  (real Wave3App + jsdom localStorage, 3 reloads, mirror record count stays 1,
  same active id, new-task still restores) + runner -> rc=0, and fails when the
  boot `writeActiveId` line is temporarily removed (root-cause sensitivity).
- `bash tests/run_oa_verify42_unnamed_dup_20261222.sh` -> rc=0.
- `npm run typecheck:app` -> rc=0.
- `bash scripts/build-wave3-release.sh --check` -> rc=0.
- Full suite `bash tests/run_oa_wave3_full_suite.sh` -> rc=0.
- Real browser smoke (wrangler dev + Chromium): main page, VERIFY42 reload,
  new-task path, narrow viewports, logs page; raw rc in report.
- Push only this branch; verify `ls-remote` head == local HEAD.
