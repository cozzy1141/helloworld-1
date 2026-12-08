# Kaggle 队列耐心校准（attempt4，branch-only）

分支：`fix/kaggle-queue-patience-20261208`  
基线：`main` @ `234c1be5649537cd79d5cc19eddc8e95e152eb02`

## 1. 样本表与上限碰撞

| 波次/来源 | 已知 qlat（秒） | 语义 | 21600s 结论 |
|---|---:|---|---|
| gen7 准入样本 | 20212–20477 | 首次 RUNNING 前排队 | 未碰撞，距上限余 1123–1388s |
| 更早历史样本 | 215–4308 | 已准入样本 | 未碰撞 |
| gen10，16:38/16:55 CST | 21600（上限） | `queue_timeout` | 碰撞，退休并触发接班重推 |
| T083834，22:38 CST | 21600（上限） | `queue_timeout` | 碰撞，退休并触发接班重推 |
| T085528，22:55 CST | 21600（上限） | `queue_timeout` | 碰撞，退休并触发接班重推 |

仓内可读的 3338 报告确认了控制器语义：`QUEUED` 按 `pushed_at` 累计
`queue_latency_s`，达到配置值即 `_retire(..., "queue_timeout")`；重推会清零
平台排队位置。报告没有保存上述波次的逐 kernel 原始事件，因此不能从仓内
补造分位数；已知分布是早期 215–4308s、gen7 集中在 20212–20477s，
并出现至少四次精确撞击 21600s 上限。

这些证据表明 21600s 对 gen7 仍有准入空间，但对当前长尾不足：
在 21600s 退休会把已经等待约 6h 的 kernel 重新置于队尾，形成预算消耗
与长尾排队的反馈。校准目标需要覆盖已见 21528s 的碰撞并保留边界余量。

## 2. 校准值与预算论证

采用 `QUEUE=28800s`（8h），比现值增加 `X=7200s`；`REGISTER=1800s`
保持不变，仍从首次观测 `RUNNING` 起算。`CLAIM_TTL=32400s`，即
`28800 + 1800 + 1800`：队列窗口、启动后注册窗口、以及 1800s 传播/接班余量。
claim store 上限同步为 32400s，`32401` 严格拒绝；因此 nonce 在最坏合法队列
加完整 register 窗口后仍有效，不会因延长 QUEUE 而先过期。

预算约束是每天 20 次、批并发上限 5（含 QUEUED）。保持 register 1800s
避免把“平台仍排队”误判为“启动后未注册”；保持 claim TTL 与新窗口一致，
也避免 nonce 过期后无效接班。接班只在终态或 queue_timeout 时重推，单次
queue_timeout 的最坏代价是 1 次新的 starts 预算；不会因为每个 tick 重复消耗。

按 20/天上限，若每个预算槽都走到 28800s 才重推，单日最坏消耗仍为
`20 × 1 = 20` 次启动，批上限同时最多保留 5 个在途 kernel；提高上限不会
让控制器超过 20/天。相对 21600s，单个排队槽在退休前多等待 7200s，
最多减少同一逻辑任务在一天内由过早退休造成的重推机会；代价是失败确认
延后 2h。若 20 个槽都到期，依然是 20/20，而不是 20 × (28800/21600)。

## 双边对账（pool 监督 bridge exec 确定性通道，2026-12-09 00:55-01:17 CST）

执行面：Colab 租约 05739eaf69cf（bridge exec，mem_admit admitted=true）。
基线 main 234c1be5649537cd79d5cc19eddc8e95e152eb02；候选分支 06bf0932b84c024f585f6b63dd08a70ded44181f（基于 main，合并 FF，MERGE_RC=0）。

- 基线全量：25 failed, 1468 passed, 8 skipped, 66 subtests passed in 421.13s（BASE_RC=1，25F 为已知环境 script-error 集）。
- 合并树定向：tests/test_claim.py + tests/test_kaggle_lease.py 112 passed in 20.04s。
- 合并树全量（junitxml 对账）：BASE_FAILS 25 MERGED_FAILS 25，SYMDIFF []（失败集逐项一致，真实 test-failure=0）。
- 结论：双边对账 PASS，候选可进入 step6 独立复验；step6 PASS 后串行合 main → GHCR 车 → tonight-watch 控制器重启时机（新队列耐心 8h 仅对新推 kernel 生效，在飞接班不受影响）。

注：attempt5-7 lane（4200/4203/4204）均死于会话执行面竞态（同租约 remote 落点下 /work 可见性不确定，kind=execute 证据见 pool 状态 toolroute_correction_20261209），lane-fault=0；本双边由监督经 bridge exec 确定性通道补完，step6 仍须独立 lane 复验。
