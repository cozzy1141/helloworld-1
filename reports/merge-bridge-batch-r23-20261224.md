# Merge bridge batch r23 → beta（MERGE-BRIDGE-R23-DONE）

marker: `MERGE-BRIDGE-R23-DONE`

- repo: `bridge`，主 workdir `/work/bridge`，本路 linked worktree
  `/work/bridge-merge-r23-20261224`
- 工作分支: `merge/bridge-batch-r23-20261224`（只合 beta，未直推 main）
- 作业时间: 2026-12-23T21:5x–22:0xZ 前后（UTC）
- 目标 beta 起点: `c53a8e5bcecd827f7a7a5b15457a39701b16987f`（ls-remote 实核）
- main 起点: `dd27d0169f639d4cde41d9c9ffbf7d643e84854e`（ls-remote 实核，与
  任务给定已部署 `sha-dd27d01` 一致；本路未推 main）
- 本批两件:
  1. 8498 `fix/deploy-race-readiness-r7-20261224`
     `1a5ae25a9958996b9703249aa0ea7062404442d0`
  2. 8499 `feat/instabox-bridge-sched-r4-20261224`
     `de46c7556b5f4e2c59f5982235f74774f1b133b9`

## 0. Gate0 / 仓绑定

- `hostname` = `5a27d0ac3994`：12 位 hex 租约主机名，按规则正常；不是
  `hcss-ecs-47d5`。`/work` 存在，`/work/bridge` 可进入：Gate0 不 BLOCKED，零写未触发。
- `origin` fetch = `https://github.com/stickland1101/bridge.git`（直连，
  read token 单仓 TTL；partial clone `tree:0`）；
  pushurl = broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`。
- `insteadOf` 仅配置 `git@github.com:` 与 cnb 前缀，本路未用作 fetch 绕行。
- 写结算前 `git ls-remote origin refs/heads/beta refs/heads/main`：
  beta=`c53a8e5b`、main=`dd27d01`；目标支头也实核一致。绑仓正确，未绑错。

## 1. 取数 / 工作区

- 复用共享仓库 `/work/bridge` 的对象库；`git worktree add -B
  merge/bridge-batch-r23-20261224 /work/bridge-merge-r23-20261224 c53a8e5b`。
- 未 clone、未 fetch；未用 `--no-filter`、`--unshallow`、`--find-object` 或批量 blob。
  ls-remote 只查显式 ref；push 只推显式 `HEAD:refs/heads/beta`。
- head=`c53a8e5b`；refspec=`HEAD:refs/heads/beta`；传输字节量级 **UNKNOWN**
  （本路无 clone/fetch，push 字节 git 未报告）。

## 2. 逐支核对

| 支（任务号） | ls-remote 头 | 独有提交 vs beta | 开工时祖先 | 冒烟节 | 登记面 | 新问题 | 合并 |
|---|---|---|---|---|---|---|---|
| 8498 `fix/deploy-race-readiness-r7-20261224` | `1a5ae25a` 实核一致 | 2（>0） | NO | 有：fail-first 20/20、claim_ack_smoke 6/6 rc0 | 无 registry/env、无双写、无 schema | 无 blocker（8393/8481 映射 UNKNOWN 仅记录） | 干净合入 |
| 8499 `feat/instabox-bridge-sched-r4-20261224` | `de46c755` 实核一致 | 2（>0） | NO | 有：acceptance rc0 PASS（shadow only，applied=false）；真 lane **NOT RUN**，未报 PASS | 有：2 env + shadow 登记行 + 2 新表/2 索引/migration | 无 | 干净合入 |

- 两支均基于 beta `c53a8e5b`（`git rev-list --count <src>..HEAD` = 0，即不落后 beta）。
- 冲突语义：两次 merge 均无冲突（改动文件集合不相交），没有需要整边丢弃或跳过的支。
- 8498 是 `DecideTaskClaimAck` 纯函数 + 表驱动测试 + 包外冒烟；生产接线不在本路。
- 8499 是 InstaBox 调度入口 shadow 接线：候选登记 + usage 计量入新表，
  `applied` 恒 false，不参与排序/派发，默认 OFF。

## 3. 合并结果

- `9f4f901d5` merge 8498；`5e9bad646` merge 8499。
- 合后 `git merge-base --is-ancestor <src> HEAD`：两支均 **YES**。
- 合后推送：`c53a8e5bc..5e9bad646 HEAD -> beta`（rc=0），
  `git ls-remote origin refs/heads/beta` = `5e9bad64699585fa0679cd3d140b66123f80a159`。

## 4. 整树 build / vet

```
$ go build ./...
rc=0
$ go vet ./...
rc=0
```

## 5. 修改模块关键路径冒烟复跑（合后）

### 5.1 claim_ack_smoke（真调用导出接口）

模块：`internal/bridgedb`。确切命令：

```
$ go run ./internal/bridgedb/testdata/claim_ack_smoke
...
PASS ack before claim is refused want=invalid/invalid_acked_at release=false got={"action":"invalid","reason":"invalid_acked_at","priority":10,"escalated":false,"release_claim":false}
claim ack smoke: 6/6 cases passed
rc=0
```

6 个场景全部 PASS（wait/awaiting_ack、escalate_p0/ack_deadline_exceeded、
hold_p0、escalate_p0/claim_expired_without_ack release=true、wait/acked、
invalid/invalid_acked_at）。不是只跑 unit/build。

### 5.2 acceptance-instabox-sched-r4.sh（真 bridge 二进制 + 真 SQLite）

模块：`cmd/bridge` + `internal/bridgedb` + `internal/sched`。确切命令：

```
$ ./scripts/acceptance-instabox-sched-r4.sh
CHECK build
CHECK register two candidates (one will have usage, one will not)
registered: instabox/ibx-keep exit_at=2026-12-25T18:00:00Z applied=false cred_ref=cred://cloud/instabox
registered: instabox/ibx-drop exit_at=2026-12-25T18:00:00Z applied=false cred_ref=cred://cloud/instabox
recorded: instabox/ibx-keep at=... sessions=2 applied=false
CHECK before exit: PENDING, binary=false, applied=false
CHECK at exit: exactly KEEP (usage) / DROP (no usage), applied=false
CHECK json decisions: PASS
CHECK applied=false table invariant: PASS
RESULT rc=0 PASS (InstaBox shadow: registered + metered + applied=false + binary exit)
rc=0
```

边界：退出点 `2026-12-25T18:00:00Z` 前均 PENDING/binary=false；到点后有计量
`ibx-keep`=KEEP、无 usage `ibx-drop`=DROP，均 applied=false；表上 `applied=1` 被
CHECK 拒绝。该 PASS 仅是 shadow 冒烟，**不是** canary/真 lane PASS。

## 6. 登记面清单

- **registry/env**
  - 8498：无。理由：只加 `internal/bridgedb` 导出纯函数，无 env/flag/registry 条目。
  - 8499：有。`docs/lifecycle-registry.md` 新增 `BRIDGE_IBX_SHADOW`、
    `BRIDGE_IBX_SHADOW_DB`，以及 `instabox-sched-entry-shadow-r4` shadow 行
    （owner=sched，硬退出 `2026-12-25T18:00:00Z`）。
- **双写面**
  - 8498：无。纯函数不写 DB/文件/事件。
  - 8499：无。只写新表 `ibx_shadow_candidates` / `ibx_shadow_usage`
    （已核 `ibx_shadow.go` 的 INSERT/UPDATE 仅指向这两表）；不改既有表、
    不改派发结果，自动接线 fail-open。
- **与在飞/已结算未合支重叠**
  - 8498：无文件重叠。同族 `fix/deploy-race-readiness-20261223`（`7d334b3a`，
    未合）实核改动文件不含 `internal/bridgedb/task_claim_core.go`，不合并它。
  - 8499：`feat/instabox-bridge-sched-r3-20261224`（`4387f51d`，已结算未合）16 文件重叠，
    本支为 beta 上最小重做、替代整支硬合；`feat/instabox-bridge-sched-r2-20261223`
    （`e6f3d864`，r3 祖先）仅 execmodel/sched 重叠；在飞
    `fix/instabox-canary-next-0948-20261223`（`f12152db`，远端实核）在
    `IsLeasedDynamicSource` 语义重叠（未来合并保留同一 case 集合）；
    `fix/instabox-executor-shadow-20261223`（`62013b6c`）无文件交集。
- **schema/表登记**
  - 8498：无。无迁移、无新表/列/索引。
  - 8499：有。migration id `20261223170324_ibx_sched_shadow`；表
    `ibx_shadow_candidates`、`ibx_shadow_usage`；索引
    `idx_ibx_shadow_candidates_state`、`idx_ibx_shadow_usage_candidate`；
    已登记 `schema_verify.go`，回滚顺序补入 `schema_v9_test.go`；两表均
    `CHECK (applied = 0)`，无既有表 rename/回填。

## 7. 全流程节

- 资源清单：临时 git worktree `/work/bridge-merge-r23-20261224`；Go build/vet
  缓存；acceptance 临时 SQLite（`/tmp/ibx-r3-accept-$$`，脚本 trap 删除）；
  两张新 shadow 表只存在于该临时 DB。无常驻进程、无监听端口、无真实
  InstaBox 凭据、无新 credentials。
- 生命周期：建 worktree → 合两支 → 整树 build/vet → 两项关键路径冒烟 → 推 beta
  → 删除源支 → worktree 可 `git worktree remove` 回收。
- 不适用项：真 InstaBox provider/lane、canary 切流 = **NOT RUN**（无账号/端点/凭据）；
  claim ack 生产接线 = **UNKNOWN**，不在本路。

## 8. 新问题节

无需要 `lane_notify` 的 blocked/milestone 新问题。记录性事实：

- 源支删除未遇 403：两支均删除成功（rc=0，详见第 9 节）。
- 普通 git push 不产生 push-shadow manifest → 传输字节 **UNKNOWN**（不猜）。
- P1 年龄无数据源（既有缺口，见发车三数）。
- 真 InstaBox provider 能力 = UNKNOWN；claim ack 生产接线 = UNKNOWN。

## 9. 源支删除尝试

| 支 | 命令 | 结果 |
|---|---|---|
| `fix/deploy-race-readiness-r7-20261224` | `git push origin --delete ...` | `- [deleted]`，rc=0（无 403） |
| `feat/instabox-bridge-sched-r4-20261224` | `git push origin --delete ...` | `- [deleted]`，rc=0（无 403） |

## 10. push 形态 / push-shadow manifest

普通 `git push` 走 broker pushurl（保 ref_allow）。push-shadow manifest：**无**
（该 manifest 属 workspace/relay push 仪器化路径，不是 git push）→ 传输字节量级
**UNKNOWN**，不猜。

## 11. 发车三数

实测时间 2026-12-23T22:00Z 前后（合并推送后、写本报告前）。

| 数 | 值 | 来源 / 说明 |
|---|---|---|
| ahead | `ahead(main..HEAD)=6`；对 beta 起点 `ahead=6` | `git rev-list --left-right --count dd27d016...HEAD` = `2 6`；`c53a8e5b...HEAD` = `0 6` |
| behind | `behind=2`（vs main）；`behind=0`（vs beta 起点） | 同上；main 在 beta 之后另有 2 个提交，本路未推 main |
| 最老未提 | `b8589cf58`，`ct=1798061915` = 2026-12-23T21:38:35Z，年龄约 **21m** | `git log --reverse --format='%ct %h' main..HEAD \| head -1` |
| P1 年龄 | **UNKNOWN / FAIL（缺口点名）** | 本 executor 无 taskboard / lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段，git 历史不含 P1 标记 |

## 12. 合后 beta 头与 PASS/SKIP

- beta 头（合并推送后 ls-remote 实核）：
  `5e9bad64699585fa0679cd3d140b66123f80a159`。本结算提交再推后，终核头见任务回执。
- 8498：**PASS**（合入 + claim_ack_smoke 6/6 rc0 + build/vet rc0）；生产接线
  **UNKNOWN**，不判 PASS。
- 8499：**PASS**（合入 + acceptance shadow rc0 PASS + applied=false 不变式）；
  真 lane/canary **SKIP（NOT RUN）**，不判 PASS。
- 源支删除：PASS（rc=0，非 403）。
- 未直推 main：main 仍为 `dd27d01`（ls-remote 实核）。

## 13. 完成判据

- beta 新头 ls-remote 可核：是（合并头 `5e9bad646`；结算提交终核见回执）。
- 逐项判定、冒烟、登记面、全流程、新问题节齐全：是。
- 发车三数：ahead/behind/最老未提有数；P1 年龄 FAIL 并点名数据源缺口。
