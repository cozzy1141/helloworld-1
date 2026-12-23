BLOCKED-DEP

# 动态 routing 单池切流 successor（r2）：前置 cutover 未合 beta 的阻塞结算

- 任务：动态 routing 单池切流 successor（退出 2026-12-25）。单池 applied + decision log 真行、
  候选真连接评分、固定序停用条件 + 回滚、禁用“估算帽 0=不限”并要有实测熔断。
- 仓库 / workdir：bridge，`/work/bridge`
- 隔离 worktree：`/work/bridge-wt-rsp-r2-20261223T2131-246285`（唯一后缀）
- 会话临时目录：`/tmp/rsp-r2-20261223T2131-246285`
- 分支：`feat/routing-single-pool-r2-20261223`（本 lane 新建，基于原支头 `bcf8e74c`）
- 原支：`feat/routing-single-pool-20261223` = `bcf8e74c5a31dd24b4f69a6e6ca49ff0de32f9a6`（8416）
- 目标基线：`origin/beta` = `bf580c5c7ef3be325ae624beb5972cce14fd8814`
- 前置依赖：`feat/dynamic-routing-cutover-20261223` = `52ec95cdbb31765616c611d060a02b7c3dd2aa2a`（8385，已结算待合）
- 结论：**BLOCKED-DEP**。前置未合 beta，本 lane 不实现单池切流，不改代码/配置/表，
  不发出 `ROUTING-SINGLE-POOL-R2-DONE`。

## Gate0 / 环境证据

- `hostname` → `iZt4ne9ksbcci0hfki66o3Z`（不是 `hcss-ecs-47d5`；也不是 12 位 hex 租约名）。
- `ls /work` → 存在 `bridge` 等目录，workdir 可用。Gate0 的两个 BLOCKED 条件都不成立。
- `df -h /work /tmp`：
  - `/dev/vda3 20G 15G 4.0G 79% /`：租约盘容量正好 20G，未低于 20G 拒绝线；
    剩余 4.0G，本次只写文档/小 worktree，未做任何大对象取回。
  - `/tmp` 是独立 tmpfs（1.8G，572M 可用），会话目录只放临时文件。

## 获取面（双 URL / insteadOf 实况）

- `/work/bridge` 实测：`origin` fetch=`https://github.com/stickland1101/bridge.git`，
  pushurl=broker（`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`）。
  没有把 broker 写死成 fetch 源。
- `git config --get-regexp 'url\..*\.insteadof'` 只有 cnb 与 `git@github.com:` 两条重写；
  https 的 GitHub URL 没有被 insteadOf 改写，本次 fetch 是直连生效，不需要绕行。
- 只按 refspec 取 beta、原支与依赖分支；未 `--no-filter`/`--unshallow`/`--find-object`，
  未批量取 blob。

## 原支 / 目标头核验（先 ls-remote，防双合）

2026-12-23T13:31:58Z 实测：

```
$ git ls-remote origin refs/heads/beta refs/heads/feat/dynamic-routing-cutover-20261223 \
    refs/heads/feat/routing-single-pool-20261223 refs/heads/feat/routing-single-pool-r2-20261223
bf580c5c7ef3be325ae624beb5972cce14fd8814	refs/heads/beta
52ec95cdbb31765616c611d060a02b7c3dd2aa2a	refs/heads/feat/dynamic-routing-cutover-20261223
bcf8e74c5a31dd24b4f69a6e6ca49ff0de32f9a6	refs/heads/feat/routing-single-pool-20261223
（r2 分支无输出：远端尚不存在，不是重复 lane）
```

- 原支相对 beta 独有 `1` 个提交：`bcf8e74c docs(routing-single-pool): settle BLOCKED-DEP ...`，
  只新增 `reports/routing-single-pool-20261223.md`，没有可续跑的实现提交。
- `git rev-list --left-right --count origin/beta...bcf8e74c` → `15	1`。
- 因此只核对结算，不重做同题、不在未合前置上叠一套平行实现、不双合。

## 依赖核验（解阻条件仍不成立）

```
$ git merge-base origin/beta 52ec95cd
880dd982e6b3e20c828c77f16562098647274e0e

$ git merge-base --is-ancestor 52ec95cd origin/beta; echo rc=$?
rc=1

$ git rev-list --left-right --count origin/beta...52ec95cd
63	3

$ git cherry origin/beta 52ec95cd
+ 0dd47cac28c5158d8e4f0640eaf51ebe7d30a844
+ c1c15e76c08fabe7e7c5e1b3a7ee8bea615e65f5
+ 52ec95cdbb31765616c611d060a02b7c3dd2aa2a

$ git ls-tree origin/beta reports/dynamic-routing-cutover-20261223.md | wc -l
0
```

依赖分支自己的结算报告 `DYN-ROUTING-CUTOVER-20261223` 写明“基于 main `880dd982`，
未合 beta、未推 main”；三条提交在 beta 全部是 `+`，报告文件在 beta 不存在。
beta 头自上次结算以来继续移动（旧 `f911b83c` → 现 `bf580c5c`），但都未包含依赖内容，
不是取到旧 ref 的假象。

## 本 lane 实际未做

- 未改 `internal/sched`、`internal/router`、`internal/preflight`、`cmd/bridge` 等任何代码。
- 未新增/修改 applied 状态、decision log 字段、候选来源或评分权重。
- 未新增估算上限；也没有把 0 当“不限”后缺少实测熔断的实现。
- 未设置固定序停用条件、回滚开关或 shadow 出口。
- 未改 `local` 派发策略，未在缺依赖时另写一套平行路由。

解阻条件：`feat/dynamic-routing-cutover-20261223` 合入 beta（或 beta 明确包含其
patch-equivalent 内容）后，从新 beta 头重建本分支再做单池接线与验收。

## 登记面清单

- registry/env 登记：无。本分支只新增一份 blocked 报告，没有运行时代码、配置键、
  环境变量或 registry 条目。
- 双写面：无。未新增或修改任何双写/shadow 出口；依赖分支的 `DYN-SHADOW` 未动。
- 与在飞/已结算未合支文件重叠：无文件重叠。依赖分支
  `feat/dynamic-routing-cutover-20261223` 改的是 `internal/sched/dynamic.go`、
  `internal/router/router.go`、`internal/preflight/preflight.go`、`cmd/bridge/sched*`、
  `docs/routing-settings.md` 及其报告；原支与本支只碰 `reports/routing-single-pool*.md`。
- schema/表登记：无。没有数据库 schema、迁移或表读写改动。

## 冒烟

纯文档结算，无运行时代码改动，**无冒烟**（不适用）。文档自检：
`grep -n '^BLOCKED-DEP$' reports/routing-single-pool-r2-20261223.md` → 命中第 1 行。

## 回滚

无运行时改动，无需回滚；删除本报告/分支即可。单池切流的固定序恢复与回滚方案
属于解阻后的实现工作，本 lane 未假装完成。

## 新问题

- **前置仍未合 beta**：`feat/dynamic-routing-cutover-20261223`（52ec95cd）不在
  beta（bf580c5c）祖先链上，`git cherry` 三条全为 `+`。这是本次 BLOCKED-DEP 的直接原因。
- **beta 头持续移动**：解阻时必须重新钉住 beta 头，不能复用本次基线。
- **lane_notify 不可用**：当前会话工具集只有文件/bash，没有 codeg-mcp 的 `lane_notify`，
  无法即时通知；阻塞状态以本报告和已推送分支为准。
- **磁盘余量偏紧**：`/work` 所在租约盘 20G 容量、仅 4.0G 可用；后续解阻实跑前需先确认空间。

## 迁移后复核（新租约，2026-12-23T14:24:58Z）

- 上一条租约因网关错误中断，原 worktree `/work/bridge-wt-rsp-r2-20261223T2131-246285`
  不在新主机；本分支已推送内容不变，复核基于远端 `d9a45a59`。
- 新租约 Gate0：`hostname` → `c32846d7830c`（12 位 hex，租约正常形态）；
  `ls /work` 有 `bridge`；`df -h /work /tmp` → `overlay 108G 3.5G 105G 4% /`，远高于 20G 拒绝线。
  本 lane worktree：`/work/bridge-wt-rsp-r2-20261223T1424-78131`；
  会话临时目录：`/tmp/rsp-r2-20261223T1424-78131`。
- 重新 `ls-remote`（原文）：

```
4572fd03410ac65e835f7050135fe40f2479a257	refs/heads/beta
52ec95cdbb31765616c611d060a02b7c3dd2aa2a	refs/heads/feat/dynamic-routing-cutover-20261223
d9a45a59166198ffa349bbe73e757e5d5e1f7d1c	refs/heads/feat/routing-single-pool-r2-20261223
```

- 依赖仍不可解阻：merge-base `880dd982`；
  `merge-base --is-ancestor 52ec95cd origin/beta` → rc=1；
  `rev-list --left-right --count origin/beta...52ec95cd` → `72	3`；
  `git cherry` 三条仍全为 `+`；beta 中依赖报告文件行数 0。
- beta 已从旧报告基线 `bf580c5c` 移到 `4572fd03`；本分支相对 beta 为 `24	2`
  （独有 2 个文档提交）。
- 结论不变：**BLOCKED-DEP**，不发出 `ROUTING-SINGLE-POOL-R2-DONE`。
  旧租约的磁盘余量告警（20G 盘剩 4G）在新租约不再适用。
