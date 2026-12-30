# GAP-006 降级项修复报告（Vertex AI channel type 41）

日期：2026-11-29
分支：`migration/colab-20261126`（隔离 worktree `/tmp/gap006-remediation-wt`）
起点：`6ebf3c3789de22e7597009748bc4cd2cd0c62cb6`；提交前两次 `git pull --rebase`，依次并入 `8045f7b8153bccfd9bfd49d3844d12e6ed00c776`（GAP-007 / GAP-022 / GAP-010）和 `b5063cc233ca1818bb35e4adcb4f93ccf5f9ce6c`（GAP-030 / GAP-034 并行提交）。冲突只在 `package.json`（`test:unit` 长行）与首次 rebase 的 `src/index.js`，均保留双方的 import / install / resolver 分支与选路逻辑；最终树在最后一次 rebase 后重新做了全套单测与 fresh-D1 回测。
上游基线：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`

## 1. 审计判定与范围复核

`reports/queue-audit-20261129.md` 将 GAP-006 判为 **PARTIAL**，理由只有两条：

1. `src/channels/vertex.js` / `src/channels/registry.js` 里已有 `VERTEX_ADAPTER`，但主入口 / 主 adapter 查找链没有接 `registry.js` 的 Vertex 项；
2. `tests/test_channel_vertex.mjs`、`tests/test_gap006_vertex.mjs` 存在且内容有效，但没有挂进 `package.json` 的 `test:unit`。

此前 `reports/iteration-006-reverify-20261129.md`、`reports/iteration-006-vertex-service-account.md` 对 RS256 JWT → OAuth、KV `expires_in - 60`、publisher model URL、Gemini/Claude 请求体与 SSE 的验证仍然成立；本轮**不重写这些实现和报告**，只修上面两条实证缺失。范围外（GAP-007/008/011/013/025/029/032/033 等）实现一律未改；仅因 rebase 后双方都追加 native tier，更新了 `tests/test_gap005_production_wiring.mjs` 与 `tests/test_gap007_remediation_wiring.mjs` 中**因 Vertex 接入而必须更新**的 tier 数量/位置期望（见 §4），所有断言保留为等价或更强的存在性断言，没有删除。

## 2. 上游 / 本地实证（修复前）

| 检查项 | 上游证据 | 修复前本地状态 |
| --- | --- | --- |
| Vertex 渠道类型 | `constant/channel.go:41` `ChannelTypeVertexAi = 41` | `src/channels/vertex.js` / `src/channels/registry.js`：`VERTEX_ADAPTER.channelType = 41` |
| 生产 adaptor 查找 | `relay/relay_adaptor.go:89` `case constant.APITypeVertexAi: return &vertex.Adaptor{}`；`common/api_type.go:46-47` 由 channel type 41 映射 | `src/channel_adapter.js` 的查找链只有 OpenAI/Anthropic/Gemini；`src/index.js` 的 `adapterForChannelType` / `adapterForRelay` 只经 GAP-008 → GAP-005 → base，`adapterForChannelType(41) === null` |
| API 类型映射 | `common/endpoint_type.go:30` | `src/channels/registry.js` 只在 `NATIVE_CHANNEL_TYPES` / `nativeAdapterForChannelType` 中登记 41，主链不可达 |
| 测试注册 | 上游无 npm 脚本概念 | 两个 Vertex 套件存在（30 项、11 项），`test:unit` 中没有它们 |

## 3. 本轮修改（只补缺失接线）

1. **新增 `src/channel_registry_vertex.js`**：把 `src/channels/registry.js` 导出的 `VERTEX_ADAPTER` 作为唯一实现源，提供与 `channel_adapter.js` 同形、绑定 GAP-025 渠道行设置的 row facade（endpoint / authHeaders / buildChatRequest / parseChatResponse / transformStream / mapError / softError / prepareRequest），并导出 `installVertexAdapter()`、`adapterForChannelType`、`adapterForRelay`、`channelSelectPlanFor`。JWT、OAuth token、KV 缓存、publisher URL、Gemini/Claude 转换器仍只调用 `src/channels/{vertex,vertex_gap006}.js` 的既有实现，没有复制第二份逻辑。
   - 采用与 GAP-005 `installGap005()` / GAP-008 `registerAdvancedCustomAdapter()` 相同的 Worker 入口 opt-in 模式，避免直接改 `channel_adapter.js` 引入 `channel_adapter → registry → vertex → protocol_convert → channel_adapter` 的 ESM 顶层常量环。
   - OpenAI wire 才解析 Vertex；Anthropic / Gemini / Responses 客户端协议仍 fail-closed（需先注册转换器），与 GAP-005/008 的 wire 矩阵一致。
2. **改 `src/index.js`**：模块加载时调用一次 `installVertexAdapter()`；生产 `adapterForChannelType` / `adapterForRelay` 在 type 41 上走该 handle，其余类型保持原链；`channelSelectPlan` 在原有 base → GAP-005 → GAP-008 合并之后追加 `types: [41]` 的 native tier（`requireExplicitModel: true`），既有 tier 优先级不变；三个 resolver 保持具名导出供离线接线测试驱动。
3. **改 `package.json`**：`test:unit` 在 `test_channel_adapter.mjs` 之后加入 `test_channel_vertex.mjs`、`test_gap006_vertex.mjs`。
4. **改 `tests/test_gap006_vertex.mjs`**：新增 6 项生产接线断言（入口 import/install/调用位置、resolver 指向 registry 的 VERTEX_ADAPTER、wire 矩阵与 base/GAP-008 无回归、selection tier、`test:unit` 注册、facade 的 publisher URL/请求体/KV token 全链路），全部为新增断言，未删改原 11 项。
5. **改 `tests/test_gap005_production_wiring.mjs`**：`adapterForChannelType(41) === null` 更新为 `?.id === 'vertex'`；固定的 `native.length === 3` / `native[2].types === [58]` 更新为“仍存在 GAP-008 tier”的存在性断言，因为 GAP-006 追加了第 4 个 tier。断言数量未减少（8 → 9 项通过）。
6. **改 `tests/test_gap007_remediation_wiring.mjs`**（rebase 到 GAP-007 头之后）：同样把固定的 `native.length === 3` / `native[2].types === [58]` 改为 tier 存在性断言；其余 GAP-007 类型/CI 注册断言原样保留，6/7 → 7/7 通过。

## 4. 单测结果

在隔离 worktree（symlink `node_modules`，未触碰主工作树的并行改动）执行：

| 命令 | 结果 |
| --- | --- |
| `node tests/test_channel_vertex.mjs` | **30 passed, 0 failed**，exit 0 |
| `node tests/test_gap006_vertex.mjs` | **17 passed, 0 failed**（原 11 + 新 6），exit 0 |
| `node tests/test_channel_adapter.mjs` | 15/15，exit 0（base 链未改） |
| `node tests/test_gap005_production_wiring.mjs` | 9/9，exit 0 |
| `node tests/test_gap005_registry.mjs` / `node tests/test_gap005_loader_hook.mjs` | 15/15、node:test 全绿 |
| `node tests/test_channel_types.mjs` / `node tests/test_gap025_channel_fields.mjs` | 12/12、17/17 |

最终树（含 GAP-030/034 rebase）完整 `npm run test:unit` 共 124 条命令：在隔离 Worker（`127.0.0.1:8787`，同一 worktree 的本地 D1）上顺序执行，两个 Vertex 套件为 **30/30、17/17**（调整期望后的 GAP-005 / GAP-007 接线套件为 9/9、7/7）。全链剩余 5 项失败，逐项分类：

- `tests/test_gap029_2fa_admin.mjs`：`legacy cookie minted in the bump second is stale`；与 Vertex 无关，历史上多份迭代报告（如 `iteration-024-025-026-remediation.md`、`iteration-028-rate-limits.md`）已记录为既有问题。
- `tests/test_subscription_payment.mjs`：失败均为 Stripe / Creem / Waffo / Waffo Pancake 凭据未配置（`Stripe 未配置或密钥无效` 等）与未挂载的 maintenance 路由，属环境/dev-var 前置条件；在未改动的基线 worktree `6ebf3c3` 上同样失败（基线还因 wrangler D1 清理命令失败而提前 FATAL），与本次 type 41 接线无关。
- `tests/test_gap032_route_matrix_e2e.mjs`：脚本默认指向 `8971`（未起服务时 `fetch failed`）；改用本轮隔离 Worker `8787` 后唯一失败是 `/api/audit/self`（`seed demo has no audited operations`）。该断言依赖“全新 seed 后 0 条审计日志”；本实例先跑过 1004 项回测，已有审计日志，对未改动的基线全新 D1 `8971` Worker 执行则 10/10 通过。状态依赖，非回归。
- `tests/test_gap033_topup_matrix_e2e.mjs`：同样是默认 `8971` 无服务；改用隔离 Worker `8787` 后 9/9 通过。
- `tests/test_gap030_user_fields.mjs`：`tests/auth_fake_db.mjs needs sql.js in external/tools` —— 该 suite 依赖 `external/tools/sql.js` 可选依赖，隔离 worktree 未安装；与本轮 Vertex 接线无关的环境前置条件。

## 5. 隔离 fresh-D1 全量回测（rebase 后的最终树）

- 从远端分支头 `6ebf3c3` 建独立 worktree `/tmp/gap006-remediation-wt`，rebase 到 `8045f7b` 后重新建全新 D1；`node_modules` symlink 到主工作树；删除 `.wrangler`，独立端口 **8876**，未占用并行会话的 8787/8872/8971。
- `.dev.vars` 仅含本地 mock 开关和伪值：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`、伪 `GITHUB_CLIENT_SECRET`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`。
- 全新 D1 顺序：`wrangler d1 execute newapi-db --local --file schema.sql -y` → `python3 scripts/migrate.py --local` 的等价迁移 → `python3 scripts/seed.py --local --reset`。
  - **迁移合并执行（同语义）**：`migrate.py --local` 每条 DDL 各起一次 wrangler，冷启动极慢；按仓库既有惯例（`reports/iteration-011-remediation.md`）用从 `schema.sql` + `migrate.py` 常量生成的 `/tmp/gap011-migrate.sql`（46 条：缺列 / 建表 / index / 一次性迁移标记 / abilities 导入，`git diff 8045f7b..b5063cc -- schema.sql scripts/migrate.py` 只新增 tokens.key_search_prefix / tokens.deleted_at / idx_tokens_deleted，这些列和索引已在新 schema.sql 中创建，合并 SQL 不需要重复 ALTER，仍与逐条 `migrate.py --local` 同语义），一次 `wrangler d1 execute newapi-db --local --file /tmp/gap011-migrate.sql -y` 完成。
- 回测命令：`JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --base http://127.0.0.1:8876 --no-reseed`
- **结果：`==> 1004/1004 passed.`，退出码 0，FAIL 计数 0**，无新回归，无需归因的本轮失败。日志：`/tmp/gap006-fresh3-backtest.log`（最终 rebase 树、全新 D1，第二次回测因 redemption code 已被前一轮消费而失败，已重置 D1 后重跑取得 1004/1004）。生成的 `reports/backtest-local.json/.md` 已恢复为 HEAD 版本，不随本轮提交。

## 6. 结论

审计给出的两条 GAP-006 PARTIAL 理由都已用代码和断言关闭：Vertex type 41 现在从 Worker 生产的 adapter 查找链 / relay 查找链 / selection plan 可达，且实现源仍是 registry 中既有的 `VERTEX_ADAPTER`；两个 Vertex 套件已进入 `test:unit` 并全绿；fresh-D1 全量回测 1004/1004。未合 main，未推其他分支，未删除或放宽任何属于本项的断言。

GAP-006-DONE
