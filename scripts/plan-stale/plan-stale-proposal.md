# PLAN §0 陈旧行删改提案（2026-12-25 05:55，keeper 应用，勿直接改 PLAN 前先跑 check_proposal.py）

依据：u2-deploy-race-20261225-0335/checkpoint.md 28 行判定 + 后续绿包（push-queue 状态 05:50 核：17 包 merged_S3、2 包 queued）。
动作类：删行归档 / 勾销 [x] / 改注（原文要点→新文）/ 回填句柄（行保留，补绿包句柄）。

| 行 | 行首关键词 | 动作 | 证据句柄 / 新文 |
|---|---|---|---|
| 9 | folder熔断 | 回填句柄 | 判定器 u2-folder-breaker-20261225-0440 51851697 merged；真计数+91/30 canary owner 主会话，spawn 20 零证后 24h |
| 10 | 被丢任务追踪 | 删行归档 | 轮次日志禁戴 []（PLAN 入流门）；子项全被后续行取代，归档 hidden_files |
| 11 | fd泄漏根治 | 勾销 | 8496 经 8497 合入部署，deleted_fd=0 持续 |
| 12 | broker永不代理packfile | 回填句柄 | 机器门 u2-broker-invariant-20261225-0425 ec5c3653 merged；push residual 归零+strict owner cred 批 |
| 13 | 流量SLO双告警 | 回填句柄 | 判定器 u2-slo-gate-20261225-0340 d682ae29 merged；bridge 消费接线 owner 主会话，阈值对象切 temp 端重定 |
| 15 | 紧急模式单指挥 | 删行归档 | 已行为规则化（AGENTS 单路 SSH/单 keeper/流量门），触发态结束，验收回溯式不可再跑 |
| 16 | 落点门验真 | 回填句柄 | wsync 判定 u2-wsync-gate-20261225-0525 bb75985b merged；真 checkout 机器门+temp S0 canary owner 主会话 |
| 18 | 数据迁移调研 | 改注 | 原文「热迁约1.3G级…临时镜像20G余量紧」→「调研已被切流定版取代（distributor-cutover-01..10）；残余=单写者终轮 delta+停华为生产 writer+agents 注册真行，owner 主会话截止 12-25 12:00；master.key 轮换截止 18:00」 |
| 19 | 放大器第4处 | 回填句柄 | 报表 u2-cred-bytes-20261225-0355 18db4c77 + 真表适配 u2-cred-bytes-wire-20261225-0425 01e8f3c8 均 merged；真表导出对账 owner 主会话 |
| 20 | 隧道面残余 | 改注 | 原文「8279 transcript-zstd 在飞…」→「主体已闭环（zstd 8370 已部署、tool 截断已部署）；残余=增量游标 shadow→on，启用判定 u2-tunnel-gate-20261225-0540 a8499193 queued，真计量+canary owner 主会话」 |
| 21 | 任务追踪防丢弃补丁 | 回填句柄 | 登记门 u2-sla-shadow-20261225-0455 515eecb6 merged；DB 接线+owner tick reap 主会话 |
| 22 | cred直连终验 | 勾销 | direct fetch 闭环 2026-12-23 扩新租约；push 残余指针转 §0:12/30，勿挂本行 |
| 23 | spawn落点根治退出 | 回填句柄 | wsync 判定 bb75985b merged（同 16）；workspace_provision 接线+20 零 cancelled owner 主会话截止 12-26 |
| 24 | unicom恢复 | 改注 | 原文「spawn 稳后合回条目」→「停用中（用户令），win 包本地绿未部署；恢复=G1-G6 真机全 PASS+用户启用令」 |
| 25 | 任务系统完整可行方案 | 回填句柄 | 状态迁移校验 u2-task-sm-20261225-0510 43f74d20 merged；DB schema+kill-9 演练主会话 |
| 26 | 全链路到部署扩展 | 回填句柄 | 不变量校验 u2-transition-kernel-20261225-0510 849ee8e8 merged；auto-claim 前置 A-D 未 PASS |
| 27 | shadow退出日定版 | 回填句柄 | 机器门 u2-shadow-exit-gate-20261225-0303 60876b04 + 二值证据 u2-shadow-evidence-20261225-0340 04b3b1d7 均 merged；今日 18:00 三项二值 owner 主会话/U1/§2.2 |
| 28 | artifact/spawn根治 | 回填句柄 | sha 校验 u2-artifact-sha-20261225-0525 cd39ddbf merged；解除=合入部署+20 session 零 cancelled |
| 29 | InstaBox接入 | 回填句柄 | canary 前置包 3aa309a2；cred 认领 owner 主会话截止今日 12:00，18:00 二值 |
| 30 | cred单窗向导终验 | 改注 | 原文「8023 Manifest已部署待dash端到端实证」→「设计定版 S1 未实现（树内无向导端点/状态机，8023 已部署口径作废）；状态机 u2-cred-window-20261225-0540 871abb28 queued；dash 接线+用户两次确认 owner 主会话+用户」 |
| 31 | 流量根治续程 | 改注 | 原文「S1 clone分档…S2租约本地bare mirror」→「S1 决策层已入仓、接线片 u2-clonetier-20261225-0410 16c74bb8 merged（merge grant 判 full）；promisor 生产者未建、S2 mirror 未做，部署真行主会话」 |
| 32 | 部署竞态根治 | 回填句柄 | 接线包 u2-deploy-race-20261225-0335 03757a9b merged；部署重建 cred-lease 无 Restarting 真行主会话，spec 路径排序残余见 checkpoint |
| 33 | 待用户决策 | 保留 | 只点名不代办，owner 用户 |
| 34 | 目标对照 | 改注删子项 | 删「acp-remote0.1.26发布」（已发至 0.1.28）；保留 churn-P0/CNB构建迁移/executor安装框架/git-guard root 应用（owner 主会话/root，截止须补） |
| 35 | 提质提速推进序 | 回填句柄 | 三率门 u2-three-rates-20261225-0455 f4dd3920 merged；S0 截止已逾期须重定，真数据喂入主会话 |
| 36 | 池塌保进度续跑 | 回填句柄 | PARKED u2-parked-20261225-0410 f08202ea merged；bridge 接线+pool-kill 演练 owner 主会话截止今日 18:00 |
| 37 | 双端分流keeper | 改注 | 原文 P0 计量截止 12-24 已过无完成证据→「与 temp 切流合并排期，截止重定 owner keeper/主会话」 |
| 38 | 全链路追踪 | 回填句柄 | 校验器 u2-trace-gate-20261225-0440 944b37bc merged；生产接线 owner 主会话截止 12-26 18:00 |
| 39 | 流量最小影响推进 | 保留 | 启用真行等发车认领，owner 主会话随发车班 |

应用顺序建议：先删/勾（10/11/15/22）→ 改注（18/20/24/30/31/34/37）→ 回填句柄批量追加行尾。应用后 PLAN §0 未勾 28→24。
