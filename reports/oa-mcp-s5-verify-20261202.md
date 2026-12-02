# OA MCP S5=A 实施后独立复验 — 测试 lane

- 分支: `oa-mcp-s5-verify-20261202`
- 被测头: `oa-mcp-s5-token-gate-20261202 @ 169d135`
- 基线 main: `1048ba0`
- 开工 UTC: 2026-12-02T07:17:17Z
- 实际后端: **pi-remote 执行**（Colab 租约容器，remote 优先）；`PI_PROVIDER=gptload` / `PI_MODEL=deepseek-flash`（免费档）。未落 local。
- 纪律: 仅写 `reports/**` + `tests/api-collection/`; 合成假凭据

## 开工自证（双头实测）

- gateway `https://gptload.stickland.top/v1/models` 无密钥 → `HTTP 401` `0.53s` PASS（注：本机 `:8787` 是另一 lane 的 wrangler，非 pi 网关）
- `ls-remote` 实测: main `1048ba020f5e45a29de7d7efb8b4546ba9f6b914`; 被测 `169d13597a1225e1998e18bb7005df315b33d863` —— 与任务钉死值一致，无漂移
- 克隆: `--filter=tree:0 --no-checkout --no-single-branch --depth 1` + cone sparse(`worker tests src scripts reports`)，`.git` 284K

## V1 谱系与改动面 — PASS（含 1 条登记）

### 双头独立帧位（实测）
- `ls-remote` 开工时: main `1048ba020f5e45a29de7d7efb8b4546ba9f6b914`、被测 `169d13597a1225e1998e18bb7005df315b33d863`
- 与任务钉死值一致，无漂移。`git merge-base` 在 `--depth 1` 部分克隆下为空（shallow 无祖先），改用 `git diff <treeA> <treeB>` 做整树对照，diff 不依赖祖先，结果有效。

### 改动面逐文件登记（`git diff --name-status 1048ba0 169d135`，11 文件）
| 状态 | 文件 | 归类 |
|---|---|---|
| A | `reports/oa-mcp-s5-token-gate-20261202.md` | 报告 |
| A | `tests/oa_mcp_s5_token_gate_20261202.test.ts` | 测试 |
| A | `tests/run_oa_mcp_s5_token_gate_20261202.sh` | 测试 |
| A | `tests/api-testing/f4-driver.mjs` | 测试 |
| A | `tests/api-testing/gateway-host.mjs` | 测试 |
| A | `tests/api-testing/upstream-stub.mjs` | 测试 |
| A | `tests/api-testing/run_f4_lease.sh` | 测试 |
| A | `tests/api-testing/oa-mcp-s5-token-gate-20261202.postman_collection.json` | collection |
| M | `tests/oa_mcp_auth_b_failopen_20261201.test.ts` | 测试（旧契约改写） |
| M | `tests/oa_wave2_p8_backtest.test.ts` | 测试（补 token） |
| M | `worker/src/mcp.ts` | 实现（唯一） |

- `src/**`、其它 `worker/**` 零改动。改动面落在「实现 1 + 测试 + collection + 报告」，符合预期。
- 登记：两个**既有**测试被修改（`oa_mcp_auth_b_failopen` 的 B1/B4/B5/B9 改写为更强断言；`oa_wave2_p8_backtest` 补 `MCP_GATEWAY_TOKEN`）。语义未被削弱（B6 无凭据 fail-open 未改），V6 用全量套件复核。

### 门条件源码行对照（169d135 `worker/src/mcp.ts`）
- L902-905：`const attachesCredentials = Boolean(entry.headers && Object.keys(entry.headers).length > 0);` —— 仅**非空** header map 触发；`normalizeEntry` (L478-489) 只在 `Object.keys(headers).length` 非零时才挂 `headers` 字段，故配置 `"headers": {}` 的条目连 `entry.headers` 都不存在，双重不触发。
- L906-928：命中后 `resolveMcpAuth`，`denied` 立即返回固定 401 体，`bytes: 0`，**在 open upstream socket（L1001）之前 return** → 零上游字节。
- L1004：`headers: buildUpstreamHeaders(request, entry, !attachesCredentials || authState === "ok")` —— 仅 `ok` 才 `includeConfigured=true`。
- L337：`export type McpAuthState = "ok" | "denied";` —— 无 `open`/`degraded`。
- grep 截断输出：`worker/src/mcp.ts` 内 `open/degraded` 残留仅 (a) L334 注释，(b) L775/785 `POST /api/mcp/_token` 在 secret 未配且 mode≠closed 时回 `{auth:"open",token:null}`（**令牌签发端点**的既有契约，非调用路径的 McpAuthState）；调用路径无 open/degraded 分支。
- 登记（非 FAIL）：`_token` 端点仍读 `MCP_AUTH_MODE`，属 1977 声明的「env 契约不变」，与 S5=A 调用路径隔离。
## 进度
- [x] V1 谱系与改动面
## V2 红基线（main 1048ba0）— PASS
独立断言文件 `tests/api-collection/s5-verify-baseline.test.ts`，用 `git show 1048ba0:worker/src/mcp.ts` 在 /tmp 临时树编译运行（不 checkout main）。
- V2.1 secret 未配 + 匿名 + 带凭据条目 → **200**，spy `sawConfigured=true` —— 旧 fail-open 泄漏面**真实存在**（匿名调用导致配置上游凭据被附加）。
- V2.2 无凭据条目匿名 → 200，正常转发。
- V2.3 secret 已配 + 无 token → 200 degraded（剥离凭据但调用继续，说明旧 `degraded` 是静默放行）。
结果 `3/3 pass`，红基线成立。

## V3 绿侧矩阵（169d135，自写断言）— PASS
`tests/api-collection/s5-verify-green.test.ts`，**不复用 1977 的 S5-1..9**。结果 `9/9 pass`。
| 用例 | 断言 | 结果 |
|---|---|---|
| V3.1 匿名+凭据条目 | 401、`x-oa-mcp-auth: denied`、`calls.length=0`、体仅 `{code,error}` | PASS |
| V3.2 八种拒绝因（匿名/无 secret/有 token 无 secret/坏签名/过期/错 scope/错 srv/垃圾 token） | 原始体 sha256 **全等**；体不含上游凭据/网关 token；服务端 log 的 `authReason` 覆盖 `token_missing/gateway_token_unconfigured/token_signature/token_expired/token_scope/token_server/token_format` | PASS |
| V3.3 有效签名 token | 200、`x-oa-mcp-auth: ok`、`sawConfigured=true` 且 `sawGatewayToken=false` | PASS |
| V3.4 长期静态 token | 200、附加配置凭据、网关 token 不出站 | PASS |
| V3.5 无凭据条目匿名 | 200、上游无 Authorization（fail-open 不变） | PASS |
| V3.5b `headers:{}` 条目匿名 | 200、不被门控（空 map 不触发） | PASS |
| V3.6 `GET /api/mcp/_servers` 匿名 | 200、不泄漏配置 header 值 | PASS |
| V3.7 secret 未配 | 仅凭据条目翻 401（零上游）；无凭据仍 200 | PASS |
| V3.8 无凭据条目 | 不冒领 `x-oa-mcp-auth` | PASS |

## V4 消融（临时副本，不入仓）— PASS
| 消融 | 预期 | 实测 |
|---|---|---|
| 关拒绝分支（`if (false && decision.state === "denied")`） | V3 匿名项变红、上游被调用 | V3.1 `expected 401 actual 200`、V3.2/V3.7 红，`6/9 pass` |
| 拒绝体改泄漏原因（`error: decision.reason`） | byte-identical 断言变红 | 仅 V3.2 红，`8/9 pass`，sha 对照打印两串不同 sha |
| 还原 | 复绿 | `9/9 pass` |

## V5 API Testing MCP 真 HTTP（wrangler dev --local）— PASS
- 工具：`@cocaxcode/api-testing-mcp@0.14.3`，stdio 单实例（未在控制面跑）。
- 被测真实入口：最小 `withMcpProxy` Worker（`wrangler dev --local`），上游 `https://httpbin.org/headers` 回显请求头，因此「配置凭据是否被附加」可在真实 HTTP 响应体直接观察。
- 结果 **8/8 PASS**：
| 项 | 结果 |
|---|---|
| V5.1 匿名+凭据条目 `assert` 3 条 | 401 / `MCP_AUTH_REQUIRED` / `x-oa-mcp-auth: denied` PASS |
| V5.2 有效 token `assert` 4 条 | 200 / ok / 上游 `Authorization: Bearer S5-VERIFY-UPSTREAM-PLACEHOLDER` / `X-Tenant: s5verify` PASS |
| V5.3 错 token `assert` 2 条 | 401 PASS |
| V5.4 无凭据条目匿名 `request` full | 200、上游无 Authorization PASS |
| V5.5 `diff_responses` 匿名 vs 错 token | `✅ IDÉNTICAS` PASS |
| V5.6 `flow_run` 匿名拒→带 token 通→错 token 拒 | 状态序列 `[401,200,401]` PASS |
| V5.7 `load_test` 5 并发 | p50=324.05ms p95=413.78ms，5×200 PASS |
| V5.8 collection/env/Postman 导出 | 5 requests PASS |
- 一键复跑：`bash tests/api-collection/run_s5_verify_http.sh`（默认 8801；隔离端口 8803 复跑实测 `port 8803 closed`、rc=0，且清掉残留 wrangler 进程）。登记：8801 在我方释放后立即被另一 lane（`lane-57a-verify-20261202T0730Z`）占用，非本 lane 残留。
- collection 路径：
  - `tests/api-collection/api-testing-atm/collection.json`（`{{GATEWAY_TOKEN}}` 占位符）
  - `tests/api-collection/api-testing-atm/s5verify.env.json`
  - `tests/api-collection/postman/oa-mcp-s5-a-verify.postman_collection.json`
- **DB：CANNOT-TELL**（无 D1 binding，日志回退 `D1_LOG_NO_DB`），不宣称 DB 一致。

## V6 回归（双头对照）— PASS
| 门 | 基线 `1048ba0` | 被测 `169d135` | 判定 |
|---|---|---|---|
| `run_oa_wave3_full_suite.sh` | 433 / 432 / 0 / 1 | **442 / 441 / 0 / 1** | 新增 9 例全部通过，`not ok` 两侧均 0 → 零新增失败 |
| `tsc -p tsconfig.app.json` | rc=0 | rc=0 | PASS |
| `tsc -p tsconfig.json --noEmit` | rc=0 | rc=0 | PASS |

A4 面 6 blob（`git rev-parse <rev>:<path>`）全部 SAME：
`secret-sink.ts 2544f423`、`secret-redaction.ts 026d358e`、`secret-vault.ts 9204f4a6`、`sessionStore.ts f7eec0ac`、`oa_a4_secret_seen_eviction.test.ts 2bc56ca5`、`run_oa_a4_secret_seen_eviction.sh 6c03e681`。
`MAX_FRAGMENT_SECRET_LENGTH = 128` 与 `const CREDENTIAL_SHAPES` 两行合取 sha256 两侧同为 `096fbfda2caa920e…`（未动）。

## 双头漂移登记（终验）
- 被测头 `oa-mcp-s5-token-gate-20261202`：开工 `169d135` → 终验 `169d135`，**未漂移**。
- 基线 main：开工 `1048ba0` → 终验 `77a019ecc82952086cedd5945cd8b319c0f3f9ff`，**漂移**（57A 合入刀同轮推进）。本 lane 所有基线对照仍固定用任务钉死的 `1048ba0`，未改测头。

## 判定
- 六项 **V1–V6 全 PASS，无 FAIL/BLOCKED**。
- **S5=A 可封板**：单点门只守「附加凭据」一步，其余 fail-open 不变；拒绝为固定 401 `MCP_AUTH_REQUIRED` + 零上游字节；八种拒绝因 body 逐字节同；`{}`/无凭据/`_servers` 均 200；有效 token 才附加配置凭据且网关 token 不出站；消融可红可绿；全量套件零新增失败、双 tsc rc=0、A4 六 blob 与 128/CREDENTIAL_SHAPES 未动。
- **可排合入，但需注意合入序**：终验时 main 已被 57A 推进到 `77a019e`，合入前应把 `169d135` rebase/重放到新 main 并复跑本报告 V3/V6（本 lane 只对 `1048ba0` 基线负责，不宣称对 `77a019e` 零冲突）。
- 未做边界：DB 效果 CANNOT-TELL；V5 上游依赖公网 httpbin；未验证真实 Cloudflare 隔离环境（仅 `wrangler dev --local`）；未做浏览器端 UI 联调；未对 `77a019e` 新 main 重跑。

## 进度
- [x] V1 谱系与改动面
- [x] V2 红基线
- [x] V3 绿侧矩阵
- [x] V4 消融
- [x] V5 API Testing MCP 真 HTTP
- [x] V6 回归

OA-MCP-S5-VERIFY-DONE
