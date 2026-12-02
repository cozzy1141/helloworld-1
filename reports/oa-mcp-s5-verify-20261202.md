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
- [ ] V2 红基线
- [ ] V3 绿侧矩阵
- [ ] V4 消融
- [ ] V5 API Testing MCP 真 HTTP
- [ ] V6 回归
