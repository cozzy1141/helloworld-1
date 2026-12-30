# iteration-003 · GAP-003 接线收尾与全量回测复核

日期：2026-11-29（UTC）。分支：`migration/colab-20261126`。开工头 `e812c18`，检查点 `2f782c4`。

## 0. Step 0 与并发核对

- `/work/newapi` 具备 `.git`、`wrangler.toml`、`scripts/`、`schema.sql`，是完整仓库，**未 clone**；凭证只通过 `credential.helper=store --file /work/gitcred-stage/.git-credentials` 使用，未读取/打印内容。
- `git pull --ff-only`：`Already up to date`；开工时本地/远端同为 `e812c18`。`git log --all --grep=GAP-003` 显示 `665bed8`（救援）、`7bf6fc6`（接线）、`a53b098`/`d122ec9`（报告）已是 HEAD 祖先；转录检索未发现第二个 GAP-003 接线会话。
- 工作树有并行会话的未提交删除（`public/*` 等）与未跟踪文件（`.pi/`、`src/channels/*.js`）。本轮只在独立 worktree（`/tmp/gap003-final-wt`、`/tmp/gap003-base-wt`）中操作，共享树的文件未被覆盖或回退。
- 期间 GAP-031 会话推送了 `568456d`，其中包含我在共享树做的 `package.json` 测试登记改动（内容一致，非冲突覆盖）；本轮提交只含自己的新测试文件，push 前照例 `git pull --rebase`（autostash 保护他会话脏改动），无 force push。

## 1. 上游对照（QuantumNous/new-api @ `185e1e5`）

逐文件读取了上游源码并与本地实现核对：

| 上游文件 | 契约 | 本地对应 |
| --- | --- | --- |
| `pkg/jsplugin/routing.go:88-104` | `hostProtocols` 定义 9 个操作：`openai_responses.create/retrieve`、`openai_image.generate/edit`、`openai_video.create/retrieve/content`；video content 为 GET+HEAD | `src/tasks/routes_gap003.js::matchTaskProtocolRoute` 的 9 条路由一致 |
| `router/task-plugin-protocol-router.go:13-59` | 按 `HostProtocols()` 注册；每种操作失败时回落普通 Relay；video create 单独走 `RelayTask`，retrieve 走 `RelayTaskFetch` | `src/index.js:279,631` 在通用 `/v1` 分支前调用 `routeTaskProtocolRequest(request.clone(), …)`，未认领返回 `null` 继续旧 handler；请求体 clone 保证回落时不被消费 |
| `relay/plugin_protocol.go:1056-1069` (`pluginTaskStatus`) | `SUCCESS→completed`、`FAILURE→failed`、`IN_PROGRESS→in_progress`、其余→`queued` | `src/tasks/protocols.js` + `src/tasks/protocol_engine.js` 的状态投影一致 |
| `controller/plugin_protocol_image.go:162-180` | 图片终端任务渲染；`b64_json` 时由网关下载 artifact 内联 | `src/tasks/image_plugin.js` + `protocol_engine.js` 的 `renderImageResponse` / `readArtifactBytes` |
| `plugins/tasks/google/plugin.js:44-46,230-266` | Veo `:predictLongRunning` / operations；operation 名改写为网关 task id；artifact 经网关内容路径暴露；直连 Google 用 `x-goog-api-key` | `src/tasks/veo.js`、`src/tasks/wire.js`、`src/tasks/protocol_engine.js` 一致（E2E 校验了轮询头与改写） |

核对结论：接线与协议行为在开工时已由 `7bf6fc6` 完成并合入 HEAD（`src/index.js` 主入口 + `src/cron_tasks.js` 的 `protocol_task_poll` 分钟任务），本轮**没有为凑测试修改任何实现或断言**。剩余差距只是测试登记与接线可验证性，已补齐。

`src/tasks/bridge_gap003.js` 是“调用方已解析 token/user”的可选门面：生产入口在鉴权之前接协议，鉴权在 `routes_gap003.js` 内完成，因此生产直接调用 router 而不经 bridge；bridge 保持导出并由新增测试驱动，确认与 router 的认领集合一致（避免重复鉴权/重复限流）。

## 2. 可复用方案检索（采用 / 不采用）

本轮重新用 GitHub repo search（`new-api task plugin protocol router`、`newapi video task plugin gateway`）与 npm registry search（`durable task queue cloudflare workers`）检索，并结合 `reports/iteration-003-gap003.md` 已记录的检索结果：

- **采用**：上游 `185e1e5` 的 host protocol 注册表、状态映射、Google/Sora 插件 wire。理由：与本地 D1 任务表、billing CAS、artifact 表结构契合，可直接映射为 Worker 路由 + 持久化状态机。
- **采用**：本仓库 GAP-001/002 的 `src/tasks/service.js` 租约轮询与退款路径。GAP-002 poller 跳过 `google_veo`，GAP-003 poller 只处理 Veo，职责互斥；终态统一走条件 CAS，失败只退一次。
- **不采用**：第三方 new-api 视频/任务网关插件（单一厂商桥接、无 host protocol 注册与 D1 结算语义）；`@dbos-inc/dbos-sdk` 等 durable workflow SDK（依赖 Postgres/独立控制面，不适合 Worker + D1）；OpenAI/Google 官方 SDK（只做 wire，不解决多协议认领、回落与 artifact 鉴权）。npm 检索结果只有 `wrangler` / `@cloudflare/kv-asset-handler` 等通用工具，无可直接复用的任务协议路由。

## 3. 本轮改动

| 文件 | 变更 |
| --- | --- |
| `tests/test_gap003_wiring.mjs`（新增） | 7 项离线检查：入口路由在通用 relay 前、cron registry 注册协议 poller、8 个模块的 import 图、`test:unit` 登记、13 个 `addLog` 写点均带 GAP-031 四字段、bridge 与 router 的 9 条认领一致、未认领 bridge 请求零 provider 调用 |
| `package.json` | `test:unit` 加入 `test_gap003_e2e` / `_unit` / `_module` / `_wiring` 四套（随 `568456d` 一起落地，HEAD 已包含，内容为本轮所写） |

未改测试期望、未改生产实现、未提交任何凭据/`.dev.vars`/回测产物。

## 4. 单测 / 回测循环

所有协议请求的 provider 应答均来自内存 harness 的 fetch shim，无真实厂商调用。

| 命令 | 结果 |
| --- | --- |
| `node tests/test_gap003_e2e.mjs` | **24 passed / 0 failed** |
| `node tests/test_gap003_unit.mjs` | **10 passed / 0 failed** |
| `node tests/test_gap003_module.mjs` | **20 passed / 0 failed** |
| `node tests/test_gap003_wiring.mjs` | **7 passed / 0 failed** |
| `node tests/test_gap031_log_fields.mjs` | **12 passed / 0 failed**（13 个写点全部四字段） |
| `node tests/test_gap001_wiring.mjs` | 19/19；`test_gap002_refund` / `test_gap002_wiring` / `test_tasks_video` / `test_gap014_topup` / `test_gap020_security` 均 0 failed |

**检查点先推送**：`2f782c4 test(gap003): assert production worker and cron wiring`，push 后 `git ls-remote` = `2f782c4e1a3467c1cef5ff38ab3fa88b7c97bb7f`，随后才开始全量回测。

隔离回测设置：候选 worktree `/tmp/gap003-final-wt` @ `2f782c4`、同步基线 worktree `/tmp/gap003-base-wt` @ `568456d`；独占端口 **8961 / 8962**（非 8787，未触碰他人实例）；全新持久化目录 `/tmp/gap003-{final,base}-state-896{1,2}-v2`，先导入 `schema.sql`，再由 `scripts/seed.py::build_sql(reset=True)` 生成全新种子，未复用历史库。两 worktree 的 `.dev.vars` 均 gitignored，只含假 OAuth/email 值、oracle 默认 `JWT_SECRET`、`SSRF_ALLOW_PRIVATE_IP=1` 与空 `SSRF_ALLOWED_PORTS`（本地 mock 上游需要）；未打印/提交任何真实凭据。

- 首轮候选回测在缺少 SSRF 本地白名单变量时为 **902/1004**（失败集中在 mock 上游 channel 创建 `base_url rejected: port … is not allowed` 及其级联），判定为配置问题而非回归：补齐变量、丢弃旧库、全新种子重跑。
- 权威命令：`env -u JWT_SECRET python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`。
- 候选：**1004/1004 passed**（failed 0，skipped 0）。
- 同步基线（`568456d`，紧接着用同样的种子/配置顺序执行，避免并行回测互相干扰）：**1004/1004 passed**，失败集合（空）与候选逐条一致，**零新增回归**。
- 任务书给出的 993/1003（9 pxr + 1 gemini-stream）是更早快照的基线；当前 HEAD 已包含 pxr/gemini-stream 修复（如 `8e601a9`），因此以同 HEAD 的同步基线 1004/1004 为准，未引用旧数冒充本轮结果。
- 回测结束后只停止本会话在 8961/8962 的 wrangler，确认端口释放；`reports/backtest-local.*` 留在隔离 worktree，未并入提交。

## 5. 结论

GAP-003 的 8 个模块在生产入口与 cron 调度中可达；协议操作、状态流转、Veo 创建/轮询/内容、失败路径与结算均有 mocked 覆盖并全绿。新增的接线测试补齐了队列审计残留项，全量回测与同步基线完全一致、零新增回归。

## 6. 推送后复核附记

最终推送后（HEAD `d8bec63`）在**干净的独立 worktree** 中复跑：`test_gap003_e2e` 24/24、`_unit` 10/10、`_module` 20/20、`_wiring` 7/7、`test_gap031_log_fields` 12/12，全部通过。共享工作树当时存在其他会话未提交的改动（实时 WS 日志字段、渠道适配器测试登记等），本会话未 staged/commit 这些内容；上述失败只在脏树上出现，与 HEAD 及本任务提交无关。

GAP-003-DONE
