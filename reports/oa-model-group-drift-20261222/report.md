# OA-MODEL-GROUP-DRIFT2 settlement

- Lane: `fix/oa-model-group-drift-20261222` (continued from the 7839 checkpoint)
- Marker: `OA-MODEL-GROUP-DRIFT2-DONE`
- Repo: `/work/one-agent`
- Baseline: `origin/beta` at branch point `66bb65b` (beta has since moved to `ba457dc`; not merged here by instruction)
- Head at settlement start: `4887eb9` (checkpoint pushed)
- Scope: single-mechanism minimal fix for model-picker provider group count drift

## Root cause

The model picker's provider section headers were counted from the transient row
list after shortcut filtering: `section.groups.length` on
`withoutShortcutGroups(withoutPinnedVariants(...))`. Selecting a model updates
`最近使用`, which removes whole canonical groups from provider sections, so one
group moving into recents moved one count from one provider to another
(`OPENAI 19/OPENROUTER 208 <-> 20/207`, total unchanged).

## Fix

- `src/providers/modelPicker.ts`: add pure `providerGroupCounts(groups)` as the
  single count source.
- `src/app/wave3-app.tsx`: compute header counts from the canonical grouping
  before shortcut/current-model filtering; row dedup and rendering unchanged.

## Evidence (exact commands, raw rc)

Gate0: hostname `16cd0cfef580` != control plane `hcss-ecs-47d5`; `/work` exists;
target is a git repo; `insteadOf` maps `https://github.com/` to the
`code.stickland.top` broker; 106G free on `/work`. PASS.

### 1. Failing fixture first (isolated worktree, only the UI fix reverted)

At checkpoint `077002e` (`HEAD~3` == `66bb65b` there):

```
git worktree add --detach /tmp/oa-drift-repro HEAD
git checkout HEAD~3 -- src/app/wave3-app.tsx
ln -s /work/one-agent/node_modules node_modules
bash tests/run_oa_model_group_drift_20261222.sh
```

Raw:

```
# MODEL_GROUP_COUNTS_BEFORE {"deepseek":3,"openai":16,"anthropic":11,"google":19,"openrouter":216} total 265
# MODEL_GROUP_COUNTS_AFTER_OPENAI {"deepseek":3,"openai":15,"anthropic":11,"google":19,"openrouter":217} total 265
not ok 1 - provider section counts stay stable when the current model changes
# pass 1
# fail 1
rc=1
```

The worktree was removed with `git worktree remove --force /tmp/oa-drift-repro`.

### 2. Focused regression green

`bash tests/run_oa_model_group_drift_20261222.sh` -> rc=0

```
# MODEL_GROUP_COUNTS_BEFORE {"deepseek":3,"openai":16,"anthropic":11,"google":19,"openrouter":222} total 271
# MODEL_GROUP_COUNTS_AFTER_OPENAI {"deepseek":3,"openai":16,"anthropic":11,"google":19,"openrouter":222} total 271
ok 1 - provider section counts stay stable when the current model changes
ok 2 - providerGroupCounts is the canonical count source, independent of shortcuts
# pass 2
# fail 0
```

Observation: jsdom prints a teardown `ReferenceError: window is not defined`
after the tests (timer from the DOM harness); the test process still exits rc=0.

### 3. Whole-tree typecheck

`npm run typecheck:app` -> rc=0 (no diagnostics).

### 4. Whole-tree suite

`bash tests/run_oa_wave3_full_suite.sh` -> rc=0

```
# tests 700
# pass 699
# fail 0
# skipped 1
```

### 5. Committed bundle freshness

At checkpoint `077002e`, `npm run check:bundle-fresh` -> rc=1:

```
STALE committed bundle: public/index.html -> /assets/wave3-app-D5n1JqOd.js
  source build entry: /assets/wave3-app-2ljxZZGE.js
```

`bash scripts/build-wave3-release.sh` -> rc=0, committed as `4887eb9`.
Re-run `npm run check:bundle-fresh` -> rc=0:

```
wave3 bundle fresh: /assets/wave3-app-2ljxZZGE.js
wave3 bundle sha256: 53b6dc22a103f84f3434b176e871c5c05408f29719f2ac5361028c31caf7742b
```

### 6. Wrangler real HTTP smoke

`./node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 8791` (wrangler 4.162.0)

```
curl -sS -o /tmp/oa-smoke-index.html -w 'http=%{http_code} size=%{size_download}\n' http://127.0.0.1:8791/
http=200 size=3249
curl_rc=0

curl -sS -o /tmp/oa-smoke-entry.js -w 'http=%{http_code} size=%{size_download}\n' http://127.0.0.1:8791/assets/wave3-app-2ljxZZGE.js
http=200 size=6729963
curl_rc=0
```

Observation: the local worker logs `D1_ERROR: no such table: logs` for the log
binding; the asset/HTTP responses are still 200 and this is unrelated to the
picker change.

### 7. Real Chromium browser smoke (wrangler-served bundle)

Ad-hoc browser (not a repo dependency): `npm exec --package=playwright@1.49.1
playwright install chromium` -> rc=0 (Chromium headless shell 131). Script is
committed as `reports/oa-model-group-drift-20261222/browser-smoke.mjs`.

`node smoke.mjs` -> rc=0

```
SEEDED_RECENTS ["openrouter/deepseek/deepseek-v4.1-flash-1214","openrouter/aion-labs/aion-3.5","openrouter/aion-labs/aion-3.5-mini","openrouter/aion-labs/aion-2.0","openrouter/aion-labs/aion-3.0","openrouter/aion-labs/aion-3.0-mini"]
BROWSER_COUNTS_BEFORE {"deepseek":3,"openai":16,"anthropic":11,"google":19,"openrouter":222} total 271
BROWSER_COUNTS_AFTER_OPENAI {"deepseek":3,"openai":16,"anthropic":11,"google":19,"openrouter":222} total 271
PAGE_ERRORS []
BROWSER_SMOKE_PASS
```

This is the real key path: boot the served bundle, open the picker, seed a full
OpenRouter recent list, select an OpenAI model, and re-read the header counts.

## Registration surfaces

- registry: none. No provider registry/catalog entry changed; only a pure helper
  in the existing `src/providers/modelPicker.ts`.
- env: none. No env var added, read, or written.
- schema: none. No SQL/D1/localStorage schema or storage-key change; existing
  `oa.modelPicker.recent.v1`, favorites and settings keys are untouched.
- dual-write: none. No persistence write path changed or duplicated.
- shadow: none. No shadow/dual path is introduced; `providerGroupCounts` is the
  single source, and `?? section.groups.length` is only a render fallback for a
  provider absent from the canonical map.
- conflict surface:
  - `7824` (interpreted as local `fix/oa-verify42-session-refresh-20261222` at
    `55bc5a1`): merge-base `66bb65b`; changed files are
    `reports/oa-verify42-session-refresh-20261222/PLAN.md`,
    `src/app/session-history-wiring.ts`, and two verify42 test files.
    Intersection with this branch = empty.
  - `7864`: no local/remote ref or report with that id exists after fetching ->
    UNKNOWN (not PASS). Beta was not merged, so its newer head (`ba457dc`) is
    also outside this branch's gates.

## Process / resources

- Touched: `/work/one-agent` working tree and branch
  `fix/oa-model-group-drift-20261222`; `reports/oa-model-group-drift-20261222/`;
  `public/index.html` and `public/assets/wave3-app-2ljxZZGE.js`; `/tmp/oa-*`
  build/log dirs; untracked `node_modules`; ad-hoc Playwright cache under
  `~/.cache/ms-playwright`.
- Missing resource handling:
  - `node_modules` absent -> `npm ci` rc=0 (271 packages).
  - Chromium absent -> ad-hoc Playwright install rc=0; no repo dependency added.
  - broker push returned HTTP 400 -> retried with
    `git -c http.postBuffer=104857600 push` rc=0; credentials stayed in the
    broker and were never logged or copied.
  - local D1 `logs` table absent -> not needed for HTTP/browser smoke; no deploy.
  - `7864` ref absent -> conflict check recorded UNKNOWN, not PASS.
- Debts recorded in `PLAN.md`: merge to beta/main, deploy and canary remain out
  of scope (UNKNOWN); re-check `7864` when a ref exists.

## New issues

None blocking. Observations: jsdom teardown `ReferenceError` after the focused
test (rc=0); local wrangler D1 log table missing (HTTP still 200); broker push
needed a larger `http.postBuffer`. None are caused by this change.

## Self-check

`git ls-remote --heads origin fix/oa-model-group-drift-20261222` after the final
push must show a head different from baseline `66bb65b` with unique commits > 0.
