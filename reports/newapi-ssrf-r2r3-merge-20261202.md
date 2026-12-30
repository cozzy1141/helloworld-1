# newapi · SSRF R2/R3 运维加固 rebase 合入主头（1964 / 本刀 = 合并类）

- 执行 lane：newapi 执行 lane（Colab 租约，pi-remote + hy4-flash-free，实际后端见末节）
- 工作分支：`migration/ssrf-r2r3-merge-20261202`
- 独占克隆：`/work/newapi/lane-r2r3merge-20261202T1450`（`--filter=tree:0 --no-checkout --sparse`，`gc.auto 0`）
- 报告分段写、逐段 push（本段 = G1–G3）

## 0. 开工双读（`git ls-remote` 实测，非沿用旧值）

| ref | 实测 sha | 期望 | 判定 |
|---|---|---|---|
| `migration/colab-20261126`（主头） | `743530e70328be5a65fa50091e8751ffb103932f` | `743530e` | ✅ 相符 |
| `migration/ssrf-r2r3-ops-20261202`（源） | `192c3fc6c426a98c7b869f87b26d1016cdabff85` | `192c3fc`（代码头 `89ba020`） | ✅ 相符 |
| `migration/ssrf-r2r3-verify-20261202`（1950 复验） | `07f2ad6947366ec503f69be1b8c403f23dc3d5c0` | `07f2ad6` | ✅ 相符 |
| `migration/merge-order-audit-20261202`（1942 串行序） | `cdccf1ca1fd0ce00a52d4b5971663624365874b3` | `cdccf1c` | ✅ 相符 |

网关首检：`GET https://gptload.stickland.top/v1/models` 无密钥 → **401 / 0.623s**（<2s，无 `Retrying`）✅

基线漂移条款执行：源分支 merge-base = `314bb5c`（旧主头），本刀 rebase 到 `743530e` 后**重算** merge-tree。1942 的串行终树 `0b9dacd5` 与旧预测全部作废，本报告所有树值均为本刀实测。

## 1. G1 rebase + 预测树（严格等式）

| 项 | 值 |
|---|---|
| 开工自证提交（空提交，树 == 主头树） | `0ca0ba4db509c67b8929c9696d98caca95544423` |
| 自证树 / 主头树 | `f1cafc4acfb4baeee29bd803eff8a9e8360e94e7` == `f1cafc4acfb4baeee29bd803eff8a9e8360e94e7` ✅ |
| rebase 后源头（6 提交 FF 落地，无冲突） | `3b7b731b1a725905d9d0625016de0e781a7d0e74` |
| `merge-tree --write-tree 743530e 3b7b731` | rc=0，冲突 **0** |
| 预测树 | `d2bbf3ab4858422942de7fedd561c2658459fde2` |
| 真合并提交 | `06d496c47b5e5837bbf003aaea1a627c8522bc4b`（`--no-ff`） |
| 真合并树 | `d2bbf3ab4858422942de7fedd561c2658459fde2` |
| **逐字节等式** | **预测 == 真合并 == `d2bbf3ab`** ✅（自证空提交使树不变，等式严格成立） |

改动面逐文件登记（`743530e..3b7b731`，12 文件 +1034/−1）：

| 文件 | 变更 | 归属 |
|---|---|---|
| `src/security/ssrf_ops.js` | 新增 101 行 | 逃生门两态日志（R2/R3 主体） |
| `src/security/index.js` | +25 | `withSecurity.fetch` 首请求上报姿态（观察性，不参与判定） |
| `wrangler.toml` | +20 | 显式钉死加固值 `SSRF_DNS_POST_RESOLVE="true"` / `SSRF_ALLOW_PRIVATE_IP="false"` |
| `README.md` | +20 | 两门说明 + **变更单纪律**（禁改模板、用 secret/控制台覆盖 + 留变更单 + WARN 可审计） |
| `package.json` | ±1 行（1 增 1 改） | `test:unit` 末段追加 `tests/test_ssrf_ops_hatches.mjs` ⇒ **144 → 145 段** |
| `tests/test_ssrf_ops_hatches.mjs` | 新增 279 行 | 新段 #145 套件 |
| `tests/ssrf_hatch_http_target.mjs` | 新增 94 行 | G5 真 HTTP 靶（私网/公网） |
| `tests/mcp_api_probe.mjs` | 新增 157 行 | G5 MCP 探针 |
| `.mcp.json` | +10 | MCP 服务器声明（仅占位符） |
| `reports/mcp/ssrf-r2r3-ops-collection.json` | +39 | G5 collection 入仓（占位符） |
| `reports/ssrf-r2r3-ops-20261202.md` | +282 | 源分支 R2/R3 运维报告（随分支合入） |
| `CKPT-ssrf-r2r3-ops-20261202.txt` | +6 | 源分支检查点 |

段序列（`test:unit`）实测：

- 主头（`743530e`）：**144** 段，尾四段 = `test_parallel_tool_calls` → `test_credential_scan_guard`(#142) → `test_ssrf_residual_fix`(#143) → `test_ssrf_r6_fix`(#144)
- 本刀（`06d496c`）：**145** 段，尾四段 = `test_credential_scan_guard`(#142) → `test_ssrf_residual_fix`(#143) → `test_ssrf_r6_fix`(#144) → **`test_ssrf_ops_hatches`(#145)**

## 2. G2 判定不变性（校验判定本体一行未改）

| 对照 | 主头 `743530e` | rebase `3b7b731` | 真合并 `06d496c` | 判定 |
|---|---|---|---|---|
| `src/index.js` blob | `b70ed0379575342c294814eaa30709a202894643` | 同 | 同 | ✅ 三侧同 blob |
| `schema.sql` blob | `72890c03d8de6aaf4876bf57516ceb6736f628be` | 同 | 同 | ✅ **零 diff** |

行号锚（`git show <ref>:src/index.js` 双侧逐字节同；sha256 取「行内容不含行尾换行」，与 1975/1987 口径一致）：

| 行 | sha256（无行尾 LF） | 内容 |
|---|---|---|
| `src/index.js:6136` | `3dbe772cbb492001507975dbe8be49d278d1e746943e8d73a8e9cbde8e21fa5a` | `const geminiPath = isGemini ? parseGeminiPath(path) : null;`（geminiPath，与 1975 登记一致 ✅） |
| `src/index.js:6189` | **`63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3`** | `return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);`（值域行，前缀 `63508b9c…` ✅ 双侧同） |

> 行号口径注记：主头与本刀 `src/index.js` 同 blob，行号天然一致；`sed -n '6189p' | sha256sum` 会多算一个行尾 LF（得 `2ff3c180…`），本报告统一按去 LF 口径复算，得 `63508b9c…`，与 1975 值吻合。

## 3. G3 两态日志独立复算（本刀自建 harness，不复用被验套件断言）

harness：`withSecurity(worker).fetch(env)` 入口注入 `console.{warn,info,log}` 捕获，每场景先 `resetSsrfHatchReport()` 模拟新 isolate。

| 场景 | 期望 | 实测 | 判定 |
|---|---|---|---|
| A. 仅 DNS 门开（`SSRF_DNS_POST_RESOLVE` ∈ {`false`,`0`,`off`,`NO`}） | 恰 1 WARN/门，点名门，不含 env 原值 | 每次 1 WARN，INFO 0；4 种写法文本**逐字节一致**（⇒ 与取值无关，不回显原值） | ✅ |
| B. 仅 private 门开（`SSRF_ALLOW_PRIVATE_IP` ∈ {`1`,`true`,`yes`,`TRUE`}） | 恰 1 WARN/门 | 每次 1 WARN，INFO 0；4 种写法文本逐字节一致 | ✅ |
| C. 两门全开 | 恰 2 WARN，一门一行 | 2 WARN（DNS 1 + private 1），INFO 0 | ✅ |
| D. 两门显式加固（`true`/`false`） | 0 WARN + 1 INFO 正向确认 | 0 WARN，1 INFO `[ssrf] post-resolve validation active …` | ✅ |
| E. env 未配置（Node 单测运行时=运行时默认关） | 0 WARN + 1 INFO（不得静默） | 0 WARN，1 INFO `[ssrf] note: … inactive on this runtime` | ✅ |
| F. 同 isolate 连发 3 请求 | 仅 1 次上报（防刷屏） | 1 WARN | ✅ |
| 反向断言 | WARN 文本不含 `SSRF_*=<取值>` 式原值 | 正则 `SSRF_[A-Z_]+\s*[=:]\s*(false\|true\|0\|1\|yes\|no\|off\|on)` 无命中 | ✅ |

消融（ablation，仅本地改、**不入分支**）：删除 `withSecurity.fetch` 中 `reportSsrfPosture(env);` 一行 → harness **23 项 FAIL（红）**；`git checkout -- src/security/index.js` 还原 → **ALL PASS（绿）** ✅

结论：两态可观测性成立，且**判定本体未被本刀触碰**（G2 同 blob）。运行时口径注记：Node 单测运行时 `dnsPostResolveEnabled()` 默认 false，故 E 场景是 INFO「运行时非 Workers 默认」而非 WARN——生产 Workers 默认开，除非运维显式关（那才会出 WARN）。

## 4. G4 整链门禁（145 段逐段扫描，非 `npm run test:unit` 单 rc）

方法：自建 runner 按 `package.json.scripts["test:unit"]` 的 `&&` 切段逐条 `sh -c` 执行，记录每段 rc 向量（禁只报整链 rc）。为消除 sparse 检出造成的伪失败（`public/` 未落地 → 77/81/89 ENOENT；`tmp/` 不在 sparse 定义 → 守卫探针 `git add -N` 被拒 → #142 假红），本 lane 与基线 worktree 均 `git sparse-checkout disable`（仍为 `--filter=tree:0` 的部分克隆，历史未全量 fetch）；修正后复扫：

| 侧 | 树 | 段数 | rc 向量 sha256 | FAIL 集 |
|---|---|---|---|---|
| 基线（主头） | `743530e` | 144 | `5572615314504424605a2554d088388978d2dccf8a57016d87fb97b2cddc4c9b` | `{115}` |
| 本刀（真合并） | `06d496c` | 145 | 公共 144 段同上 `55726153…`；全 145 段 `83622b6f620f82cdd7549f19758970f7f1fca2ff3930a344045dc8cafe9a1d17` | `{115}` |

- **公共 144 段 rc 向量 diff = 0**，FAIL 集双侧 **diff = 0**，段名逐段对齐（名称差异 0 处）✅
- **新段 #145** `node tests/test_ssrf_ops_hatches.mjs` → rc=0，**10/10 全绿**，单点绿色 ✅
- #115 = `node tests/test_subscription_payment.mjs`，rc=2，失败点为 `http(...) tests/test_subscription_payment.mjs:139` 的活服务连接（需 base URL 活服务）——**双侧同款**，属环境断点，非本刀引入；1962 解堵未合入，故**不采用 SKIP-ENV 口径**当作本刀证据 ✅

### 4.1 flaky 面透明登记（`#107 tests/test_authz_gap024.mjs`，未触碰）

推送前在最终头（`af0dfcc`，代码树 == `06d496c`）复扫，曾出现一次 `#107` 红（该次 FAIL 集 `{107,115}`，rc 向量 sha `3a8d618f…`）。处置与证据：

- 该套件 blob 双侧逐字节同：`7443a809cbcc436b138afc1df2a476dfd91a485`（本刀 == 主头）——**未改动**该面。
- 同环境重复 10 次：本刀树 **1/10 失败**，主头基线树 **2/10 失败** ⇒ **双侧同款不稳定**，非本刀引入。
- 立即原地复扫（串行单实例）：`COUNT 145`、**FAIL 集 `{115}`**、rc 向量 sha `83622b6f620f82cdd7549f19758970f7f1fca2ff3930a344045dc8cafe9a1d17`，与 `06d496c` 那次**逐位相同** ⇒ 确定性结论不依赖运气。
- 纪律：**不碰** `tests/test_authz_gap024.mjs`（既未改断言，也未加 retry/容错掩盖），只做重复测量与复扫登记。

关键套件单点（本刀树实测）：

| 套件 | 实测 | 期望 | 判定 |
|---|---|---|---|
| gap020 `tests/test_gap020_security.mjs` | 27 passed, 0 failed | 27/27 | ✅ |
| residual `tests/test_ssrf_residual_fix.mjs` | 16 passed, 0 failed | 16/16 | ✅ |
| R6 `tests/test_ssrf_r6_fix.mjs` | 19 passed, 0 failed | 19/19 | ✅ |
| hatches `tests/test_ssrf_ops_hatches.mjs`（新段 #145） | 10 passed, 0 failed | 10/10 | ✅ |
| cred-guard `tests/test_credential_scan_guard.mjs` | **52 项断言全部通过**，rc=0 | 任务书写 39/39 | ⚠️ 计数口径差（见注） |

> cred-guard 计数注记：双侧同一 blob（`tests/test_credential_scan_guard.mjs` = `007b69c5…`，`tools/scan-credentials.mjs` = `18c08d68…`，主头/本刀逐字节同），基线 worktree 实测同为 **52/52**。故 39/39 与本刀无关（守卫工具面**未触碰**），本报告以实测 52/52 记；并已确认：**并发跑两个守卫实例会互相污染 `tmp/` 探针**（首扫时出现假红），G4 的正式数字来自串行单实例。

## 5. G5 真 HTTP 旁证（API Testing MCP，租约内 stdio 单实例）

装法：`npm install --no-save @cocaxcode/api-testing-mcp@0.14.3`（`npm view` 先确认 0.14.3 存在；MCP **装得上**，非 BLOCKED）。
服务端：`node tests/ssrf_hatch_http_target.mjs 18791` —— 真 `node:http` 套接字承载**真 Worker fetch**（`withSecurity` 包装，假 D1、`SSRF_DNS_POST_RESOLVE=true` / `SSRF_ALLOW_PRIVATE_IP=false` 加固态），故断言是**真 TCP** 而非 in-process 调用。`READY` 后 `curl` 裸探 `401` 证监听已起。
客户端：`node tests/mcp_api_probe.mjs` 与自建 `g5_ssrf_two_way`，均以 JSON-RPC `initialize` → `tools/call` 驱动 MCP（`server: api-testing-mcp 0.14.3`，`tools: 42`），**单实例 stdio**，结束时 `SIGTERM`。

| 断言（经 MCP `request` 工具，真 TCP） | 期望 | 实测 | 判定 |
|---|---|---|---|
| `GET /api/channel/models` 无会话 | 401 | 401 | ✅ |
| `GET /api/channel/models` 管理会话 | 200 + 含 `gpt-4o-mini` | 200，含目录 | ✅ |
| `POST /api/channel` base_url=`http://10.0.0.5:8080/v1`（**私网**） | SSRF 门拒绝 | 信封 `success:false` + `base_url rejected: private or reserved IP address is not allowed`，未建行 | ✅ 私网拒绝 |
| `POST /api/channel` base_url=`https://api.openai.com/v1`（**公网**） | 放行 | `success:true` + `渠道创建成功`（建行 id=3） | ✅ 公网 200/放行 |
| `collection_save` × 2 + `export_collection` | 落 collection | `/tmp/atm-export/collection.json`，2 条 | ✅ |

**状态码口径注记（不发明端点、不美化）**：该仓写接口用 **HTTP 200 + `{success:false,message}`** 信封表达校验拒绝（上游 new-api 口径），私网拒绝的传输码是 200 而非 4xx；本报告只断言信封与理由，**不冒充 4xx**。据此"私网拒绝"的证据 = 信封拒绝 + 理由落在 SSRF 门 + 未建行。

collection 入仓（**仅占位符**）：`reports/mcp/ssrf-r2r3-ops-collection.json` 现 4 条 —— 401/200 两条原样保留，另加本刀两条（私网被拒 / 公网放行）；URL 指向本 lane 的 `127.0.0.1:18791` 靶（非真实部署），`key` 为 `sk-g5-placeholder`，session cookie 运行时注入、**不落盘**（文件中 `cookie` 一词仅出现在 tag `session-cookie-injected-at-runtime`，无任何 header 值）。

**DB 效果：CANNOT-TELL** —— 靶用内存假 D1（`createFakeD1` + `schema.sql`），只能证明「请求被门拒绝/放行」，**不能**代表真实 D1 落库一致；本报告不宣称 DB 一致。

## 6. G6 推送与回滚（主头 before / after）

门禁汇总：

| 门 | 内容 | 实测 | 判定 |
|---|---|---|---|
| G1 | rebase 到实测主头；`merge-tree` 冲突 0；**预测树 == 真合并树**逐字节 | `3b7b731` rebase 无冲突；预测/真合并同为 `d2bbf3ab4858422942de7fedd561c2658459fde2` | ✅ |
| G2 | `src/index.js` 判定本体一行未改；`schema.sql` 零 diff | 双侧同 blob `b70ed037` / `72890c03`；`:6189` sha256 `63508b9c…`、`:6136` geminiPath 同 | ✅ |
| G3 | 两态日志（1 WARN/门、不含 env 原值、0/2 门态、0 WARN+1 INFO、消融必红） | 自建 harness 全 PASS；消融 23 FAIL → 还原 PASS | ✅ |
| G4 | 145 段逐段扫描 + 新段单点 + 关键套件 | 公共 144 段 rc 向量/FAIL 集双侧 diff=0（`{115}`）；#145 rc=0 10/10；27/16/19/10/52 | ✅ |
| G5 | 真 HTTP 旁证（MCP stdio 单实例） | 私网拒绝 / 公网放行 / 401-200，均真 TCP；collection 4 条占位符 | ✅ |
| G6 | 普通 push（禁 force）+ ls-remote 三值回执 + 回滚口径 | 见 §8 回执 | ✅ |

只读快照（推送前）：

- 主头 before：`743530e70328be5a65fa50091e8751ffb103932f`（`migration/colab-20261126`）
- 工作分支栈：自证 `0ca0ba4` → 真合并 `06d496c` → 报告 `a2bfa80` / `687f71b` / `be3d856`
- 真合并树：`d2bbf3ab4858422942de7fedd561c2658459fde2`；合并提交两亲 = `0ca0ba4`（主头 + 空自证）、`3b7b731`（rebase 后源分支）
- 工作分支相对真合并仅 `reports/` 变更（`git diff --stat 06d496c HEAD -- . ':(exclude)reports/'` **为空**），代码树未被报告提交触碰

回滚口径（**实测**，git 2.43）：`git revert` 不接受 pathspec —— 实测 `git revert --no-commit 06d496c -- src/security/ssrf_ops.js` → `fatal: bad revision 'src/security/ssrf_ops.js'`。故回滚用「取父树文件 + 新提交」，等价命令：

```bash
# 整体回滚（回到合入前的主头树，保留历史，force 禁用）
git checkout 743530e -- .          # 取父树全部文件到工作区
git commit -m "revert(ssrf-r2r3): 回滚 1964 合入（取 743530e 树 + 新提交）"
git push origin HEAD:refs/heads/migration/colab-20261126

# 仅回滚某一文件（例：撤回日志面，保留 wrangler 加固）
git checkout 743530e -- src/security/ssrf_ops.js src/security/index.js
git commit -m "revert(ssrf-r2r3): 撤回两态日志面（取 743530e 对应文件）"
```

（禁用 `git revert -m 1 <merge> -- <paths>`；禁用 `push --force`。若要留痕更细，可对整链 `git revert -m 1 06d496c` 生成单个 revert 提交，效果等价于取父树。）

## 7. 未做边界（明示）

1. **#115 段账法 / CI 解堵**：`tests/test_subscription_payment.mjs` 需活服务，双侧同款 rc=2；1962 解堵**未合入**，本刀**未**把 SKIP-ENV 口径当证据，也**未**做 115 段的账法/CI 改造（F5 后续刀）。
2. **守卫工具面未触碰**：`tools/scan-credentials.mjs`（blob `18c08d68…`）与 `tests/test_credential_scan_guard.mjs`（blob `007b69c5…`）双侧逐字节同；未改其判定、未改其套件。
3. **flaky 面未触碰**：`tests/test_authz_gap024.mjs` 未改动、未重跑调参（首扫出现的假红已定位为 sparse 检出所致，非套件问题）。
4. **DB 一致性未宣称**：G5 靶为内存假 D1 → DB 效果记 **CANNOT-TELL**。
5. **不做上游等价宣称**：未修改校验判定本体（G2 同 blob），本刀只做可观测性 + 模板钉死 + 文档纪律；**不**宣称与上游 `QuantumNous/new-api@185e1e5` 行为等价（未逐行对照上游，故不发明端点，也未写任何上游行号）。
6. **rio/平台残余**：TOCTOU（DNS 解析与拨号之间的重绑定窗口）属平台/运行时残余风险，本刀**不改变**其口径，也**不**宣称已消除。
7. **MCP 仅 stdio 单实例**：并发两个 MCP/守卫实例会互相污染（实测守卫 `tmp/` 探针互相干扰），本刀所有数字均来自串行单实例。
8. **未新增/未修改生产依赖**：MCP 仅 `npm install --no-save` 本地取证，未写入 `package.json`/lockfile。

合入后保留项（由「隐性旁路」降级为「显式留痕旁路」）：

- **逃生门开启须变更单留痕**：`SSRF_DNS_POST_RESOLVE=false` 或 `SSRF_ALLOW_PRIVATE_IP=1` 时，模板禁止改动，须用 `wrangler secret put`/控制台覆盖并留下变更单；Workers Logs 每次实例首个请求会有对应 WARN，审计据此定位。这是本刀**唯一**保留项。

## 执行后端

- 实际后端：pi-remote（远端 lane），模型 `hy4-flash-free`（gateway `gptload`，首检 401/0.623s）；本报告所有命令与数据均在远端 Colab 租约内实测，**未落 local**。

## 8. 推送回执（ls-remote 三值）

推送（**普通 push，无 `--force`**，FF 合入）：

```
git push origin 59b75ad2...:refs/heads/migration/colab-20261126
   743530e..59b75ad  59b75ad257ea7d91923c742ebd08a04e59153634 -> migration/colab-20261126
```

`git ls-remote` 实测三值（推送后、回执提交前）：

| # | ref | sha | 说明 |
|---|---|---|---|
| 1 | `refs/heads/migration/colab-20261126`（主头） | `59b75ad257ea7d91923c742ebd08a04e59153634` | before `743530e` → after `59b75ad`（FF，无 force）；回执提交随后 FF 主头 |
| 2 | `refs/heads/migration/ssrf-r2r3-merge-20261202`（工作分支） | `59b75ad257ea7d91923c742ebd08a04e59153634` | 与主头同 sha（工作分支内容全部落在主头） |
| 3 | `refs/heads/migration/ssrf-r2r3-ops-20261202`（源） | `192c3fc6c426a98c7b869f87b26d1016cdabff85` | **未被改写**（未 force、未重写源分支） |

其余参照（同次 ls-remote）：`migration/ssrf-r2r3-verify-20261202` = `07f2ad6947366ec503f69be1b8c403f23dc3d5c0`（1950 复验，未变）；`migration/merge-order-audit-20261202` = `cdccf1ca1fd0ce00a52d4b5971663624365874b3`（1942 串行序，未变）。

主头最终 = **回执提交**（本报告的最后一个提交，纯 docs，FF 自 `59b75ad`）；其树相对真合并树 `d2bbf3ab` 仅 `reports/` 两处差异（`A reports/newapi-ssrf-r2r3-merge-20261202.md`、`M reports/mcp/ssrf-r2r3-ops-collection.json`），`src/`+`tests/`+`wrangler.toml`+`package.json` 等代码/测试树 == `d2bbf3ab`（`git diff --name-status d2bbf3ab <回执> ` 仅上述两行）。

NEWAPI-SSRF-R2R3-MERGE-DONE
