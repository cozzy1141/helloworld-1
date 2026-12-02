# OA MCP S5=A 实施后独立复验 — 测试 lane

- 分支: `oa-mcp-s5-verify-20261202`
- 被测头: `oa-mcp-s5-token-gate-20261202 @ 169d135`
- 基线 main: `1048ba0`
- 开工 UTC: 2026-12-02T07:17:17Z
- 实际后端: pi-remote (Colab 租约) / model deepseek-flash-free 路径
- 纪律: 仅写 `reports/**` + `tests/api-collection/`; 合成假凭据

## 开工自证（双头实测）

- gateway `https://gptload.stickland.top/v1/models` 无密钥 → `HTTP 401` `0.53s` PASS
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

## 进度
- [x] V2 红基线
- [x] V3 绿侧矩阵
- [x] V4 消融
- [ ] V5 API Testing MCP 真 HTTP
- [ ] V6 回归
