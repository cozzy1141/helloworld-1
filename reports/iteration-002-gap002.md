# 迭代 002 — GAP-002 任务轮询 cron、超时/失败退款

- 日期：2026-11-28
- 范围：`QuantumNous/new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855` 对照本地 `migration/colab-20261126`（开工头 `3e2cf6c`，检查点 `bf7a110`）
- 边界：GAP-001 的路由接线、GAP-003 插件协议族均由其他会话推进；本轮只动轮询调度、超时流转、退款结算路径及其测试，不新增任务协议、不改 `main`。

## 0. 开工前检查（Step 0）

| 检查 | 结果 |
| --- | --- |
| `/work/newapi/.git`、`wrangler.toml`、`scripts/`、`schema.sql` | 四项齐全，仓库完整，无需 clone；凭证文件只通过 `git config --global credential.helper "store --file /work/gitcred-stage/.git-credentials"` 配置，未读取/打印内容 |
| 并发会话排查 | `git ls-remote` 远端头 `3e2cf6c`（只有 GAP-003/005/022 救援与报告提交）；`/tmp/.pi/agent/sessions/*.jsonl` 中仅本会话提到 GAP-002，无第二个实现/推送会话 |
| 同步 | `git pull --ff-only origin migration/colab-20261126` → HEAD `3e2cf6c`；本地未跟踪的 13 个文件与远端救援提交逐字节一致，直接由 pull 还原为已跟踪文件，未覆盖任何他人改动 |
| 隔离 | 共享主工作树有 4 路并行会话的未提交改动（前端删除、`reports/backtest-local.*` 等）。本轮在 `git worktree add -b gap002-impl /tmp/gap002-wt 3e2cf6c` 中实施，只提交自己的路径 |
| 检查点 | 代码先提交 `bf7a110` 并 push；`pull --rebase` 无冲突，`git ls-remote` 核对远端头 `bf7a110…`，之后才开始回测 |

## 1. 上游对照（基准 185e1e5）

| 上游实现 | 本地对应 | 差距与本轮动作 |
| --- | --- | --- |
| `main.go`：先注入 `GetTaskAdaptorFunc`，再 `controller.RegisterScheduledSystemTasks()` + `service.StartSystemTaskRunner()` 启动 `async_task_poll` | `src/index.js::scheduled` 只跑日常清理，`wrangler.toml` 只有 `"17 3 * * *"` | **接线**：`scheduled()` 调用 `scheduledTaskPoll(event, env, ctx)`（自带 `ctx.waitUntil` 与异常兜底）；`wrangler.toml` 增加 `"* * * * *"`。按 `event.cron` 过滤，日常 fire 不轮询 |
| `service/task_polling.go::RunTaskPollingOnce`：`sweepTimedOutTasks` 先清超时，再按平台批量轮询；`classifyPollHTTP` / `recordPollFailure` 计数；CAS（`UpdateWithStatus`）防并发覆盖 | `src/tasks/service.js::{refreshTask,pollDueTasks,failTask,completeTask}` + `src/tasks/poll_policy.js::{classifyPollHttp,pollFailureOutcome,isTimedOut}` | 逻辑已存在但不可达；本轮经 cron 使其生效，并新增真实 Worker `scheduled` 入口的 pending→running→success 测试。状态机本身不重写 |
| `model/system_task.go::SystemTaskLock` + `acquireSystemTaskLock`：DB 租约去重、心跳续租/释放 | `poll_policy.js::planLease` + `service.js::acquirePollLease/runPollTick`（`options.TaskPollingLease`，条件 UPSERT、TTL 50s、预算内多轮） | 语义对齐；Workers 无 Redis/常驻 master，改用 D1 租约。原有重叠 tick 测试保持全绿 |
| `service/task_billing.go::RefundTaskQuota`：`taskAdjustFunding(-quota)` + 令牌回退 + `UpdateUserUsedQuota(-quota)` + type-6 退款日志；退款后再清持久化标记 | 原 `src/tasks/store.js::refundTaskQuota` 自己拼 `quota + q` / `remain_quota + q`，与 `billing.settleForRelay` 的负 delta 路径**重复** | **改为复用结算路径**：新增 `src/tasks/refund_gap002.js`，以 `billing.settleForRelay(DB,{reserved:q,actual:0,countRequest:false})` 退款（`settlementDelta(q,0) === -q`），只补上游同款的 wallet 用量回退与退款日志；`store.refundTaskQuota` 薄封装到它。`billing.js`/`db.js` 只增加向后兼容的 `countRequest` 开关（默认 true），使退款不重复计数请求 |
| `service/task_polling.go::failTaskFromPoll` / `sweepTimedOutTasks`：终态 CAS 后再退款，旧任务不重复退 | `store.claimFailure` 的 `status + billing_state` 条件 UPDATE（charged→refunded、reserved→released） | 幂等边界保留；新增并发双失败与 stale-row replay 单测验证只退一次 |

## 2. 可复用方案搜索（采用 / 不采用）

| 来源 | 结论 |
| --- | --- |
| **上游 185e1e5 自身**（`service/task_polling.go`、`task_billing.go`、`model/system_task.go`、`main.go`） | **采用**：轮询分类、失败计数、超时按提交时间锚定、终态 CAS 后退款、退款记 type-6 日志、租约去重的语义全部照搬；不再自造状态机 |
| **本仓库 iteration-D 模块**（`src/tasks/{service,store,poll_policy,protocol}.js`、`tests/test_task_polling_*.mjs`、`tests/task_polling_harness.mjs`） | **采用**：这些就是为同一上游差距写的本地实现，已有 11 个 GAP-002 单测；本轮复用而非重写，只补缺失的 cron 接线与退款路径收敛 |
| **`billing.settleForRelay` / `db.settleQuotaAtomically`**（仓库内既有结算） | **采用**：`reserved=q, actual=0` 即完整退款，token 与 wallet 的余额在一个 D1 batch 内变动；仅增加 `countRequest=false` 选项以免退款被算成新请求，`settleForRelay` 的负 delta 仍是唯一资金通路 |
| `billing.releaseForRelay` | **不采用**于 charged 任务：它没有退款日志且 wallet 用量回退语义不同；仅保留给 `reserved` 状态（提交中断）的既有释放逻辑 |
| BullMQ / Celery / Temporal、Redis 分布式锁、`node-cron` | **不采用**：Workers 无常驻进程、无 Redis，`wrangler.toml` 自带 cron 触发器与 D1 租约即可；引入新基础设施会改变部署形态，上游本身也是 DB 轮询 + 定时锁 |
| 新增 npm 依赖 / Goja / WASM 插件运行时 | **不采用**：本轮不改变 bundle，也不需要执行上游 Go/JS 插件；协议插件由 GAP-003 单独处理 |

## 3. 修改清单与测试

| 路径 | 改动 |
| --- | --- |
| `src/index.js` | 新增 `scheduledTaskPoll` import，在 `scheduled()` 中调用；日常 cron 自动跳过轮询，其他维护 waitUntil 不变 |
| `wrangler.toml` | `[triggers].crons` 增加 `"* * * * *"`，与 `recommendedCrons()` 一致 |
| `src/tasks/refund_gap002.js` | **新增**：失败/超时退款统一入口；调 `billing.settleForRelay` 负 delta，补 wallet 用量回退 + type-6 退款日志 |
| `src/tasks/store.js` | `refundTaskQuota` 改为薄封装，删除手写额度 SQL（消除第二套结算逻辑） |
| `src/billing.js`、`src/db.js` | `settleForRelay` / `settleQuotaAtomically` 增加 `countRequest` 选项（默认 `true`，行为不变） |
| `tests/test_gap002_wiring.mjs` | **新增**：cron 注册静态断言 + 真 Worker `scheduled` 入口（注入时钟/本地 fetch 回显）驱动日常 fire 不轮询、分钟 fire 推进 pending→running→success、费用不重复计 |
| `tests/test_gap002_refund.mjs` | **新增**：负 delta 结算路径断言、失败退款金额与 token/wallet 用量、日志幂等、超时金额与超时后无上游请求、并发双失败只退一次 |
| `package.json` | `test:unit` 追加两个新套件 |

单测全部离线：上游响应由 harness 注入的本地 `jsonResponse` 提供，**没有调用真实上游任务接口**。

| 命令 | 结果 |
| --- | --- |
| `node tests/test_task_polling_*.mjs`（11 个） | 全绿（含 503 截断、404、不可识别响应、租约重叠、超时、schema 迁移） |
| `node tests/test_tasks_video.mjs` | 55/55（退款结算路径替换后 books-balance 仍成立） |
| `node tests/test_gap001_wiring.mjs` | 19/19（路由接线未被破坏） |
| `node tests/test_gap002_wiring.mjs` / `tests/test_gap002_refund.mjs` | 全绿 |
| `BASE=http://127.0.0.1:8892 npm run test:unit`（隔离实例） | 退出码 0，全绿 |
| `wrangler dev --test-scheduled` → `POST /cdn-cgi/local/explorer/api/local/scheduled?worker=newapi` `{"cron":"* * * * *"}` | HTTP 200，`outcome=ok` |

## 4. 回测结果（检查点推送后执行）

- **隔离环境**：独立 worktree `/tmp/gap002-wt`，独占端口 **8892**（未使用/未停止任何人的 8787 或 8899）；全新持久化目录 `/tmp/gap002-wrf-state`，先执行本仓库 `schema.sql`，再用 `scripts/seed.py::build_sql` 生成全新种子并 `wrangler d1 execute --local` 导入（未复用任何上一轮库）。`.dev.vars` 为本地 gitignored 文件，含假 OAuth/email 配置与回测 oracle 默认 `JWT_SECRET`，未提交、未打印任何密钥值。
- **权威回测**：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8892` → **993/1003 passed**（failed 10，skipped 0）。
- **失败项与同步基线逐条一致**：9 条 `pxr` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`，没有任何任务轮询/退款失败；零新增回归。未观察到并行会话干扰，无需重跑空窗。
- 回测生成的 `reports/backtest-local.*` 留在隔离工作树，不并入本轮提交（与 GAP-001 一致）。回测结束后停止本会话的 8892 wrangler，不影响其他实例。

## 5. 结论

cron 已接上真实 `scheduled()` 入口，pending/running 状态由分钟 tick 推进；超时按提交时间锚定并在 CAS 后退款；失败/超时统一走 `billing.settleForRelay` 负 delta 退款路径，幂等由任务行 claim 保证。单测与隔离全量回测均达标。

GAP-002-DONE
