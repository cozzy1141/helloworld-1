# 未提交文件收尾（控制面 → Colab → 分支）

- 日期：2026-11-28（UTC）
- 分支：`migration/colab-20261126`；开工头 `63e7ded`；三组代码提交后的远端头 `7f79003`（本报告随后单独提交）
- 范围：控制面 tarball 备份 `/tmp/untracked-backup-20261128.tgz` 对应的 17 个未提交项；**未删除任何文件**。

## 0. 开工前置核对

- `/work/newapi` 是完整仓库：`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 全部存在，无需 clone。
- `git status --short` 确实列出清单中的全部文件/目录：16 个未跟踪项（13 个源码文件 + 3 个目录）+ 2 个已跟踪修改（共 18 条 status 记录；任务描述把目录合并计数为 17 项），没有凭空补建文件。
- 凭证：`git config --global credential.helper 'store --file /work/gitcred-stage/.git-credentials'`（未读取/打印凭证内容）；`git remote -v` 正常，`git ls-remote origin refs/heads/migration/colab-20261126` = `63e7ded…`，与本地 HEAD 一致。
- 并发检查：远端分支头与本地头一致，没有他人已推的新提交；转录/进程检查中两个活动 ACP/Claude 进程位于无关工作目录且早已空闲，未发现另一会话在做同一件收尾工作。
- `git pull --ff-only`：`Already up to date.`。每次提交前另跑 `git -c rebase.autoStash=true pull --rebase`（均为 `Already up to date.`）；autostash 前后核对两个受保护报告文件的 sha256 一致，未被改写。
- 全程未 force push；每次 push 后用 `git ls-remote` 核对远端头与本地 HEAD 相同。

## 1. 逐文件判定表

判定基于：文件内容（行数、TODO/占位、半截逻辑）、`git grep … HEAD` 的已提交引用/重复情况、`reports/upstream-gap-queue.md` 对应 GAP 节、相关单测实跑结果。

| 项 | 判定 | 依据 |
| --- | --- | --- |
| `src/tasks/bridge_gap003.js` (134) | **提交** | “唯一新增的通用桥接面”，完整实现，含 rate-lease 语义；无 TODO；与已提交文件不重复。 |
| `src/tasks/http_gap003.js` (139) | **提交** | `runSubmitAs` / `waitForTask` / `passthroughOrError` 等完整门面，被 `routes_gap003.js` 引用；无占位。 |
| `src/tasks/image_plugin.js` (312) | **提交** | openai_image 归一化、multipart、响应渲染齐全；已提交 `tests/test_gap003_module.mjs` 直接 import。 |
| `src/tasks/protocol_engine.js` (518) | **提交** | 引擎 overlay（平台覆盖/二进制体/同步任务/wire 轮询）完整；`reports/iteration-031-log-fields.md` 明确记录其为 GAP-003 在途模块。 |
| `src/tasks/protocols.js` (302) | **提交** | Responses 解码/对象形状/SSE 帧完整；已提交单测直接 import。 |
| `src/tasks/routes_gap003.js` (613) | **提交** | 全协议路由表 + 认领规则完整；`tests/gap003/harness.mjs`、`test_gap003_module.mjs` 直接 import。 |
| `src/tasks/veo.js` (326) | **提交** | Veo 请求/定价/operation/artifact 完整；已提交单测直接 import。 |
| `src/tasks/wire.js` (177) | **提交** | Veo / OpenAI videos 的 wire 解析、轮询与下载头完整；已提交单测直接 import。 |
| `src/auth/passkey_audit.js` (103) | **提交** | 审计动作写入/查询/清洗完整，`test_passkey_settings_audit.mjs` 直接 import；`reports/iteration-022-passkey.md` §2.3 有对应设计。 |
| `src/auth/passkey_login_verification.js` (436) | **提交** | 登录第二因子全链路、单次消费、auth_version 绑定完整；18/18 单测通过；不是 `passkey.js` 的重复实现，是上游缺失流程。 |
| `src/auth/passkey_settings.js` (208) | **提交** | 选项表读取/校验/route config 完整；14/14 单测通过；与 `passkey_domains.js` 分工明确。 |
| `src/channel_registry_gap005.js` (605) | **提交** | `REGISTRY={3,4,33,34}`、选路/探活/loader hook 完整；已提交 5 个适配器测试 + loader hook 测试直接 import；`reports/iteration-005a-005b-025a-channel-registry.md` 记录构建阻塞已按 `assignLive` 修复。 |
| `src/channel_setting.js` (373) | **提交** | 三列设置解析/别名/校验/打码/补丁完整；已提交 GAP-005/GAP-025 测试直接 import；不是 `src/channel_gap025.js` 的重复（后者只是轻量校验）。 |
| `.commandcode/`（1 个 md） | **垃圾** | 工具偏好笔记（含“不要 commit”的工作流约定），不是项目代码；保留文件，不提交。 |
| `.pi/`（1 个 mcp.json） | **垃圾** | 本地 MCP 客户端配置，含 credential 形状的启动参数；保留文件，绝不提交其值。 |
| `tmp/`（`tmp/wip37/*`，6 个文件） | **垃圾** | 迭代 37 的过期 WIP 快照；README 自述“未完成、不应合入、基于旧 main”。`/v1/images/edits` 已由已提交的 `src/relay/images.js` + `src/images.js::imageEditFields` + `tests/test_image_edits.mjs` 实现，属重复旧副本；保留文件等待所有者处置。 |
| `reports/backtest-local.json` / `.md` | **不动** | 本地回测产物；未暂存、未提交、未还原、未改写（见 §3）。 |

说明：GAP-003 的端到端套件 `tests/test_gap003_e2e.mjs` 在最终 HEAD 与基线 `83fc6d0` 上均为 **13 passed / 11 failed**（完全一致的既存状态），且这些模块尚未接线到 `src/index.js`，因此提交它们不改变 Worker 运行时行为，只修复“干净 checkout 中已提交单测因源文件缺失而无法运行”的问题。按约束没有为凑绿 E2E 现写缺失逻辑；接线与期望对齐留作 GAP-003 后续工作。

## 2. 分组提交与单测

每次都是：相关单测 → `git pull --rebase`（autostash 保护 dirty 报告）→ 精确 `git add` 该组文件 → commit → push → `git ls-remote` 核对。

| 组 | 提交 | 单测结果 | push 后远端头 |
| --- | --- | --- | --- |
| GAP-003（8 文件，2521 行） | `665bed8` `GAP-003: rescue task protocol plugin family modules` | `test_gap003_module.mjs` 20/20；`test_tasks_video.mjs` 55/55（另 `test_gap003_e2e.mjs` 13/24，与基线一致，见 §1） | `665bed8…` |
| GAP-022（3 文件，747 行） | `2705a86` `GAP-022: rescue Passkey login verification, settings and audit modules` | `test_passkey_core.mjs` 13/13、`test_passkey_domains.mjs` 20/20、`test_passkey_login_verification.mjs` 18/18、`test_passkey_settings_audit.mjs` 14/14 | `2705a86…` |
| GAP-005（2 文件，978 行） | `7f79003` `GAP-005: rescue channel adapter registry and channel setting modules` | `test_gap005_registry.mjs` 15/15、`test_channel_azure.mjs` 24/24、`test_channel_bedrock.mjs` 9/9、`test_channel_cohere.mjs` 7/7、`test_channel_ollama.mjs` 8/8、`node --test test_gap005_loader_hook.mjs` 4/4 | `7f79003…` |

与本任务无关、未纳入提交门槛的既存失败（均复核为基线行为，未改动）：
- `tests/test_passkey_flow.mjs` 15 passed / 6 failed：`reports/iteration-022-passkey.md` §0 已说明根因是旧测试依赖 `external/tools/sql.js`，干净检出中不存在；新套件已覆盖同一语义。
- `tests/test_native_channel_adapters.mjs` 18 passed / 1 SKIP 计为 failed：其自身标注 `adapterForChannelType()` 的原生类型集成“pending one-line integration”，不属于本组模块单测。

## 3. 完整回测（提交后）

- 避免污染受保护文件：从最终 HEAD `git archive` 出隔离副本 `/tmp/untracked-bt-run-1795839480`，`.dev.vars` 本地复制（gitignored），`node_modules` 用符号链接；回测产物只写在该副本的 `reports/`，`/work/newapi/reports/backtest-local.*` 的 mtime 仍为 04:07:58，未改。
- 全新 D1：`--persist-to /tmp/untracked-bt-state-1795839480`（未复用上一轮目录），先 `wrangler d1 execute newapi-db --local --file schema.sql`，再按 `scripts/migrate.py` 的同一份 TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS 直接落到该全新 SQLite（避免上百次 wrangler 调用的磁盘开销），最后用 `scripts/seed.py::build_sql(reset=True)` 全新种子。
- `.dev.vars` 检查（只看键和布尔判断，未打印值）：`GITHUB_CLIENT_SECRET` 假值、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`；`JWT_SECRET` 与 oracle 默认值 `dev-only-insecure-secret-change-me` 一致（backtest.py:328）。没有出现 971/1003 的配置问题。
- 服务：隔离 `wrangler dev --local --ip 127.0.0.1 --port 8933 --persist-to <上面的全新目录>`（非 8787，未启动/停止/干扰他人实例）；回测结束已停止，确认 8933 端口释放、无残留 wrangler dev。
- 命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8933 --no-reseed`
- 结果：**993 / 1003**，退出码 1 仅由基线既有失败引起。失败集合与同步基线逐项一致、**零新增回归**：9 条 `pxr:*`（previous_response_id reaches a same-wire Responses channel；Responses object echoes previous_response_id；chained request is billed once；stateless cross-wire conversion rejects previous_response_id (400)；the same cross-wire call without the reference reaches the channel；rejected stateful conversion writes no consume log；soft error is rendered in the client protocol envelope；unpriced model admitted when its channel names it；unpriced model request is billed）+ 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。

## 4. 剩余清单与原因

1. `.commandcode/`：垃圾（工具偏好笔记），**未删除**，留待所有者确认。
2. `.pi/`：垃圾（本地 MCP 配置，含 credential 形状参数），**未删除**，不提交其值。
3. `tmp/wip37/`：垃圾（过期的图像编辑 WIP 快照，功能已被已提交代码取代），**未删除**，留待所有者确认。
4. GAP-003 接线/E2E：模块已补提交，但 `src/index.js` 桥接与 E2E 期望对齐仍未做（13/24，与基线一致）；属于 GAP-003 后续工作，本轮按约束未现写逻辑。
5. `tests/test_passkey_flow.mjs` 的 6 条既存失败与 `test_native_channel_adapters.mjs` 的 1 条 SKIP/fail：既存问题，未在本轮范围。

UNTRACKED-PARTIAL-DONE
