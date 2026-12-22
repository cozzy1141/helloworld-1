# OA-VERIFY53-R2-DONE — one-agent CronPanel create-failure feedback（verify53 续跑）

- **Lane**: `fix/oa-verify53-r2-20261222`；分支已推，待合并（未直推 main/beta，未删分支）。
- **Repo**: `one-agent`；基线/续跑点：`fix/oa-verify53-20261222` @ `a6d514b`（verify53 checkpoint，承 `3c1436c`）。
- **性质**: 缺陷修复（先红夹具后最小修）+ 真 Worker/真 Chromium 冒烟；结算已推送待合。
- **隔离**: `/work/oa-verify53r2-aa7835e8/repo`（任务名 `/work/oa-verify53r2` 加会话唯一后缀）；会话专属 tmp：`/tmp/oa-verify53r2-aa7835e8/{browser,wrangler,focused-*}`；未用共享 checkout 写入。

## 0. Gate0 正面核对

- `/work/one-agent` 是 git 仓；`git config --get-regexp insteadOf` 将 `https://github.com/`、`git@github.com:` 重写到 `https://code.stickland.top/v1/cred/v1/git/git/github/`；凭据走 `cred-git-helper` capability，未入日志/报告。
- 租约/会话环境存在：`BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`、`BRIDGE_CRED_LANE=aa7835e8`、`BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`（token 脱敏不回显）。
- `df -BG /work`：overlay 可用 107G（≥20G）。
- 远端核对：`fix/oa-verify53-20261222` @ `a6d514b` 存在；从该 checkpoint 续跑；`fix/oa-verify53-r2-20261222` 初始不存在，隔离克隆后新建并只推该 fix 支。

## 1. 缺陷面与最小修

缺陷：`src/ui/CronPanel.tsx` 创建表单只处理 `onCreate(...).then(...)`，`CronStore.create` 对非法 cron / 空 brief / 只读 store 的 reject 未捕获，用户无反馈且浏览器出现 `unhandledRejection`。

最小修（唯一产品代码改动 `src/ui/CronPanel.tsx`，+32/−10）：

- 新增 `createError` 状态；
- 提交时清零，`try/await onCreate(...)` 成功才清空 brief/title；
- `catch` 将 `error.message` 写入状态；失败时保留用户输入；
- 渲染单行 `role="alert"` + `data-testid="cron-create-error"` 提示；
- 未改 `CronStore`/cron 语义，未改 bundle/worker/依赖/wrangler 配置。

## 2. 登记面清单（verify 系列覆盖登记 / 冲突面）

| 表面 | 路径 | 本 lane 登记 | 冲突/避让 |
|---|---|---|---|
| 产品代码（唯一改动） | `src/ui/CronPanel.tsx` | 修 create reject 反馈（+32/−10） | 避开 verify54-r2（7978）、verify52-r2（7991，`src/app/wave3-app.tsx`/DiffPreview）、verify46（7993） |
| store 语义 | `src/cron/schedules.ts` | 只读核对，未改 | 不认领 |
| 红夹具 | `tests/oa_verify53_cron_create_error_20261222.test.tsx` | 继承自 `a6d514b`，未改 | 与 verify53 checkpoint 一致 |
| 聚焦运行器 | `tests/run_oa_verify53_cron_create_error_20261222.sh` | 继承自 `a6d514b`，未改 | 无 |
| PLAN | `reports/oa-verify53-cron-create-error-20261222/PLAN.md` | 继承自 `a6d514b`，未改 | 无 |
| 结算报告/证据 | `reports/oa-verify53-r2-20261222/` | 新增 REPORT + evidence | 无 |
| bundle / worker / 依赖 / 配置 | `public/`、`worker/`、`package*.json`、`wrangler.toml` | 未提交改动；冒烟临时重建 `public/` 后已还原 | 不认领 |
| 共享 checkout | `/work/one-agent` | 只做只读 Gate0 检查 | 未写入 |

## 3. 先失败夹具 → 最小修后绿（rc 原文）

```console
$ OUT=/tmp/oa-verify53r2-aa7835e8/focused-red bash tests/run_oa_verify53_cron_create_error_20261222.sh
not ok 1 - VERIFY53 cron create failure renders an alert, keeps the draft, and emits no unhandled rejection
  failureType: 'unhandledRejection'
  error: 'cron 表达式需要 5 个字段（分 时 日 月 周），收到 3 个: not a cron'
# tests 1
# pass 0
# fail 1
RED_RC=1
```

```console
$ OUT=/tmp/oa-verify53r2-aa7835e8/focused-green bash tests/run_oa_verify53_cron_create_error_20261222.sh
ok 1 - VERIFY53 cron create failure renders an alert, keeps the draft, and emits no unhandled rejection
# tests 1
# pass 1
# fail 0
GREEN_RC=0
```

## 4. 类型门与回归（rc 原文）

```console
$ npm run typecheck:app
TYPECHECK_RC=0

$ npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext --moduleResolution Bundler \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable
worker_tsc_rc=0

$ OUT=/tmp/oa-verify53r2-aa7835e8/p10 bash tests/run_oa_wave2_p10_backtest.sh
p10_rc=0  （# tests 20, # pass 20, # fail 0）

$ OUT=/tmp/oa-verify53r2-aa7835e8/app bash tests/run_oa_wave3_app_backtest.sh
app_rc=0  （# tests 7, # pass 7, # fail 0）
```

整树测试（说明：首轮在本隔离稀疏 clone 漏了 `.github`、`skills`，导致 4 条环境性失败 rc=1；`git sparse-checkout add .github skills` 补齐后重跑，以下为最终结果）：

```console
$ OUT=/tmp/oa-verify53r2-aa7835e8/full-suite bash tests/run_oa_wave3_full_suite.sh
rc=0
1..710
# tests 710
# pass 709
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 262663.563031
```

## 5. 冒烟节（修改模块，真启动/真调用关键路径）

模块：`src/ui/CronPanel.tsx` create-failure 反馈；真 Worker `wrangler dev --local` 服务本次修复后临时重建的 bundle（`/assets/wave3-app-C94VYS_d.js`）+ Playwright Chromium Headless Shell 161.0.8219.4（会话专属安装 `/tmp/oa-verify53r2-aa7835e8/browser`）。

确切命令与 rc 原文（脱敏）：

```console
$ bash scripts/build-wave3-release.sh
build_release_rc=0
wave3 release entry: /assets/wave3-app-C94VYS_d.js

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify53r2-aa7835e8/wrangler --file schema.sql -y
d1_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18853 \
    --persist-to /tmp/oa-verify53r2-aa7835e8/wrangler
Ready on http://127.0.0.1:18853

$ cd /tmp/oa-verify53r2-aa7835e8/browser && \
    BASE=http://127.0.0.1:18853 OUT=/tmp/oa-verify53r2-aa7835e8/browser/out \
    PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify53r2-aa7835e8/browser/browsers node smoke.mjs
PASS  A0 real Worker + rebuilt bundle boot :: {"http":200,"title":"one-agent","bootGone":true,"entry":"/assets/wave3-app-C94VYS_d.js"}
PASS  C1 invalid cron shows inline alert and preserves draft :: {"alertRole":"alert","alertText":"cron 表达式需要 5 个字段（分 时 日 月 周），收到 3 个: not a cron","headerAfterFailure":"0 个计划 · 仅本标签页","cronAfterFailure":"not a cron","briefAfterFailure":"check CI","unhandledAfterFailure":[]}
PASS  C2 corrected cron creates schedule, clears alert, resets brief :: {"alertCountAfterSuccess":0,"headerAfterSuccess":"1 个计划 · 仅本标签页","briefAfterSuccess":"","unhandledFinal":[]}
PASS  E1 no console/page errors or unhandled rejections on key path :: {"consolePageErrors":[],"unhandled":[]}
SUMMARY {"PASS":4,"FAIL":0}
browser_rc=0

GET / -> 200
GET /logs.html -> 200
GET /api/logs/health -> 200
```

冒烟后已还原 `public/`（临时 bundle 不提交）。证据见 `evidence/`：`focused-red.log`、`focused-green.log`、`p10-backtest.log`、`wave3-app-backtest.log`、`typecheck.log`、`worker-tsc.log`、`full-suite.log`、`browser-smoke.mjs`、`browser-smoke.txt`、`browser-results.json`、`cron-create-error.png`、`d1.log`、`wrangler-dev.log`、`build-release.log`。

| 模块/路径 | 确切命令 | rc / 结果原文 |
|---|---|---|
| 红夹具（`CronPanel` create reject） | `bash tests/run_oa_verify53_cron_create_error_20261222.sh`（pre-fix） | `RED_RC=1`；`# pass 0 # fail 1`；`unhandledRejection` |
| 绿夹具（最小修后） | 同上（post-fix） | `GREEN_RC=0`；`# pass 1 # fail 0` |
| 类型检查（app/worker） | `npm run typecheck:app`；`npx tsc worker/src/*.ts ...` | `TYPECHECK_RC=0`；`worker_tsc_rc=0` |
| 回归（CronPanel / App shell） | `bash tests/run_oa_wave2_p10_backtest.sh`；`bash tests/run_oa_wave3_app_backtest.sh` | `p10_rc=0`（20/20）；`app_rc=0`（7/7） |
| 整树 | `bash tests/run_oa_wave3_full_suite.sh` | `rc=0`；`# tests 710 # pass 709 # fail 0` |
| 真 Worker | `wrangler d1 execute ...`；`wrangler dev --local --port 18853` | `d1_rc=0`；`Ready`；`/`=200、`/logs.html`=200、`/api/logs/health`=200 |
| 真 Chromium 关键路径 | `PLAYWRIGHT_BROWSERS_PATH=... node smoke.mjs` | `browser_rc=0`；`SUMMARY {"PASS":4,"FAIL":0}` |

## 6. 新问题

**无未解决的新问题。** 本 lane 发现的 create reject 无反馈问题已在同分支修复并有红→绿夹具与真浏览器冒烟。

## 7. 推送范围与自核

- 只推 `fix/oa-verify53-r2-20261222`；不直推 `main`/`beta`；未删除任何远端分支。
- checkpoint `be3f310` 已推；本报告提交后再次推送并 `ls-remote` 自核远端头；合并前状态为「已结算待合」。
- 禁用的全量比对参数（`--no-filter`、`--unshallow`、`--find-object`）均未使用；promisor 大对象读取使用 `--filter=blob:none` 小段按需读取。
