# GAP-004 part 2 — Midjourney 轮询与按次计费

基线分支：`migration/colab-20261126 @ 8a95459`（part 1 已合入）。上游对照：`QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`（本地检出 `/tmp/newapi-upstream-185e1e5`，只读）。

## 1. 结论

在不破坏 part 1 的前提下补齐了 Midjourney 的异步轮询与按次计费闭环：

- 提交时按 `ModelPrice`（或显式配置的 `ModelRatio`）× 分组倍率预扣额度，写入 `task.quota` / `billing_state=reserved`；
- 成功后在条件占用（CAS）保护下结算预扣、写 type-2 消费日志，`status=SUCCESS`、`progress=100%`、`data.upstream` 保留上游原始响应，`imageUrl`/`videoUrl` 可由既有 `GET /mj/task/:id/fetch` 与免 key 取图读取；
- 失败/超时按当时状态退款：已结算 → `refunded` + type-6 退款日志；仍为预扣 → `released`（释放，不产生重复消费/退款日志）；
- 轮询由**已有**的 GAP-002 租约式 `scheduledTaskPoll → pollDueTasks` 驱动，没有新建 cron、新表或新锁；按需 `GET /mj/task/:id/fetch` 仍只查本地 D1，不会触发上游请求。

## 2. 改动文件

| 文件 | 作用 |
| --- | --- |
| `src/relay/mj_billing.js`（新增） | `planMjCharge()`：逐次定价（price 优先、ratio 兜底、未配置则 0）；`writeMjConsumeLog()`：按既有日志字段规范写 type-2 消费日志。纯函数 + D1 写入，不依赖 mjproxy/mjpoll，避免循环引用。 |
| `src/relay/mjpoll.js`（新增） | `refreshMjTask()`：解析 `/mj/task/:id/fetch` 响应（裸 DTO / `{code,result}` / `{code,data}`），合并 `data.upstream`，推进 SUBMITTED/QUEUED → SUCCESS/FAILURE；`chargeMjTask()`、`failMjTask()` 复用 store/billing 的条件更新做幂等结算/退款。 |
| `src/relay/mjproxy.js` | part 1 的提交路径新增预扣/回滚；`persistSubmission` 持久化 `quota`、`billing_state`、`group_ratio`。`imagine/change/.../swap` 的上游拒绝、网络异常、空 task id、重复 id、落库失败都会释放预扣。 |
| `src/tasks/store.js` | 新增 `claimCharge()`：`status IN (SUBMITTED, QUEUED) AND billing_state=reserved` 条件翻转，保证并发轮询只结算一次。 |
| `src/tasks/service.js` | 在既有 leased poller 内把 `platform='midjourney'` 且状态为 SUBMITTED/QUEUED 的任务分派给 `refreshMjTask()`；不过滤/改写其他协议行为。 |
| `tests/test_gap004_mj_poll.mjs`（新增） | 20 项单测，覆盖定价、预扣/回滚、分组倍率、轮询 wire、成功结算、失败退款/释放、幂等、超时、404/传输错误重试、失败次数上限、租约 tick、换脸和 part 1 未定价契约。已加入 `package.json` 的 `test:unit`。 |

未新增数据库表；`task` 表原有 `quota / refunded_quota / billing_state / next_poll_at / timeout_at / poll_count / poll_failures` 字段足以承载本轮需求。未注册 part 3 的 `GET /api/mj/`、`GET /api/mj/self`，未改前端。

## 3. 与上游 @185e1e5 的对照：采用 / 不采用

先搜了本地可复用实现（`src/billing.js`、`src/tasks/{store,service,protocol,poll_policy,refund_gap002}.js`、part 1 的 `mjproxy.js`），再逐文件对照上游 `service/midjourney.go`、`controller/midjourney.go`、`relay/mjproxy_handler.go`、`setting/ratio_setting/model_ratio.go`、`model/midjourney.go`、`dto/midjourney.go`。

### 采用（含等价变形）

1. **系统任务驱动**：上游 `midjourneyPollHandler.Interval()=15s` + Redis/KV 租约；本地用已有的 `scheduledTaskPoll → acquirePollLease → pollDueTasks`（Cloudflare cron 最细 1 分钟）执行同样的单轮扫描，不另起 cron/lease。
2. **单任务 `GET /mj/task/:id/fetch` + `mj-api-secret`**：与 `controller/midjourney.go` 的拉取 wire 一致；渠道 `base_url`、提交时选中的 key 都从任务行继承，key 被禁用也不影响在途任务。
3. **条件状态更新**：上游 `UpdateWithStatus` 以 `WHERE status=?` 防并发；本地用 `store.claimSuccess/claimFailure/claimCharge` + `billing_state` 守卫，避免 cron 与按需刷新重复结算/退款。
4. **失败分类与超时兜底**：沿用上游的 404 立即失败、连续失败计数（`TASK_POLL_MAX_FAILURES`）、transport/5xx 退避、超时 sweep；退避函数直接用本地 `poll_policy.js` / `protocol.js`。
5. **按次定价与退款日志**：`ModelPrice` 优先于 `ModelRatio`、`ratio/2 * QUOTA_PER_DOLLAR` 的按次换算、`countRequest=false` 的退款语义都与上游一致；退款仍走 `refund_gap002.js` 的 type-6 日志。
6. **DTO 合并**：`status / progress / imageUrl / videoUrl / failReason / promptEn / state / buttons` 及原始 `upstream` 快照按上游 `dto.MidjourneyDto` 形状写回，part 1 的 fetch/image 路径无需改动。

### 不采用（及原因）

1. **上游提交时即 charge**：用户契约明确要求「提交 reserve、成功 charge、失败 refund」。这里把结算点后移到 SUCCESS，失败且尚未结算时是 `released`（无消费/退款日志），已结算后才 `refunded` + type-6 日志；避免同一笔钱先扣再退的重复流水。
2. **上游 `taskCache` (`sync.Map`) + 按渠道批量 list-by-condition 拉取**：本仓库的权威状态是 D1 `task` 表，且用户契约指定单任务 fetch。批量分组会带来额外 D1 往返和更大的重试半径，收益有限。
3. **上游 15s 定时器**：Worker cron 最小粒度 1 分钟；用现有分钟级租约即可，新增定时器只会制造第二个调度源。
4. **上游 `mj_*` 硬编码 ratio 默认值**：本地定价统一由 `options` 中的 `ModelPrice` / `ModelRatio` 驱动（管理端可配）；未配置时保持 part 1 的 `billing_state=none`，26 项 part 1 单测契约不变。需要生产计费时按动作配置 `mj_imagine`、`mj_describe`、`swap_face` 等键。
5. **`midjourney_base_url.json` sidecar**：本地已有渠道 `base_url` + `security/ssrf.js` 校验，避免引入第二套来源配置。
6. **上游 `/api/mj/`、`/api/mj/self` 与前端管理页**：属 part 3，本轮明确不做。

## 4. 计费与状态机细节

- `planMjCharge`：`quota = model_price * 500000 * group_ratio`（配置 price），否则 `model_ratio/2 * 500000 * group_ratio`（配置 ratio），上限复用 `MAX_SETTLED_QUOTA`。负数/NaN 倍率按 1，未配置返回 0。
- 提交：预扣成功才落任务；预扣失败返回上游风格 `code=4` + `quota_not_enough/token_quota_not_enough`，不调用上游、不建任务、不写日志。
- 成功：`claimCharge`（reserved→charged）→ `billing.settleForRelay(actual=reserved)` → type-2 日志 → `claimSuccess`。任一步竞争失败都由胜出的执行者负责；结算异常则释放预扣并标记 `released`。
- 失败：`claimFailure` 按读到的 billing_state 精确占用；`charged` → `store.refundTaskQuota` + type-6 日志；`reserved` → `billing.releaseForRelay`；`none/released/refunded` 只翻转状态。
- `progress=100` 且无失败标记也视为完成（midjourney-proxy 的进度型回包）；`FAILURE` 或 `progress=100 + FAILURE` 优先按失败处理。
- 未识别的 2xx 响应计入连续失败；404 立即失败；其他非 2xx/传输错误按 `poll_policy` 退避，达到上限后失败退款/释放。

## 5. 测试

```text
node tests/test_gap004_mj.mjs        -> GAP-004 MJ suite: 26 passed, 0 failed
node tests/test_gap004_mj_poll.mjs   -> GAP-004 MJ poll/billing suite: 20 passed, 0 failed
npm run test:unit                   -> exit 0（含以上套件）
```

`test_gap023_pat_wiring.mjs` 需要本机 `127.0.0.1:8787` 的 Worker；为跑完整 `test:unit`，在独立状态目录上临时启动了本地实例，跑完即停止，未使用/停止其他会话的进程。新增的 20 项单测均为内存 SQLite + mock 上游，不依赖网络。

## 6. 隔离完整回测

- 独立 worktree `/work/gap004-poll-wt`，端口 **8953**（inspector 8954），未触碰他人 8787/889x 实例。
- 全新 D1：`/tmp/gap004-poll-state/state`。先执行根 `schema.sql`，再由 `scripts/migrate.py --local` 补齐新增列/表/索引，最后用 `scripts/seed.py::build_sql('AdminPass123!', True)` 重置种子。`.dev.vars` 为 gitignored 的 mock 值：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET` 使用回测 oracle 默认值；未打印任何真实凭据。
- 命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8953`。
- 结果：**993/1003 passed**（failed=10，skipped=0），与同步基线数量一致。

失败集合与 part 1/同步基线完全相同：9 项 `pxr:`（`previous_response_id reaches a same-wire Responses channel`、`Responses object echoes previous_response_id`、`chained request is billed once (consume log written)`、`stateless cross-wire conversion rejects previous_response_id (400)`、`the same cross-wire call without the reference reaches the channel`、`rejected stateful conversion writes no consume log`、`soft error is rendered in the client protocol envelope`、`unpriced model admitted when its channel names it (no offline echo)`、`unpriced model request is billed`）与 1 项 `gemini-stream: fragmented functionCall args reach chat as one call`。无新增回归。原始输出在 `/tmp/gap004-poll-backtest.log`，报告在隔离 worktree 的 `reports/backtest-local.{json,md}`（未复制回主工作区，避免与并行会话的共享文件冲突）。回测后已停止本轮启动的两个本地 Worker。

## 7. 提交与边界

只提交本轮代码、测试、`package.json` 和本报告；共享的 `reports/backtest-local.*`、前端/workflow 等并行改动保持原状。推送前执行 `git pull --rebase`，仅解决本轮文件冲突，不合并 main。

GAP-004-PART2-DONE
