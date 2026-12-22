# OA-VERIFY52-R2 结算报告（续跑 7958）

- 分支：`fix/oa-verify52-r2-20261222`
- 起点：`fix/oa-verify52-20261222` tip `c47b280`（失败夹具已落，未修；7958 中断点）
- 结算 HEAD：本报告提交（修复提交 `bb57d06`）
- Marker：`OA-VERIFY52-R2-DONE`
- 状态：**已结算待合**（只推 fix 支，未合并；合并后才算完成）

## 1. 缺陷面与最小修

缺陷：`DiffPreview` 的 accept/reject 决策在宿主 `onApply` 结算时，只从
`services.proposedChanges` 移除 accepted，rejected 提案永久残留；且不能误删
apply 在途期间新 push 的提案。

最小修（仅 `src/app/wave3-app.tsx`，+5/−2）：进入 `onApply` 时快照
`const decided = services.proposedChanges.slice()`；写盘成功后按对象身份只
splice 快照内条目。accepted 与 rejected 一起结算，in-flight 新提案保留。

## 2. 登记面清单

| 面 | 路径 | 处理 |
| --- | --- | --- |
| 代码 | `src/app/wave3-app.tsx` | 修改（唯一代码变更） |
| 测试夹具 | `tests/oa_verify52_diff_preview_20261222.test.tsx` | 继承自 `c47b280`，未改 |
| 测试运行器 | `tests/run_oa_verify52_diff_preview_20261222.sh` | 继承，未改 |
| 整树入口 | `tests/run_oa_wave3_full_suite.sh` | 仅运行，未改 |
| 报告 | `reports/oa-verify52-r2-20261222/REPORT.md` | 本文件 |
| 未触碰 | `public/` bundle、`worker/`、依赖锁、wrangler 配置 | 冒烟临时重建后已还原 |

同批 `verify54-r2`（7978）的面未触碰；本刀只落在 verify52 的 DiffPreview 接线。

## 3. 红→绿（focused，rc 原文）

```console
$ OUT=/tmp/oa-verify52r2-d3f5634e/build/focused bash tests/run_oa_verify52_diff_preview_20261222.sh
RC=1
# tests 2
# pass 1
# fail 1
AssertionError: both accepted and rejected decisions must leave the pending list
  + [ { newText: 'should not land\n', oldText: 'old reject\n', path: 'reject.md' } ]
  - []
```

```console
$ OUT=/tmp/oa-verify52r2-d3f5634e/build/focused-green bash tests/run_oa_verify52_diff_preview_20261222.sh
RC=0
ok 1 - VERIFY52 rejected proposal is cleared with the accepted apply, never landed
ok 2 - VERIFY52 proposal added while apply is in flight stays pending
# tests 2
# pass 2
# fail 0
```

## 4. 类型门（rc 原文）

```console
$ npm run typecheck:app
RC=0
$ npx tsc -p tsconfig.json
project-tsc-rc=0
$ npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext \
    --moduleResolution Bundler --skipLibCheck --allowImportingTsExtensions \
    --types node --lib ES2022,DOM
worker-tsc-rc=0
```

## 5. 整树测试（rc 原文）

```console
$ OUT=/tmp/oa-verify52r2-d3f5634e/full-suite bash tests/run_oa_wave3_full_suite.sh
FULL_SUITE_RC=0
# tests 711
# pass 710
# fail 0
# cancelled 0
# skipped 1
# todo 0
```

## 6. 冒烟节（修改模块，真启动/真调用）

模块：Wave 3 app shell 的 `DiffPreview` accept/reject → 宿主 apply 接线。
浏览器：Playwright Chromium Headless Shell 143.0.7499.4（会话专属 `/tmp` 安装）。
真 Worker：`wrangler dev --local` 服务本地重建的 `public/` bundle + 本地 D1。

```console
$ bash scripts/build-wave3-release.sh
BUILD_RELEASE_RC=0
wave3 release entry: /assets/wave3-app-ClyYfN1U.js
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify52r2-d3f5634e/wrangler --file schema.sql -y
D1_RC=0
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18852 \
    --persist-to /tmp/oa-verify52r2-d3f5634e/wrangler
Ready on http://127.0.0.1:18852
GET / -> 200
GET /logs.html -> 200
GET /api/logs/health -> 200
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify52r2-d3f5634e/browser/browsers \
    BASE=http://127.0.0.1:18852 node boot-smoke.mjs
BOOT status=200 devMode=true diffPreview=1 terminal=1 errors=0
BOOT_SMOKE_RC=0
```

关键路径（真 Chromium 加载 Vite 服务的真 TSX、真 DOM、真 VFS，非 jsdom）：

```console
$ ./node_modules/.bin/vite --port 18853 --strictPort
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify52r2-d3f5634e/browser/browsers node diff-smoke.mjs
DIFF_SMOKE_RC=0
HARNESS {"results":[
  {"name":"settle","apply":"accepted bytes\n","reject":"old reject\n","pending":[],
   "renderedFiles":0,"terminal":"...已落盘 1 个文件到工作区 VFS：/workspace/apply.md"},
  {"name":"in-flight","first":"first\n","pending":["late.md"]},
  {"done":true}],
 "errors":[],
 "checks":{"settleApply":true,"settleReject":true,"settlePendingCleared":true,
   "settleRenderedCleared":true,"settleTerminal":true,"inFlightLanded":true,
   "inFlightLatePending":true,"noConsoleErrors":true}}
```

冒烟后已还原 `public/`（bundle 产物不提交），工作树干净。

## 7. 新问题

无。

## 8. 推送自核

```console
$ git ls-remote origin refs/heads/fix/oa-verify52-r2-20261222
bb57d06c06c756309473a52744730332ec01fc5b	refs/heads/fix/oa-verify52-r2-20261222
```

（`bb57d06` 为修复 checkpoint；本报告提交后分支头会前移，最终头以 ls-remote 实核为准。）
