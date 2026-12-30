# GAP-003 降级项修复：任务插件协议族（2026-11-29）

## 1. 审计判定与本次开工基线

| 来源 | 判定 / 证据 |
| --- | --- |
| `reports/upstream-gap-queue.md` GAP-003（L62-67） | 定义：`openai_image.generate|edit`、`openai_responses.create|retrieve`、`openai_video.create|retrieve|content` 全操作 + Google Veo；`/v1/images/*` 先由插件认领、未认领回落 Relay；`:predictLongRunning` 先派发给声明它的 google 插件；验收为每协议提交/查询/内容各一条 e2e。 |
| `reports/queue-audit-20261129.md` L19、L66 | **PARTIAL**：`src/index.js:267,536` 已接 `routeTaskProtocolRequest`，`bridge_gap003.js:69,75,89` 覆盖 Veo；`src/tasks/plugins.js:8-9` 仍写 image/responses TODO；三个 gap003 测试不在 `test:unit`；报告无 DONE。审计基线是 `8cfe9f8`。 |
| 本会话开工时远端头 `c17ffa7`（`origin/migration/colab-20261126`） | 逐项实证：`package.json` 的 `test:unit` **已包含** `test_gap003_e2e/_unit/_module/_wiring`（由之前的 gap003 会话落地）；`reports/iteration-003-gap003-final.md` 末行已是 `GAP-003-DONE`；但 `src/tasks/plugins.js` 的头部 TODO 仍在，`getTaskPlugin('openai_image')` 仍返回 `null`，`taskPluginKeys()` 仍只有 `['openai_video']`（`tests/test_tasks_video.mjs:343-348` 明确钉住了旧状态）。 |

结论：审计指出的接线、测试登记、DONE 报告三项在较新的分支已被前序会话补齐；**真正残留的是插件注册表本身没有 image/responses 的操作/归属**。本次只修这一项，不重写审计，也不重做已完成的路由/协议实现。

## 2. 上游对照与复用决策（QuantumNous/new-api @185e1e5）

| 上游文件 | 对应事实 |
| --- | --- |
| `pkg/jsplugin/routing.go` `hostProtocols` / `HostProtocols()` | 主机协议表共 7 个操作：`openai_responses.create`(POST `/v1/responses`，modes stream/sync/background)、`openai_responses.retrieve`(GET `/v1/responses/:response_id`)、`openai_image.generate`(POST `/v1/images/generations`)、`openai_image.edit`(POST `/v1/images/edits`)、`openai_video.create`(POST `/v1/videos`)、`openai_video.retrieve`(GET `/v1/videos/:task_id`)、`openai_video.content`(GET\|HEAD `/v1/videos/:task_id/content`)。Images 同步返回，无 retrieve。 |
| `router/task-plugin-protocol-router.go` | `SetTaskPluginProtocolRouter` 遍历 `HostProtocols()` 注册全部操作；`taskPluginProtocolHandlers` 把 image/responses/video 各自交给对应的 Relay 或 plugin handler。 |
| `plugins/tasks/google/plugin.js` | `meta.protocols = [{name:'openai_responses',supports:['stream','sync','background']}, 'openai_video']`；`channelTypes:[24]`；`routes` 声明 `POST /v1beta/models/:model` 的 `predictLongRunning` 与 operations 查询。即 **openai_responses 的宿主插件是 google/Veo**，不是独立插件。 |
| `plugins/tasks/alibaba/plugin.js`、`plugins/tasks/doubao/plugin.js` | 以 `{name:'openai_image',models:[...]}` 认领 Images API；未认领模型由 `router/relay-router.go` 的普通 Relay 接管；`:predictLongRunning` 由 `defaultPluginDispatcher.dispatch` 先派发。 |

**采用**：直接采用上游的 7 操作表、路径/方法/modes 与“协议→声明插件”的归属语义；`openai_responses` 归 `google_veo`（与上游 google 插件一致），`openai_image` 归 `openai_image`，`openai_video` 归 `openai_video`。

**不采用**：不把上游 Go/JS 插件包（`pkg/jsplugin` 的 Goja 运行时、`plugins/tasks/*` 的 JS bundle）搬进 Worker。本地已有等价实现：`src/tasks/image_plugin.js`（generate/edit、billing、multipart、render）、`src/tasks/veo.js`（Veo 提交/轮询/产物 + `capabilities.responses`）、`src/video/video.js`（video plugin）、`src/tasks/protocols.js`（Responses 对象/流）、`src/tasks/routes_gap003.js`（路由与回落）。复制上游实现会形成第二套协议栈、引入 Goja 依赖并造成双计费/双轮询风险；本次只补“注册表”这一缺失环节，复用既有开源/本地实现。

## 3. 实证：哪些已接、哪些曾缺、测试是否覆盖

| 操作 | 生产实现 / 落点（开工时已存在） | 本次补的注册证据 |
| --- | --- | --- |
| `openai_responses.create` | `routes_gap003.js::handleResponsesCreate` + `protocol_engine.js::submitTaskProtocol/pendingSubmitTask`；`src/index.js` 在通用 `/v1` 分支前调用 `routeTaskProtocolRequest` | `HOST_PROTOCOL_OPERATIONS.openai_responses.create`，owner=`google_veo`，modes=stream/sync/background |
| `openai_responses.retrieve` | `routes_gap003.js::handleResponsesRetrieve`（`resp_x`→`task_x`） | `HOST_PROTOCOL_OPERATIONS.openai_responses.retrieve` |
| `openai_image.generate` | `routes_gap003.js::handleImageCreate('generate')` + `image_plugin.js::IMAGE_TASK_PLUGIN` | `HOST_PROTOCOL_OPERATIONS.openai_image.generate`，owner=`openai_image`；`getTaskPlugin('openai_image')` 现返回真实插件对象 |
| `openai_image.edit` | 同上（`multipart` 透传，`image_plugin.js::buildImageSubmit`） | `HOST_PROTOCOL_OPERATIONS.openai_image.edit` |
| `openai_video.create/retrieve/content` | `routes_gap003.js::handleVideoCreate/Retrieve/Content`，`video.js::VIDEO_TASK_PLUGIN`，Veo 走 `veo.js` | `HOST_PROTOCOL_OPERATIONS.openai_video.*` |
| `:predictLongRunning` / Veo operations | `bridge_gap003.js:69-89`、`routes_gap003.js::veoWireClaimed/veoBodyFromWire`、`veo.js`、`protocol_engine.js::pollDueProtocolTasks`（cron 已注册） | 未改；回归复跑全绿 |

测试文件实证：`tests/test_gap003_e2e.mjs`、`test_gap003_unit.mjs`、`test_gap003_module.mjs` 均存在，且在开工时的 `package.json::test:unit` 中（另有 `test_gap003_wiring.mjs`）。本会话不重复登记这三项，只在 `test:unit` 追加新的注册表单测 `test_gap003_plugins.mjs`。

## 4. 本次实际修改（仅 GAP-003 缺失项）

1. `src/tasks/plugins.js`：删除 image/responses TODO 注释；注册 `IMAGE_TASK_PLUGIN` 与 `VEO_TASK_PLUGIN`（与既有 `VIDEO_TASK_PLUGIN` 并列）；新增与上游等价的 `HOST_PROTOCOL_OPERATIONS`（7 操作：方法、路径、owner、responses modes）与 `getTaskProtocolOperation()`；`getTaskPlugin()` 支持协议名→声明插件（`openai_responses`→`google_veo`）及 image/veo 别名；未知 key 仍返回 `null`（404 语义不变）。
2. `tests/test_gap003_plugins.mjs`（新增，7 项）：校验 7 个操作的方法/路径/owner、每条操作都有具体生产路由、responses modes、三类插件解析与引擎 `pluginFor()` 一致、image 插件具备 generate/edit 与所需 hook、TODO 注释已消失。已加入 `test:unit`。
3. `tests/test_tasks_video.mjs`：只更新被注册表修复**直接推翻的两处旧断言**（不是删断言凑通过）：`getTaskPlugin('openai_image')` 从 `null` 改为 `IMAGE_TASK_PLUGIN`，`getTaskPlugin('openai_responses')` / `google_veo` 改为 `VEO_TASK_PLUGIN`，keys 改为三者；HTTP 段把“未知插件”断言改用真正未注册的 `not_a_plugin`（仍断言 404），另加一条断言 `openai_image` 请求现在进入插件校验（400）。其余 55 项断言保持不变。
4. `package.json`：仅在 `test:unit` 插入 `node tests/test_gap003_plugins.mjs`；三项既有 gap003 测试保持原有位置。

未改 `src/index.js`、`src/tasks/routes_gap003.js`、`src/tasks/protocol_engine.js`、其他 GAP 源码/测试/报告；未提交 `.dev.vars`、`.wrangler` 或回测产物。

## 5. 单测结果（均在隔离 worktree、离线 harness）

| 命令 | 结果（修复后） |
| --- | --- |
| `node tests/test_gap003_plugins.mjs` | 7 passed / 0 failed |
| `node tests/test_gap003_e2e.mjs` | 24 passed / 0 failed |
| `node tests/test_gap003_unit.mjs` | 10 passed / 0 failed |
| `node tests/test_gap003_module.mjs` | 20 passed / 0 failed |
| `node tests/test_gap003_wiring.mjs` | 7 passed / 0 failed |
| `node tests/test_tasks_video.mjs`（受注册表变更影响） | 55 passed / 0 failed |
| `node tests/test_gap001_wiring.mjs`、`node tests/test_gap008_advancedcustom.mjs`（邻接回归） | 19/19、28/28 |

修复前同一 worktree 的基线为 24/10/20/7/55 全绿；修复后没有删除或放宽任何既有断言。rebase 后复跑上述 GAP-003 相关套件仍全绿。另跑全量 `npm run test:unit`，其在本仓库设计上会访问 `127.0.0.1:8787` 的 `test_gap023_pat_wiring.mjs` 处因该端口无 server 而 `ECONNREFUSED` 中止；为避免占用其他会话端口未开 8787，该失败与本修复无关（不在本会话改动文件内），其后段的 GAP-032/033 等上游新增用例本身在对应离线 harness 中验证。

## 6. 隔离 fresh-D1 全量回测

- 隔离 worktree：`/work/gap003-remediation-wt`（从 `origin/migration/colab-20261126` 新建本地分支）；全新 clone 没有依赖，`node_modules` symlink 到主工作树的已安装依赖，migrate/seed 使用 `node_modules/.bin/wrangler`。
- 独占端口 **8973**（inspector 8974），未使用/未重启 8787、8872、8897、8985、8991、8992 上其他会话的实例。
- `.dev.vars`（gitignored，只含假值）：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`、`SSRF_ALLOW_PRIVATE_IP=1`、空 `SSRF_ALLOWED_PORTS`。
- 全新 D1：删除 `.wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql -y` → 迁移 → `python3 scripts/seed.py --local --reset`。仓库中的 DDL 位于根目录 `schema.sql`（不存在 `scripts/schema.sql`），`src/tasks/schema.sql` 由 `store.ensureTaskSchema` 懒建；本次按仓库实际路径执行。
- **迁移合并执行（同语义）**：`scripts/migrate.py --local` 会对 TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS 逐条启动 wrangler CLI，在本机多会话并发下冷启动极慢。按历史会话惯例，用 `/tmp/gen-merged-gap003.py` 读取 `migrate.py` 自身常量并对刚导入的 sqlite 做列 introspection，生成等价幂等 SQL（仅缺列 `task.poll_failures` 需 ALTER，另有 TABLES/INDEXES/数据迁移标记与空 channels 的 abilities 导入），再用**一次** `wrangler d1 execute newapi-db --local --file /tmp/gap003-remediation-migrate.sql -y` 执行；生成文件保留在 `/tmp`。执行后复核：users=2、channels=0、task=0、migration 标记=2、`task.poll_failures` 存在，确认是新库而非复用旧数据。
- 权威命令：`env -u JWT_SECRET python3 tests/backtest.py --mode local --base http://127.0.0.1:8973 --no-reseed`
- 结果：**1004/1004 passed，0 failed，0 skipped**；无失败项，因此无需做“新回归 vs 已知前置问题”的逐项归因。
- 回测结束后仅停止本会话 8973/8974 的 wrangler/workerd，确认端口已释放；`reports/backtest-local.json/.md` 已还原，未进入提交。

## 7. 落地

修复提交先在本 worktree 提交（`6d526d0`），再 `git pull --rebase` 到 `origin/migration/colab-20261126`（先 rebase 到 `1d3bd3c`，推送前又跟随并行会话的 `42224ad` 再 rebase 一次）后推送。并行会话同期只改了 `package.json` 的 `test:unit` 行（GAP-032/033、GAP-014、GAP-027），冲突只在该行解决：保留对方的测试登记，并保留本会话新增的 `test_gap003_plugins.mjs`；rebase 后的 `git diff HEAD^ HEAD -- package.json` 相对上游仅 1 行变化（插入本会话的插件测试），未覆盖其他会话改动。只推送本会话提交，未合并到 `main`。

GAP-003-DONE
