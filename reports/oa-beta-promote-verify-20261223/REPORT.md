# OA-BETA-PROMOTE-VERIFY-DONE — beta c8b737d 晋升 main 前核验

- **Lane**: `fix/oa-beta-promote-verify-20261223`；分支已推，**已结算待合**（未直推 main/beta，未删分支）。
- **Repo**: `one-agent`；核验对象：`beta` = `c8b737ddd28845e0be9a71a617470bf55cdf0063`；`main` = `88aca4dcee33c28e2fc1761f135926958a6f29ee`。
- **隔离**: 隔离目录 `/work/oa-promoteverify-11b55cf0`（带唯一后缀）；会话专属 tmp `/tmp/oa-promoteverify-11b55cf0`；未写入共享 checkout（`/work/one-agent` 只做只读 Gate0）。
- **说明**: checkpoint `e01bc5d` 已先推送；随后会话因网关错误迁移，按远端 checkpoint 在隔离目录重新 clone 并重跑全部门禁；以下均为迁移后本隔离目录实测结果。

## 0. Gate0 正面核对

- `/work/one-agent` 是 git 仓；`git remote -v` 指向 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`；`git config --get-regexp insteadOf` 存在 `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（及 CNB→broker）rewrite。
- 租约/会话环境：`BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`、`BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`、`BRIDGE_CRED_LANE=2e9df31b`（token 脱敏，未入日志/报告）；凭据走 `cred-git-helper` capability，未匿名直连 github.com 私仓。
- 磁盘：`df -BG /work` overlay 可用 106G（≥20G）。
- 隔离 clone 经 broker 以 `--filter=blob:none` 完成，并从远端取回 `origin/main`、`origin/beta`、`origin/fix/oa-beta-promote-verify-20261223`；主机名仅作记录，不单独作为沙箱证明。

## 1. 祖先 / 独有 / 冲突预判

- `git merge-base origin/main origin/beta` = `88aca4d`（`main` 是 `beta` 的祖先）。
- `git rev-list --left-right --count origin/main...origin/beta` = `0 18`：`beta` 独有 18 提交，`main` 无 `beta` 之外的独有提交。
- 18 个独有提交覆盖：verify52-r2（DiffPreview 拒绝残留）、verify46-live-entry（pre-push 检查被推提交树）、merge batch 2248/refresh、verify57（capability snapshot 语义校验）、verify53-r2（CronPanel create 失败反馈）、r3 merge/refresh（`c8b737d` 为 refresh 头）。完整清单见 `evidence/ancestry.txt`。
- `git diff --stat origin/main origin/beta`：71 文件（65 新增 / 6 修改）；修改的 6 个为 `public/index.html`、`scripts/hooks/pre-push`、`src/app/wave3-app.tsx`、`src/execution/capability-snapshot.ts`、`src/ui/CronPanel.tsx` + 报告证据日志；其余新增为 `public/assets/*`、测试与 reports。
- 冲突预判：`git merge-tree --write-tree origin/main origin/beta` **rc=0**，结果树 `f4f331192b7f618b8ee42d476d43f8b415846e6b` 与 `origin/beta^{tree}` 相同；当前 main 上整提 beta 为 fast-forward、**零冲突**。

## 2. 整树门结果（本隔离目录实测）

| 门 | 确切命令 | 结果（脱敏 rc/原文） |
|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `rc=0`（271 packages） |
| bundle 新鲜度 | `bash scripts/build-wave3-release.sh --check` | `rc=0`；`wave3 bundle fresh: /assets/wave3-app-CneSxvGv.js`；sha256 `86f799cb8f632f9c146dbe4fb93c99e9caeeaad36dc557fe923e56b0a8a56a55` |
| 项目类型 | `npx tsc -p tsconfig.json` | `rc=0`（无输出） |
| App 类型 | `npm run typecheck:app` | `rc=0`（`tsc -p tsconfig.app.json`） |
| Worker 类型 | `npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable` | `rc=0`（无输出） |
| 全量 TS 套件 | `OUT=/tmp/oa-promoteverify-11b55cf0/full-suite bash tests/run_oa_wave3_full_suite.sh` | `rc=0`；`# tests 727`、`# pass 726`、`# fail 0`、`# skipped 1`、`# duration_ms 365134.026151`（非致命 tsc 旧警告 rc=2；唯一 skip 为既有 `BLOCKED-CODEKNIFE` 已知残留） |
| eval 门 | `node eval/runner.mjs --mode reference` | `rc=0`；`total=50 pass=50 fail=0`；`Tier A: 10/10 Tier B: 40/40`；`regression gate ... PASS` |
| MCP KV 配置回归 | `bash tests/run_mcp_kv_wiring_20261205.sh` | `rc=0`；`# tests 5`、`# pass 5`、`# fail 0` |

相关用例在整树日志中逐条通过：`ok 468/469`（VERIFY52 DiffPreview 两条）、`ok 470`（VERIFY53 CronPanel）、`ok 471-478`（VERIFY57 capability snapshot 八条）、`ok 324-326`（pre-push 门三条）。证据：`evidence/*.log`。

## 3. 冒烟节（修改模块，真启动 / 真调用关键路径）

### 3.1 真 Worker（wrangler dev --local）+ 真 HTTP

模块：`public/index.html` / `public/assets/wave3-app-CneSxvGv.js` / Worker 路由。

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-promoteverify-11b55cf0/smoke/wrangler-state --file schema.sql -y
d1_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18931 \
    --persist-to /tmp/oa-promoteverify-11b55cf0/smoke/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:18931

GET / -> http=200
GET /logs.html -> http=200
GET /api/logs/health -> http=200
{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}
GET /assets/wave3-app-CneSxvGv.js -> http=200 size=6734118
bundle_sha256=86f799cb8f632f9c146dbe4fb93c99e9caeeaad36dc557fe923e56b0a8a56a55
committed_sha256=86f799cb8f632f9c146dbe4fb93c99e9caeeaad36dc557fe923e56b0a8a56a55
```

### 3.2 真 Chromium（Playwright Headless Shell 161）+ 真 Worker：CronPanel 关键路径

模块：`src/ui/CronPanel.tsx`（create 失败内联提示/草稿保留/成功清空），并覆盖 App 真启动。

```console
$ cd /tmp/oa-promoteverify-11b55cf0/browser && \
    BASE=http://127.0.0.1:18933 OUT=/tmp/oa-promoteverify-11b55cf0/smoke/browser-out \
    PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-promoteverify-11b55cf0/browser/browsers \
    node smoke.mjs
PASS  A0 real Worker + rebuilt bundle boot :: {"http":200,"title":"one-agent","bootGone":true,"entry":"/assets/wave3-app-CneSxvGv.js"}
PASS  C1 invalid cron shows inline alert and preserves draft :: {"alertRole":"alert","alertText":"cron 表达式需要 5 个字段（分 时 日 月 周），收到 3 个: not a cron",...}
PASS  C2 corrected cron creates schedule, clears alert, resets brief :: {"alertCountAfterSuccess":0,"headerAfterSuccess":"1 个计划 · 仅本标签页","briefAfterSuccess":"","unhandledFinal":[]}
PASS  E1 no console/page errors or unhandled rejections on key path :: {"consolePageErrors":[],"unhandled":[]}
SUMMARY {"PASS":4,"FAIL":0}
browser_smoke_rc=0
```

注：首次沿用 `waitUntil:"networkidle"` 超时（页面有持续网络/日志活动），改为 `domcontentloaded` 后 12s 内全 PASS；未改产品代码。

### 3.3 真 CLI：pre-push 门（检查被推提交树）

模块：`scripts/hooks/pre-push`。仅模拟 stdin 调用 hook，**未向 beta/main 执行任何 push**。

```console
$ printf 'refs/heads/fix/oa-beta-promote-verify-20261223 c8b737d... refs/heads/beta 0000...\n' | \
    TMPDIR=/tmp/oa-promoteverify-11b55cf0/tmp bash scripts/hooks/pre-push origin https://example.invalid
prepush_hook_rc=0
wave3 bundle fresh: /assets/wave3-app-CneSxvGv.js
wave3 bundle sha256: 86f799cb8f632f9c146dbe4fb93c99e9caeeaad36dc557fe923e56b0a8a56a55
# 非 live 分支（refs/heads/fix/x）快速回归：
prepush_noop_rc=0
```

### 3.4 真调用：capability-snapshot 模块 CLI

模块：`src/execution/capability-snapshot.ts`（take → save → load roundtrip、diff、篡改快照 fail-closed）。

```console
$ node /tmp/oa-promoteverify-11b55cf0/cap-snapshot-smoke.mjs
cap_smoke_rc=0
{"ok":true,"schema":"oa-capability-snapshot/1","capabilities":6,"roundtrip":true,"tamperedRejected":true}
```

### 3.5 `src/app/wave3-app.tsx` DiffPreview 修复

真浏览器冒烟覆盖 App 启动路径；DiffPreview rejected-residue / in-flight 新增提案关键路径由整树真实 React 测试 `ok 468/469` 覆盖（未另做浏览器点击冒烟）。

| 修改模块 | 冒烟/验证方式 | 结果 |
|---|---|---|
| `src/ui/CronPanel.tsx` | 真 Worker + 真 Chromium C1/C2/E1 | `PASS 4 / FAIL 0`，`rc=0` |
| `public/index.html` / `public/assets` / Worker | 真 `wrangler dev` + HTTP/bundle sha 对比 | `/`=200、`/logs.html`=200、health=200、sha 一致 |
| `scripts/hooks/pre-push` | 真 CLI 调用被推提交树检查 | `rc=0`，bundle fresh |
| `src/execution/capability-snapshot.ts` | 真模块 CLI take/save/load/篡改拒绝 | `rc=0`，`tamperedRejected:true` |
| `src/app/wave3-app.tsx` | 整树测试 ok468/469 + 真浏览器 boot | 测试全绿；boot PASS |

## 4. 登记面清单（registry / env / 双写面 / 冲突面 / schema）

- **registry**：无。`origin/main..origin/beta` 未改任何注册表/目录/模型清单文件（仅产品源码、hook、bundle、测试、reports）。
- **env**：无。未改环境变量、`wrangler.toml`、secret/KV 绑定或部署配置；报告证据文件名 `wrangler-dev.log` 只是日志，不是配置。
- **双写面**：无。CronPanel 仅新增组件内错误状态与提示；capability-snapshot 仅收紧读取校验，未新增/修改持久化写入面或 KV/D1 双写；pre-push 仅读提交树。
- **冲突面**：无。`main` 为 `beta` 祖先，`main...beta = 0/18`；`merge-tree` 与 beta 树一致，零冲突；未触碰 main 独有文件。
- **schema**：无。`SNAPSHOT_SCHEMA_VERSION` 未变，`schema.sql`/D1/KV schema 未变，无 API 数据结构破坏性变更。

## 5. 新问题

**无新增问题。** 未发现需要 `lane_notify(blocked/milestone)` 的新缺陷；全量套件唯一 skip 为既有 `BLOCKED-CODEKNIFE` 已知残留（非本批引入）。

## 6. 定版建议（供主会话 PR）

- **建议：整提 `beta`（whole merge / fast-forward 到 `c8b737d`）。** 理由：main 是 beta 祖先且 0 个 main 独有提交，当前合并零冲突、结果树等同 beta；18 个提交包含修复、测试、证据与刷新后的 live bundle，整树门/相关测试/真 Worker+Chromium+CLI 冒烟均通过。
- **不建议 cherry-pick**：18 个提交含 merge 提交与 bundle refresh，拆挑会引入重复/冲突且破坏报告证据链；无必要。
- **不建议作废**：未发现越权改动、registry/env/schema 变更、冲突或回归。
- 本 `fix/oa-beta-promote-verify-20261223` 支仅承载核验报告/证据（基于 beta 之上），不改变 beta 头；主会话 PR 可整提 beta，并按需另行并入本核验报告。

## 7. 推送范围与自核

- 只推 `fix/oa-beta-promote-verify-20261223`；未直推 `main`/`beta`；未删除任何远端分支。
- checkpoint `e01bc5d` 已推；本报告与证据提交后再次推送并以 `ls-remote` 自核远端头。
- 未使用禁用参数 `--no-filter`、`--unshallow`、`--find-object`；partial clone 使用 `--filter=blob:none` 按需取对象。
- 当前状态：**已结算待合**（合并后才算完成）。
