# iteration-003 · GAP-003 任务插件协议路由接线

## 1. 目标与范围

把已 rescue 的 8 个 GAP-003 协议模块（`bridge_gap003`、`http_gap003`、`image_plugin`、`protocol_engine`、`protocols`、`routes_gap003`、`veo`、`wire`）真正接入 Worker 入口 `src/index.js`，覆盖：

- 协议路由在普通 `/v1` relay 之前claim请求；未认领的模型/路径保持 `null` 语义，继续交给 GAP-001 / relay / gemini / image / video 旧处理器。
- Responses / openai_video / openai_image / Google Veo 原生 `:predictLongRunning`、operations 查询、artifact content 的提交、轮询、状态推进与结算。
- cron tick（`scheduled()`）驱动持久化任务推进；任务失败/超时按既有 billing CAS 退款，不重复扣费或重复结算。
- 所有 mocked 单测/E2E 全绿；隔离全量回测与同步基线逐条对齐。

实现侧修改文件：

| 文件 | 变更 |
| --- | --- |
| `src/index.js` | 注册协议路由与协议 cron poller；路由使用 `request.clone()`，未认领时原请求体完整交给下游；与上游 GAP-011 的 `PLAYGROUND_PATH` 导入合并时去重。 |
| `src/tasks/routes_gap003.js` | 为 Responses retrieve 保留「请求到达时的状态」并触发下一次刷新；background 标记落到任务属性；Veo operation 未认领时返回 `null`；Veo 视图带 host origin；视频 retrieve 按平台返回 OpenAI/新 API 两种形态；图片先选渠道再建任务；显式 `openai_video` 允许合成 `ModelPrice`；统一在 `null` fall-through 前释放 rate lease。 |
| `src/tasks/protocol_engine.js` | 新提交固定 `SUBMITTED/queued`，进度提示不触发状态跃迁；本地 echo 任务落 artifact 并在首次查询时结算；mock 返回非 `Response` body 的可读性；Gemini/Veo artifact 走 host-prefixed 网关取回路径；cron poller 只处理 `google_veo`；consume log 补齐 GAP-031 四字段。 |
| `src/tasks/service.js` | Google files 使用 `x-goog-api-key` 而非 Bearer，并使用网关 fetch 路径；GAP-002 leased poller 跳过 `google_veo`，与 GAP-003 poller 职责互斥，避免双重轮询/结算。 |
| `src/tasks/veo.js` | operation 名称改写为网关 task id，done 结果输出网关 artifact URI；`responses_background` 作为 host-only 标记；Veo 能力声明。 |
| `src/tasks/protocols.js` | `inProgressResponsesObject()` 携带 background 标记。 |
| `src/tasks/wire.js` | 新增 `artifactFetchUrl()`，把 provider 文件 URL 转成网关 content-proxy 路径。 |
| `src/tasks/http_gap003.js` | `runSubmitAs()` 支持覆盖 `pricingCfg`（显式插件/合成价格）。 |
| `src/tasks/protocol.js` | `ECHO_MP4_BYTES` 改为真正的 `Uint8Array`，修正二进制下载被写成 ASCII 十进制文本的问题。 |
| `tests/test_gap003_unit.mjs` | 新增 mocked 单测：协议可达性、状态流、Veo 创建/轮询/内容、失败路径。 |

## 2. 上游对齐依据

以 `QuantumNous/new-api` 上游基线 `185e1e5` 为准，逐项比对了：

- `router/task-plugin-protocol-router.go`、`router/task-router.go`、`router/video-router.go`、`router/relay-router.go`：按 `HostProtocols()` 注册 `openai_responses` / `openai_image` / `openai_video` 的操作；未被任何插件认领的模型/路径回落到普通 Relay。
- `relay/plugin_protocol.go::pluginTaskStatus`：`SUCCESS → completed`、`FAILURE → failed`、`IN_PROGRESS → in_progress`、`NOT_START/SUBMITTED/QUEUED/UNKNOWN/"" → queued`；本轮提交固定 `SUBMITTED`，首次 query/cron 才推进到 `IN_PROGRESS`。
- `plugins/tasks/google/plugin.js`：`:predictLongRunning` 与 operations 查询声明；terminal operation 以网关 task id 重命名；artifact 通过 `/v1/tasks/{id}/artifacts/{id}/content` 暴露；Google wire 使用 `x-goog-api-key`。
- `plugins/tasks/sora/plugin.js`：openai_video 的 create/retrieve/content 对象形态与进度字段。

## 3. 开源方案检索与采纳/拒绝理由

检索方式：GitHub repository search（`new-api task plugin gateway`、`one-api task plugin`）与 npm registry search（`cloudflare durable task queue`），并直接阅读上游仓库源码。

- **采纳**：`QuantumNous/new-api @185e1e5` 的 task-plugin protocol router、Google/Sora 插件协议与状态映射。理由：与本仓库既有 D1 任务表、billing CAS、artifact 表结构最接近，可直接映射为 Worker 路由 + 持久化任务状态，不需要引入新基础设施。
- **采纳（本地既有）**：`src/tasks/service.js` 的租约轮询与退款路径。理由：GAP-002 已经保证「条件 CAS + 退款日志」，本轮只做平台职责切分，不重写结算。
- **拒绝**：`QLHazyCoder/new-api-video-gateway-plugin`、`HeWenbin-bobo/new-api-plugins`、`10dian-ai/seedance-newapi-bridge` 等第三方网关插件。理由：它们只做单一厂商桥接或 MCP 封装，没有新 API 的 host protocol 注册、未认领回落、D1 持久化任务表/结算语义；引入会增加依赖和协议漂移风险。
- **拒绝**：`@dbos-inc/dbos-sdk` 等 durable workflow SDK。理由：依赖 Postgres/独立控制面，无法在本 Worker + D1 架构内复用；状态机完全可由现有 CAS + leased poll 表达。
- **拒绝**：OpenAI/Google 官方 SDK 作为路由层。理由：只解决 wire 请求构造，不解决多协议 host 路由、任务状态机与网关 artifact 鉴权；本轮直接在 `wire.js`/`veo.js` 内实现最小 wire 适配即可。

## 4. 单测结果（全部 mocked，无真实厂商调用）

| 测试 | 结果 |
| --- | --- |
| `node tests/test_gap003_e2e.mjs` | **24 passed, 0 failed** |
| `node tests/test_gap003_unit.mjs`（新增） | **10 passed, 0 failed** |
| `node tests/test_gap003_module.mjs` | **20 passed, 0 failed** |
| `node tests/test_gap031_log_fields.mjs` | **11 passed, 0 failed**（含新增 protocol_engine consume log 四字段） |
| `node tests/test_gap001_wiring.mjs` | **19 passed, 0 failed**（fall-through 未破坏） |
| `node tests/test_tasks_video.mjs` | **55 passed, 0 failed** |
| `node tests/test_gap002_refund.mjs` + `tests/test_task_polling_*.mjs` | 全绿（轮询职责切分后退款/租约/超时路径不回退） |
| `node tests/test_gap014_topup.mjs` | **25 passed, 0 failed**（rebase 后相邻改动未回退） |
| `npm run test:unit` 中离线部分 | 全绿；脚本内 `test_gap023_pat_wiring` 等需要常驻 `127.0.0.1:8787` 的实例，按隔离要求未占用该端口，改由隔离实例上的全量 backtest 覆盖。 |

`tests/test_sse.mjs` 的 idle-heartbeat 用例是计时敏感用例，重跑 3 次均 13/13；`tests/test_native_channel_adapters.mjs` 的 bedrock key 格式失败在 rebase 基线 `3e2cf6c` 上同样存在，非本轮引入。所有协议/E2E 请求的 provider 应答都来自内存 harness 的 fetch shim，没有外网/真实厂商调用。

## 5. 隔离回测（检查点推送后执行）

- 分支 `gap003-impl`，独立 worktree `/tmp/gap003-wt`；检查点提交 `1ce37e0` 推送后再执行回测，随后把回测后修复与报告提交为 `8430aac`。期间按流程 `git pull --rebase origin migration/colab-20261126` 验证了与上游 GAP-002/009/011/014 的兼容性；由于检查点分支已经推送，最终发布采用不强制推送的合并提交 `64a3428` 吸收上游改动，再 cherry-pick 回测后修复，远端指针保持 fast-forward。
- 隔离 wrangler：**端口 8897**（未使用、未停止任何人的 8787/8899），`--persist-to /tmp/gap003-wrf-state` 全新持久化目录；先 `schema.sql` 再 `scripts/seed.py::build_sql(reset=True)` 生成全新种子，不复用历史库。
- `.dev.vars` 为本地 gitignored 文件，只含假 OAuth/email 值与 oracle 约定的 `JWT_SECRET`，未提交、未打印任何真实凭据。
- 权威命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8897`。
- 结果：**993/1003 passed**（failed 10，skipped 0），与同步基线逐条一致：9 条 `pxr` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`，无新增任务/协议回归。
- 回测生成物 `reports/backtest-local.*` 留在隔离工作树，不并入本轮提交；回测结束后停止本会话的 8897 wrangler，不影响其他实例。

## 6. 关键修复记录

1. 协议 router 在 `/v1/responses` 上读取 JSON 判断模型归属，原先消耗了 body，导致未认领的 `gpt-4o` 回落到 relay 时模型为空（400）。入口改为把 `request.clone()` 交给 router，原请求保持完整。
2. 未认领路径（如 `gpt-4o` Responses、非 Veo `:predictLongRunning`、未知 operation）统一在 router 内释放本轮 rate lease，避免下游 handler 再建租约时双重计数。
3. GAP-002 已合并的 minute poller 会用 Bearer 轮询所有平台；本轮把 `google_veo` 划归 GAP-003 poller（`x-goog-api-key` + operation 改写），GAP-002 poller 显式跳过，保证同一任务只被一个 poller 推进。
4. 早期合并树中的 `src/index.js` 缺少 `PLAYGROUND_PATH` / `handlePlaygroundRequest` 绑定（GAP-011 合并遗留），任何请求都会 500；本轮一度补回导入，rebase 到上游修复提交后两份导入重复，最终分支只保留一份绑定。
5. `ECHO_MP4_BYTES` 从冻结数组改为 `Uint8Array`，修复 content 下载返回 ASCII 十进制串而非 MP4 字节的问题。

## 7. 结论

8 个 GAP-003 模块已完成入口接线；协议路由、状态推进、Veo 原生 wire、artifact 鉴权/下载与结算失败路径均有 mocked 覆盖且全绿。隔离全量回测与基线一致（993/1003，9 pxr + 1 gemini-stream），未引入回归。

GAP-003-DONE

## 8. 合并到 main 迁移分支（migration/colab-20261126）

### 8.1 合并方式

- Step 0 复核：`/work/newapi` 具备 `.git`、`wrangler.toml`、`scripts/`、`schema.sql`，凭证 helper 已指向只读 credential store（未读取/打印内容）；`git fetch origin` 后远端头 `gap003-impl=a53b0983f5c823049adb711165226cc0be46cd9c`、`migration/colab-20261126=86d37bfe0b0416efb50c622d166743fb19b61edd`。转录与远端分支均无第二个 GAP-003 合并会话。
- 历史核查：`gap003-impl` 的 `64a3428` 已把 `86d37bf` 作为祖先合入（`merge-base=86d37bf`，左右分歧 `0 3`）。因此在独立 detached worktree `/tmp/gap003-merge-wt`（**不碰共享脏树**）执行 `git merge --ff-only origin/gap003-impl`，无文本冲突，未建新的远程隔离分支；合并代码先在 `86d37bf..a53b098` 推送落袋，再开始回测。
- 最终推送：`git push origin HEAD:migration/colab-20261126`（无 force），`git ls-remote` 复核远端头；本报告追加后再推送一次，主分支头即最终提交。

### 8.2 冲突处理与互斥设计核对

FF 合并无需手工解冲突，仍逐点核对 GAP-002/GAP-003 双轮询边界，两边逻辑均保留：

- `src/tasks/service.js::pollDueTasks`：GAP-002 的 D1 租约轮询仍负责 sweep/失败退款，但显式 `if (task.platform === VEO_PLUGIN_KEY) continue`；`scheduledTaskPoll`/`runPollTick`/分钟 cron 过滤与 `wrangler.toml` 的两条 cron 均保留。
- `src/tasks/protocol_engine.js::pollDueProtocolTasks`：仅处理 `google_veo`，以 `x-goog-api-key` 与 operation 名改写轮询；其它平台明确留给 GAP-002 poller。
- `src/index.js::scheduled`：同时保留 `scheduledTaskPoll(event, env, ctx)` 与 `ctx.waitUntil(pollDueProtocolTasks(env))`；协议路由在普通 relay 前 claim，未认领请求 clone 后原样回落。
- 结算：两边终态都走 `store` 条件 CAS；失败/超时仍由 GAP-002 的 `billing.settleForRelay` 负 delta 退款路径记账，没有删掉任一方的轮询器或退款路径。

### 8.3 合并后测试与互斥验证

| 测试 | 结果 |
| --- | --- |
| `node tests/test_gap003_e2e.mjs` | 24 passed, 0 failed |
| `node tests/test_gap003_unit.mjs` | 10 passed, 0 failed |
| `node tests/test_gap003_module.mjs` | 20 passed, 0 failed |
| `node tests/test_gap002_refund.mjs` | 全绿（含并发双失败只退一次） |
| `node tests/test_gap002_wiring.mjs` | 全绿（真 Worker `scheduled` 入口） |
| `node tests/test_gap031_log_fields.mjs` | 11 passed, 0 failed |
| `node tests/test_gap001_wiring.mjs` | 19 passed, 0 failed |
| `node tests/test_tasks_video.mjs` | 55 passed, 0 failed |

另用离线 harness 做了 3 项直接互斥验证（临时脚本在 `/tmp`，未提交）：

1. `google_veo`：GAP-002 poller 扫描到 due 任务但 provider 请求数为 0；GAP-003 poller 每次 tick 仅一次 `GET /v1beta/...` 且头为 `x-goog-api-key`，SUCCESS 后只有一条 consume log。
2. `openai_video`（非 Veo）：GAP-003 poller 零 provider 请求；GAP-002 poller 每 tick 仅轮询一次并结算成功，无退款日志。
3. GAP-002 退款路径：provider 500 连续失败 → FAILURE，恰好一条 type-6 退款日志，wallet 全额恢复。

### 8.4 合并后隔离全量回测

- 独占端口 **8895**（未使用/未停止任何人的 8787/8899）；全新持久化目录 `/tmp/gap003-merge-wrf-8895`，先导入 `schema.sql`，再由 `scripts/seed.py::build_sql(reset=True)` 生成全新种子并导入，未复用历史库。
- `.dev.vars` 为本地 gitignored 文件，仅含假 OAuth/email 值与回测 oracle 默认 `JWT_SECRET=dev-only-insecure-secret-change-me`；未提交、未打印真实凭据。
- 权威命令：`env -u JWT_SECRET python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8895`。
- 结果：**993/1003 passed**（failed 10，skipped 0），即 9 条 `pxr` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。
- 同步基线重跑：同一时刻在另一个隔离 worktree（pre-merge `86d37bf`）用端口 **8896**、全新 D1 目录与种子跑同样命令，同样 **993/1003**；两边失败项名称按顺序逐条完全相同（9 pxr + 1 gemini-stream），**零新增回归**。两个本次起的 wrangler 均已停止，其它会话实例未受影响；`reports/backtest-local.*` 留在隔离工作树未并入提交。

GAP-003-DONE（在主分支 migration/colab-20261126 上）
