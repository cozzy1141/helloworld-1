# InstaBox 调度入口 shadow 接线（r4 / 冲突重做）

- 任务：8458；分支 `feat/instabox-bridge-sched-r4-20261224`
- marker：`INSTABOX-SCHED-R4-DONE`
- beta 目标/实核：`c53a8e5bcecd827f7a7a5b15457a39701b16987f`（`git ls-remote --heads origin refs/heads/beta`）
- 前序 r3：`4387f51dd46d76b2c0821fb37d5daa8daec39dbe`；r3 相对 beta 独有提交 4 个；merge-base `4517e372f3de78bb7a37cee683d061df4f227148`
- 本分支起点：beta `c53a8e5b`（不是 r3 支头）

## 0. 结论

DONE（最小切片，冲突重做）。只把 InstaBox 调度入口的 shadow 接线移植到当前 beta：
候选登记 + usage 计量入新表，`applied` 恒为 false，不参与排序/派发，默认 OFF。
**真 provider 能力仍是 UNKNOWN**（无账号、端点、真实 InstaBox 环境），本路不切流、
不跑真 lane、不报真 lane PASS。

## 1. Gate0 / 仓绑定

- `hostname` = `62588b9c1c8d`：12 位 hex 租约主机名，不是 `hcss-ecs-47d5`；`/work` 存在。
  Gate0 不 BLOCKED，正常继续。
- `pwd` = `/work/bridge`；`git remote -v`：
  - fetch/origin = `https://github.com/stickland1101/bridge.git`（直连，partial clone）
  - pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  - `url.https://code.stickland.top/...insteadOf` 仅作为绕行配置记录，未被用作 fetch origin。
- `ls-remote` 实核 beta 头 = `c53a8e5b...`，与任务目标 `c53a8e5b` 一致；绑仓正确。

## 2. 取回方式 / 冲突解法

- 共享 bare mirror/worktree 优先：`/work/bridge` 是共享 `.git`，本地已有 beta
  `c53a8e5b` 与 r3 `4387f51d` 对象。未做全量 clone/fetch，未用 `--no-filter`、
  `--unshallow`、`--find-object` 或批量 blob。
- partial clone filter：`remote.origin.partialclonefilter=tree:0`、`promisor=true`；
  本次没有另发 fetch，因此 **refspec 不适用**；传输字节量级 **UNKNOWN**（未测量）。
- r3 独有提交（`git log c53a8e5b..4387f51d`，4 个）：
  `4387f51dd` settle、`3bcf82a68` shadow ledger、`46809c5da` r2 merge onto beta、
  `e6f3d8646` r2 WIP checkpoint。
- 冲突事实：r15 merge 支头 `860124608` 不包含 r3（`git merge-base --is-ancestor
  4387f51d 860124608` = NO），且 r15 的 `cmd/bridge/sched.go` 与 beta 无差异
  （`git diff --stat c53a8e5b..860124608 -- cmd/bridge/sched.go` 为空）。r3 被跳过。
- 冲突根因：r3 基于旧 beta `4517e372`，双方都改了 `cmd/bridge/sched.go` 的同一段：
  beta 加了 `replay` 分派与 usage，r3 加了 `ibx-shadow` 分派与 usage。
- 解法：不整支硬合，在当前 beta 上手工组合：
  - usage 同时保留 `replay [-file PATH]` 与 `ibx-shadow register|record|status|exit`；
  - 分派先判 `ibx-shadow`，再保留原有 `replay`/`reap`/`close-zombies`。
- 移植的最小面（r3 内容 → beta 现状）：
  - 新增：`internal/sched/ibxshadow.go(+test)`、`internal/bridgedb/ibx_shadow.go(+test)`、
    `internal/bridgedb/migration_20261223170324_ibx_sched_shadow.go`、
    `cmd/bridge/sched_ibx_shadow.go`、`cmd/bridge/schedwire_ibx_test.go`
  - 接线/登记：`cmd/bridge/sched.go`、`cmd/bridge/schedwire.go`、
    `internal/sched/dynamic.go(+test)`、`internal/execmodel/model.go(+test)`、
    `internal/bridgedb/schema_verify.go`、`internal/bridgedb/schema_v9_test.go`、
    `docs/lifecycle-registry.md`、`scripts/acceptance-instabox-sched-r4.sh`
- 明确未移植（不在 sched 接线最小面）：r3 里的 `internal/credbroker/keystore_admin*`、
  `server.go`、`internal/dash/creds*`、`page.go`、r3 的 report/acceptance 脚本。
  理由：这些属于 r2 WIP 携带的凭据探针/展示改动，与本任务 sched shadow 无调用依赖；
  硬合会把无关面带进 beta。

## 3. 修改模块冒烟（真启动 / 真 SQLite / 真 CLI）

模块：`cmd/bridge`（真二进制）+ `internal/bridgedb`（真 SQLite）+ `internal/sched`。

确切命令与结果：

```
$ ./scripts/acceptance-instabox-sched-r4.sh
CHECK build
CHECK register two candidates (one will have usage, one will not)
registered: instabox/ibx-keep exit_at=2026-12-25T18:00:00Z applied=false cred_ref=cred://cloud/instabox
registered: instabox/ibx-drop exit_at=2026-12-25T18:00:00Z applied=false cred_ref=cred://cloud/instabox
recorded: instabox/ibx-keep at=2026-12-23T21:43:41Z sessions=2 applied=false
CHECK before exit: PENDING, binary=false, applied=false
CHECK at exit: exactly KEEP (usage) / DROP (no usage), applied=false
CHECK json decisions: PASS
CHECK applied=false table invariant: PASS
RESULT rc=0 PASS (InstaBox shadow: registered + metered + applied=false + binary exit)
rc=0
```

说明：上面 PASS 仅是 shadow 冒烟；不是 canary/真 lane。边界断言：`-now
2026-12-25T17:59:59Z` 两条均 `binary=false conclusion=PENDING applied=false`；
`-now 2026-12-25T18:00:00Z` → 有 sessions>0 计量的 `instabox/ibx-keep` = `KEEP`，
无 usage 的 `instabox/ibx-drop` = `DROP`，均 `binary=true applied=false`；表上
`applied=1` 被 CHECK 拒绝。

相关测试（确切命令，均 rc=0）：

```
go test ./internal/sched -run 'IBX|InstaBox' -count=1      ok  .../internal/sched  0.010s
go test ./internal/execmodel -run 'InstaBox' -count=1      ok  .../internal/execmodel  0.003s
go test ./internal/bridgedb -run 'IBXShadow|SchemaV9MigrationAndRollbackOrder' -count=1
                                                          ok  .../internal/bridgedb  0.385s
go test ./cmd/bridge -run 'IBX|InstaBox' -count=1          ok  .../cmd/bridge  0.146s
go build ./cmd/bridge                                     rc=0
go vet ./cmd/bridge ./internal/sched ./internal/bridgedb ./internal/execmodel  rc=0
```

## 4. 登记面清单

- **registry/env 登记：有。** `docs/lifecycle-registry.md` 新增
  `BRIDGE_IBX_SHADOW`、`BRIDGE_IBX_SHADOW_DB` 两行 env，以及
  `instabox-sched-entry-shadow-r4` shadow 行（owner=sched，硬退出
  `2026-12-25T18:00:00Z`）。无 compose/systemd/deploy 改动。
- **双写面：无。** 只写新表 `ibx_shadow_candidates` / `ibx_shadow_usage`；
  不写任何既有表、不改 dispatch 结果（`IBXShadowFromCandidate` 为纯函数，
  候选不被修改；自动接线失败 fail-open）。理由：shadow 账本独立、只观察。
- **与在飞/已结算未合支重叠：**
  - `feat/instabox-bridge-sched-r3-20261224`（`4387f51d`，已结算未合，前序）：
    16 个文件重叠；本分支是在 beta 上重做的最小面，替代整支硬合。
  - `feat/instabox-bridge-sched-r2-20261223`（`e6f3d864`，r3 祖先）：
    仅 `execmodel/model.go`、`sched/dynamic.go` 及测试重叠。
  - `fix/instabox-canary-next-0948-20261223`（`f12152db`，在飞，2 提交）：
    与 `execmodel/model.go`、`sched/dynamic.go` 语义重叠（它也登记 InstaBox
    为 leased source）；它用字面量 `"instabox"`，本分支用
    `DynamicSourceInstaBox` 常量，二者语义一致但未来合并时
    `IsLeasedDynamicSource` 同一行可能文本冲突，解法是保留同一 case 集合。
  - `fix/instabox-executor-shadow-20261223`（`62013b6c`）：无文件交集。
  - 除 r3 外，没有其它 ref 触碰本次新增 shadow 文件。
- **schema/表登记：有。** migration id `20261223170324_ibx_sched_shadow`
  （兼容版本由 registry 顺序派生，r3 时为 22）；
  tables：`ibx_shadow_candidates`、`ibx_shadow_usage`；
  indexes：`idx_ibx_shadow_candidates_state`、`idx_ibx_shadow_usage_candidate`；
  已登记到 `internal/bridgedb/schema_verify.go`，回滚顺序补进 `schema_v9_test.go`。
  两表均 `CHECK (applied = 0)`。无既有表 rename/双写/回填。

## 5. 全流程（资源清单 + 生命周期）

资源清单：

- env：`BRIDGE_IBX_SHADOW`（默认 OFF）、`BRIDGE_IBX_SHADOW_DB`（默认统一 DB）。
- DB：`ibx_shadow_candidates`（每个 `instabox/<backend>` 一行，含 `exit_at_ms`、
  二值结论）、`ibx_shadow_usage`（按候选+观测时间的计量样本）。
- CLI：`bridge sched ibx-shadow register|record|status|exit [-db PATH] [-json]`。
- 时间：固定退出点 `2026-12-25T18:00:00Z`；之后结论只允许 KEEP/DROP。
- 无常驻服务、无网络调用、无真实 InstaBox 凭据；租约/生命周期只用于 shadow 登记。

生命周期：

1. 默认 OFF：`BRIDGE_IBX_SHADOW` 未设置时 `schedwire` 不写任何行，派发路径不变。
2. 显式开启（1/true/yes/on）：仅对 InstaBox 候选登记并计量，`applied=false`，
   不参与排序、不切流。
3. 退出点前：`exit` 返回 `PENDING`、`binary=false`。
4. 退出点后：每条候选得到唯一二值 `KEEP`/`DROP` 并落库；之后保留证据表或整段
   删除，不延期（延期需新证据+新日期）。
5. 回滚：unset 开关即停止新写入；表为独立新表，删除 migration 表/回退顺序已在
   `schema_v9_test.go` 覆盖。

## 6. 新问题

无。未发现需要 `lane_notify` 的 blocked/milestone 新问题。在飞 canary 分支的
语义重叠已写在登记面，属协调信息，不阻塞本分支。

## 7. 真 lane / canary=1 二值判据（未跑，不报 PASS）

判据写明如下，**本轮 NOT RUN**：

- 前提：真实 InstaBox provider/凭据可用，且 canary=1 的真实 lane 已起。
- KEEP：退出点 `2026-12-25T18:00:00Z` 及以后，至少一条真实 lane 的
  `sessions > 0` 计量，且所有行 `applied=false`。
- DROP：无计量样本，或所有样本 `sessions = 0`，或出现任何 `applied=true`。
- 当前状态：**NOT RUN**（无真实 provider/端点/凭据，真 provider = UNKNOWN）。
  本轮不给出真 lane PASS，也不据此切 canary 流量。

## 8. 真 provider 边界

InstaBox 真实 provider 的可用性、配额、端点、凭据均为 **UNKNOWN**。本分支只交付
调度入口 shadow 接线和账本，不声称 provider 已可用，不做真实派发。canary=1 真 lane
判据见第 7 节，未跑。

## 9. 残余风险

- 退出点后若无人执行 `exit`，候选会停在 `open`；表 CHECK 仍保证 `applied=0`。
- `schedwire` 自动接线按 provider/runtime-kind/kind 三个字段识别 InstaBox；若上游
  三字段都不填 InstaBox，则不会登记（宁缺勿误判）。
- 与在飞 canary 分支的 `IsLeasedDynamicSource` 文本冲突需在后续合并时保留同一
  case 集合（语义已一致）。
