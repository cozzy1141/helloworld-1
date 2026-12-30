# 迭代 001 — GAP-001 任务/视频路由接线

- 日期：2026-11-28
- 范围：`QuantumNous/new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855` 对照本地 `migration/colab-20261126`（开工头 `36daabd`）
- 约束遵守：轮询 cron / 超时退款实现属于 GAP-002，本轮**只做路由接入 + 状态流转接线与验证**，不改 `wrangler.toml` cron、不改退款实现。

## 0. 开工前检查（Step 0）

| 检查 | 结果 |
| --- | --- |
| `/work/newapi/.git` | 存在，分支 `migration/colab-20261126`，HEAD `36daabd8e62edd16c70dcbc41d70b17def4cb2cc` |
| `wrangler.toml` / `scripts/` / `schema.sql` | 三者齐全，仓库完整，**无需 clone**，凭证文件仅配置在 git credential helper，未读取、未打印 |
| `git ls-remote origin refs/heads/migration/colab-20261126` | `36daabd…`，与本地头一致 |
| 是否已有会话在做 GAP-001 | 已查 `/tmp/.pi/agent/sessions/*.jsonl`：活跃会话分别是 GAP-055（前端）、GAP-024（RBAC）、GAP-031（日志字段）等；最近提到 GAP-001 的会话只是读取队列文本，没有实现/推送记录。未发现并发接线会话 |
| 共享工作树 | 4 路并行会话有未提交改动（GAP-055/024/031 的前端、`src/relay/*`、`reports/*`）。为避免覆盖，本轮在 `/tmp/gap001-wt` 的同一仓库 worktree（`gap001-impl` 分支）中实施，只提交自己的路径；push 前 `pull --rebase`，冲突只解自己的区域 |

## 1. 上游对照（基准 185e1e5）

| 上游实现 | 本地对应 | 差距结论 |
| --- | --- | --- |
| `router/task-router.go`：`POST /v1/tasks/:key`（TokenAuth + PrepareTaskPluginSubmit + Distribute + RelayTask）；`GET /:key`、`GET /:key/artifacts`（TokenAuth）；`GET|HEAD /:key/artifacts/:artifact_key/content`（`TokenOrTaskArtifactAccessAuth`） | `src/tasks/routes.js::routeTaskRequest` + `src/tasks/http.js` | handler 齐全但 `src/index.js` 从未调用 → 端点全部不可达；**缺签名 URL 免 token 下载、缺 HEAD** |
| `router/video-router.go`：`POST /v1/video/generations`（PinTaskPluginEndpoint/TaskPluginEndpointOnly/PrepareTaskPluginEndpoint + RelayTask）；`GET /v1/video/generations/:task_id`（RelayTaskFetch）；`POST /v1/videos/:video_id/remix`（RelayTask） | `src/video/routes.js` + `src/tasks/routes.js::matchTaskRoute` | 三条路由已实现，但因同一入口未接线而不可达 |
| `service/task_artifact_access.go`：`IssueTaskArtifactAccess` 以 `CryptoSecret` 对 `v1\0taskID\0artifactKey` 做 HMAC-SHA256 + base64url 签发 `?access=`；`VerifyTaskArtifactAccess` 常量时间校验，先验签再读库 | 无 | 需补；本地用 WebCrypto 等价实现（Workers 兼容） |
| `middleware/task_artifact_access.go`：出现 `access` 参数即走能力校验；无效一律 404 + `Cache-Control: private, no-store`；有效则不要求 Bearer token | 无 | 需补 |
| `service/task_polling.go` / `model/task.go`：状态 `NOT_START → SUBMITTED/QUEUED/IN_PROGRESS → SUCCESS/FAILURE`，`task`/`task_artifact` 持久化 | `src/tasks/{protocol,service,store}.js`、`src/tasks/schema.sql` | 状态机与表结构已实现；DDL 只在 `src/tasks/schema.sql`（懒建表），未进主 `schema.sql` / `scripts/migrate.py`；GET 查询会按需 refresh，接线后即可走通创建→轮询→终态 |

## 2. 可复用方案搜索（采用 / 不采用）

| 来源 | 结论 |
| --- | --- |
| **上游 `185e1e5` 自身**（`router/task-router.go`、`router/video-router.go`、`service/task_artifact_access.go`、`middleware/task_artifact_access.go`、`controller/task.go`） | **采用**：直接复用其路由分组顺序、能力 URL 的 `access` 参数名与 HMAC 消息格式、先验签后查库、无效访问 404 的语义；避免自造协议。 |
| **本仓库迭代 D 模块**（`src/tasks/routes.js`、`src/video/routes.js`、`src/tasks/http.js`、`src/tasks/service.js`、`tests/test_tasks_video.mjs`） | **采用**：这是为同一上游差距写的本地实现，已完成状态机/计费/产物/测试；本轮只接线 + 补齐差距，不重写。 |
| 第三方任务队列（BullMQ / Celery / Temporal 等） | **不采用**：本服务是 Cloudflare Worker + D1，无常驻进程/Redis；上游也是数据库轮询 + 定时任务，引入新基础设施会破坏部署形态。轮询器（GAP-002）已在本仓库实现。 |
| `node:crypto` 的 `createHmac` | **不采用**：Workers 运行时没有 Node 加密模块；改用标准 WebCrypto `crypto.subtle`，Node 22+ 单测也可直接跑。 |
| 新增 npm 依赖（cookie/HMAC/路由框架） | **不采用**：`routeTaskRequest` 已实现路径 matcher 与错误信封，新增依赖只增加供应链与 bundle 成本，无功能收益。 |

## 3. 旧 todo 的 6 个 P0 项逐项核对与接线清单

这 6 项对应 `reports/upstream-gap-todo.md`「异步任务、视频与 Midjourney」的前 6 条（49–54 行）。核对结论：**handler/状态机都已存在，缺口统一是“路由未接”**，外加表迁移未合并与签名下载缺失。

| # | 旧 todo P0 项 | 本地核对（开工时） | 本轮动作 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `/v1/tasks/{key}` 任务提交端点缺失 | `routeTaskRequest` 的 `task`+POST 分支完整（`handleTaskSubmit`→`runSubmit`→`submitTask`）；`src/index.js` 未调用，路由不可达 | 在 `/v1*` 通用分支前插入接线；单测覆盖经 `index.js` 入口创建 | 已完成（§4） |
| 2 | `/v1/tasks/{key}`、`/artifacts`、`/artifacts/{id}/content` 查询/下载缺失 | 三个 handler 都在 `src/tasks/routes.js`；不可达；内容下载只接受 Bearer token，不支持 `HEAD`、不支持上游签名 `access` | 接线（含 GET/HEAD）；新增 `src/tasks/artifact_access.js` 与 `content_url`；单测覆盖属主 404、签名免 token、HEAD | 已完成（§4） |
| 3 | `task`、`task_artifact` 数据表缺失 | 表与索引定义在 `src/tasks/schema.sql`，`store.ensureTaskSchema` 懒建表；主 `schema.sql` / `scripts/migrate.py` 缺失 | 合并幂等 DDL 与 `poll_failures` 增量 ALTER 到主 schema/migrate | 已完成（§4） |
| 4 | `/v1/video/generations` 视频生成端点缺失 | `handleVideoGenerate` 已实现；不可达 | 接线 + 单测/隔离实例 HTTP 验证 | 已完成（§4） |
| 5 | `GET /v1/video/generations/{task_id}` 视频任务查询缺失 | `handleVideoQuery` 已实现（new-api 信封 + 进度）；不可达 | 接线 + 单测覆盖 `pending/running→success/failed` 状态流转 | 已完成（§4） |
| 6 | `POST /v1/videos/{video_id}/remix` 视频 remix 缺失 | `handleVideoRemix` + `loadRemixParent` 已实现；不可达 | 接线 + 单测覆盖父任务约束 | 已完成（§4） |

### 与 GAP-002 的重叠边界

- 状态流转（QUEUED/IN_PROGRESS → SUCCESS/FAILURE）由 `GET` 查询触发的 `refreshTask` 完成；本轮只验证它经接线后可达。
- `pollDueTasks` / `scheduledTaskPoll` / cron / 超时**退款**的代码和接线均**留给 GAP-002**；本轮不为 cron 增加配置。超时测试只断言经查询刷新后的状态为 `failure` 与 `fail_reason`，不新增退款实现（退款是当前代码已有的 GAP-002 行为）。

## 4. 修改清单与测试

### 修改文件（都在自己的 worktree / 分支内）

| 路径 | 改动 |
| --- | --- |
| `src/index.js` | 新增 `routeTaskRequest` import；在通用 `/v1*` 分支之前调用它，命中即返回。非任务路径返回 `null`，原 relay 行为不变。**未接 `scheduledTaskPoll`（GAP-002）** |
| `src/tasks/artifact_access.js` | **新增**：WebCrypto HMAC-SHA256 能力 URL（上游 `access` 参数语义），签发/常量时间校验/单参解析/`content_url` 生成 |
| `src/tasks/routes.js` | 接线后支持 `HEAD`；签名能力可跳过 Bearer 鉴权（先验签、再查库；任务完成 + 属主仍有效才放行）；`GET /v1/tasks/{id}`、`/artifacts` 返回上游同名字段 `content_url` |
| `src/tasks/http.js` | `artifactResponse` 支持 `head`，HEAD 保留 status/headers 而不发 body |
| `src/video/routes.js` | `GET /v1/video/generations/{id}` 的 `data.content_url` 补签名下载 URL |
| `schema.sql` | 合入 `task` / `task_artifact` DDL 与 4 个索引（幂等 `CREATE IF NOT EXISTS`）；`poll_failures` 仍由增量迁移/懒建表添加，以保持本文件可重复执行 |
| `scripts/migrate.py` | `TABLES` 增加两张表；`MIGRATIONS` 增加 `task.poll_failures`；`INDEXES` 增加四个索引 |
| `package.json` | `test:unit` 追加 `test_tasks_video.mjs` 与 `test_gap001_wiring.mjs` |
| `tests/test_gap001_wiring.mjs` | **新增**：静态接线断言 + 真 Worker 入口 e2e（SQLite D1 垫片）+ 注入时钟/上游的状态流转测试，全部离线 |

### 单测结果（本工作树，Node v22.23.4）

| 命令 | 结果 |
| --- | --- |
| `node tests/test_gap001_wiring.mjs` | **19/19**（静态接线 4、签名能力 3、Worker 端到端 9、状态流转 3） |
| `node tests/test_tasks_video.mjs` | **55/55** |
| `node tests/test_task_polling_schema.mjs` | ok（老表补列仍可迁移） |
| 其余 `tests/test_task_polling_*.mjs` | 全部通过 |

覆盖点：任务创建→查询→按需轮询→success、queued→running→success、上游失败→failure、超时→failure（不额外请求上游）、视频生成/查询/remix、产物 Bearer 与免 token 签名下载、HEAD、无效签名 404、他人令牌 404。所有上游请求均为注入的假 fetch 或本地离线回显，**没有调用真实上游任务接口**。

`npm run test:unit` 中的 GAP-023/PAT 等黑盒用例需要活着的 Worker（`BASE`，默认 8787）；本轮按约定使用独占端口的隔离实例运行，不复用也不停止别人的 8787。

## 5. 回测结果（提交检查点后执行）

- **检查点**：代码先提交为 `d9de81f`（`feat(gap-001): wire task and video routes into Worker entry`）并 push 到
  `migration/colab-20261126`；`git ls-remote` 核对远端头与本地 HEAD 一致
  （`d9de81f17ce118721fcc9baa924827bfb4c5a696`）后才开始回测。回测中产生的
  `reports/backtest-local.*` 仅留在隔离工作树，不并入主工作树。
- **隔离环境**：独立 worktree `/tmp/gap001-wt`，端口 **8899**（非 8787，未触碰并行会话），
  全新 `--persist-to /tmp/gap001-wrf-state`，全新 `schema.sql` + `scripts/seed.py` 种子；
  worktree 内 gitignored `.dev.vars` 为假值，JWT 与 oracle 默认一致（未提交、未打印密钥）。
  先在该实例上以 `BASE=http://127.0.0.1:8899 npm run test:unit` 跑完整单测（退出码 0，全绿），
  随后清库、重建种子，再跑回测。
- **权威回测**：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8899`
  → **993/1003 passed**，failed 10，skipped 0；与同步基线完全一致，没有新增失败。
  失败项仍是原有 9 条 `pxr` + 1 条 `gemini-stream`，没有一条落在任务/视频路由上。
- **活体黑盒冒烟**（同一个 8899 实例，admin 登录→建 token）：
  `POST /v1/tasks/openai_video` 200 且带 `X-NewAPI-Task-Id`；`GET /v1/tasks/{id}` 200
  且 `status=succeeded`、产物带签名 `content_url`；该 URL 免 Bearer GET 200，HEAD 200
  且 body 长度 0；`POST /v1/video/generations` + `GET /v1/video/generations/{id}` 200 且
  `data.status=SUCCESS`、`data.content_url` 已签名。全程无真实上游任务请求。

## 6. 结论

GAP-001-DONE
