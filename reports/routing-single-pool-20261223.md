BLOCKED-DEP

# 动态 routing 单池切流：依赖未合 beta 的阻塞结算

- 任务：动态 routing 单池切流（applied + decision log 真行接线；候选=真连接执行端；
  cores/mem/load/source/stability/lease-life 评分；resident 稳定权重；local 永不派；
  固定序停用条件 + 回滚；shadow 出口写明）。退出期限 2026-12-25 18:00。
- 仓库 / workdir：bridge，`/work/bridge`
- 隔离 worktree：`/work/bridge-rsp-20261223-130335-33244`
- 会话临时目录：`/tmp/rsp-20261223-130335-33244`
- 分支：`feat/routing-single-pool-20261223`
- 基线：`origin/beta` = `f911b83c9cb7f4fe803ed33ad984f917c2cdad04`
- 依赖：`feat/dynamic-routing-cutover-20261223` = `52ec95cdbb31765616c611d060a02b7c3dd2aa2a`
- 结论：**BLOCKED-DEP**。依赖分支未合入 beta，本 lane 不做单池切流实现，
  不改代码/配置/表，不发出 `ROUTING-SINGLE-POOL-DONE`。

## Gate0 / 环境证据

- `hostname` → `993c1f7250f7`（12 位 hex，租约正常形态；不是 `hcss-ecs-47d5`）。
- `ls /work` → 有 `bridge` 等目录，workdir 可用。
- `df -h /work /tmp` → `108G ... 106G avail`，远大于 20G 拒绝线。
- 因此 Gate0 通过，不是 BLOCKED 零写。

## 获取面（双 URL / insteadOf 实况）

- `/work/bridge` 的 `origin`：任务开始时实测 fetch=`https://github.com/stickland1101/bridge.git`、
  pushurl=broker；会话中再次实测时 fetch/push 都显示 broker URL（共享仓库配置被并发 lane
  改动，本 lane 未改）。无论显示哪一种，实际 fetch 都因 `/tmp/.gitconfig` 的
  `url.https://code.stickland.top/...insteadOf https://github.com/` 走 broker 绕行；
  直连 GitHub 未真正生效，特此注明。没有把 broker 写死成新的 fetch 源。
- 只按 refspec 取 beta 与依赖分支，未 `--no-filter`/`--unshallow`/`--find-object`/批量 blob。

## 依赖核验（2026-12-23 13:03 UTC 实测）

```
$ git ls-remote origin refs/heads/beta refs/heads/feat/dynamic-routing-cutover-20261223
f911b83c9cb7f4fe803ed33ad984f917c2cdad04	refs/heads/beta
52ec95cdbb31765616c611d060a02b7c3dd2aa2a	refs/heads/feat/dynamic-routing-cutover-20261223

$ git merge-base origin/beta origin/cutover-check
880dd982e6b3e20c828c77f16562098647274e0e

$ git merge-base --is-ancestor origin/cutover-check origin/beta; echo rc=$?
rc=1

$ git cherry origin/beta origin/cutover-check
+ 0dd47cac28c5158d8e4f0640eaf51ebe7d30a844
+ c1c15e76c08fabe7e7c5e1b3a7ee8bea615e65f5
+ 52ec95cdbb31765616c611d060a02b7c3dd2aa2a

$ git ls-tree origin/beta reports/dynamic-routing-cutover-20261223.md
（无输出；report_lines=0）

$ git diff --stat 880dd982 origin/cutover-check
12 files changed, 683 insertions(+), 14 deletions(-)
（含 internal/sched/dynamic.go +277、internal/router/router.go、cmd/bridge/sched.go、
 internal/sched/decide.go、internal/preflight/preflight.go、docs/routing-settings.md、
 reports/dynamic-routing-cutover-20261223.md 等）
```

依赖分支自己的结算报告也写明：「基于 main `880dd982`，未合 beta、未推 main」。
beta 头当时在移动（先后见到 `fff788b0`、`f911b83c`），但固定的 `f911b83c`
以及第二次 `ls-remote` 的 beta 头都未包含依赖提交；不是取到旧 ref 的假象。

## 本 lane 实际未做（留待解阻后）

- 未改 `internal/sched`、`internal/router`、`internal/preflight`、`cmd/bridge` 等任何代码。
- 未新增/修改 applied 状态、decision log 字段、候选来源、评分权重、lease-life 逻辑。
- 未新增估算上限；没有把 0 当“不限”后缺少实测熔断的实现。
- 未改 shadow 出口：依赖分支的 `DYN-SHADOW` 仍是唯一双写出口；本 lane 未新增 shadow。
- 未设置固定序停用条件或回滚开关；这些必须建立在依赖合入后的真实代码上。
- `local` 派发策略未动；没有在缺依赖时另写一套平行路由。

解阻条件：`feat/dynamic-routing-cutover-20261223` 合入 beta（或 beta 明确包含其
patch-equivalent 内容），然后从新 beta 头重建本分支再做单池接线。

## 登记面清单

- registry/env 登记：无。本分支只有一份 blocked 报告，没有运行时代码、配置键、
  环境变量或 registry 条目。
- 双写面：无。未新增或修改任何双写/shadow 出口；依赖分支的 `DYN-SHADOW` 未动。
- 与在飞/已结算未合支文件重叠：仅依赖分支
  `feat/dynamic-routing-cutover-20261223`（其文件见上方 diff stat）。本 lane 不碰这些文件，
  只新增 `reports/routing-single-pool-20261223.md`；该文件在其它分支未检索到。
- schema/表登记：无。没有数据库 schema、迁移或表读写改动。

## 冒烟

纯文档结算，无运行时代码改动，**无冒烟**（不适用）。只做了文档自检：
`grep -n '^BLOCKED-DEP$' reports/routing-single-pool-20261223.md` → 命中第 1 行。

## 回滚

无运行时改动，无需回滚；删除本报告/分支即可。依赖合入后的单池切流回滚方案
（固定序恢复条件）尚未实现，属于解阻后的工作。

## 新问题

- **依赖未合 beta**：`feat/dynamic-routing-cutover-20261223`（52ec95cd）不在 beta
  （f911b83c）祖先链上，`git cherry` 三条全为 `+`，报告文件在 beta 不存在。
  这是本任务 BLOCKED-DEP 的直接原因。
- **beta 头移动**：核验期间 beta 从 `fff788b0` 变到 `f911b83c`，需要合并 lane 在解阻时
  重新钉住头，不能用本次的旧头。
- **insteadOf 绕行生效**：直连 GitHub 实际被 `/tmp/.gitconfig` 重写到 broker；
  本次获取不是“直连”，已在上面注明。
- **lane_notify 不可用**：当前会话工具集只有文件/bash，没有 codeg-mcp 提供的
  `lane_notify`，无法即时通知；阻塞状态以本报告和推送分支为准。
