# OA-VERIFY42-UNNAMED-DUP PLAN

- Lane: `fix/oa-verify42-unnamed-dup-20261222`
- Marker: `OA-VERIFY42-UNNAMED-DUP-DONE`
- Repo: one-agent (`/work/one-agent`)
- Baseline: `origin/beta` = `b8a5bda` (do not merge into beta/main; push this branch only)

## Defect

VERIFY42-NEW-01 (from OA-VERIFY-NEXT real-browser verification at
`fix/oa-verify-next-20261222` @ `8f6998d`): an untouched unnamed session is
listed once on first load and then **1 -> 2 after a refresh**, growing by one
row per reload.

## Root cause (persistence / restore / id generation)

`Wave3App` boots with a fresh random session id per page load
(`createWave3Services` -> `crypto.randomUUID()`). The mount effect registers
that boot session in the localStorage mirror, but it only called
`sessionStore.save(record)` — never `sessionStore.writeActiveId(...)`.
Therefore on the next load:

1. `readActiveId()` is empty, so the boot-register block runs again and saves a
   **second** unnamed record under the new random id;
2. the restore branch is skipped (`lastId` empty), so the previous boot row is
   never reopened.

The result is one dead unnamed mirror row per refresh. No de-duplication by
title is correct here (multiple unnamed sessions are legitimate), so the fix is
to persist the boot session's active id: the next boot then reopens the same
row instead of minting a new one.

## Fix

One line in the boot-register block of `src/app/wave3-app.tsx`:
`sessionStore.writeActiveId(activeSessionId)` after the mirror save.

## Acceptance

- New real-DOM regression test `tests/oa_verify42_unnamed_dup_20261222.test.tsx`
  (real `Wave3App` + jsdom localStorage + unmount/remount with fresh services =
  browser-refresh semantics): fails before the fix with `before=1 after=2`,
  passes after with one row and the same restored id.
- `bash tests/run_oa_verify42_unnamed_dup_20261222.sh` -> rc=0.
- `npm run typecheck:app` -> rc=0.
- `bash scripts/build-wave3-release.sh --check` -> rc=0 (rebuilt committed
  bundle if source changed it).
- Full-tree suite `bash tests/run_oa_wave3_full_suite.sh` -> rc=0.
- Real browser smoke (wrangler dev + Chromium): key page boots, D1 scenario is
  PASS, narrow viewports have no horizontal overflow; raw rc in the settlement.
- Branch pushed with marker; `ls-remote` head differs from baseline and has
  unique commits.

## Process / resources

- Touched: `src/app/wave3-app.tsx`, new regression test + run script,
  rebuilt `public/assets/wave3-app-*` + `public/index.html` (only if the build
  gate requires it), this report dir.
- Gate0: hostname is not the control plane `hcss-ecs-47d5`; `/work` exists;
  target is a git repo; `insteadOf` maps GitHub to the `code.stickland.top`
  broker; disk has >100G free.
- Missing resource policy: no npm registry -> blocked, never fake a PASS;
  Chromium/CDN missing -> UNKNOWN, not PASS; broker unreachable -> blocked with
  zero writes.
- Credentials go through the capability broker only; never read/copy/echo.
- Debts: merge into beta/main, deploy, canary are out of scope (UNKNOWN).
