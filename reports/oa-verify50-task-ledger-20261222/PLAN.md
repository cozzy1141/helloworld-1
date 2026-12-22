# OA-VERIFY50-TASK-LEDGER PLAN

- Lane: `fix/oa-verify50-20261222`
- Marker: `OA-VERIFY50-DONE`
- Repo: `one-agent` (isolated clone `/work/oa-v50-1797939562-26842`)
- Baseline: `beta` @ `630ccd9eb622422662e787e0daf3276356fec54c`
- Task: pick the next uncovered verification surface in the verify series, write a
  failing fixture first, fix the real defect, then run typecheck + tests + a real
  wrangler/Chromium smoke with raw rc output.

## Gate0 preconditions

- Hostname `fc7f381feb06` (12-hex alone is not proof; isolated clone with unique suffix).
- `/work/one-agent` is a git repo; broker `insteadOf` rules present in repo and global
  config (`github.com`, `git@github.com`, `cnb.cool` rewrite to
  `https://code.stickland.top/v1/cred/v1/git/git/github/`).
- `df -h /work` >= 20G (observed ~104G available).
- Isolated clone `/work/oa-v50-1797939562-26842`; session-private tmp
  `/tmp/oa-v50-1797939562-26842`.

## Surface registration / conflict check

Checked current in-flight verification branches via `ls-remote` and file lists:

- `fix/oa-verify47-20261222` (`2fbebd8`): clipboard feedback in
  `src/app/clipboard.ts`, `src/app/wave3-app.tsx`, clipboard test/runner + report.
- `fix/oa-verify48-20261222` (`15d84cd`): global-search snippet in
  `src/app/globalSearch.ts`, search test/runner.
- Earlier reports (verify4..42) cover session refresh/unnamed session, thinking
  level chain, missing-key hint, model catalog source labels, narrow viewport, etc.
- Task ledger / `TaskPanel` composition surface has no existing verify report
  coverage. Chosen as VERIFY50 surface.
- Overlap: `src/app/wave3-app.tsx` is also touched by verify47, but on the
  clipboard/CodeCard path; this lane touches `createWave3Services` store wiring
  and the advanced-panel `TaskPanel` mount. No report/test overlap.

## Failing fixtures (red first)

Added `tests/oa_verify50_task_ledger_20261222.test.tsx` and runner
`tests/run_oa_verify50_task_ledger_20261222.sh`:

1. real `Wave3App` + jsdom localStorage: seed `oa.tasks.v1`, mount, assert task
   renders; create another task, unmount with fresh services, assert both survive
   reload and write-through reaches localStorage.
2. real `Wave3App` with a compaction entry on the active branch: assert
   `TaskPanel` surfaces Progress/store drift.

Red state:
- shell used `createMemoryTaskPersistence()`, so seeded tasks were dropped on boot;
- `<TaskPanel store={taskStore} />` passed neither `summary` nor `readOnly`, so
  compaction drift and lease status were invisible.

## Fix

`src/app/wave3-app.tsx`:

- `TaskStore.open` uses `createLocalStorageTaskPersistence()` (documented shim,
  memory fallback when storage unavailable) and shares the workspace `vfsLease`
  so a second tab becomes read-only.
- Move task/cron/ticker creation after VFS lease acquisition.
- Derive the latest active-branch compaction summary and pass
  `readOnly={taskStore.isReadOnly}` + `summary={compactionSummary}` to `TaskPanel`.

Rebuild committed wave3 bundle so `wrangler dev` serves the fixed source.

## Gates

- `bash tests/run_oa_verify50_task_ledger_20261222.sh` -> red before, green after.
- `npm run typecheck:app` -> rc=0.
- `bash scripts/build-wave3-release.sh` + `--check` -> rc=0.
- `bash tests/run_oa_wave3_full_suite.sh` -> full-tree result recorded in report.
- Real `wrangler dev --local --port 18850` + D1 schema + Playwright Chromium
  smoke: task render/reload/status update + second-tab read-only banner.

## Resource / fallback plan

- Broker fetch 502 during earlier inventory: retried; later fetch succeeded.
- npm registry available in isolated clone; Playwright/Chromium installed only
  under session-private `/tmp`.
- No credentials read/echoed; only capability broker. Push only
  `fix/oa-verify50-20261222`, never `main`/`beta`; no branch deletion.
