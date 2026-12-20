# OA-BETA-VERIFY12 — one-agent beta verification (2026-12-20)

- **Task**: `fix/oa-beta-verify12-20261220` · marker `OA-BETA-VERIFY12-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify12-20261220` (report-only; target is remote `beta`, never `main`)
- **Isolated checkout**: `/work/oa-verify12-2233` (unique suffix; cloned via broker `insteadOf`)
- **Session tmp**: `/tmp/oa-verify12-2233/`
- **Host**: `2624993c68cf` (12-hex name is **not** used as sandbox proof; `/work` + broker remote verified directly)
- **Verified beta head**: `8379b126b567b0919a10c862a9cd917fd0698b3b` (`git ls-remote origin refs/heads/beta`; unchanged before/after)
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **Previous rounds**: verify10 settled (sessions/delete/undo, unconfigured composer, vault absence). verify11 is in flight (composer disabled placeholder + wave3 bundle rebuild) and was **not touched**; this round deliberately covers the advanced/debug panel and shell operations outside that scope.

> Migration note: the session was migrated mid-lane; the isolated checkout was rebuilt from the broker and the preserve bundle was empty (`dirty=false`, `diff_bytes=0`, no patch/untracked content), so no committed work was lost.

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/oa-verify12-2233` | PASS |
| Target repo | `/work/one-agent` is a git repo (`git rev-parse --show-toplevel`) | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` and `git@github.com:` → `code.stickland.top` broker (plus cnb rewrites) | PASS |
| Credentials | broker capability; no credential printed in logs or this report | PASS |
| Disk | `df -h /work`: overlay 108G, **106G available** (≥20G) | PASS |
| hostname | `2624993c68cf`; not treated as proof by itself | N/A |

No blocked gate; no zero-write stop needed.

## 1. Beta head change check

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
8379b126b567b0919a10c862a9cd917fd0698b3b	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- beta head is **unchanged since verify9/verify10** (`8379b126`); there is no new beta commit to re-audit.
- Re-checked after the smoke and before settlement: `8379b126b567b0919a10c862a9cd917fd0698b3b	refs/heads/beta` (same).

## 2. Real-browser smoke of previously unverified surfaces

**Module**: `one-agent` Wave3 web app + right-panel "高级 / 调试" surface, served by the real Worker (`wrangler dev --local`) from beta's committed `public/` assets. Browser: Playwright Chromium headless, viewport 1280×800.

Setup commands:

```console
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/oa-verify12-2233
$ cd /work/oa-verify12-2233
$ git checkout -b fix/oa-beta-verify12-20261220 origin/beta
$ npm ci --prefer-offline --no-audit --no-fund
(npm ci rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify12-2233/wrangler-state --file schema.sql
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8794 \
    --persist-to /tmp/oa-verify12-2233/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8794
```

Browser tooling (session tmp only): `npm install playwright`, then
`PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify12-2233/ms-playwright ./node_modules/.bin/playwright install chromium`.

Exact smoke command and rc:

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify12-2233/ms-playwright \
    node /tmp/oa-verify12-2233/browser-tools/smoke.mjs
(rc=0)
```

Result lines, verbatim (sanitized; no credentials involved):

```text
GET /: HTTP 200
theme before/after/back: {"themeBefore":{"attr":"light","cls":"","ls":null},"themeAfter":{"attr":"dark","cls":"","ls":"dark"},"themeBack":{"attr":"light","cls":"","ls":"light"}}
global search focused: global-search-input
global search count: 1 条
global search hits: ["未命名会话\n未命名会话"]
global search closed after Enter: true
global search no-match empty: "无匹配：“zzz-no-such-session-verify12”"
global search closed after Esc: true
dev mode: {"state":"已开启","advanced":true}
advanced panel open attr: 
approval: {"approvalBefore":"待批 0 · 通过 0 · 拒绝 0","approvalItem":"SHELL npm test 示例审批请求（不会执行命令） Approve Reject","approvalPending":"待批 1 · 通过 0 · 拒绝 0","approvalAfter":"待批 0 · 通过 1 · 拒绝 0","approvalEmpty":"没有待审批的请求。"}
budget before: {"toolCalls":"0/200","tokens":"0/2000000","testRuns":"0/20","wallClockMs":"6s/1800s"}
budget after: {"toolCalls":"1/200","tokens":"0/2000000","testRuns":"0/20","wallClockMs":"7s/1800s"}
gate counts: 门禁：待批 0 · 通过 1 · 拒绝 0
cron: {"cronHeaderAfterCreate":"1 个计划 · 仅本标签页","cronRow":"verify12-cron */5 * * * * (UTC) scheduled verify12 smoke task next run — only while this tab is open · 2026-12-20T15:05:00.000Z runsWhileClosed: false — page closed = no run Delete","deleteBtnCount":1,"cronRowsAfterDelete":0}
mcp: {"mcpCount":"0 tools","mcpEmpty":"暂无 MCP 工具。","mcpSearchEmpty":null,"mcpConfigEmpty":"尚未配置服务器。"}
terminal wait: exit-line
terminal tail: " \nWave 3 shell ready · MCP via Worker (Streamable HTTP) · sandbox = WebContainer/Pyodide/QuickJS (浏览器内)\n \n工作区 VFS 已接入 OPFS（文件工具 read/list/grep/find/write/edit 可用）\n$\n$ python -c \"print('verify12-terminal')\"\n \nroute → pyodide/python\n$\n$ print('verify12-terminal')\n \nbackend py-worker-1 首次执行，正在启动运行时…\n \nverify12-terminal\n \nexit 0 · 12ms"
model picker: {"modelSearchVisible":true,"modelMatches":["Auto\n→ DeepSeek V4.1 Flash 1017\n当前\n★","Auto\n→ DeepSeek V4.1 Flash 1017\n当前","DeepSeek V4 Flash\n+2\n★","DeepSeek V4 Flash\n+2","DeepSeek V4 Flash Vision Exp\n+1\n★"]}
console errors: []
```

### 2.1 Key operations

| Operation | Observed | Verdict |
|---|---|---|
| Theme round-trip | `data-theme` light→dark→light; `oa-theme` localStorage follows | PASS |
| Global search open | overlay opens, focus lands on `global-search-input` | PASS |
| Global search query | `未命名` → `1 条`, one real session hit | PASS |
| Global search Enter | overlay closes and selected session resolves | PASS |
| Global search no-match | explicit `无匹配：“…”` empty state (never fake rows) | PASS |
| Global search Esc | overlay closes | PASS |
| Developer mode | toggle → `已开启`; 高级/调试 details expands | PASS |
| Approval demo | pending 0→1 (`SHELL npm test`), approve → `通过 1`, empty state back | PASS |
| Budget demo | `toolCalls 0/200 → 1/200`; gate counts `通过 1` | PASS |
| Cron create | `verify12-cron` row: next run, honesty label `runsWhileClosed: false`; header `1 个计划 · 仅本标签页` | PASS |
| Cron delete | row removed, `0` rows remain | PASS |
| MCP tools empty state | `0 tools`, `暂无 MCP 工具。`, config `尚未配置服务器。` | PASS (empty-state only; no MCP server configured in this deployment) |
| Model picker | menu opens, `搜索模型` present, `deepseek` → grouped matches incl. current `Auto → DeepSeek V4.1 Flash 1017` | PASS |
| Terminal approval | command is gated: approval item appears before execution | PASS |
| Terminal execution | after approve: `route → pyodide/python`, `py-worker-1` boots, stdout `verify12-terminal`, `exit 0 · 12ms` | PASS |
| Console errors | `[]` | PASS |

## 3. Targeted regression tests

Compiled only the relevant test files with the repo's normal tsc flags, then ran them:

```console
$ mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
$ ./node_modules/.bin/tsc "${SRC[@]}" /tmp/oa-verify12-2233/jsdom-shim.d.ts \
    tests/approval.test.tsx tests/global_search.test.ts tests/terminal.test.tsx tests/mcp_ui.test.ts \
    tests/oa_wave2_p10_backtest.test.ts tests/oa_darkmode_20261205.test.tsx \
    tests/model_picker_grouping_20261214.test.ts tests/model_picker_fold_20261215.test.ts \
    tests/oa_panel_simplify_20261214.test.tsx tests/oa_wave3_app_backtest.test.tsx \
    --outDir /tmp/oa-verify12-2233/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/oa-verify12-2233/targeted-build node --test \
    /tmp/oa-verify12-2233/targeted-build/tests/approval.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/global_search.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/terminal.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/mcp_ui.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/oa_wave2_p10_backtest.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/oa_darkmode_20261205.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/model_picker_grouping_20261214.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/model_picker_fold_20261215.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/oa_panel_simplify_20261214.test.js \
    /tmp/oa-verify12-2233/targeted-build/tests/oa_wave3_app_backtest.test.js
(node --test rc=0)
```

Summary, verbatim:

```text
# tests 92
# pass 92
# fail 0
# skipped 0
# todo 0
# duration_ms 12458.812443
```

Harness notes (no repo change): `@types/jsdom` is not installed, so a one-line ambient shim was passed to tsc; the compiled panel-source test reads `../src/*.tsx` relative to the build dir, so the source tree was copied into the build dir after compilation.

## 4. New problems

**无.** No new product problem found in this round. No product code was changed (report-only).

## 5. Verdict

- **Beta head**: PASS (`8379b126b567b0919a10c862a9cd917fd0698b3b`, unchanged before/after, matches `ls-remote`).
- **Real-browser key operations**: PASS (theme, global search, dev-mode panel, approval, budget, cron create/delete, MCP empty states, model picker, terminal approval + real Pyodide execution `exit 0`, no console errors).
- **Targeted tests**: PASS (92/92).
- **Product code changes**: none.
- **Merge**: N/A in this lane; the report branch is settled pending merge. Merge is what completes the task.

OA-BETA-VERIFY12-DONE
