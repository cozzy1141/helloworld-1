# GAP-024 / 025 / 026 P1 降级项整改报告

**范围**：仅处理 `reports/queue-audit-20261129.md` 中三项 P1 的 PARTIAL 判定；不合并到 `main`，不改动其它 GAP 的实现结论。
**起点**：分支 `migration/colab-20261126` 远端头 `35c580d9`（含 GAP-032/033）。先 `git pull --rebase` 后在该头上继续，全程未检出旧提交；推送前远端又前进到 `88a9f41`（GAP-005），三个整改提交已 rebase 到该头之上，冲突只发生在 `package.json` 的串行测试清单（两边追加项取并集）。
**上游基线**：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`（`router/channel-router.go`、`controller/channel.go`、`controller/provider_plugin.go`、`service/provider_plugin_login.go`）。

## 0. 整改方式

- 每个 GAP 用独立 `git worktree` + 全新本地 D1（`schema.sql` → `migrate.py` 的等价单批迁移 → `python3 scripts/seed.py --local --reset`）+ 独占端口 + 独立 `.wrangler/state` 做隔离回测；`.dev.vars` 仅含本地 mock 开关（`GITHUB_OAUTH_MOCK=1`、`EMAIL_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`）与回测所需 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空=不限端口）、`COOKIE_SECURE=false`，未打印或提交任何真实凭据。
- 回测命令统一为 `python3 tests/backtest.py --mode local --base http://127.0.0.1:<隔离端口> --no-reseed`；`reports/backtest-local.*` 只留在隔离副本，不进入本轮提交。
- 每个 GAP 单独运行单测；全部目标套件也串入 `package.json` 的 `test:unit`。

## 1. GAP-024 —— 授权 / RBAC / 分阶段验证

**审计结论**：原判定 **PARTIAL**：实现已挂载（`/api/authz/catalog`、`/api/verify/methods`、`/api/verify`、`/api/channel/:id/key` 的权限 + step-up + 审计），但 `tests/test_authz_gap024.mjs` 既不在 `test:unit`，又依赖缺失的 `external/tools/node_modules/sql.js`，无法在干净检出上运行。

**修复**：

1. 套件改用仓库内零依赖的 `tests/fake_d1_node_sqlite.mjs`（Node 22 `node:sqlite`）创建 D1 binding，不再依赖 `external/tools/sql.js`。
2. 增加源码级断言：catalog / verify 三个端点挂载、`:id/key` 的 root 专属 + 权限 + step-up proof + `channel_key_read` 审计接线。
3. 把 `node tests/test_authz_gap024.mjs` 加入 `test:unit`。

**验证**：单测 `17 passed, 0 failed`；隔离全新 D1 全量回测（worktree `/work/gap024-bt` @ `198a7c1`，端口 8891）**1004/1004 passed，0 failed，0 skipped**。首轮曾为 902/1004，原因仅是漏配 GAP-020 回测 SSRF 开关导致 mock 上游 base_url 被拒，补齐开关并重建全新库后为零失败，非代码回归。

**提交**：`198a7c1 fix(gap024): ...`（回测时 SHA）；rebase 到远端 `88a9f41` 后的最终 SHA 为 `8230a5c`。

**审计结论（整改后）**：**PASS**（实现、挂载、测试、test:unit、单测与回测均满足）。

## 2. GAP-025 —— 渠道模型字段

**审计结论**：原判定 **PARTIAL**：`channel_gap025.js` 的字段规范化/只读列保护已挂载并有 17 项单测通过，但 `tests/test_gap025_channel_fields.mjs` 未串入 `test:unit`。

**修复**：把 `node tests/test_gap025_channel_fields.mjs` 加入 `test:unit`（不改动实现与断言）。

**验证**：单测 `17 passed, 0 failed`；隔离全新 D1 全量回测（worktree `/work/gap025-bt` @ `2ea1fa0`，端口 8892）**1004/1004 passed，0 failed，0 skipped**。

**提交**：`2ea1fa0 fix(gap025): ...`（回测时 SHA）；rebase 后最终 SHA 为 `03abff7`。

**审计结论（整改后）**：**PASS**（实现、单测、test:unit、单测结果与回测均满足）。

## 3. GAP-026 —— 渠道运维 P1

**审计结论**：原判定 **PARTIAL**：P1/P2/P3 已挂载的单测分别为 27/39/27 项且通过，但三套均不在 `test:unit`；P3 报告明确延期 `fetch_models`、`copy`、`:id/key`、完整插件登录、`ollama pull/stream`，其中 `:id/key` 实为 GAP-024 已挂载，其余缺少落地。

**修复**：

1. 把 `test_channel_ops_gap026.mjs`、`test_channel_ops_gap026_p2.mjs`、`test_channel_ops_gap026_p3.mjs` 以及新增的 `test_channel_ops_gap026_p4.mjs` 全部串入 `test:unit`。
2. 新增 `src/channel_ops_gap026_p4.js` 并在 `src/index.js` / `src/auth/authz_guard.js` 挂载 P3 延期端点：
   - `GET /api/channel/fetch_models/:id`（`channel:operate`）与 `POST /api/channel/fetch_models`（`channel:sensitive_write`）：复用 P2 的 OpenAI 兼容 `/models` 拉取，支持 `channel_id`、默认 base URL 与 Codex 整串 key；
   - `POST /api/channel/copy/:id`：复制全部可写列，默认 `suffix=_copy`、`reset_balance=true`；剔除插件凭据行，重置测试遥测；`reset_balance=false` 用参数化 SQL 保留服务器托管计数器；
   - `POST /api/channel/:id/plugin_login`、`/continue`、`POST /api/channel/plugin_login/callback`：D1 表 `channel_plugin_login_flows` 保存 device → pending → done 流程（15 分钟 TTL、一次性 nonce、`seq` CAS 防并发、回调按 nonce+plugin 查找）；写回的凭据行与 P3 的 `pluginCredentialViews` 完全兼容；每次请求都经过与 GAP-024 相同的 dashboard session + `x-security-proof` step-up（`channel.plugin.login`，context 含 `channel_id`）并写审计；
   - `POST /api/channel/ollama/pull/stream`：复用 `ollamaRoot` 构造 `/api/pull`（`stream:true`），逐行解析上游进度并以 `data: {...}` / `data: [DONE]` SSE 转发，上游失败也返回 SSE 错误帧；不再返回半成品 JSON。
   - `POST /api/channel/:id/key` 继续保持 GAP-024 的实现，未重复挂载。
3. P3 测试中“延期端点不得挂载”的负向断言改为正向断言，确认 batch 4 已完成且带审计，而不是放宽断言。
4. **已知偏差**：上游插件登录执行 JS 插件钩子（`jsplugin.CallLogin` + `auth_flow` 表），本移植没有 JS 插件运行时，因此以等价的设备码/回调状态机实现同一 HTTP 契约与凭据格式；不声称支持任意第三方插件脚本。该偏差沿用 GAP-026 既有“不执行 JS 插件”的移植口径。
5. 顺带恢复 `src/index.js` 缺失的 `tokenAutoGroups` import：GAP-052 的代码在 token / relay 路径调用该模块但从未 import，导致 `test:unit` 链在 `test_gap034_token.mjs` 处以 `tokenAutoGroups is not defined` 中断。只补绑定，不改行为。

**验证**：单测 P1 `27 passed`、P2 `39 passed`、P3 `27 passed`、P4 `10 passed`（共 103 项，0 失败）；隔离全新 D1 全量回测（worktree `/work/gap026-bt` @ `d88292e`，端口 8893）**1004/1004 passed，0 failed，0 skipped**。

**提交**：`d88292e fix(gap026): complete deferred channel ops and wire suites into test:unit`（回测时 SHA）；含报告与上述 import 修正，rebase 后为本轮第三个整改提交（含本报告；最终 SHA 见推送输出）。

**审计结论（整改后）**：**PASS**（延期端点已落地并挂载、四套测试均在 test:unit、单测与回测通过；插件脚本运行时偏差已明确登记）。

## 4. 汇总

| 项 | 实现已挂载 | 单测 | `test:unit` | 单测结果 | 隔离全量回测 | 整改后结论 |
|---|---|---|---|---|---|---|
| GAP-024 | 是 | 已有，改为零依赖 + 补接线断言 | 已加入 | 17/17 | 1004/1004 | PASS |
| GAP-025 | 是 | 已有 17 项 | 已加入 | 17/17 | 1004/1004 | PASS |
| GAP-026 | 是（含 batch 4 补齐延期端点） | 27+39+27+10 | 已加入 | 103/103 | 1004/1004 | PASS |

**`test:unit` 全链说明**：在隔离副本（`/work/gap026-unit`，独立 8787 端口与全新 D1）运行 `npm run test:unit`，补齐上述 import 后原先的 `test_gap034_token.mjs` 阻塞消失；全链随后停在与本轮三项无关的既有失败：`tests/test_gap029_2fa_admin.mjs` 的 `after disable: issued v2 sessions are revoked and same-second v1 cookies are stale`（18 passed, 1 failed）。该失败在 rebase 前的父提交 `2ea1fa0` 与 `198a7c1` 的隔离副本上单独重跑同样复现，属 GAP-029 旧问题，未在本轮范围内修改断言或实现。跳过该项后继续执行 `test_gap020_security → test_authz_gap024 → test_gap025_channel_fields → test_channel_ops_gap026{, _p2, _p3, _p4}` 的连续链，退出码 0，各套件 17/17、17/17、27/27、39/39、27/27、10/10 全通过。

rebase 到 `88a9f41` 后又在最终组合头上用另一全新 D1 与端口 8894 复跑一次：`1004/1004 passed，0 failed，0 skipped`，确认与并行合入的 GAP-005 无冲突。

未合并到 `main`；仅推送本轮提交到 `migration/colab-20261126`。

GAP-024-025-026-REMEDIATION-DONE
