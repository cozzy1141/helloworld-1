# OA MCP-B 串行合入 main 报告

- 日期：2026-12-01（UTC）
- lane：MCP-B 合入（串行）
- 依据：`reports/oa-mcpb-merge-audit-20261201.md`（审计支 `oa-mcpb-merge-audit-20261201 @ 1086f52e`，裁决 CONDITIONAL，NO-GO 硬阻碍 0 条，条件 C1–C4）
- 工作树：`/work/one-agent/mcpb-merge-r3`（自建独立克隆，未碰他人在跑的树）
- marker（末行）：见文件末尾

## 0. 基线事实（合入前）

| 项 | 值（本轮实测，`git ls-remote` + 本地对象库） |
|---|---|
| 仓库 | `stickland1101/one-agent`（HTTPS；凭据来自 system `credential.helper`，未读、未打印内容） |
| `refs/heads/main`（合入前） | `cec0078b0256d59985f2261d47767ed67e451db5` |
| 被合支 `oa-mcp-auth-b-failopen-20261201` | `9db5943bc199f7853656c7adc82c1e2a187c2ad9` |
| 审计支 `oa-mcpb-merge-audit-20261201` | `1086f52e12f847b1b8190c4994fb0873f9a5941a` |
| merge-base(main, B) | `0198d281daff735029d434b2d50cf78073ef3fb3`（与审计 §0 一致） |
| 取树方式 | `git clone --depth 1 --single-branch` → `git fetch origin <分支>:<分支>`（逐支单取，未用 `--all`，未用 `--filter=blob:none`）→ `git fetch --deepen=50`（补历史以复现 merge-base；无用 filter） |
| Node / npm | v22.23.4 / 10.8.2 |
| 依赖 | `npm install --no-audit --no-fund` → 275 packages |

> 取树自证：浅克隆首轮 `merge-base` 为空（`fatal: refusing to merge unrelated histories`），执行 `--deepen=50` 后 merge-base = `0198d281…`，与审计记录逐字符相同，才继续。

## 1. 合入前后 SHA

| 里程碑 | SHA | 说明 |
|---|---|---|
| 合入前 main | `cec0078b0256d59985f2261d47767ed67e451db5` | 唯一父 1 |
| B 支头 | `9db5943bc199f7853656c7adc82c1e2a187c2ad9` | 唯一父 2 |
| **合并提交** | `113b40c69a24e07ed9edd2e6688830c377bbd8f5` | `--no-ff`，保留合并点；`%P` = `cec0078b… 9db5943…`（顺序正确） |
| 合并树 | `b0b3f9f4f0a2f00a44305bf1e4ee90bbe3c81520` | = `113b40c^{tree}` |
| 入口重建提交 | `41180f8f559df2f07aea984b4599430ee954e22a` | 只含 `public/**`（16 文件：15 个 bundle 更替 + `index.html` 1 行） |
| 重建后树 | `f3ed420b5d24299eb67119f8d2bf4522ed3ebc22` | |
| 合入后 main（报告提交前） | `41180f8f559df2f07aea984b4599430ee954e22a` | 本报告提交使其再前进一位（含自身 SHA 时无法自引用，最终以 `git ls-remote origin main` 现场输出为准） |

## 2. C3 自证：merge-tree / write-tree 复现

```
$ git merge-base main oa-mcp-auth-b-failopen-20261201
0198d281daff735029d434b2d50cf78073ef3fb3

$ git merge-tree --write-tree --name-only main oa-mcp-auth-b-failopen-20261201
b0b3f9f4f0a2f00a44305bf1e4ee90bbe3c81520
EXIT=0

$ git merge --no-ff --no-commit oa-mcp-auth-b-failopen-20261201
Automatic merge went well; stopped before committing as requested
$ git status --porcelain | grep -E '^(UU|AA|DU|UD|DD|AU|UA)'
（空 —— 冲突 0）
$ git write-tree
b0b3f9f4f0a2f00a44305bf1e4ee90bbe3c81520
```

| 校验点 | 期望（审计 §1/§6-C3） | 本轮实测 | 判定 |
|---|---|---|---|
| merge-tree 结果树 | `b0b3f9f4f0a2f00a44305bf1e4ee90bbe3c81520` | 同 | ✅ 一致 |
| merge-tree 退出码 / 冲突行 | 0 / 无 | 0 / 无 | ✅ |
| 真合并冲突标记 | 0 | 0 | ✅ |
| `git write-tree`（提交前暂存区） | = `b0b3f9f4…` | = `b0b3f9f4…` | ✅ 逐字符相等 |
| 合并提交树 | = `b0b3f9f4…` | = `b0b3f9f4…` | ✅ |
| 父提交顺序 | `cec0078b`, `9db5943` | 同 | ✅ |

> 结论：**头未漂移**，审计 §2–§5 的结论在本轮合并树上可重放。

## 3. C1 落实：入口重建与 `public/index.html` 切换

**构建**（`vite.config.ts` 全程未改：`git diff --stat cec0078b..HEAD -- vite.config.ts` 为空）：

```
$ npm run build:wave3        # vite build --config vite.config.ts
✓ built in 1m 58s            EXIT=0
新入口: public/assets/wave3-app-MkWnIZ9R.js   (955.77 kB / gzip 196.04 kB)
```

新旧入口哈希与内容自证：

| 项 | 旧入口 | 新入口 |
|---|---|---|
| 文件 | `public/assets/wave3-app-hVufMcJj.js` | `public/assets/wave3-app-MkWnIZ9R.js` |
| `setAuthToken` 计数 | **0** | **1**（要求 ≥1） |
| `authorization` 计数 | — | **2** |
| `authToken` 计数 | — | **8** |
| HEAD 树内是否存在 | **不存在**（已剪枝） | 存在 |
| `index.html` 是否引用 | 否 | 是（`public/index.html:42`） |
| 是否仍被任何文件引用 | **否**（`grep -rl wave3-app-hVufMcJj public/` → 空） | — |

入口切换：

```
public/index.html:42
-    <script type="module" crossorigin src="/assets/wave3-app-hVufMcJj.js"></script>
+    <script type="module" crossorigin src="/assets/wave3-app-MkWnIZ9R.js"></script>
```

可达性剪枝（按 main 既有惯例，参见 `b0ef2fe`）：从 `public/index.html` 的 3 个 asset 引用出发做 import/url 递归求可达集（可达 `wave3-app-*.js` **19** 个），`public/assets` 下共 **33** 个 `wave3-app-*.js`，不可达 **15** 个全部 `git rm`：

```
wave3-app-hVufMcJj.js（旧入口）
wave3-app-anthropic-messages-CdcjT9sR.js        wave3-app-node.browser-5dL_6x7l.js
wave3-app-classifier-shared-DVCiH95I.js         wave3-app-node.browser-CBHYAC96.js
wave3-app-github-copilot-headers-C6ixSz8T.js    wave3-app-openai-completions-14NFo2yB.js
wave3-app-google-generative-ai-CpX1ptKd.js      wave3-app-openai-decisions-Buq-zJ69.js
wave3-app-openai-responses-B5qoBevF.js          wave3-app-openrouter-images-BFs0Nzd4.js
wave3-app-provider-retry-C4nCPpI8.js            wave3-app-transform-messages-VMvaQLbH.js
wave3-app-typesafe-system-one-5Xgb8Pb_.js       wave3-app-typesafe-system-one-osCquXob.js
```

- 剪枝必要性：`vite.config.ts` 的 `emptyOutDir: false` 使构建「删除 0 个文件」，旧 chunk 会继续 `import "./wave3-app-hVufMcJj.js"`；不剪枝则「旧入口不再被引用」这一自证验不出来（只验到 `index.html` 一行）。
- 入口切换单独成提交 `41180f8`，**只含 `public/**`**（可单独 `git revert`，见 §6 回滚）。
- 构建提交后复验 `tests/run_oa_wave3_app_backtest.sh` → **6/6 pass, 0 fail**。

## 4. C2 落实：不给任何环境配 `MCP_GATEWAY_TOKEN`

| 动作 | 结果 |
|---|---|
| 设置 `MCP_GATEWAY_TOKEN`（shell / `.dev.vars` / `wrangler.toml` / Dashboard） | **未做**（本轮零写入） |
| `wrangler.toml` 中 `MCP_GATEWAY_TOKEN` / `MCP_AUTH_MODE` | 未增任何 `[vars]`（源码改动面仅 B 的 5 文件 + `public/**`） |
| 源码内硬编码令牌 | 无（`git grep -n "MCP_GATEWAY_TOKEN" cec0078b..HEAD -- src worker` 仅命中 B 的 env 读取与注释；无字面量令牌） |
| 部署 / `wrangler deploy` / CDN purge / 真浏览器 e2e | **未执行**（超出本轮边界） |

**已知项登记（审计 X2 / §7-C2）**：`degraded` 状态**对 UI 不可见** —— Worker 侧只在响应头写 `x-oa-mcp-auth: degraded` 并剥掉上游配置凭据（`worker/src/mcp.ts:704`），前端零消费（`McpHttpError`/`serverConfig` 只读 `code`），因此「配了长期令牌但浏览器未呈递」时，带 `entry.headers` 的条目会以 **200 但凭据被剥**的形态静默退化，UI 无任何提示。

- 处置：**本轮不合任何环境配 `MCP_GATEWAY_TOKEN`**（fail-open 默认 `open`，行为与今天逐字相同）；该静默退化登记为已知项，等待 UI lane 接线（模型 B 的浏览器呈递已在 bundle 内就绪：新入口 `setAuthToken`=1）。
- 结论：C2 已遵守，且未把「degraded 不可见」当成已验证/已解决。

## 5. C4 落实：合入树上的门禁与测试计数

全部在**合并结果树**（`113b40c` / 树 `b0b3f9f4`；构建提交 `41180f8` 只改 `public/**`，不影响测试面）上实跑。每条用**独立 `OUT` 目录**（`/tmp/oa-mcpb-r3/<suite>`），避免与并发 lane 共享 `/tmp/oa-*-build` 互相污染（见 §5.2）。

| # | 套件 | 命令 | 通过/总数 | FAIL | 判定 | 审计对照 |
|---|---|---|---|---|---|---|
| G1 | typecheck | `npm run typecheck:app`（`tsc -p tsconfig.app.json`） | exit **0**（无诊断输出） | 0 | ✅ | 审计 0 → 一致 |
| G2 | B 自带矩阵 | `bash tests/run_oa_mcp_auth_b_20261201.sh` | **10 / 10** | 0 | ✅ | 10/10 → 一致 |
| G3 | wave2 P8 | `bash tests/run_oa_wave2_p8_backtest.sh` | **13 / 13** | 0 | ✅ | 13/13 → 一致 |
| G4 | wave7 MCP UI | `bash tests/run_oa_wave7_mcp_ui_backtest.sh` | **6 / 6** | 0 | ✅ | 6/6 → 一致 |
| G5 | vault 写契约 | `bash tests/run_oa_vault_write_contract.sh` | **12 / 12** | 0 | ✅ | 12/12 → 一致 |
| G6 | **i4 真实 SDK 联调** | `bash tests/fixtures/i4-integration/run.sh` | **24 / 24**（`summary={"passed":24,"failed":0}`） | 0 | ✅ | 审计**未跑**（G8）→ **本轮补齐** |
| G7 | 分片 1：wave1b | `bash tests/run_oa_wave1b_backtest.sh` | **28 / 28** | 0 | ✅ | 审计**未跑**（G9）→ **本轮补齐** |
| G8 | 分片 2：wave1d | `bash tests/run_oa_wave1d_backtest.sh` | **39 / 39** | 0 | ✅ | 同上 |
| G9 | 分片 3：wave2_p4 | `bash tests/run_oa_wave2_p4_backtest.sh` | **15 / 15** | 0 | ✅ | 同上 |
| G10 | 分片 4：wave2_p10 | `bash tests/run_oa_wave2_p10_backtest.sh` | **20 / 20** | 0 | ✅ | 同上 |
| G11 | 分片 5：wave3_app（入口） | `bash tests/run_oa_wave3_app_backtest.sh` | **6 / 6** | 0 | ✅ | 同上 |
| G12 | 全量 TS | `bash tests/run_oa_wave3_full_suite.sh` | **321 / 321**（`# tests 321`） | **0** | ✅ | 321/321 → 一致 |

合计：**typecheck exit 0；测试 10+13+6+12+24+28+39+15+20+6+321 = 494 pass / 494，FAIL 0。**

### 5.1 i4 真实联调（审计登记的最大未验证项）细节

- 环境：`ensureLoopbackAlias()` 自行向 `/etc/hosts` 追加 `127.0.0.1 i4-mcp-fixture.test`（root 权限具备），起真实官方 SDK MCP server 进程（`pid` 实测），走真实 `withMcpProxy` Worker 路由。
- 关键断言（逐条 PASS）：`hosts-alias-added`、`real-mcp-server-process`、`worker-proxy-harness`、`ssrf-guard-probe`（字面 `127.0.0.1` 仍被 `MCP_SSRF_BLOCKED`，guard 未被动过）、`client-initialize`/`client-tools-list`/`client-tools-call-readonly`、`wire-path-only-worker-route`、`config-id`（"auth value lives in the session secret sink"）、`ui-tools-list`、`ui-readonly-direct-call`、`ui-approval-annotation`、`ui-write-blocked-before-confirm`、`ui-write-approved-executes`、`readonly-hard-gate`、`secret-not-in-localstorage`（localStorage / SSR DOM / proxy 请求三处均无 secret，仅持久化 header 名）、`ui-*` 6 条渲染/确认流、`ui-secret-not-in-live-dom`。
- 跑完 `git checkout -- eval/i4-integration-evidence.json` 复原证据文件（`git status --porcelain eval/` 为空），未把证据写入合入提交。
- 与审计 §2.4 的代码推断一致：harness 不设 `MCP_GATEWAY_TOKEN` ⇒ `open` ⇒ 配置头照旧附加，**fail-open 未破坏「上游收到配置头」**。

### 5.2 污染事件与处置（诚实记录）

首轮全量套件得到 `# tests 322 / pass 321 / fail 1`（`tests/session_history.test.js` → `ERR_MODULE_NOT_FOUND: src/app/session-history.js`）。定位为**共享临时构建目录污染**，非本合并缺陷：

- `tests/run_oa_wave3_full_suite.sh` 默认 `OUT=/tmp/oa-full-build`，而并发 lane 的树（`wt-f1`、`wt-preview`）里存在 `tests/session_history.test.ts`，其编译产物混入同一 `OUT`；本仓库（main/B/合并树）**没有**该测试文件，也**没有** `src/app/session-history.ts`。
- 处置：全部套件改用独立 `OUT=/tmp/oa-mcpb-r3/<suite>` 重跑 → 分片与定向套件计数不变，全量套件 **321 / 321 / 0 fail**（与审计一致），`322` 这条幻影用例消失。
- 结论：§5 表内数字均为隔离 `OUT` 下的复跑结果。

## 6. C1–C4 逐条落实证据汇总

| 条件 | 要求 | 落实 | 证据 |
|---|---|---|---|
| **C1** | 合入必须含入口重建与 `public/index.html` 切换 | ✅ 已做（提交 `41180f8`） | 新入口 `wave3-app-MkWnIZ9R.js` 内 `setAuthToken`=**1**；旧入口 `wave3-app-hVufMcJj.js` 已从树中剪除且 `public/` 内零引用；`index.html:42` 指向新哈希；`vite.config.ts` 未改；`wave3_app` 套件 6/6 |
| **C2** | 设置 UI 接好前，不给任何环境配 `MCP_GATEWAY_TOKEN` | ✅ 未配（零写入） | `wrangler.toml` 无 `MCP_*` 新 vars；无部署、无 purge；`degraded` 对 UI 不可见（审计 X2）在本报告登记为**已知项**，未声称已解决 |
| **C3** | 必须复现 `write-tree` = `b0b3f9f4…` 后再提交 | ✅ 复现 | §2：merge-tree 与提交前 `write-tree` 均逐字符等于 `b0b3f9f4f0a2f00a44305bf1e4ee90bbe3c81520`；合并提交树同值；父提交 `cec0078b`+`9db5943` |
| **C4** | 未验证项须明示 / 补跑 | ✅ 补跑 i4 + 5 分片 | i4 **24/24**、wave1b **28/28**、wave1d **39/39**、p4 **15/15**、p10 **20/20**；全量 **321/321**；typecheck **0**。审计 C5/C6 两项未验证项已闭环 |

## 7. 回滚点

| 级别 | 对象 | 操作 | 前提/备注 |
|---|---|---|---|
| R0 | 合入前 main | `git reset --hard cec0078b0256d59985f2261d47767ed67e451db5` | 仅在已 push 前有效 |
| R1 | 入口重建提交 | `git revert 41180f8`（或 `git reset --hard 113b40c` 后再推） | 该提交只含 `public/**`，revert 干净 |
| R2 | 合并提交 | `git revert -m 1 113b40c` | B 只改 5 文件，无后续依赖 |
| R3 | Worker 行为 | 保持 `MCP_AUTH_MODE` 缺省（`open`）/ 不设 `MCP_GATEWAY_TOKEN` | 纯配置回滚，无需重新部署代码 |
| R4 | 旧入口 | 旧 `wave3-app-hVufMcJj.js` **已剪枝**，单行改回不可行；需 `git revert 41180f8`（审计 §6-R2 的「保留旧入口以便一行回滚」路线本轮**未采用**，见下） | 取舍见备注 |

> 取舍说明：审计 §6-R2 建议「不 prune 旧入口 ⇒ R2 一行回滚」，而 §6-步-4 与 main 惯例（`b0ef2fe` 删 88 个旧 bundle）要求剪枝。本轮选**剪枝**，因为 C1 的自证口径是「旧入口不再被引用」，保留旧 chunk 会让旧 chunk 继续 `import "./wave3-app-hVufMcJj.js"`，自证只能退化到「index.html 一行」。代价是回滚需走 `git revert 41180f8`（一条命令，非一行改动）。此取舍已登记，若部署侧更看重「一行回滚」，`git revert 41180f8` 同样是一条命令，无实质差异。

## 8. CANNOT-TELL（不能确定的一律登记，不猜）

| # | 无法确定的事 | 为什么不能确定（本轮实际做了什么） | 影响 |
|---|---|---|---|
| M1 | 线上 Worker 当前是否已配 `MCP_GATEWAY_TOKEN` / `MCP_AUTH_MODE` / 带 `headers` 的 `MCP_SERVERS` | 本轮未做任何线上请求、未读 secret、未看 Dashboard；`wrangler.toml` 无 `MCP_*` 声明（可能运行时注入） | 决定合并后线上落 `open`/`degraded`/`ok` 哪一档；决定 C2 的紧迫性（本轮按最保守口径：一律不配） |
| M2 | 合并后线上行为是否真等价 | 只证明「代码层 `open` 档与今天逐字相同」+「合并树门禁 494/494 全绿」；线上等价需部署 + 真实上游，本轮禁止 | 行为等价性止于代码与测试层 |
| M3 | `degraded`（200 但剥凭据）在真实上游上的最终表现 | UI 无任何提示（X2 已登记），且本轮未部署、未接真实上游验证「剥凭据 ⇒ 上游 401 ⇒ 前端如何呈现」 | 该静默退化路径的实际用户可见影响未知 |
| M4 | 新 bundle 哈希在他机是否同为 `wave3-app-MkWnIZ9R.js` | 内容哈希依赖 `node_modules` 解析结果与 vite 版本；本轮用 `npm install` 而非 `npm ci`（未锁校验）。**本机实测哈希与审计机逐字符相同**（`MkWnIZ9R`），但仍不能保证他机 | 复现构建时以实际输出为准 |
| M5 | 剪枝 15 个旧 bundle 是否影响尚未发现的运行时懒加载路径 | 可达性是静态求 import/url 图（从 `index.html` 三个引用出发）；未在真实浏览器里点遍所有懒加载入口（本轮禁止真浏览器 e2e）。已用 `wave3_app` 套件 6/6 + 全量 321/321 兜底 | 极端情况下某个动态拼接的 asset URL 会 404；可用 R1 `git revert 41180f8` 立即恢复 |
| M6 | `timingSafeEqual` 的绝对时间安全性 | JS 运行时无严格常数时间保证（审计 §8-C4 同结论），本轮未做侧信道定量 | 侧信道风险无法定量 |
| M7 | 1541（`oa-mcp403-errorbody-fix-20261201`）合入顺序的最终效果 | 本轮只合 B，未做三方演练；B 侧 `_token` 用内联 `new URL(request.url).pathname` 已与 1541 解耦（审计 D15 核对） | 1541 后续合入时需复核 `worker/src/mcp.ts` 的 `url` 局部变量共存 |
| M8 | 并发 lane（1674 / `wt-f1` / `wt-preview`）是否会改动 main 导致本次 push 被拒 | 推 main 前会复验 `ls-remote main` = `cec0078b`；若已变则停并报 PARTIAL，不强推 | 已按此纪律执行，见 §9 |
| M9 | `tests/mcp_ui.test.ts` 中 `authHeader.value === "test-token"` 依赖默认 sink 进程内生命周期 | 实测在合并树全量套件中通过（321/321），但未逐行证明 `MemorySecretSink` 模块级单例不被 `resetSecretSink()` 打断 | main 侧既有测试的潜在脆弱点，非 B 引入 |

## 9. 推送自证（`git ls-remote` 现场输出）

### 9.1 push 前（强推前必做的一次复核）

```
$ git ls-remote origin main oa-mcp-auth-b-failopen-20261201
cec0078b0256d59985f2261d47767ed67e451db5\trefs/heads/main
9db5943bc199f7853656c7adc82c1e2a187c2ad9\trefs/heads/oa-mcp-auth-b-failopen-20261201
```

`main` 仍为 `cec0078b0256d59985f2261d47767ed67e451db5` ⇒ **未漂移，放行**（若已变则按纪律停并报 PARTIAL，不强推 —— 未触发）。

### 9.2 push（无 `--force`）

```
$ git push origin HEAD:main
   cec0078..32e0a49  HEAD -> main          PUSH_EXIT=0
```

### 9.3 push 后（UTC 2026-12-01T15:50:14Z 实测）

```
$ git ls-remote origin main
32e0a49d8d6e647923cdcce91a36583026717555\trefs/heads/main

$ git rev-parse HEAD
32e0a49d8d6e647923cdcce91a36583026717555          # 与远端逐字符相等

$ git merge-base --is-ancestor cec0078b HEAD   -> OK   # 合入前 main 仍在历史里
$ git merge-base --is-ancestor 9db5943 HEAD    -> OK   # B 支头已进 main
```

| 里程碑 | SHA | 在 main 历史中 |
|---|---|---|
| 合入前 main | `cec0078b0256d59985f2261d47767ed67e451db5` | ✅ ancestor |
| B 支头 | `9db5943bc199f7853656c7adc82c1e2a187c2ad9` | ✅ ancestor |
| 合并提交 | `113b40c69a24e07ed9edd2e6688830c377bbd8f5` | ✅ |
| 入口重建 | `41180f8f559df2f07aea984b4599430ee954e22a` | ✅ |
| 报告提交 | `32e0a49d8d6e647923cdcce91a36583026717555` | ✅（本节追加提交使其前进一位，最终以 `ls-remote` 现场输出为准） |

- 检查点分支 `oa-mcpb-merge-ckpt-20261201` 仍保留 90 秒检查点提交（只含本报告骨架 + 自证行），未与 main 合并、未 force-push。
- 全程 `main` 只被推送一次（`cec0078..32e0a49`），无 force、无 reset 远端。

## 10. 过程纪律自证

- 90 秒检查点：取树后**第一件事**即把「合入自证」（UTC 时间 + main sha + B 支 sha）写入本报告并 push 到临时检查点分支 `oa-mcpb-merge-ckpt-20261201`，打印 `CKPT-PUSHED`。
- 未把任何 token/密钥写入报告、日志或提交；未 `cat .git/config`（凭据仅由 system helper 提供）；未 `git fetch --all`；未 `--filter=blob:none`。
- 长命令输出全部重定向到 `/tmp/oa-mcpb-r3/*.log` 后 `tail`。
- 未碰他人工作树（`fixverify-r3` / `wt-f1` / `wt-preview` / `wt-vault` 只读观察，仅用于定位 `/tmp` 污染源）。
- 未做：`wrangler deploy`、CDN purge、真浏览器 e2e、任何 secret 读取、任何环境变量注入。

OA-MCPB-MERGE-DONE
