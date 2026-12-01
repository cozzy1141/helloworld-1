# OA-CORS-SERVERS-FIX · MCP 网关跨站面收口（S1 + S2，代码 + 测试）

- 仓库：`stickland1101/one-agent`；分支：`oa-cors-servers-fix-20261202`（从 `main`@`4ca1a8d` 切出，单次 push，**未合 main、未部署、未动 secret**）
- 基线：`main` @ `4ca1a8d92b29b2fe1b9281b821b438175bd0c71c`（`git ls-remote --heads origin main` 实测 = 任务给定值，**无漂移**）
- 设计依据（唯一）：`reports/oa-cors-servers-audit-20261202.md` @ `8c0a978a96d944457e31860d5ea63af6e9959f93`（303 行 / 33,840 B，本刀开工第一件事即为取该 blob 并通读）
- 克隆：`/work/one-agent/oa-cors-fix-20261202`（`--depth 1 --filter=tree:0 --no-checkout --single-branch --branch main` + cone sparse `worker src tests public reports package.json wrangler.toml`，后续 `sparse-checkout add skills eslint-rules scripts` 仅为让全量套件的前置目录存在；未用 `--filter=blob:none`、未 `fetch --all`、未 force-push；凭据只走 `credential.helper`）
- 范围：**只做 S1 + S2**。`?server=`（S3）、限流键（S4）、`MCP_GATEWAY_TOKEN` 配置 / `authToken` 接线 / `srv` 必填（S5）**一律未碰**（见 §5）
- 性质：**未验真浏览器**。本刀全部证据来自 Node 内直接调用 `handleMcpProxy`（`fetch` 打桩，零网络、零真凭据），浏览器层跨源行为见 §7

---

## 0. 摘要

| 项 | S1（ACAO 收窄 + 服务端 Origin 拒绝） | S2（枚举面收窄） |
|---|---|---|
| commit | `58476da` | `a182eca` |
| 代码面 | `worker/src/mcp.ts` `cors()`/新增 5 个 origin 助手/入口 `403 CROSS_ORIGIN_DENIED` | `worker/src/mcp.ts` `_servers` 分支 + 403 体 + `_servers` 方法门 |
| 新增测试 | `tests/oa_mcp_cors_s1_20261202.test.ts`（10 例） | `tests/oa_mcp_cors_s2_20261202.test.ts`（9 例） |
| **先红**（基线 `4ca1a8d`） | **8 fail / 10**（通过的是 S1-7、S1-10：基线本来就回 `*` 且本来就没有 ACAC） | **8 fail / 9**（通过的是 S2-7：基线代理路径本就允许 POST/GET/DELETE） |
| **后绿** | **10 / 10 pass** | **9 / 9 pass**（两文件合跑 **19 / 19**，`tsc` rc=0） |
| 既有断言改动 | 无 | 3 处（审计点名 2 处 + **1 处审计清单遗漏**，见 §2.3） |
| 既有回归 | p8 `13/13`、app_backtest `6/6`、auth-b `10/10` 全绿 | 同左 |

开工自证：`b8243f8`（UTC `2026-12-01T17:09:44Z` + 基线 `4ca1a8d`，push 后自检 `CKPT-PUSHED`）。

`git diff --name-only 4ca1a8d..HEAD`（不含本报告提交时）= `worker/src/mcp.ts` + 2 个新测试 + 2 个既有测试；本报告提交只增 `reports/oa-cors-servers-fix-20261202.md`。`src/app/**`、`public/**`、`wrangler.toml`、`package.json` **零改动**。§4 为实跑输出。

---

## 1. 逐条实现对照审计原文（`worker/src/mcp.ts`）

行号核对：任务给的 `cors()` = `:162-173`、入口 `:513`、`_servers` = `:583-585`、403 = `:603-606`、方法检查 = `:586` 在 `4ca1a8d` 上**实测逐行命中，无漂移**。下列括号内为改后行号。

### S1（报告 §7-S1，修 F2 / 残留 S6）

| 审计原文 | 实现 | 位置（改后） | 证据 |
|---|---|---|---|
| ① 默认**不**发 `access-control-allow-origin` | `cors()` 不再无条件写 ACAO；只有在解析出"该回显"的源时才写入 | `cors()` `:257-273` | S1-1（无 Origin ⇒ 200 且 ACAO=null）、S1-2（显式同源 Origin ⇒ 无 ACAO，同源不需要） |
| ② `MCP_PROXY_ORIGIN` 显式配置时**只回显匹配源**，支持逗号分隔白名单 | `mcpCorsPolicy()` 解析逗号分隔（去尾斜杠、逐项 `URL.origin` 归一，解析失败的项**丢弃**=fail-closed）；`allowOriginHeader()` 只回显命中项 | `:192-209`、`:238-250` | S1-5（命中才回显）、S1-6（`app,second` 两项各自命中；第三源 403） |
| ③ `MCP_PROXY_ORIGIN="*"` 保留为逃生阀 | `policy.wildcard` ⇒ 恒回 `*` 且不做 Origin 拒绝 | `:196-199`、`:240`、`:226` | S1-7（`evil.example` + `*` ⇒ 200 且 ACAO=`*`） |
| ④ 请求带 `Origin` 且不匹配 ⇒ **`403 CROSS_ORIGIN_DENIED` 且不调用上游**，照抄 `src/index.js:636-644` 的 `sameOrigin()`，**在 fetch 之前**返回 | `isCrossOriginAllowed()`（缺头 ⇒ 放行，无法解析 `Origin: null`/垃圾值 ⇒ 拒绝，同源 ⇒ 放行，白名单 ⇒ 放行），在 `OPTIONS` 之后、`_token`/`loadMcpServers`/`fetch` **之前**返回 403 | `:223-235`、入口 `:630-638` | S1-3（403 且 `calls.length===0`）、S1-4（`Origin: null` / 垃圾值 ⇒ 403，零调用） |
| ⑤ `OPTIONS` 只对本源/白名单回 204，其余 204 但无 ACAO | `OPTIONS` 分支位置不变（在 Origin 门之前）⇒ 任何源都 204，从不 403；ACAO 仍由同一函数决定 | `:640-642` | S1-8（bare/evil ⇒ 204 无 ACAO；白名单 ⇒ 204 带回显；`*` ⇒ 204 带 `*`）、S1-9（`_servers` 上的预检同样 204） |
| ⑥ 断言**任何**响应都不含 `access-control-allow-credentials` | 代码里从不设置该头（新增注释锁定意图）；测试对文件内全部响应统一断言 | `:265-268`（注释）、S1-10 | S1-10（≥10 个响应逐个断言为 null） |

补充说明（审计未写、实现必需的判定细节）：
- `Origin` 头**缺失**不视为跨源（与 `src/index.js` 的 `sameOrigin()` 一致）——否则 curl / 运维 / 服务端调用会全挂；缺头也不给 ACAO。
- `Origin` 头**存在但不可解析**（`null`、`not a url`）⇒ 拒绝。浏览器沙箱 iframe 会发 `Origin: null`，不能当"没有 Origin"放行。
- 显式**同源** `Origin`（`Origin === new URL(request.url).origin`）放行但不回显 ACAO（同源不需要 CORS，回显只会扩大面）。
- 未配置 `MCP_PROXY_ORIGIN`（= `wrangler.toml` 现状，全文仍无 `MCP_*`）⇒ 同源放行 + 异源 403 + 全局无 ACAO。

### S2（报告 §7-S2，修 F3 + F6）

| 审计原文 | 实现 | 位置（改后） | 证据 |
|---|---|---|---|
| `_servers` 改回 `{ serverCount, origin }`，仅**同源**回 `servers:[...]` | `isExplicitlySameOrigin()` = **必须显式带 `Origin` 且等于本 Worker 源**；否则只回 `{serverCount, origin}` | `:252-255`、`:695-712` | S2-1（匿名 ⇒ `serverCount:2`、`JSON.stringify(body).includes("github")===false`）、S2-2（异源 ⇒ 403，体无 id）、S2-3（同源 ⇒ 全量 `["github","pub"]`）、S2-4（被白名单放行的跨源消费者 ⇒ 仍只给计数，属**有意**比"同源"更窄） |
| 403 体去掉 `servers` 改 `serverCount` | `403 MCP_SERVER_NOT_ALLOWED` → `{ code, error, serverCount }` | `:730-740` | S2-8（`servers===undefined`、`serverCount===2`、`raw` 不含任何 id） |
| 方法检查上移到 `_servers` 之前（只允许 `GET`，其余 405） | 在 `_servers` 分支**内部、返回体之前**加 `GET` 方法门；代理路径原有的 `POST/GET/DELETE` 方法门保持原位（否则会打断主流程） | `:695-702`、原有 `:714-717` | S2-5（`POST` ⇒ 405 且上游零调用）、S2-6（`DELETE` ⇒ 405）、S2-7（`POST /api/mcp/<id>` 仍 200，证明没有误伤代理路径） |

**与审计原文的一处口径解释（明示，不藏）**：审计写"`:586` 方法检查上移到 `_servers` 之前（只允许 GET）"。若把**唯一**的方法检查整体上移并收紧为 GET，代理路径的 POST 会被 405，直接打死主流程。本刀按语义实现为：`_servers` 拥有自己的 GET-only 门（在返回体之前），代理路径保留 POST/GET/DELETE 门（`:714-717` 原位）。行为上完全满足"`_servers` 只允许 GET"这一目标（F6）。

---

## 2. 测试改动清单

### 2.1 新增（两个文件，均为红→绿）

- `tests/oa_mcp_cors_s1_20261202.test.ts`：10 例（§1 表格右列）
- `tests/oa_mcp_cors_s2_20261202.test.ts`：9 例

两文件都被 `tests/run_oa_wave3_full_suite.sh` 的 `find tests -maxdepth 1 -name '*.test.ts'` 自动收进全量（实测全量 321 → 340）。

**运行方式（不新增 runner 脚本，以免超出"变更面"白名单）**：

```bash
OUT=/tmp/oacors-new
./node_modules/.bin/tsc worker/src/mcp.ts worker/src/allowlist.ts worker/src/ratelimit.ts \
  tests/oa_mcp_cors_s1_20261202.test.ts tests/oa_mcp_cors_s2_20261202.test.ts \
  --outDir "$OUT" --rootDir . --target ES2022 --module ESNext --moduleResolution Bundler \
  --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM
printf '{"type":"module"}\n' > "$OUT/package.json" && ln -sfn "$PWD/node_modules" "$OUT/node_modules"
node --test "$OUT/tests/oa_mcp_cors_s1_20261202.test.js" "$OUT/tests/oa_mcp_cors_s2_20261202.test.js"
```

### 2.2 两处**审计点名**的既有断言（按新契约改，与 S2 实现同提交）

**(a) `tests/oa_wave2_p8_backtest.test.ts:334-336`（W5 `_servers`）**

```diff
   const diag = await handleMcpProxy(new Request(`${WORKER}/api/mcp/_servers`), { ...env, MCP_SERVERS: JSON.stringify({ [SERVER_ID]: UPSTREAM }) });
   assert.equal(diag.status, 200);
-  assert.deepEqual(((await diag.json()) as any).servers, [SERVER_ID]);
+  // Audit 1708 §7-S2: an anonymous caller gets a count + origin, not the id list
+  // (the enumeration surface); `servers` requires an explicit same-origin Origin.
+  const diagBody = (await diag.json()) as { serverCount: number; origin: string; servers?: string[] };
+  assert.equal(diagBody.serverCount, 1);
+  assert.equal(diagBody.origin, "env");
+  assert.equal(diagBody.servers, undefined);
```

**(b) `tests/oa_wave3_app_backtest.test.tsx:128-138`（`withMcpProxy` 的 `_servers`）**

```diff
   assert.equal(listed.status, 200);
-  const body = (await listed.json()) as { servers: string[] };
-  assert.deepEqual(body.servers, ["demo"]);
+  // Audit 1708 §7-S2: anonymous callers get the count only; the id list is
+  // returned solely for an explicit same-origin Origin.
+  const body = (await listed.json()) as { serverCount: number; servers?: string[] };
+  assert.equal(body.serverCount, 1);
+  assert.equal(body.servers, undefined);
```

### 2.3 ⚠️ 偏离登记：第 3 处既有断言（审计清单遗漏，实现强制要求）

任务只授权"两处既有断言"，但审计的 grep（`git grep -n "_servers"`）**漏掉了 403 响应的第二出口**在同一测试文件里的断言：

`tests/oa_wave2_p8_backtest.test.ts:274`（用例 `W2 non-allowlisted server returns 403 and is logged`）

```diff
   assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
-  assert.deepEqual(body.servers, [SERVER_ID]);
+  // Audit 1708 §7-S2 also removes the copy of the allowlist from this 403 body
+  // (it was the second enumeration exit); a count is all a caller needs.
+  assert.equal(body.serverCount, 1);
+  assert.equal(body.servers, undefined);
```

理由：审计 §7-S2 第②条（"`403` 体去掉 `servers`，改 `serverCount`"）是本刀的**硬性实现要求**，而 `W2` 正是断言 403 体里带 `[SERVER_ID]`。不改这一行，S2 一落地 p8 就变 `12/13`，与验收 #2（"p8 改后仍全绿"）直接冲突。两处硬约束互相矛盾，本刀选择**改断言并显式登记**（改动仍落在任务已授权的同一文件、同一契约、无任何无关润色），并把该偏离写在这里而不是埋在 commit 里。除此 3 行外，**没有改动任何其他既有测试**。

逐条清点（`git diff 4ca1a8d..HEAD -- tests/` 的 hunk 数 = 3）：
1. `oa_wave2_p8_backtest.test.ts` W2（403 体）— 本次强制新增
2. `oa_wave2_p8_backtest.test.ts` W5（`_servers`）— 审计点名
3. `oa_wave3_app_backtest.test.tsx`（`_servers`）— 审计点名

---

## 3. 回归证据（实跑）

### 3.1 先红（基线 `4ca1a8d`，新测试尚未有实现）

```
$ OUT=/tmp/oacors-red <上节 tsc+node 命令>
TSC_RC=0
# tests 19
# pass 3
# fail 16
```
- S1 文件：`8 fail / 10`（通过 = `S1-7` `*` 逃生阀、`S1-10` 无 ACAC——基线本来就没这两处问题）
- S2 文件：`8 fail / 9`（通过 = `S2-7` 代理路径方法不变）
- 失败用例名：`S1-1,S1-2,S1-3,S1-4,S1-5,S1-6,S1-8,S1-9,S2-1,S2-2,S2-3,S2-4,S2-5,S2-6,S2-8,S2-9`

### 3.2 后绿

```
$ OUT=/tmp/oacors-all2 <同上命令>
TSC_RC=0
# tests 19
# pass 19
# fail 0
```
S1 单独跑（`S1` commit 提交前）：`10 pass / 0 fail`；S2 单独跑：`9 pass / 0 fail`。

### 3.3 回归护栏（改后仍全绿）

```
$ bash tests/run_oa_wave2_p8_backtest.sh   → # tests 13 / # pass 13 / # fail 0
$ bash tests/run_oa_wave3_app_backtest.sh  → # tests  6 / # pass  6 / # fail 0
$ bash tests/run_oa_mcp_auth_b_20261201.sh → # tests 10 / # pass 10 / # fail 0
```
- 审计称 p8 `13/13` ✓、auth-b `10/10` ✓（`tests/oa_mcp_auth_b_failopen_20261201.test.ts` **零改动**）。
- `open` / `degraded` / `denied` 三档矩阵一字未改，用例名逐条：
  - `B1 unset MCP_GATEWAY_TOKEN ⇒ fail-open: call passes with configured credentials`
  - `B2 unset secret + MCP_AUTH_MODE=closed ⇒ 401 with zero upstream calls`
  - `B3 static browser token ⇒ ok: upstream gets configured header, never the gateway token`
  - `B4 secret set + no token ⇒ fail-open degrade (200, credentials stripped, not 401)`
  - `B5 secret set + wrong/expired token ⇒ degraded in open mode, 401 in closed mode`
  - `B6 non-credential entry is untouched by the gate in every mode`
  - `B7 minted token: TTL/scope/server-binding verified; bad ones degrade`
  - `B8 POST /api/mcp/_token: no secret ⇒ open; bad bearer ⇒ 401; good bearer ⇒ short-lived token`
  - `B9 McpClient sends the browser credential; the Worker strips it before upstream`
  - `B10 preflight allows the authorization header (browser sends it now)`
- 实现侧未触碰 `resolveMcpAuth` / `mintMcpToken` / `verifyMcpToken` / `buildUpstreamHeaders` —— 本刀 diff 的 hunk 全在 `cors()` 邻域、入口 Origin 门、`_servers`、403 体四处（`git diff 4ca1a8d..58476da -- worker/src/mcp.ts` 与 `58476da..a182eca` 可分别复核）。

### 3.4 全量（基线数 ↔ 改后数对照）

| 树 | 命令 | tests | pass | fail |
|---|---|---|---|---|
| 基线（`/work/one-agent/oa-cors-base-20261202`，`4ca1a8d` 干净检出，同 sparse + `skills/eslint-rules/scripts` 齐备） | `bash tests/run_oa_wave3_full_suite.sh` | **321** | **321** | **0** |
| 改后（本分支 HEAD） | 同上 | **340** | **340** | **0** |

- 差 = `+19` = 两个新测试文件，**新增失败 0**。
- 与任务给的参考值（main 实测 `314/314`）不同：本次基线实测 `321/321`（审计报告 §7-S5 也记 `321/321`）。差异来自 sparse 目录集——首轮少 `skills/ eslint-rules/ scripts/` 时实测 `316 / 312 pass / 4 fail`（4 个失败全是缺目录导致的模块解析失败与 `skills/` fixture 空，与代码无关），补齐后为 `321/321 fail=0`。以补齐后实测为准，如实登记。

### 3.5 类型检查

```
$ ./node_modules/.bin/tsc -p tsconfig.app.json      → rc=0（无输出）
$ ./node_modules/.bin/tsc worker/src/mcp.ts worker/src/allowlist.ts worker/src/ratelimit.ts \
    tests/oa_mcp_cors_s1_20261202.test.ts tests/oa_mcp_cors_s2_20261202.test.ts --strict ... → TSC_RC=0
```
仓库**没有** worker 侧专用 tsconfig（`tsconfig.json` 的 `include` 仅 `src/**/*.ts`，`tsconfig.app.json` 扩到 `src/**/*.tsx`），因此 worker 侧 typecheck 入口 = 上述 `--strict` tsc（与 `tests/run_oa_wave2_p8_backtest.sh` 同参）。

---

## 4. 变更面（`--stat` 实跑）

### 4.1 代码 + 测试交付面（S1 `58476da` + S2 `a182eca`，实跑）

```text
$ git diff --stat 4ca1a8d..a182eca
 .ckpt-start.txt                       |   6 ++
 tests/oa_mcp_cors_s1_20261202.test.ts | 188 ++++++++++++++++++++++++++++++++++
 tests/oa_mcp_cors_s2_20261202.test.ts | 154 ++++++++++++++++++++++++++++
 tests/oa_wave2_p8_backtest.test.ts    |  12 ++-
 tests/oa_wave3_app_backtest.test.tsx  |   7 +-
 worker/src/mcp.ts                     | 147 ++++++++++++++++++++++++--
 6 files changed, 502 insertions(+), 12 deletions(-)
```

`.ckpt-start.txt`（6 行）是纪律要求的一行开工自证，**在本报告提交中删除**，故交付 HEAD 上已不存在（`4ca1a8d..HEAD` 不显示它）。

### 4.2 交付 HEAD 的净变更面（实跑）

```text
$ git diff --name-only 4ca1a8d..HEAD
reports/oa-cors-servers-fix-20261202.md
tests/oa_mcp_cors_s1_20261202.test.ts
tests/oa_mcp_cors_s2_20261202.test.ts
tests/oa_wave2_p8_backtest.test.ts
tests/oa_wave3_app_backtest.test.tsx
worker/src/mcp.ts
```

`git diff --stat 4ca1a8d..HEAD` 与上面 4.1 相同，只多一行 `reports/oa-cors-servers-fix-20261202.md | <本文件行数> +`（本文件由本次提交追加，行数自指故不抄写）。

白名单核对：只出现 `worker/src/mcp.ts`、两个新测试、两个既有测试、`reports/`。`src/app/**`、`public/**`、`wrangler.toml`、`package.json` **零改动**（不在上面两份输出中）。

---

## 5. 未做项（明示，且均有原因）

| 编号 | 内容 | 状态 | 原因 |
|---|---|---|---|
| **S3** | `?server=` 仅当 pathname 恰为 `/api/mcp` 时生效、拒绝多余路径段（F4） | **未做** | 任务明确划出本刀范围（S3/S4 另开刀）。现状未变：`/api/mcp/<任意串>?server=<id>` 仍覆盖路径段（仍须命中白名单，不构成提权）。 |
| **S4** | 限流键不再信 `x-oa-session`、`_servers`/`_token` 纳入限流（F5） | **未做** | 同上。`worker/src/ratelimit.ts` 零改动。 |
| **S5** | 配 `MCP_GATEWAY_TOKEN`、`src/app/mcp-registry.ts` 的 `authToken` 接线、`srv` 必填（F1） | **未做** | 需用户再拍板（与 C2 直接冲突）。本刀**未配置任何 secret**、未改 `wrangler.toml` 的 `MCP_*`（该文件零改动）、未部署。 |
| 部署 / 合 main | — | **未做** | 交付形态即"单次 push 分支"。 |
| `worker/src/proxy.ts`、`worker/src/schedules.ts`、`src/index.js` 的另三处 `ACAO` | — | **未做** | 审计 §2.2 补充项建议由后续 lane 用同一把尺子过；本刀只 `/api/mcp/*`。 |
| 浏览器层跨源验证（Playwright / 真 Chrome） | — | **未做** | 见 §7。 |

---

## 6. 回滚

回滚点：**`4ca1a8d92b29b2fe1b9281b821b438175bd0c71c`**（`main` 当前头，本分支未合入）。

每条修复可单独 revert（互不依赖代码，S2 依赖 S1 只在其测试文件里断言了 `CROSS_ORIGIN_DENIED`，见下）：

| 目标 | 命令 | 说明 |
|---|---|---|
| 只回滚 S1 | `git revert 58476da` | 恢复 `ACAO` 默认 `*` 与零 Origin 校验；`_servers`/403 收窄仍在。**注意**：`tests/oa_mcp_cors_s1_20261202.test.ts` 会随之删除，S2 测试里那条"异源 `_servers` ⇒ 403 `CROSS_ORIGIN_DENIED`"（`S2-2`）会因缺少 S1 而失败——这是预期的依赖，不是回归。 |
| 只回滚 S2 | `git revert a182eca` | 恢复 `_servers` 全量 id、403 体带 id、`_servers` 不做方法校验；同时把 3 处既有断言改回旧契约，p8/app_backtest 仍全绿。 |
| 全回滚 | `git reset --hard 4ca1a8d`（在临时树上）或丢弃分支 | 分支未合 main，无线上影响。 |
| 运行时不改代码的应急开关（仅覆盖 S1 的"拒绝"面） | 设 `MCP_PROXY_ORIGIN="*"` | 审计 §7-S1 明示的逃生阀：恢复"任意源可调 + ACAO `*`"。**不改配置即维持收窄**（`wrangler.toml` 无 `MCP_*`）。 |

---

## 7. CANNOT-TELL（证据不足，一律登记，不猜）

| # | 不能确定 | 缺什么 | 影响 |
|---|---|---|---|
| 1 | **未验真浏览器**：从异源页面 `fetch("https://<worker>/api/mcp/_servers")` 的最终表现（preflight 后网络层失败？页面报错文本？） | 本刀禁渗透/禁真凭据，且无头浏览器只在租约里跑——本刀**没有**起 Chrome/Playwright。结论基于 CORS 规范语义 + Node 内 `Response` 头事实（`upstreamCalls===0` 已证明**服务端**先拦，不是浏览器拦）。 | 仅影响"浏览器端观感"的表述强度；`403 + 零上游调用` 是服务端事实，不依赖浏览器。 |
| 2 | 线上是否已配 `MCP_SERVERS`（var/KV）、哪些条目带 `headers`；线上是否运行时注入 `MCP_PROXY_ORIGIN` / `MCP_GATEWAY_TOKEN` | 禁止读 secret / 发线上请求；只能确认 `wrangler.toml` 仍**没有** `MCP_*`（本刀未改该文件）。 | 决定"线上是否立刻变成拒绝异源"：若运维侧另行注入了 `MCP_PROXY_ORIGIN`，行为以注入值为准（白名单语义已按"逗号分隔白名单"实现，故注入单值仍兼容）。 |
| 3 | `MCP_SERVERS_KV` 绑定是否真的接到 `env` | 同审计 §9-2，`wrangler.toml` 无第二段 `kv_namespaces`。 | 只影响 `origin` 取值是 `kv` 还是 `env`，不影响本刀语义。 |
| 4 | 真实上游对 `text/plain` JSON 的宽容度（决定"S1 之前 S6 盲写是否真可打"） | 需真实白名单上游做实验，本刀禁止。 | 不影响本刀：服务端 Origin 拒绝已把"跨源盲写"这条路在**网关处**关掉，无需依赖上游。 |
| 5 | `?server=` 是否有仓库外消费者（脚本/扩展） | 仓库内零命中（审计 §3.1/§8.1 已复核）。 | 只影响 S3 能否直接删；本刀未动 S3。 |

---

## 8. 清理登记

- 已删除临时克隆：`/work/one-agent/oa-cors-base-20261202`（基线全量对照用的干净检出）
- 已删除临时构建产物：`/tmp/oacors-*`（`base-p8`、`base-authb`、`base-full`、`base2-full`、`red`、`green`、`s1only`、`s1-p8*`、`s1-authb`、`s2mid`、`all2`、`fix-p8`、`fix-authb`、`final-p8`、`final-app`、`s1-p8b`、`after-full`）
- 已删除临时脚本/中转文件：`/tmp/run_cors.sh`、`/tmp/mcp-final.ts`、`/tmp/p8-edited.ts`、`/tmp/app-edited.tsx`、`/tmp/audit.md`、`/tmp/fetch*.log`、`/tmp/base*.log`、`/tmp/base2-full.log`、`/tmp/red.log`、`/tmp/red-cors-20261202.log`、`/tmp/green.log`、`/tmp/all2.log`、`/tmp/s1only.log`、`/tmp/s1-p8.log`、`/tmp/s2mid.log`、`/tmp/after-full.log`、`/tmp/tsc-app.log`、`/tmp/oa-cors-*` 旧构建目录
- 已停止：全部 `nohup`/后台全量套件进程（`run_oa_wave3_full_suite`、`node --test`）
- 保留：`/work/one-agent/oa-cors-fix-20261202`（本分支工作树，无后台进程；`node_modules` 为本地硬链接副本，已被 `.git/info/exclude` 排除，不入库）
- 未起：`wrangler dev`、miniflare、Chrome/Playwright、任何线上请求

---

## 9. 交付自证

- 交付提交（代码 + 测试 + 本报告）：`4b978ff`（`4b978ff8985f912d5b409f2e8cf1d05c95346ad8`）
- 分支：`oa-cors-servers-fix-20261202`（单分支，未合 main）
- 推送后 `git ls-remote` 自证（实跑输出，见下）：

```text
$ git ls-remote --heads origin oa-cors-servers-fix-20261202
4b978ff8985f912d5b409f2e8cf1d05c95346ad8	refs/heads/oa-cors-servers-fix-20261202
```

- 本行之下为"自证追加提交"（`docs(report): add push/ls-remote self-attestation`），其自身 sha 不在本文件内（自指），`git log -1` 可查；分支 HEAD 即该提交。

未执行：`wrangler deploy`、`gh` 写操作（除 push 分支）、任何 secret 读写、任何线上请求、`cat .git/config`。报告内所有凭据均为测试内显而易见的假值（`Bearer UPSTREAM`、`https://evil.example`）。

OA-CORS-SERVERS-FIX-DONE
