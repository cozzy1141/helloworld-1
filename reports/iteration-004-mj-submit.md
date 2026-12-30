# GAP-004 第一部分 — Midjourney 提交代理 + 路由

- 日期：2026-11-28
- 分支基线：`d122ec9`（GAP-003 已合并）
- 上游对照：`QuantumNous/new-api @185e1e5`（本地检出 `/tmp/newapi-upstream-185e1e5`）
- 范围：**仅第一部分**。第二部分（轮询/计费）与第三部分（管理视图 + 前端）不在本次提交内。

## 1. 本次做了什么

新增 `src/relay/mjproxy.js`，把 Midjourney 代理的提交/查询半边接入现有 Worker：

1. 路由表同时挂在 `/mj/*` 与 `/:mode/mj/*`（对应上游两组 gin RouterGroup），`mode=api` 明确排除给第三部分的管理视图。
2. 只认上游注册过的 15 个方法/路径组合，其余路径返回 `null` 交给原路由链，不影响 `/v1/*`、`/api/*`。
3. 复用现有 token/分组/渠道/密钥/SSRF/task 基础设施，不引入新表、不引入新依赖。
4. 提交类请求按 `dto.MidjourneyRequest` 的字段形态转发到 Midjourney 渠道（type 2 / 5），成功/已存在/排队三类响应写入现有 `task` 表，供第二部分继续轮询与计费。
5. 在 `src/index.js` 的 `routeRequest` 中于 `/v1` 分支之前挂载该模块，并在 CORS 预检中覆盖两类前缀；`package.json` 的 `test:unit` 追加一条新单测命令。

修改/新增文件：

- `src/relay/mjproxy.js`（新增，路由表 + 代理 + task 映射）
- `src/index.js`（import + CORS + 路由挂载，13 行）
- `tests/test_gap004_mj.mjs`（新增，26 个用例）
- `package.json`（`test:unit` 链追加 `node tests/test_gap004_mj.mjs`）
- 本报告

## 2. 上游对照与采用决策

| 上游文件/位置 | 本实现对应处 | 决策 |
| --- | --- | --- |
| `router/relay-router.go:224-244` `registerMjRouterGroup` | `src/relay/mjproxy.js::matchMjPath` + `src/index.js::routeRequest` | **采用**：两组完全相同的路由；`GET /image/:id` 在 `TokenAuth/Distribute` 之前注册，因此免 key；其余路由要求 key。上游注释掉的 `/notify` 不注册。 |
| `relay/mjproxy_handler.go:29-142` `RelayMidjourneyImage` | `handleImage` | **采用**：按 task id 查本地任务、存储 URL 先做 SSRF 校验、GET 取图并透传 Content-Type/状态；未知任务 400。 |
| `relay/mjproxy_handler.go:144-227` `coverMidjourneyTaskDto` | `taskToDto` | **采用**：`id/action/customId/botType/prompt/promptEn/description/state/submitTime/startTime/finishTime/imageUrl/videoUrl/videoUrls/status/progress/failReason/buttons/properties` 字段形态。 |
| `relay/mjproxy_handler.go:312-343` `RelayMidjourneyTaskImageSeed` | `handleImageSeed` | **采用**：GET 上游 `/mj/task/:id/image-seed`，`mj-api-secret` 头，状态码/JSON 原样回传。 |
| `relay/mjproxy_handler.go:345-409` `RelayMidjourneyTask` | `handleFetch` / `handleList` | **采用**：fetch 按当前用户查单任务；list-by-condition 只返回当前用户拥有的任务。 |
| `relay/mjproxy_handler.go:410-620` `RelayMidjourneySubmit` | `normalizeSubmit` / `handleSubmit` | **采用**：`customId::` 与 `<id> uN/r` 解析、`taskId` 分支强制使用原任务渠道、原始 prompt 继承、accept code `1/21/22`、拒绝 codes 以 `{code,description,result}` 返回。 |
| `relay/mjproxy_handler.go:716-730` `getMjRequestPath` | `handleSubmit` 的 URL 拼接 | **采用**：去掉 `mode` 前缀，始终请求上游 `/mj/submit/<route>`。 |
| `service/midjourney.go:25-45` `CovertMjpActionToModelName` | `modelNameFor` | **采用**：`mj_<lowercase action>`，`swap_face` 特例。 |
| `dto/midjourney.go:10-70` | `handleSwap` / `handleUpload` / `taskToDto` | **采用**：`SwapFaceRequest{sourceBase64,targetBase64}`、上传响应 `{code,description,result:[]}`、DTO 字段。 |
| `constant/midjourney.go` | `MJ_ACTIONS` | **采用**：全部 action 常量与 code 语义。 |
| `middleware.Distribute()` / `service.DoMidjourneyHttpRequest` | `selectChannel` / `upstreamBody` / `keyFor` | **采用**：按渠道类型 2/5 选路、`mj-api-secret` 注入、默认剥离 `accountFilter`/`notifyHook`（可用 env 开关恢复）、可选清理 `--fast/--relax/--turbo`。 |
| `model/midjourney.go`（独立 `midjourneys` 表） | **不采用** | 使用现有 `task` 表（GAP-001）落库，避免第二张任务表与双写一致性问题。 |
| `service/midjourney.go` 的 notify/轮询/billing | **不采用（留到第二部分）** | 本次只写 `next_poll_at`/`timeout_at`/`billing_state='none'` 占位，不做轮询、不做扣费。 |
| `controller/midjourney.go` 的 `GetMidjourneyTasks/self` | **不采用（留到第三部分）** | `/api/mj/*` 保持不存在，本模块显式不认领。 |

## 3. 路由与接口契约

所有路径同时支持 `/mj/...` 和 `/:mode/mj/...`（例如 `/fast/mj/submit/imagine`）；`mode=api` 除外。

| 方法 | 路径 | 鉴权 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/mj/image/:id` | **免 key** | query `rand` 可忽略 | 200 图片流（透传上游 Content-Type）；任务不存在 400 `{error:'midjourney_task_not_found'}`，无 URL 400，SSRF 拦截 403 |
| POST | `/mj/submit/{action,shorten,modal,imagine,change,simple-change,describe,blend,edits,video}` | Bearer key | `MidjourneyRequest` JSON：`prompt/customId/botType/notifyHook/action/index/state/taskId/base64Array/content/maskBase64` | `{code,description,properties,result}`；code 1/21/22 为 200 并落库，其他 code → 400 `{description,result,type:'upstream_error',code}` |
| GET | `/mj/task/:id/fetch` | Bearer key | — | 本地 task 映射的 `MidjourneyDto`（JSON 对象）；非本人任务 400 `task_no_found` |
| GET | `/mj/task/:id/image-seed` | Bearer key | — | 上游 JSON 原样透传（含状态码）；非本人任务 400 |
| POST | `/mj/task/list-by-condition` | Bearer key | `{ids:[...]}` | `MidjourneyDto[]`，只含本人任务，按请求顺序 |
| POST | `/mj/insight-face/swap` | Bearer key | `{sourceBase64,targetBase64}` | 上游 `{code,description,result}`，缺失字段 400 `sour_base64_and_target_base64_is_required` |
| POST | `/mj/submit/upload-discord-images` | Bearer key | `{base64Array:[...]}` | 上游 `{code,description,result:[]}` 原样 |

其他约定：

- 鉴权失败沿用项目既有 envelope：`{error:{message,type:'invalid_request_error'|'access_denied'}}`，401（缺 key/无效 key/过期）或 403（用户禁用/IP 不允许）。
- 方法不匹配返回 405；非法 JSON 返回 code 4。
- `submit/action` 解析 `MJ::JOB::upsample::N::uuid` 等 customId；`simple-change` 解析 `<taskId> u1..u4|v1..v4|r`；`change` 要求 `taskId` + `action` + 非零 `index`。
- 带 `taskId` 的后续动作强制走原任务渠道（type 2 或 5 均可），并继承原 prompt；新任务按 `mj_<action>` 作为 model 名选路。
- 上游 key 以 `mj-api-secret` 头传递；渠道 `base_url` 经 `validateUrl` SSRF 校验；`--persist-to` 之类的本地配置不涉及。

## 4. task 表落库映射（不新建表）

`store.insertTask` + `store.markSubmitted` 写入 GAP-001 的 `task` 表：

| task 列 | 值 |
| --- | --- |
| `task_id` | 上游 `result`（上游任务 id） |
| `platform` | `midjourney` |
| `action` / `model_name` / `upstream_model` | 归一化 action / `mj_<action>`（`swap_face` 特例） |
| `user_id` / `token_id` / `token_name` / `group_name` | 当前 token 所属用户与分组 |
| `channel_id` / `key_index` | 选中的 2/5 类渠道及其 key 下标 |
| `status` | code 22 → `QUEUED`，其余成功 code → `SUBMITTED` |
| `upstream_task_id` | 同 `task_id` |
| `properties` | `{action,prompt,customId,botType,description,code,finalPrompt?}` |
| `data` | `{upstream:<响应>,request:<请求>,status,progress:'0%',imageUrl,videoUrl,videoUrls}`；code 21 可带 `SUCCESS` + `imageUrl` |
| `billing_state` | `none`（第二部分负责 reserve/charge/refund） |
| `next_poll_at` / `timeout_at` | `now+30` / `now+600` 占位，第二部分消费 |
| `request_id` | 本次请求关联 id |

重复 `task_id` 且不属当前用户时返回 `task_not_found`，不覆写已有行。`fetch`/`list`/`image-seed` 均按 `user_id` 过滤。

## 5. 单元测试

`tests/test_gap004_mj.mjs`：内存 SQLite 假 D1 + 本地 mock 上游（无外网依赖），**26 个用例全部通过**：

```text
node tests/test_gap004_mj.mjs
GAP-004 MJ suite: 26 passed, 0 failed
```

覆盖：双前缀路由表、customId/simple-change 解析、10 个 submit 路由的动作映射与上游 wire 形态、私有字段剥离、任务落库字段、`change/action` 原渠道继承、上游错误 code 与 code 21、fetch DTO、用户隔离、list-by-condition、image-seed 转发/渠道禁用、换脸、上传、免 key 取图与 SSRF/非 200 透传、缺 key/无效 key/过期/禁用 token、405、Worker 挂载与 request id/第三部分路径不认领。

`npm run test:unit` 的其他既有用例中，`test_gap023_pat_wiring.mjs` 需要外部 `127.0.0.1:8787` 上的 wrangler 实例；本机未起该实例时它连接失败，这属环境前提，非本次改动引入。本次用独立端口 8951 的隔离回测验证运行时回归。

## 6. 隔离回测

环境：

- worktree `/work/gap004-mj-wt`，起点 `d122ec9`，与并行会话目录/端口完全隔离。
- 全新 D1：`/tmp/gap004-mj-state/state`（worktree 内 `.wrangler` 指向该目录，git 未跟踪），依次执行根 `schema.sql`、`scripts/migrate.py --local` 的定义（由于 Colab 上每次 wrangler CLI 调用耗时数秒，把该脚本的 `TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS` 导入后在一次 `wrangler d1 execute --file` 中批量应用，语义与逐条执行一致）、`scripts/seed.py::build_sql('AdminPass123!', True)` 的 reset SQL。软链 `.wrangler` 仅本地使用，提交前移除。
- `.dev.vars`（本地 gitignored，仅 mock/伪值）：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`。
- 独占端口：`wrangler dev --local --ip 127.0.0.1 --port 8951 --inspector-port 8952 --persist-to /tmp/gap004-mj-state/state`，日志 `/tmp/gap004-mj-wrangler.log`。
- 命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8951`。

结果：**993/1003**（failed=10，skipped=0），命令输出 `==> 993/1003 passed`，与同步基线数量一致。

失败项与同步基线（9 项 pxr + 1 项 gemini-stream）逐条对比（本次与基线的失败名称集合、顺序完全相同）：

| # | 失败 check | 基线 | 本次 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | `pxr: previous_response_id reaches a same-wire Responses channel` | FAIL | FAIL | 同步基线 |
| 2 | `pxr: Responses object echoes previous_response_id` | FAIL | FAIL | 同步基线 |
| 3 | `pxr: chained request is billed once (consume log written)` | FAIL | FAIL | 同步基线 |
| 4 | `pxr: stateless cross-wire conversion rejects previous_response_id (400)` | FAIL | FAIL | 同步基线 |
| 5 | `pxr: the same cross-wire call without the reference reaches the channel` | FAIL | FAIL | 同步基线 |
| 6 | `pxr: rejected stateful conversion writes no consume log` | FAIL | FAIL | 同步基线 |
| 7 | `pxr: soft error is rendered in the client protocol envelope` | FAIL | FAIL | 同步基线 |
| 8 | `pxr: unpriced model admitted when its channel names it (no offline echo)` | FAIL | FAIL | 同步基线 |
| 9 | `pxr: unpriced model request is billed` | FAIL | FAIL | 同步基线 |
| 10 | `gemini-stream: fragmented functionCall args reach chat as one call` | FAIL | FAIL | 同步基线 |

零新增回归：失败集合与基线完全相同（`set(ours.fail) == set(baseline.fail)`，10 项且顺序一致），skipped 均为 0，未出现新的 check 失败。本次原始输出保存在 `/tmp/gap004-mj-backtest.log`，报告生成在 `/work/gap004-mj-wt/reports/backtest-local.{json,md}`（这两个共享报告文件在提交前还原为分支原状，避免与并行会话冲突）。

## 7. 未做部分与接口契约（留给后续会话）

### 第二部分：任务轮询与计费（明确未实现）

- 不启动定时轮询，不消费 `next_poll_at`/`timeout_at`，不调用上游 `/mj/task/:id/fetch` 更新任务。
- 不做 notify 回调用的任务完成/失败收敛，不做 `SUCCESS/FAILURE` 终态推进与 `progress` 更新。
- 不做按次计费：不写 `quota`/`refunded_quota`，不做 reserve/charge/refund，不写 `logs` 消费日志。
- 预留契约：第二部分读取 `task.status IN (SUBMITTED,QUEUED)`、`next_poll_at<=now` 的行，以 `upstream_task_id`、`channel_id`、`properties.action` 轮询；把 `data.upstream` 快照合并进 `data`；成功时写 `imageUrl/videoUrl/progress='100%'`、`status=SUCCESS`，失败时写 `failReason`、`status=FAILURE` 并按 `billing_state` 做退款。

### 第三部分：管理视图与前端（明确未实现）

- 不注册 `GET /api/mj/` 与 `GET /api/mj/self`；当前 `/api/mj/*` 保持 404（单测断言）。
- 不新增前端页面/表格/筛选器。
- 预留契约：管理员列表从第 4 节的 `task` 表按 `platform='midjourney'` 查询并返回 DTO；self 视图用当前用户 id 过滤；分页/条件参数与 GAP-001 任务管理保持一致。

## 8. 风险与注意事项

1. 上游 code 21 可能在 `properties` 中带完成结果；本实现把 `SUCCESS/imageUrl` 写进 `data`，但第二部分仍需以轮询结果为准覆盖。
2. 提交动作选择渠道时带 `taskId` 的请求强制复用原渠道；若原渠道已被删除且当前 group 无可用 2/5 类渠道，返回 `no_available_channel`（503），与上游“找不到渠道”语义一致。
3. 图片代理按本地 task 表的 `data.imageUrl` 取图；第二部分尚未把轮询结果写回该字段，因此第一部分提交的任务在轮询实现前 `GET /mj/image/:id` 会返回 400 `midjourney_task_image_unavailable`。code 21 携带 imageUrl 的情况除外。
4. `notifyHook`/`accountFilter` 默认从上游请求体中剥离，如需透传，部署方显式设置 `MJ_NOTIFY_ENABLED=true` / `MJ_ACCOUNT_FILTER_ENABLED=true`。
5. 本次不向 `/mj/*` 写计费日志，不能用于生产按量收费；上线前必须完成第二部分。
6. 并行会话正在改 `src/index.js` 等同文件；推送前需 rebase 并只解自己区域冲突，不覆盖他人改动。

GAP-004-PART1-DONE
