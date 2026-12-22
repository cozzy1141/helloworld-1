# OA-MODEL-GROUP-DRIFT3 settlement

- Lane: `fix/oa-model-group-drift3-20261222`
- Marker: `OA-MODEL-GROUP-DRIFT3-DONE`
- Repo: `one-agent`, isolated clone `/work/oa-drift3-ac12762b`
- Base: `origin/beta` `3c1436c5e189d1bdcf146f67b58243bba9c4096e` (`origin/main`
  `0fda30a1cb7b9006dc293ed9d6f2a6477e92c9b7` contains the same DRIFT2 fix)
- Scope: residual current-model drift in model-picker provider section counts

## Root cause

DRIFT2 fixed count drift caused by recent/shortcut rows, but `sectionCounts` was
still derived from `chatOptions`, which injects the current `settings.provider/
modelId` as a synthetic `自定义` option when that key is not in the catalog. A
persisted unknown/removed model therefore added one group to its provider's
count; selecting a catalog model removed the injection and dropped the count
(`openai 17 -> 16`, total `280 -> 279`). This is current-model-dependent drift.

## Fix

- `src/app/wave3-app.tsx`: split `catalogChatOptions = chatModelOptions(catalog)`
  from the injected `chatOptions` used for rendering rows, add catalog-only
  `catalogModelGroups`, and compute `sectionCounts` from the catalog-only
  visible groups (still after search filter + pinned variants removal).
- The injected current model remains visible/reachable in the picker; only the
  header count source is now independent of the current model.
- Rebuilt committed Wave3 bundle: entry `public/index.html -> /assets/wave3-app-D_76a1mx.js`
  (sha256 `a53921bf7175871ffbb7539f37c7aaf7f1b3c033f1b28bbf14b3eafc08e6a5ea`).

## Evidence (exact commands, raw result, rc)

Gate0: host `9b4f509a14ff`; `/work/one-agent` is a git work tree; remote origin
is the broker URL and `git config --get-regexp insteadOf` rewrites
`https://github.com/` + `git@github.com:` to the `code.stickland.top` broker;
`/work` 108G with 106G available. Isolated clone created with unique suffix
`oa-drift3-ac12762b`; session TMPDIR `/tmp/oa-drift3-ac12762b`.

### 1. Failing fixture first (current baseline, before fix)

`OUT=/tmp/oa-drift3-ac12762b/drift3-fail-build bash tests/run_oa_model_group_drift3_20261222.sh`
-> **rc=1**

```
# MODEL_GROUP_DRIFT3_BEFORE {"deepseek":3,"openai":17,"anthropic":13,"google":19,"openrouter":228} total 280
# MODEL_GROUP_DRIFT3_AFTER_CATALOG {"deepseek":3,"openai":16,"anthropic":13,"google":19,"openrouter":228} total 279
not ok 1 - unknown persisted current model does not inflate section counts before a switch
  error: total provider count must not depend on the current model
  279 !== 280
# tests 1
# pass 0
# fail 1
```

The fixture seeds `oa-wave3-settings-v1` with
`openai/legacy-custom-model-removed-2020` (absent from catalog), verifies that
row is rendered, then selects a catalog OpenAI row.

### 2. Focused smoke after minimal fix

`OUT=/tmp/oa-drift3-ac12762b/drift3-fix-build bash tests/run_oa_model_group_drift3_20261222.sh`
-> **rc=0**

```
# MODEL_GROUP_DRIFT3_BEFORE {"deepseek":3,"openai":16,"anthropic":13,"google":19,"openrouter":228} total 279
# MODEL_GROUP_DRIFT3_AFTER_CATALOG {"deepseek":3,"openai":16,"anthropic":13,"google":19,"openrouter":228} total 279
ok 1 - unknown persisted current model does not inflate section counts before a switch
# tests 1
# pass 1
# fail 0
```

Existing DRIFT2 regression:
`OUT=/tmp/oa-drift3-ac12762b/groupdrift-build bash tests/run_oa_model_group_drift_20261222.sh`
-> **rc=0** (`# tests 2`, `# pass 2`, `# fail 0`).

`npm run typecheck:app` -> **rc=0** (no diagnostics).

Whole-tree suite `OUT=/tmp/oa-drift3-ac12762b/full-suite-build bash tests/run_oa_wave3_full_suite.sh`
-> **rc=0**

```
# tests 710
# pass 709
# fail 0
# cancelled 0
# skipped 1
```

### 3. Bundle freshness

Before rebuild `npm run check:bundle-fresh` -> **rc=1**:

```
STALE committed bundle: public/index.html -> /assets/wave3-app-CBpeJUXu.js
  source build entry: /assets/wave3-app-D_76a1mx.js
```

`bash scripts/build-wave3-release.sh` -> **rc=0**:

```
wave3 release entry: /assets/wave3-app-D_76a1mx.js
wave3 release sha256: a53921bf7175871ffbb7539f37c7aaf7f1b3c033f1b28bbf14b3eafc08e6a5ea
```

After rebuild `npm run check:bundle-fresh` -> **rc=0**:

```
wave3 bundle fresh: /assets/wave3-app-D_76a1mx.js
wave3 bundle sha256: a53921bf7175871ffbb7539f37c7aaf7f1b3c033f1b28bbf14b3eafc08e6a5ea
```

### 4. Smoke section (real wrangler + Chromium, key path)

- Module: Wave3 model picker / served bundle (`public/index.html` +
  `/assets/wave3-app-D_76a1mx.js`), real browser settings -> picker interaction.
- Server: `./node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 8791`
  (wrangler 4.162.0), READY, index/entry HTTP raw rc:
  - `curl -sS -o /tmp/oa-drift3-ac12762b/smoke-index.html -w 'http=%{http_code} size=%{size_download}\n' http://127.0.0.1:8791/` -> `http=200 size=3249`, **rc=0**
  - `curl -sS -o /tmp/oa-drift3-ac12762b/smoke-entry.js -w 'http=%{http_code} size=%{size_download}\n' http://127.0.0.1:8791/assets/wave3-app-D_76a1mx.js` -> `http=200 size=6733607`, **rc=0**
- Browser: ad-hoc `npm install --prefix /tmp/oa-drift3-ac12762b/pw playwright@1.49.1`
  -> rc=0, `playwright install chromium` -> rc=0 (Headless Chromium 131).
- Smoke script: `reports/oa-model-group-drift3-20261222/browser-smoke.mjs`
  (seeds unknown persisted settings before load, opens picker, confirms injected
  row reachable, switches to catalog OpenAI model).
- Command: `node reports/oa-model-group-drift3-20261222/browser-smoke.mjs`
  (with temp `node_modules` link to ad-hoc Playwright) -> **rc=0**

```
BROWSER_COUNTS_BEFORE {"deepseek":3,"openai":16,"anthropic":13,"google":19,"openrouter":228} total 279
BROWSER_COUNTS_AFTER_CATALOG {"deepseek":3,"openai":16,"anthropic":13,"google":19,"openrouter":228} total 279
PAGE_ERRORS []
BROWSER_SMOKE_PASS
```

## 登记面清单 (Registration surfaces)

- [x] registry: 无 — 未改 provider registry / catalog 条目或注册逻辑。
- [x] env: 无 — 未新增/读取/写入环境变量。
- [x] schema: 无 — 未改 SQL/D1/localStorage schema、key 或数据格式。
- [x] dual-write: 无 — 未改持久化写路径或双写。
- [x] shadow: 无 — 仅保留单一 header count 来源（catalog-only canonical groups），
  `providerGroupCounts` 纯函数与渲染 fallback 未分叉。
- [x] conflict surface: 已按 `在飞避其面` 核对且不合并：
  - `7930` / `origin/fix/oa-verify48-20261222` (merge-base `630ccd9`):
    `src/app/globalSearch.ts` + 自身测试/report；源码/测试交集空。
  - `7948` / `origin/fix/oa-verify51-20261222` (merge-base `630ccd9`):
    `src/ui/DiffPreview.tsx` + 自身测试 + 生成的 `public/index.html`/assets；
    源码/测试交集空，仅生成产物 `public/index.html` 与 `public/assets/` 目录重叠。
  - `7958` / `origin/fix/oa-verify52-20261222` (merge-base `3c1436c`):
    仅自身测试文件；交集空。

## New issues (新问题节)

无。

Non-blocking observations (same pre-existing harness/runtime noise, not caused
by this change): jsdom prints a teardown `ReferenceError: window is not defined`
after focused tests (tests still exit rc=0); local wrangler logs
`D1_ERROR: no such table: logs` while HTTP/assets still return 200; initial
broker push of the rebuilt bundle returned HTTP 400 and succeeded on retry with
`git -c http.postBuffer=104857600 push`.

## Self-check

- Branch pushed: `fix/oa-model-group-drift3-20261222` (only this branch; no
  main/beta push, no branch deletion).
- Head after final push verified with
  `git ls-remote --heads origin fix/oa-model-group-drift3-20261222`; marker
  `OA-MODEL-GROUP-DRIFT3-DONE` present in this settlement commit.
- Merge/deploy/canary remain out of scope (UNKNOWN).
