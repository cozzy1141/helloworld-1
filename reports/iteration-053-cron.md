# Iteration 053 · 定时任务体系（GAP-053）

- 对照上游：`QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`，阅读
  `model/system_task.go`、`service/system_task.go`、`controller/system_task_handlers.go`、
  `controller/system_task.go`、`setting/operation_setting/system_task_setting.go`、
  `service/auth_cleanup.go`、`model/redemption.go`。只借鉴“注册表 + 每次运行一行记录 + 租约/失败可查”
  的模型，不照搬 Go 实现。
- 分支：`migration/colab-20261126`。本轮提交只包含本轮代码、测试、`package.json`、迁移脚本与本报告；
  共享的 `reports/backtest-local.*` 保持原状，工作区其他会话的改动未纳入。
- 回测前已执行 `git pull --rebase`；冲突只发生在他人区域（`package.json` 的 `test:unit` 测试清单、
  `public/*` 的删除/新增），按各自意图合并后继续 rebase，未合并 main。

## 1. 统一注册表与 Workers Cron 语义

新增 `src/cron_registry.js`，提供唯一的注册表和调度入口。每个任务是一个不可变定义：

| 字段 | 含义 |
| --- | --- |
| `name` | 稳定标识（`^[a-z0-9][a-z0-9_.-]{1,63}$`），用于记录、管理接口和状态表主键 |
| `cron` | 标准 5 段 crontab，UTC；与 `wrangler.toml [triggers].crons` 一一对应 |
| `handler` | `({env, ctx, event, signal, nowSec, deps, task, runId}) => number \| object \| Promise` |
| `timeoutMs` | 100–600000ms，默认 60000；超时向 handler 传递 `AbortSignal` 并写 `timeout` 记录 |
| `allowOverlap` | 是否允许同一任务并发；默认 false |
| `description` / `enabled` | 管理端展示与注册时默认开关 |

- `parseCron()` / `validateCron()` 严格校验分钟、小时、日、月、星期（含 `*`、范围、列表、步长），
  拒绝 `?`、月份名、6 段表达式、越界与反向范围；DOM/DOW 同时受限时按 crontab 规则取“或”。
- `nextRunAt(expr, fromSec)` 从给定时刻之后求下一次 UTC 触发点，只用于管理接口展示；
  实际触发完全由 Cloudflare Cron 负责。`wrangler.toml` 仍为 `["17 3 * * *", "* * * * *"]`，
  现有 GAP-002 wiring 断言保持通过。
- `registerBuiltinCronTasks()` 在 Worker 模块加载时把内建任务写入默认注册表；
  `dispatchScheduled(event, env, ctx)` 是 `scheduled()` 的唯一实现，按 `event.cron` 匹配表达式，
  顺序执行该表达式下的全部任务。没有 `setInterval`、没有常驻调度协程、没有自行轮询 D1。
- 每次执行前先按 `timeout + 60s` 清理遗留的 `running` 行（isolate 被回收的情形），
  再插入唯一 `running` 行。`cron_task_runs(name) WHERE status='running'` 的部分唯一索引等价于
  上游 `system_task_locks`：`allowOverlap=false` 时第二个 Worker 只能拿到 `skipped/overlap` 记录。
- `src/index.js` 中原有六处 `ctx.waitUntil(...)` 分支已迁入注册表；GAP-002 的
  `scheduledTaskPoll(event, env, ctx)` 作为注入 handler 保留原调用形式与原 D1 租约语义。

## 2. 迁移与取舍（对照上游任务）

注册表共 10 项，`src/cron_tasks.js` 按“保留原有行为”和“上游取舍新增”两组登记：

### 2.1 原有任务迁入（行为不变）

| 任务 | Cron | 来源 |
| --- | --- | --- |
| `task_poll` | 每分钟 | GAP-002 租约任务/视频轮询、超时扫描、退款；由 `scheduled()` 注入 handler |
| `protocol_task_poll` | 每分钟 | GAP-003 `pollDueProtocolTasks` |
| `billing_maintenance` | 每分钟 | GAP-013a `runScheduled`（订阅重置 + webhook 去重清理） |
| `auth_failure_cleanup` | 每分钟 | 原 `db.cleanupAuthFailures(cutoff)`，cutoff 仍取 `authRateLimitConfig(env).duration` |
| `model_rate_limit_cleanup` | 每分钟 | 原 `cleanupModelRateLimits(now-172800)` |
| `log_export_lock_cleanup` | 每分钟 | 原 `db.cleanupExpiredLogExportLocks(now)` |

上述任务仍走原来的幂等/D1 租约实现，注册表只增加等待、记录、超时与开关，不改变业务判定。

### 2.2 上游取舍新增（均为本地 D1 可验证项）

| 任务 | Cron | 上游对应 | 取舍理由 |
| --- | --- | --- | --- |
| `expired_credential_cleanup` | 每日 03:17 | `model/redemption.go` 无效兑换码删除 + 过期 access token 清理（`service/auth_cleanup.go`） | 本地 `redemptions.status/expired_time`、`tokens.expired_time` 字段齐备，纯 SQL 可验证；不改用户可见兑换语义 |
| `auth_artifact_cleanup` | 每日 03:17 | `service/auth_cleanup.go` 的 session / auth flow / PAT 清理 | 本地对应 `auth_flows`、`auth_pending_passkeys`、`auth_stepup_proofs`、`auth_access_tokens`，走现有 schema helper，保留上游 30 天 PAT 宽限期 |
| `daily_usage_rollup` | 每日 03:17 | `service/system_task.go` 的统计型周期任务 | 以 `logs(type=2)` 按 `(day, model, group)` 聚合进 `cron_usage_daily`，重复执行为 upsert；MySQL 侧 `cache` 表在本项目没有等价物，不虚构依赖 |
| `system_task_cleanup` | 每日 03:17 | `controller/system_task_handlers.go` 的 `system_task_cleanup` | 清理 7 天前已结束的 `system_tasks`，但按 `type` 保留每组最新一行，便于审计；与 GAP-039 任务面板兼容 |

未迁移项及原因：

- `channel_test` / `channel_balance`：上游依赖外部网络、渠道密钥和真实上游余额接口；Workers 本地/D1
  回测无法离线复现，且会把无出口的 CI 变成误报源。保留现有手动渠道测试接口，不注册成定时任务。
- `model_update`：上游定时拉取模型列表；本项目模型价格/列表由管理端与 pricing-sync 显式驱动，
  自动拉取会覆盖管理员配置，故不注册。
- `midjourney_poll` / `async_task_poll`：本地已由 `task_poll` 与 `protocol_task_poll` 覆盖
  （且 GAP-002/003 的 D1 租约更严格），重复注册会造成重复结算风险。
- 上游 Redis 分布式锁、MySQL 事务/批量删除：Workers 环境没有 Redis；以 D1 部分唯一索引 +
  条件状态更新替代，超时后必然写终态，不存在“锁永久占用”。

## 3. 执行记录与查询

新增 `cron_task_state`（开关、最后运行时间/状态）与 `cron_task_runs`（每次一行），
迁移脚本 `schema.sql` 与 `scripts/migrate.py` 同步提供全新库和存量库升级。

一次执行写入的字段：

```
run_id       任务运行 UUID（cronrun_...）
name/cron    任务名与触发表达式快照
trigger      cron | manual
status       running -> succeeded | failed | timeout | skipped
started_at   触发时的 UTC 秒
ended_at     结束时的 UTC 秒
duration_ms  墙钟耗时（毫秒）
affected_rows 成功时的变更行数（支持 number / {changes} / {affected_rows} 等）
error        失败/超时原因；失败同时 console.error（`[cron] task ... failed/timeout`）
detail       返回值 JSON 的安全截断（4000 字符）
```

- 成功、失败、超时、重复执行被拒都会写终态；`cron_task_state` 同步 `last_run_at/last_status`。
- 超时使用 `AbortController`：100ms 的测试任务在 100ms 时记录 `timeout`，不等待 handler 的 400ms
  异步收尾；后续任务在同一轮继续运行。
- `running` 行超过 `timeout + 60s` 会被下一次执行回收为 `timeout(stale run interrupted)`，
  避免崩溃的 isolate 永久占住任务。

管理接口（全部经 `legacyAdminDenied(user)` 校验，仅管理员）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/cron-tasks/list` | 列出全部任务、cron、超时、并发策略、开关、下次执行时间、上次状态 |
| GET | `/api/cron-tasks/runs?name=&status=&failed_only=1&limit=&offset=` | 分页查询执行记录，可只看失败/超时 |
| POST | `/api/cron-tasks/run` `{name}` | 手动触发，与 Cron 共用 `executeCronTask`，仅 `trigger` 不同；失败返回 500 + 完整记录 |
| POST | `/api/cron-tasks/enable` / `/disable` `{name}` | 持久化启停开关，写 admin audit |

## 4. 测试与验证

- 新增 `tests/test_gap053_cron.mjs` 并接入 `package.json` 的 `test:unit`：**10/10 通过**。覆盖：
  注册表完整性（名称/cron/handler/超时/并发字段与 wrangler 触发器对应）、cron 校验与非法表达式、
  `nextRunAt` 的 UTC 计算、执行记录的开始/结束/耗时/成功/影响行数、失败记录与后续任务不受阻、
  手动触发与 Cron 同路径且记录 `trigger` 区分、超时中断 `AbortSignal` 并记录 `timeout`、
  并发拒绝与停用跳过。
- 隔离实例上执行完整 `npm run test:unit`：**exit 0，55 个套件/检查组全部通过，0 失败**，
  包括 GAP-053 10/10、GAP-051、GAP-050、GAP-029 2FA admin 19/19 等既有套件。
- 仅运行新增测试（共享工作区）：`node tests/test_gap053_cron.mjs` → 10 passed, 0 failed。

隔离回测流程（全部在 `/tmp/gap053-backtest` 的全新 clone 中，未污染共享工作区）：

1. `git pull --rebase` 后从当前 HEAD 全新 clone；`node_modules` 从共享工作区 symlink。
2. `.dev.vars` 严格为：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、
   `EMAIL_MOCK=1`、`JWT_SECRET=`（空值走默认）。
3. 全新 D1：`npx wrangler d1 execute newapi-db --local --file schema.sql` →
   `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`。
4. 独立端口 8793 启动 `wrangler dev --local`，执行
   `python3 tests/backtest.py --mode local --base http://127.0.0.1:8793 --no-reseed`。
5. 结果：**1004/1004 passed，0 failed，0 skipped**，与既有基线逐项一致，无新增回归。
   报告写在隔离 clone 的 `reports/backtest-local.json`；共享 `reports/backtest-local.*` 未改动。

补充 HTTP 冒烟（隔离实例，管理员 cookie）：`GET /api/cron-tasks/list` 返回 10 项及下次执行时间；
`GET /api/cron-tasks/runs` 可查出 `trigger=cron` 与 `trigger=manual` 两类记录；
`POST /api/cron-tasks/disable|enable` 切换 `daily_usage_rollup` 生效；
`POST /api/cron-tasks/run` 返回 `succeeded` 且写入 `trigger=manual` 记录；
`GET /cdn-cgi/local/scheduled?cron=* * * * *` 触发后 6 个每分钟任务全部 `succeeded`。

## 5. 已知边界

- 注册表不拥有时钟：Cloudflare 只会按 `wrangler.toml` 中的表达式触发；新增/修改 cron 表达式必须同时
  更新触发器配置。`nextRunAt` 是展示用的纯计算，不保证调度器真的按时执行（平台可能延迟或合并）。
- 超时是 best-effort：JS 无法强杀不响应 `AbortSignal` 的同步循环；记录会在超时点写入，
  迟到的结果不会覆盖终态（事务性更强的隔离需要 Durable Object，本轮不引入）。
- `allowOverlap=true` 当前没有内建任务使用；该能力保留给未来明确可并行的只读任务。
- 每日任务的 03:17 UTC 与上游默认维护窗口对齐；本地 `scheduled` 不会自动触发，需按 Wrangler 提示
  手动调用 `/cdn-cgi/local/scheduled`，生产由平台 Cron 触发。
- `daily_usage_rollup` 只聚合 `type=2` 的消费日志；补记/退款产生的后续调整会在下一次日汇总中
  覆盖同一天同模型/分组的聚合值，历史行按 `(day, model, group)` upsert，不保留逐次快照。
- 渠道健康检查、模型列表更新仍需管理员显式操作；见 2.2 的取舍理由。
- 回倒复现时，rebase 带入的 GAP-050 冲突残留（`src/index.js` 两处错位的 `hotpath.invalidate*` 行）
  只在隔离 clone 中修正以便启动 Worker；该修正不属于 GAP-053，未提交到共享分支。

## 6. 落地记录（migration/colab-20261126）

- 提交恢复：共享 worktree 中 `cedaddb`、`2a8ee0d` 均仍在，`git show --stat` 可正常读取，未发生提交丢失。
  因本地历史在两者之间还夹有 GAP-051/052，且远端 `eff0e91` 是另一份 GAP-050 实现，落地在隔离 worktree
  `/tmp/gap053-land-wt` 中用 `git rebase --onto origin/migration/colab-20261126 fdd5ebc` 只重放实现提交，
  再 cherry-pick 文档提交，避免把未落地的 GAP-051/052 一起带上去。重放后的实现提交为 `cb45d93`，
  `package.json` 的 `test:unit` 冲突按远端清单 + `test_gap053_cron.mjs` 合并，未加入本地尚未落地的
  GAP-051 测试。验证期间远端发生落地竞态：并行会话先推送了等价的 GAP-053 实现提交 `166ad5a`
  （`cron_registry.js`、`cron_tasks.js`、`schema.sql`、`migrate.py`、新增测试与 `cedaddb` 逐字节一致，
  `index.js` 的 GAP-053 接线相同，差异仅来自 GAP-051/052 基线），随后又落下 `22d4290`/`ecd5f06`/
  `2eee7e7`（GAP-051/052 及其文档）。为避免重复实现、覆盖并行会话代码，本次不重复推送 feat 提交，
  仅把本报告（含本段落地记录）cherry-pick 到远端 `2eee7e7` 后推送。
- GAP-050 残留核实：原 `cedaddb` 的 `src/index.js` 确实继承了本地 GAP-050 的错位
  `hotpath.invalidate*` 行（用户/OAuth 与 option 两组，共 7 行：logout 的 `return` 之后、
  `handleOAuth` 函数外、`db.addAdminAudit` 对象字面量中等），其中部分会让 Worker 启动失败。
  重放到远端 `eff0e91` 后，自动合并采用了远端 GAP-050 已修正的写法；
  `git diff eff0e91 HEAD -- src/index.js` 不再含任何错位 hotpath 行，隔离 Worker 正常启动，
  无需另加修复提交，也未把残留推上远端。
- 测试（隔离 worktree）：`npm run test:unit` 退出码 0，55 个套件/检查组全部通过；
  新增 GAP-053 套件 10/10、GAP-050 套件 17/17 单独复跑同样全绿；`node --check` 通过。
- 隔离回测：全新 clone `/tmp/gap053-land-bt`，`schema.sql` → `migrate.py --local` →
  `seed.py --local --reset` 重建 D1，`.dev.vars` 为 `GITHUB_OAUTH_MOCK=1`、
  `EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、空 `JWT_SECRET`；Worker 独立端口 8795。
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8795 --no-reseed` 结果
  **1004/1004 passed，0 failed，0 skipped**，无新增回归。
- 边界：未合 main；未改共享 `reports/backtest-local.*`；共享 worktree 中其他会话的未提交改动未触碰；
  隔离 worktree 与临时回测目录在完成后清理。

GAP-053-DONE
