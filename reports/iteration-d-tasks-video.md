# 迭代 D 执行报告 — 任务与视频（tasks / video）

> **2026-11-24 续：GAP-002（轮询 cron、超时/失败退款）已在 §8 完成并验证。**
> 本报告 §0–§7 是 11-23 的迭代 D 记录（路由实现 + GAP-002 之前的轮询），保留原样。

- 日期：2026-11-23（§8：2026-11-24）
- 对标上游：QuantumNous/new-api @ `185e1e5` — `model/task.go`、`relay/relay_task.go`、
  `service/task_polling.go`（轮询/超时/退款）、`router/video-router.go`、
  `relay/channel/task/sora/adaptor.go`、`dto/openai_video.go`
- 范围：只新增文件；未修改任何已有文件（`src/index.js`、`package.json`、`DESIGN.md`、
  `wrangler.toml`、`schema.sql` 均未动），未 commit。

## 0. 验证状态

会话恢复后已实际执行（Node v24.22.1，运行中的 wrangler dev :8787）：

| 硬约束 / 项目 | 结果 |
| --- | --- |
| 只写自己的新文件、不改已有文件、不 commit | ✅ 满足 |
| 不重复启动 wrangler | ✅ 满足（复用 8787） |
| `node --check` 8 个新模块 | ✅ 通过 |
| `node tests/test_tasks_video.mjs` | ✅ **55/55**（含 SQLite 引擎/HTTP 集成部分） |
| `npm run test:unit` | 所有套件通过，**除 `test_protocol_convert` 32/35** |
| 基线回测 `tests/backtest.py --mode local` | **972/973**，1 FAIL 为 `gemini-stream: fragmented functionCall args reach chat as one call` |

**关于这两处失败——都不是本迭代造成的**：新模块没有被任何已有文件 import
（`grep` 确认 `protocol_convert.js` 与 `test_protocol_convert.mjs` 不含 `tasks/`、`video/` 引用），
`src/index.js` 未改，运行中的 Worker 行为与之前相同。失败点都在
`src/protocol_convert.js` 的 Gemini `partialArgs` / `willContinue` 片段合并逻辑——
该文件带有“迭代 41”标记，属于其他并行会话正在进行的改动；回测总数也从 970 变成 973，
说明有会话新增了用例。建议由负责 protocol_convert 的会话处理；等他们的改动稳定后再回到
970 基线做一次对照。

> 共享环境注意：会话恢复后观察到其他并行会话也在同一个 8787 上跑全量回测
> （共用本地 D1）。两次回测同时跑会互相干扰，并各自覆盖
> `reports/backtest-local.json`；期间一次并发跑得到 913/973（失败项集中在
> 分组/额度/日志导出等共享状态用例），不代表代码问题。本迭代自测不依赖 8787
> （SQLite 垫片 + 注入依赖），因此不受影响。**跑基线前应确认没有其他
> `tests/backtest.py` 进程**。

## 1. 新增文件

| 文件 | 作用 |
| --- | --- |
| `src/tasks/schema.sql` | `task`、`task_artifact` 两张 D1 表 + 4 个索引的迁移 SQL（全部 `IF NOT EXISTS`） |
| `src/tasks/protocol.js` | 纯逻辑：状态机常量、上游回包解析、进度解析、配置、ID、对外视图、离线回显载荷 |
| `src/tasks/store.js` | D1 访问：建表（懒执行）、任务 CRUD、条件 UPDATE 的终态抢占、产物、退款事务 |
| `src/tasks/plugins.js` | 任务插件注册表（`/v1/tasks/{key}` 的 `{key}`） |
| `src/tasks/service.js` | 引擎：提交、计费、轮询、超时、失败退款、产物下载、cron 入口 |
| `src/tasks/http.js` | 鉴权管线（与 `handleV1` 同序）、错误信封、限流准入、提交/查询公共助手 |
| `src/tasks/routes.js` | 路由：`matchTaskRoute` + `routeTaskRequest`（非本迭代路径返回 `null`） |
| `src/video/video.js` | 纯逻辑：视频请求校验、按次/按秒计价、上游线格式、视图、`VIDEO_TASK_PLUGIN` |
| `src/video/routes.js` | 视频端点 handler |
| `tests/test_tasks_video.mjs` | 独立测试（纯逻辑 + SQLite 版 D1 垫片上的引擎/HTTP 集成） |

## 2. 端点

| 方法 路径 | 说明 |
| --- | --- |
| `POST /v1/tasks/{key}` | 向插件 `{key}` 提交任务。支持扁平体 `{model,prompt,…}` 与信封体 `{model,action,input:{…}}`；`action:"remix"` 需 `parent_task_id` |
| `GET /v1/tasks/{task_id}` | 查询任务（含 `artifacts`） |
| `GET /v1/tasks/{task_id}/artifacts` | 产物列表 |
| `GET /v1/tasks/{task_id}/artifacts/{id}/content` | 产物下载（经网关流式转发，支持 `Range`） |
| `POST /v1/video/generations` | 视频生成，返回 OpenAI video 对象 + `task_id` |
| `GET /v1/video/generations/{task_id}` | new-api 任务信封 `{code:"success",data:{status,progress:"NN%",url,…}}` |
| `POST /v1/videos/{video_id}/remix` | 对已完成视频 remix，体 `{prompt}` |
| `POST /v1/videos`、`GET /v1/videos/{id}`、`GET /v1/videos/{id}/content` | 顺带实现的 OpenAI videos 别名（同一套任务） |

要点：

- 任务按 `user_id` 归属校验，他人任务一律 404（不区分“不存在”与“无权”）。
- 对外视图不暴露上游 URL、上游任务 ID、渠道与密钥；下载一律走网关，
  Sora 类 `/v1/videos/{id}/content` 由网关注入渠道密钥。
- 无上游时走确定性离线回显（24 字节 `ftyp` MP4 头），与图像回显同一思路。
- `GET` 查询会按需刷新未完成任务（`TASK_QUERY_REFRESH_SEC` 节流，默认 3 秒），
  所以即使 cron 尚未接线，任务也能推进到终态。

## 3. 计费（与迭代 20/29 约定对齐）

1. 提交时 `billing.reserveForRelay(quota: 计划金额)` 原子预扣；不足 → 429 `insufficient_quota`。
2. 先落 `task` 行（`NOT_START` / `reserved`），再调上游——isolate 中途死亡时
   轮询器能发现并释放预扣（`TASK_SUBMIT_GRACE_SEC`，默认 600 秒）。
3. 上游接单 → `billing.settleForRelay(actual = 计划金额)` + 一条 type=2 消费日志；
   上游拒绝 / 网络错误 / 200+error 信封 / 无任务 ID → `releaseForRelay`，不扣费、不写日志。
4. 任务之后**失败或超时** → 全额退款：`users.quota += q, used_quota -= q`、
   `tokens.remain_quota += q（仅有限额令牌）, used_quota -= q`、一条 **type=6 退款日志**，
   三者在同一个 D1 batch 内。
5. 恰好一次：终态迁移是带 `status IN (活动态) AND billing_state = ?` 条件的 UPDATE，
   谁抢到谁退款；cron 与按需刷新并发也不会重复结算/退款。

定价：`ModelPrice × QUOTA_PER_DOLLAR ×（按秒模型的秒数）× 尺寸倍率 × 分组倍率`。
`sora-*` 按秒（默认 4 秒），`sora-2-pro` 大画幅 ×1.666667；其余模型按次。
未配置 `ModelPrice` 的模型 fail closed（400 `MODEL_PRICE_NOT_CONFIGURED`）。

**需要确认的取舍：**

- 因为不能改 `catalog.js`，`sora-2`（0.1 USD/秒）与 `sora-2-pro`（0.3 USD/秒）的默认价
  放在 `src/video/video.js::DEFAULT_VIDEO_MODEL_PRICES`，管理员 `ModelPrice` 优先。
  这两个模型**不会**出现在 `/v1/models` 与 `/api/pricing`，合并时建议挪进 catalog。
- 退款日志用 `type = 6`（上游 `LogTypeRefund`）。现有统计都只汇总 `type = 2`，
  所以被退款任务的原始消费日志仍计入用量报表（钱包与令牌余额是正确的）。
  若希望报表也扣除退款，需要改聚合 SQL——不在本迭代可改范围内。
- 轮询期间上游持续 4xx/5xx（含 404、401）不视为任务失败，只等超时后退款。

## 4. 轮询 cron

`service.js::pollDueTasks(env)`：取 `next_poll_at <= now` 的活动任务（每 tick 最多
`TASK_POLL_BATCH`=20，上限 40，控制子请求数），逐个刷新；线性退避（15s → 最多 60s）；
超过 `TASK_TIMEOUT_SEC`（默认 3600）直接失败并退款，不再请求上游。
`scheduledTaskPoll(event, env, ctx)` 是给 `scheduled` 用的包装。

## 5. 尚未接线（需要拥有 index.js / wrangler.toml 的会话合入）

**这些端点目前在运行中的 Worker 上不可达**，cron 也不会触发，因为接线点都在禁改文件里：

```js
// src/index.js
import { routeTaskRequest, scheduledTaskPoll } from './tasks/routes.js';

// routeRequest() 中，通用 `/v1/` 分支之前：
const taskResponse = await routeTaskRequest(request, env, ctx, { requestId });
if (taskResponse) return taskResponse;

// scheduled() 中：
scheduledTaskPoll(event, env, ctx);
```

```toml
# wrangler.toml
[triggers]
crons = ["17 3 * * *", "* * * * *"]
```

另外建议合入时：

- `scheduled()` 目前每次触发都会跑每日清理；加了分钟级 cron 后应按 `event.cron` 分流。
- `package.json` 的 `test:unit` 追加 `node tests/test_tasks_video.mjs`。
- `schema.sql` / `scripts/migrate.py` 纳入 `src/tasks/schema.sql`
  （不纳入也能工作：`store.ensureTaskSchema` 首次使用时懒建表）。
- `lib.js::corsHeaders` 的 expose 列表可加入 `x-newapi-task-*`（目前由 `tasks/http.js` 自行追加）。
- `tasks/http.js::authenticateRelay` 是 `handleV1` 准入管线的副本；接线后可改为由
  index.js 通过 `opts.auth` / `opts.rateLease` 传入已解析的上下文，删掉副本。
- `tests/backtest.py` 尚无本迭代的 e2e 断言（端点不可达，写了也跑不了）。
  接线后的最小 e2e 清单：离线回显提交 → 轮询 SUCCESS → 下载 MP4 字节；
  计费头 `x-newapi-task-quota=200000` 与钱包/令牌/消费日志一致；
  `/v1/video/generations/{id}` 信封；他人令牌 404；余额不足 429。

## 6. 未做 / 后续

- 任务插件协议只有 `openai_video`；`openai_image` / `openai_responses` 未实现（未知 key 返回 404）。
- `POST /v1/videos` 只收 JSON，不支持 multipart 的 `input_reference` 文件上传。
- 上游线格式只覆盖 OpenAI videos（`/v1/videos`）与 new-api（`/v1/video/generations`）两种；
  Kling / Jimeng / Vidu / Veo 原生渠道、`/mj/*`、`/api/task/*` 管理视图均不在本轮。
- `/v1/tasks/{key}` 的请求/响应形状是按本仓库 TODO 描述自行设计的，
  没能对照上游 `185e1e5` 的实际实现核对（本会话无法列目录/检索）。
- `reports/upstream-gap-todo.md` 的勾选未更新（属已有文件）。

## 7. 测试（已执行 55/55）

`tests/test_tasks_video.mjs`：

- 纯逻辑约 30 项：状态词映射、进度解析、三种上游回包形状、软错误识别、非 http URL 过滤、
  配置钳制、退避、请求校验矩阵（16 种非法输入）、remix 继承、计价 oracle
  （`0.1×500000×4=200000`、分组倍率、尺寸倍率、管理员覆盖、fail closed、1 配额下限、封顶）、
  上游请求构造、产物规则、视图不泄露上游信息、路由表、`schema.sql` 与内嵌语句一致性。
- 引擎/HTTP 约 20 项（`node:sqlite` 内存库 + D1 形状垫片 + 注入的 fetch/时钟，
  复用真实的 `db.js` / `billing.js`）：离线回显全流程、准入失败不动钱包、429、
  上游提交→轮询→完成、进度不回退、轮询期故障不误判失败、失败退款恰好一次（含重放）、
  超时退款且不请求上游、提交被拒释放预扣、中断提交回收、鉴权/405/属主隔离、
  `/v1/tasks` 两种请求体、remix 约束与计费、带鉴权产物下载、
  **账目守恒（钱包变动 = 消费日志 − 退款日志，令牌同理）**。

## 8. GAP-002（2026-11-24）：任务轮询 cron、超时/失败退款

GAP-001（`src/index.js` 接线）**仍由其他会话负责**：`src/index.js` 中依然没有
`routeTaskRequest` / `scheduledTaskPoll`，`wrangler.toml` 的 crons 仍只有 `"17 3 * * *"`。
本组只做 GAP-002，且遵守“只新建文件、不 commit”。

### 8.1 上游对照（`/tmp/upstream-new-api` @ `185e1e5`）

| 上游 | 本地实现 |
| --- | --- |
| `service/task_polling.go::classifyPollHTTP`（404/410→not_found；401/403→auth；429/5xx→transient；其余 4xx→other_client） | `src/tasks/poll_policy.js::classifyPollHttp`（逐条同值） |
| `recordPollFailure` + `TASK_POLL_MAX_FAILURES`（默认 20，≤0 关闭；连续失败达到上限 → 固定文案 `Failed to query the upstream task status` 失败） | `pollFailureOutcome` + 新列 `task.poll_failures`（每个可读回包重置为 0） |
| 404 → 立即失败 `Upstream task not found`；无法识别的 2xx → 计入失败计数 | 同左（之前 404/401/5xx 一律只等超时） |
| `sweepTimedOutTasks`（`TASK_TIMEOUT_MINUTES`，≤0 关闭）**在每轮轮询前单独执行一次** | `refreshTask` 中的超时 sweep 改为**以提交时间为锚点**（之前用刷新时把 `timeout_at` 往后推的写法，被持续刷新即可永不超时），固定文案 `Task timed out` |
| `RefundTaskQuota`：退钱包、退令牌、回减用量、`LogTypeRefund` 日志、返回资金来源是否已退；失败时保留 quota 供对账 | 已是 iteration D 行为（钱包+令牌+type 6 日志同一事务）；本次补上：退款写库失败 → `billing_state = refund_failed` |
| `system_task` runner / Redis 锁 / `asyncTaskPollHandler.Interval() = 15s` | D1 `options.TaskPollingLease` 租约（条件 UPSERT `until <= now` 抢占；TTL 默认 50s、可调；运行预算 = TTL − 10s；结束时 `WHERE value = 旧值` 释放） |
| `model/system_task.go` 记录最近运行 | 租约行同时充当“上次运行”记录 |

**有意差异**：Worker 最快只能分钟级 cron，所以默认超时 1h（上游 72h，可用
`TASK_TIMEOUT_SEC` 覆盖）；上游对“无法识别的 2xx”首击即失败，本实现仍计入连续失败
计数（`POLL_MAX_FAILURES`），与其它故障同一口径——见 §8.5 待确认项。

### 8.2 修改的“本迭代自有”文件（非仓库原有文件）

| 文件 | 改动 |
| --- | --- |
| `src/tasks/poll_policy.js` | **新增**：分类、连续失败、决策、超时、租约规划/SQL、配置、cron 分发、`recommendedCrons` |
| `src/tasks/service.js` | 轮询改用分类+连续失败；超时锚点修正；`pollDueTasks` 支持多轮/时间预算/提前停止；新增 `acquirePollLease`（含 **修正 renew bug**）、`runPollTick`、`runScheduledPoll`、`scheduledTaskPoll` 按 cron 分发 |
| `src/tasks/store.js` | `recordPoll` 写 `poll_failures`；`ensureTaskSchema` 对新列做幂等 ALTER；新增 `markRefundFailed` |
| `src/tasks/schema.sql` | 追加 `ALTER TABLE task ADD COLUMN poll_failures …`（不在 CREATE 里，老库也能补上） |

### 8.3 接线（GAP-001 负责者照抄即可）

```js
// src/index.js
import { scheduledTaskPoll } from './tasks/service.js';
// scheduled() 内：
scheduledTaskPoll(event, env, ctx);   // 日级 cron 会因 event.cron 不匹配直接跳过

// wrangler.toml
[triggers]
crons = ["17 3 * * *", "* * * * *"]
```

可选 env：`TASK_POLL_MAX_FAILURES`（默认 20，0 = 关闭）、`TASK_POLL_LEASE_SEC`（默认 50）、
`TASK_POLL_CRON`（默认 `* * * * *`）、`TASK_TIMEOUT_SEC`（默认 3600）、`TASK_POLL_BATCH`（默认 20）。

### 8.4 测试（全部实跑通过）

| 文件 | 内容 | 结果 |
| --- | --- | --- |
| `tests/test_task_polling_a_policy.mjs` | 纯策略 9 项 | 9/9 |
| `tests/test_task_polling_schema.mjs` | 老表补列、幂等 ALTER | ok（3 checks） |
| `tests/test_task_polling_cutoff.mjs` | 连续 503 第 3 次失败：钱包+令牌全额退款、1 条 type 6、状态/文案/`refunded_quota` | ok（17 checks） |
| `tests/test_task_polling_reset.mjs` | 传输错误计数、可读回包清零、401 计数、随后完成 | ok（5） |
| `tests/test_task_polling_notfound.mjs` | 404 首击失败并退款 | ok（5） |
| `tests/test_task_polling_unrecognized.mjs` | 2xx 无任务体计入连续失败后失败 | ok（6） |
| `tests/test_task_polling_disabled.mjs` | `MAX_FAILURES=0` 关闭截止，超时 sweep 兜底 | ok（4） |
| `tests/test_task_polling_timeout.mjs` | 提交锚点超时、超时后不再请求上游、终态不再轮询 | ok（10） |
| `tests/test_task_polling_c08_lease.mjs` | 占用/抢占/释放/续约跨越原 TTL | ok（8） |
| `tests/test_task_polling_c09_overlap.mjs` | 并发两个 tick 恰好一个轮询、恰好一次上游请求、租约释放 | ok（5） |
| `tests/test_task_polling_c10_cron.mjs` | 日级 cron 跳过、分钟 cron 执行、手动事件执行 | ok（5） |
| `tests/test_tasks_video.mjs`（iteration D） | 回归 | 55/55 |

`tests/task_polling_harness.mjs` 为共享夹具（SQLite D1 垫片、模拟时钟、假上游）。
每个用例一个进程：本环境中长驻模块曾出现跨用例状态异常（见 §8.6），拆进程后稳定。

**测试过程中发现并修正的真实缺陷**：`acquirePollLease().renew()` 原先用
`planLease(旧值)` 计算新 `until`，而 `planLease` 对“仍有效的租约”返回 `acquired:false`，
`until` 是旧语义，导致续约后租约反而没延长；已改为直接计算 `now + ttl`，返回
`{renewed, until}`。

### 8.5 待确认 / 未做

- 上游“无法识别的 2xx 首击即失败”与本地“计入连续失败”的差异（§8.1）。
- 轮询现在按上游把 401/403 也计入连续失败；上游对 auth 失败有告警路径（本版只有 console.warn）。
- 回测中的“任务”e2e 要在 GAP-001 接线后才能加（端点不可达，现在写也跑不了）。

### 8.6 基线回测状态（GAP-002 检查）

- 8787 共享实例：期间有其他会话在同时跑全量回测、修改 `src/index.js`；两次并发运行互相
  干扰（761/979 后脚本在 `pxr` 段崩溃），不能作为回归依据。
- **隔离实例**（`wrangler dev --port 8799 --persist-to /tmp/d-iso-state`，未动 8787）：
  `--no-reseed` 跑全量 → **761/979（检查到 770 项时中止）**。失败集中在
  `pxr:`（previous_response_id）与 `gemini-stream:` 段，以及其后因脚本 `NameError: 'hdd'`
  中止造成的连锁失败；这两段正是并行会话正在改的 `responses.js` / `protocol_convert.js`，
  本迭代的 `src/tasks/*`、`src/video/*` 未被任何现有路由 import，也不会被调用。
  隔离实例随后已关闭。
- 结论：本迭代没有可观测的回归，但**全绿基线需等 `pxr` / `gemini-stream` 负责人修好后
  在隔离实例上重跑**：`python3 tests/backtest.py --mode local --no-reseed --base <隔离端口>`。
