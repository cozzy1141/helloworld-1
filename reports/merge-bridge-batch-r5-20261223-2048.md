# Merge bridge batch r5 → beta（MERGE-BRIDGE-R5-20261223-DONE）

- lane / 分支：`merge/bridge-batch-r5-20261223-2048`
- marker：`MERGE-BRIDGE-R5-20261223-DONE`
- repo：`bridge`
- 隔离目录：`/tmp/bridge-r5-20261223-2048-jcbCmg`（会话专属 clone；未共享既有 checkout）
- 初始 beta 头：`f911b83c9cb7f4fe803ed33ad984f917c2cdad04`
- 日期：2026-12-23（UTC）

## 0. Gate0 / 隔离

| 条件 | 实测 | 结论 |
|---|---|---|
| hostname | `66cdcf4aa5a4`（12 位 hex，租约正常形态） | PASS |
| `/work` 存在 | `/work/bridge` 可读；任务仓在 `/work/bridge` | PASS |
| remote 双 URL | `origin` fetch=`https://github.com/stickland1101/bridge.git`；pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` | PASS |
| 取支方式 | 新建 clone，显式 refspec 逐支取 `beta` 与本批 6 支；未全量懒取 | PASS |
| 凭据 | 全局 `credential.helper=!cred-git-helper`；日志未含凭据 | PASS |
| 磁盘 | `/tmp` overlay 108G，Avail 105G | PASS |

本批未包含 `8400` push-manifest 转录（任务注明 5.5KB 疑静默不入批），也未等待/重复 `8372` merge-r3（仍 in_progress、未推支）。

## 1. 逐支核验与合并结果

初始 `git ls-remote`（本批基线）：

```text
f911b83c9cb7f4fe803ed33ad984f917c2cdad04  refs/heads/beta
6d3dd137cd02da1cbe0020c83ccc5bba9e1a748f  refs/heads/fix/cred-bytes-coverage-r2-20261223
6e5a7cba78eb3351db8b399ac2b89f288c1f1ec4  refs/heads/fix/tunnel-sync-incremental-r2-20261223
1ee0af68ededb3190368a5346c682198263261d3  refs/heads/feat/traffic-clone-tier-r2-20261223
0f7bf14bf80a5920ecf83d0ec44e7938c227e666  refs/heads/fix/wsync-four-repo-checkout-20261223
a6127991691d5e05fa636b5bab59a0a354010a21  refs/heads/feat/task-tracking-s2-claim-r2-20261223
52ec95cdbb31765616c611d060a02b7c3dd2aa2a  refs/heads/feat/dynamic-routing-cutover-20261223
```

| 候选支 | ls-remote 头 | merge-base | 独有提交 | 结果 |
|---|---|---:|---:|---|
| `fix/cred-bytes-coverage-r2-20261223` | `6d3dd137cd02` | `880dd982` | 3 | 干净并入 `df79ee14` |
| `fix/tunnel-sync-incremental-r2-20261223` | `6e5a7cba78eb` | `880dd982` | 2 | 干净并入 `1f97a796` |
| `feat/traffic-clone-tier-r2-20261223` | `1ee0af68eded` | `02860392` | 2 | 干净并入 `c102ab53` |
| `fix/wsync-four-repo-checkout-20261223` | `0f7bf14bf80a`（与任务 @0f7bf14 一致） | `880dd982` | 3 | 干净并入 `a29aa8b6` |
| `feat/task-tracking-s2-claim-r2-20261223` | `a6127991691d` | `b77c10c9` | 3 | **冲突拆出，不硬合**：`cmd/bridge/tasks.go`、`cmd/bridge/tasks_db.go` |
| `feat/dynamic-routing-cutover-20261223` | `52ec95cdbb31`（与任务 @52ec95c 一致） | `880dd982` | 3 | **冲突拆出，不硬合**：`internal/preflight/preflight.go` |

- 每支均先比对远端 `ls-remote` 头与本地取回头，全部一致；均非 beta 祖先（`merge-base --is-ancestor` 为否），独有提交数均 > 0。
- 4 支按任务顺序合并；每支合并前做冲突检查，合并后无残留冲突。
- 2 支冲突：`git merge` 报 `CONFLICT (content)` 后 `git merge --abort` 干净退出，未手解、未强行合并；源支保留。
- 合后代码树（报告提交前）：`a29aa8b6fe76400317128a6f6d317c4f90b41042`。

## 2. 合后整树门与相关测试

| 命令 | 结果 |
|---|---|
| `go build ./...` | `BUILD_ALL_RC=0`（无输出，成功） |
| `go test ./internal/credevents ./internal/credbroker ./cmd/acp-remote ./cmd/bridge -count=1` | `TEST_RELEVANT_RC=0`；`credevents 2.506s`、`credbroker 113.944s`、`cmd/acp-remote 118.945s`、`cmd/bridge 99.854s` 全部 `ok` |
| `python3 deploy/test_claude_transcript_sync.py` | `PY_TUNNEL_SYNC_TEST_RC=0`；`Ran 8 tests ... OK`（4.514s） |
| `python3 scripts/validate-lifecycle-registry.py` | `PY_REGISTRY_RC=0`；`GREEN registry=docs/lifecycle-registry.md rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8` |

## 3. 登记面清单

| 面 | 本次改动 / 结论 | 证据 |
|---|---|---|
| registry | **无改动**；合后树校验 GREEN rows=117 | `git diff --name-only f911b83c..HEAD` 无 `docs/lifecycle-registry.md`；§2 validator |
| env | **无新增运行时 env**；diff 中 `BRIDGE_CRED_URL`、`BRIDGE_TRAFFIC_SMOKE_DIR` 仅出现在测试/报告说明 | `internal/credevents/traffic_relay_test.go`、`cmd/acp-remote/checkout_clone_repair_test.go`、相关报告 |
| 双写面 | 无新增第二 DB writer；credbroker 仍是单次 exchange 一条 `traffic.git` 审计行（含 deny/route 归因） | `internal/credbroker/gitrelay.go`、`internal/credevents/stats.go` |
| schema / migration | **无 DDL / migration** | 合后 diff 无 `internal/bridgedb/*` schema/migration 文件 |
| 配置 / 部署面 | **无 deploy/docker、systemd、containers.spec、.cnb.yml 改动**；不开 flag、不部署 | `git diff --name-only f911b83c..HEAD` |
| 冲突面 | 2 支拆出：task-tracking S2 claim（`cmd/bridge/tasks.go`、`cmd/bridge/tasks_db.go`）；dynamic routing cutover（`internal/preflight/preflight.go`） | §1 |

## 4. 新问题

1. **`feat/task-tracking-s2-claim-r2-20261223` 与当前 beta 冲突（已拆出，未合）**
   - 冲突文件：`cmd/bridge/tasks.go`、`cmd/bridge/tasks_db.go`。
   - 影响：S2 claim core 未进入 beta，源支保留。
   - 建议：该 lane 以当前 beta 为基线 rebase，按现有 tasks/tasks_db 接口解决后再入下一批。
2. **`feat/dynamic-routing-cutover-20261223` 与当前 beta 冲突（已拆出，未合）**
   - 冲突文件：`internal/preflight/preflight.go`。
   - 影响：dynamic routing cutover 未进入 beta，源支保留；相关 feature 默认保持关闭，本批未开 flag。
   - 建议：该 lane rebase 到当前 beta，复核 preflight 接口后重提。

## 5. 目标 beta 与自核

- 初始 beta：`f911b83c9cb7f4fe803ed33ad984f917c2cdad04`。
- 合后代码树（本报告提交前）：`a29aa8b6fe76400317128a6f6d317c4f90b41042`。
- 本报告提交后单次推送 `HEAD:refs/heads/beta`；推送后用 `git ls-remote origin refs/heads/beta` 自核，最终头应等于本报告所在提交，并写入 `lane_notify(done)` 收据。
- 未推送 `main`；未部署、未开 flag。
