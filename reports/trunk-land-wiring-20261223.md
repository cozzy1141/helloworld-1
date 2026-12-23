# Trunk land 接线结算（组合门路径）

- Lane: `feat/trunk-land-wiring-20261223`
- Branch: `feat/trunk-land-wiring-20261223`
- Marker: `TRUNK-LAND-WIRING-DONE`
- Date: 2026-12-23 UTC
- 状态: 组合门 land 接线已推分支待合；admin unix socket `/v1/land` 部分 **BLOCKED-DEP**（前置未合 beta，见下）。

## 结论

`bridge trunk gate` 的组合门路径原先只做了 shadow land：`cmd/bridge/trunk.go:263` 调
`trunk.DecideLand(..., nil)`，push 能力恒为 nil。`envTruthy` 在 `Env==nil` 时回退读进程环境
（`internal/trunk/trunk.go:120-126`），所以 `TRUNK_LAND_ENABLED=1` 能得到 `would-land`，但
`TRUNK_LAND_REAL=1` 一定在 `no push capability wired` 处失败，真实落地不可用。

本 lane 把 push 能力真正接进该路径，同时保持默认关闭和逃生开关：

- 新增 `-land-push`（默认 **false**）与 `-land-remote`（默认 `origin`）。
- 只有 `-land-push` 为真且 `-main-ref` 是 `main`/`refs/heads/main` 时才把 `PushFunc` 交给
  `DecideLand`；对 beta 跑门即使打开 flag 也保持 shadow。
- push 闭包只接受白名单逻辑仓和 `refs/heads/main`，用
  `--force-with-lease=refs/heads/main:<old>` 推精确 candidate commit，推后 `ls-remote` 回读校验。
- `LandRequest.Env` 只复制 `TRUNK_LAND_ENABLED`/`TRUNK_LAND_REAL` 两个开关，不把凭据或其它进程
  环境带进 land 记录。

## Gate0（实读）

| 检查 | 实测 | 判定 |
| --- | --- | --- |
| hostname | `66cdcf4aa5a4`（12 位 hex 租约形态） | 非 `hcss-ecs-47d5`，按 `/work` 分支判 |
| `/work` | 存在；`/work/bridge` 等可读 | **PASS** |
| 磁盘 | `df -h /work`：overlay 108G，可用 105G | >=20G **PASS** |
| beta 头（首读） | `f911b83c9cb7f4fe803ed33ad984f917c2cdad04` | 记录 |
| beta 头（建 worktree 前复读） | `4572fd03410ac65e835f7050135fe40f2479a257`（beta 在会话中前进） | 基线 = `4572fd` |

`ls-remote` 走 broker 通道；直接 `github.com` fetch 在本租约没有可用凭据（实测
`could not read Username for 'https://github.com'`），所以沿用全局 `insteadOf` 到 broker 的
既有绕行，未把 broker 写死成新 clone 的 origin。

## 现网 land 入口核验（调用方 + 真调用证据）

- 调用方：`origin/beta` 的 `cmd/bridge/trunk.go:262-271`；`DecideLand` 实参 `push=nil`。
- 默认 denial 证明：`internal/trunk/trunk_test.go:TestDecideLandDeniedClosedByDefaultSwitch`。
- 真调用证据（已安装 `bridge 260b97b`，与 beta 同路径，未开 push flag，因为该二进制没有此 flag）：

```
$ TRUNK_LAND_ENABLED=1 TRUNK_LAND_REAL=1 bridge trunk gate -repo <fixture> \
    -main-ref refs/heads/main -change a=chg-a -gate /bin/true -gate-name smoke -db <tmp>
TRUNK_GATE=GREEN
TRUNK_RUNNER=smoke
TRUNK_RUN_ID=gate-fd573b0f0e7ce017cd86df1b
TRUNK_TREE=c226844d85bbef948afd576bf353488755db2340
TRUNK_PARENT=4a57340affcfa338a6890d34b830be249647dff4
TRUNK_HEAD=517500b93f392b04dffca621b6717542540c0df2
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=push-failed
TRUNK_PUSHED=false
UNWIRED_REAL_RC=0
```

即：land 入口确实被调用，两个开关都开时仍因无 push 能力失败关闭（`push-failed`），不是“已接线”。

## 前置核验（防双合）

- beta `4572fd` **不含** admin land：`git grep landPath origin/beta -- '*.go'` 无命中；
  已安装 `bridge 260b97b` 的 strings 也没有 `/v1/land`。
- `feat/trunk-admin-land-20261223` 头 `dc021207741a5c4aa62591b442e0065f0d409d39`
  不是 beta 祖先（`git merge-base --is-ancestor` 失败）→ admin socket 路径 **BLOCKED-DEP**，
  不在本 lane 假装完成。该支已自带 `/v1/land` handler 与 pushFn，等它合入后再接调用方即可。
- 本 lane 没有重复实现 `/v1/land`，避免与上述支双合。

## 先失败夹具（不得改验收口径）

先写 `cmd/bridge/trunk_land_test.go`，在实现前真实编译失败：

```
$ GOMAXPROCS=4 go test ./cmd/bridge -run 'TestTrunkLand' -count=1
# github.com/stickland1101/bridge/cmd/bridge [github.com/stickland1101/bridge/cmd/bridge.test]
cmd/bridge/trunk_land_test.go:112:10: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:136:10: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:160:4: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:168:7: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:176:7: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:192:10: undefined: trunkLandPush
cmd/bridge/trunk_land_test.go:217:13: undefined: trunkLandPushArmed
cmd/bridge/trunk_land_test.go:221:5: undefined: trunkLandPushArmed
cmd/bridge/trunk_land_test.go:232:9: undefined: trunkLandEnv
FAIL    github.com/stickland1101/bridge/cmd/bridge [build failed]
RC=1
```

覆盖：未接线真调用必须失败、接线后真实 FF、kill switch、`TRUNK_LAND_REAL` 未开只 shadow、
`-land-push` 未开不推、非 main ref/非白名单仓拒绝、env 不外泄。

## 测试

```
$ GOMAXPROCS=4 go test ./cmd/bridge -run 'TestTrunkLand' -count=1 -v
--- PASS: TestTrunkLandUnwiredRealCallFails (2.34s)
--- PASS: TestTrunkLandWiredRealFastForwardsMain (2.72s)
--- PASS: TestTrunkLandKillSwitchesAndEscapeHatch (1.39s)
--- PASS: TestTrunkLandPushRefusesOtherRefs (1.51s)
--- PASS: TestTrunkLandPushOnlyForMainRef (0.00s)
--- PASS: TestTrunkLandEnvKeepsOnlyLandSwitches (0.00s)
PASS
ok      github.com/stickland1101/bridge/cmd/bridge      8.256s
RC=0

$ GOMAXPROCS=4 go test ./internal/trunk -count=1
ok      github.com/stickland1101/bridge/internal/trunk   5.203s
TRUNK_RC=0
```

## 冒烟（修改模块：`cmd/bridge`，真启动/关键路径/接口真调用）

真实编译的 `bridge` 二进制 + 真实 git 仓 + 真实 bare remote + 真实 SQLite gate 记录；没有 mock。

```
$ GOMAXPROCS=4 go build -o <tmp>/bridge ./cmd/bridge
BUILD_RC=0

$ TRUNK_LAND_ENABLED=1 TRUNK_LAND_REAL=1 <tmp>/bridge trunk gate \
    -repo <fixture/work> -main-ref refs/heads/main -change a=chg-a \
    -gate /bin/true -gate-name smoke -db <tmp>/smoke1.db -land-push
TRUNK_GATE=GREEN
TRUNK_RUNNER=smoke
TRUNK_RUN_ID=gate-729d1eb71e5e6545b60bf6ef
TRUNK_TREE=c226844d85bbef948afd576bf353488755db2340
TRUNK_PARENT=4a57340affcfa338a6890d34b830be249647dff4
TRUNK_HEAD=3c556ca36093b042a4ac0809b2a9c0f801d065a6
TRUNK_DECISION=pushed
TRUNK_DECISION_MODE=real
TRUNK_DECISION_CODE=
TRUNK_PUSHED=true
SMOKE1_RC=0
REMOTE_MAIN_BEFORE=4a57340affcfa338a6890d34b830be249647dff4
REMOTE_MAIN_AFTER=3c556ca36093b042a4ac0809b2a9c0f801d065a6
SMOKE1_PUSH_VERIFIED=yes
```

逃生开关实测（同一 fixture）：

```
$ TRUNK_LAND_ENABLED=1 TRUNK_LAND_REAL=1 <tmp>/bridge trunk gate ... -db <tmp>/smoke2.db
   （不带 -land-push）
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=push-failed
TRUNK_PUSHED=false
SMOKE2_RC=0
REMOTE_MAIN_AFTER_ESCAPE=3c556ca36093b042a4ac0809b2a9c0f801d065a6
SMOKE2_NO_PUSH=yes
```

beta 守卫实测（`-main-ref beta` + `-land-push` + 两开关）：

```
trunk gate: -land-push requires -main-ref main; push capability stays off
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=push-failed
TRUNK_PUSHED=false
SMOKE3_RC=0
REMOTE_MAIN_BEFORE=3c556ca36093b042a4ac0809b2a9c0f801d065a6
REMOTE_MAIN_AFTER=3c556ca36093b042a4ac0809b2a9c0f801d065a6
SMOKE3_BETA_GUARD=yes
```

以上 push 只发生在本地 bare fixture；未对生产 main/beta 推、未开生产 canary 开关。

## 一班走 trunk 合入的实证路径

1. `bridge trunk form -change ...`：从 QUEUED change 形成 train（依赖已 LANDED 才就绪）。
2. `bridge trunk gate -repo <repo> -main-ref main -change ...`：组合树真跑 `scripts/merge-gate.sh`，
   GREEN 写 `gate_runs`；RED 走二分隔离并把责任 change 标 `GATE_RED`、其余回 `QUEUED`。
3. 默认 shadow：不传 `-land-push`，即使 `TRUNK_LAND_ENABLED=1` 也只记 `would-land`，零 push。
4. canary 判定归 keeper：keeper 决定是否放行后，操作员才可加 `-land-push` 并同时设
   `TRUNK_LAND_ENABLED=1`、`TRUNK_LAND_REAL=1`；本 lane 未开生产开关。
5. 真落地：精确 candidate commit 以 `--force-with-lease` 推到 `refs/heads/main`，回读一致；随后
   走 beta 合入/发布流程（只合 beta，不直推 main 作为发布动作）；源支清理等 branch-delete gate
   的前置合入后再开。

## 登记面清单

| 面 | 是否触及 | 结算 |
| --- | --- | --- |
| registry / env 登记 | 否 | 没有新增 env 变量；复用既有 `TRUNK_LAND_ENABLED`/`TRUNK_LAND_REAL`。新增 `-land-push`/`-land-remote` CLI flag 已在 `trunkUsage` 文档化，默认关。 |
| 双写面 | 否 | 不新增 DB 写；仅有 gated 的 git `refs/heads/main` CAS push 单写出口，推后回读。`gate_runs` 仍是既有单写路径。 |
| 与在飞/已结算未合支文件重叠 | 见下 | `feat/trunk-admin-land-20261223` 在 `cmd/bridge/trunk.go` 同区重叠；其余无或 UNKNOWN。 |
| schema / 表登记 | 否 | 无 DDL、无新表、无迁移；只读既有 trunk gate 表。 |
| API surface | 否 | 没有新增 HTTP 路由；admin `/v1/land` 属未合前置支，本 lane 标 BLOCKED-DEP。 |
| docs | 是 | 本结算 + `trunkUsage` 帮助文本。 |

重叠明细：

- `feat/branch-delete-gate-r2-20261223`（8380）：改
  `internal/credbroker/delete_gate.go`、`delete_merged.go`、`audit.go`、`docs/lifecycle-registry.md`；
  与本 lane 文件 **无重叠**。
- `merge/bridge-batch-r3-20261223-1933`（8372）：只有 `reports/merge-bridge-r3-20261223-1933.md`；
  **无重叠**。
- 8406 `merge-r5`：没有权威 ID→分支映射，**UNKNOWN**（不当作无冲突）。
- `feat/trunk-admin-land-20261223`（dc02120）：同改 `cmd/bridge/trunk.go`（其 bisect 输出与本 lane
  的 land flag/call 相邻），合入时保留双方语义；其余 `internal/trunk/gate.go`、`internal/credbroker/land.go`
  不在本 lane diff 内。

## 资源与生命周期

- worktree：`/work/bridge-landwiring-20261223-1798035901-80703`（唯一后缀），基线 beta `4572fd`。
- 会话临时目录：`/tmp/trunk-land-wiring-20261223-1798035901-80703`（fixture、二进制、DB、日志）。
- 只推 `feat/trunk-land-wiring-20261223`；未推 main/beta，未删远端支，未打印凭据。
- 浅 fetch 只取 beta 与核验用单支 tip，没有 `--unshallow`/全量 blob。

## 新问题

1. **BLOCKED-DEP**：admin unix socket `/v1/land` 只在未合支
   `feat/trunk-admin-land-20261223`（dc02120）上，beta `4572fd` 与已安装二进制都没有该路由。
   本 lane 已完成组合门接线，但 admin 调用方无法在 beta 上真调用验收；需先合该前置支。
2. **UNKNOWN**：8406 `merge-r5` 没有权威 ID→源支映射，无法核文件重叠；按 UNKNOWN 记录，不猜。
3. beta 在本会话中从 `f911b83` 前进到 `4572fd`；本 lane 以 `4572fd` 为基线，合并前需再核 beta 头。
