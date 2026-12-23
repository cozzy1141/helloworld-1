# Merge bridge batch r6 → beta（MERGE-BRIDGE-R6-20261223-DONE）

- lane / 分支：`merge/bridge-batch-r6-20261223-2203`
- marker：`MERGE-BRIDGE-R6-20261223-DONE`
- repo：`bridge`
- workdir：`/work/bridge`；隔离 worktree：`/work/bridge-wt-r6-140902`（唯一后缀）
- 会话临时目录：`/tmp/bridge-r6-140902`
- 初始 beta 头：`3038dbe007d0a1d7c6f8e4c57a85bd17d7ec712f`
- 日期：2026-12-23（UTC）

## 0. Gate0 / 隔离

| 条件 | 实测 | 结论 |
|---|---|---|
| hostname | `62588b9c1c8d`（12 位 hex，租约正常形态） | PASS |
| `/work` 存在 | `/work/bridge` 可读；任务仓在 `/work/bridge` | PASS |
| remote 双 URL | fetch=`https://github.com/stickland1101/bridge.git`；pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` | PASS |
| 取支方式 | 只显式 fetch `beta` 与本批候选支；未 `--unshallow`/`--no-filter`/批量 blob | PASS |
| 磁盘 | overlay Avail 2.5T（≥20G） | PASS |

## 1. 逐支核验与合并结果

初始 `git ls-remote`：

```text
3038dbe007d0a1d7c6f8e4c57a85bd17d7ec712f  refs/heads/beta
3038dbe007d0a1d7c6f8e4c57a85bd17d7ec712f  refs/heads/fix/dash-db-applied-20261223
a7ec032d58f68ba93f4d7502d59a64c930d8cf3e  refs/heads/feat/branch-delete-true-20261223
70cff1cf44c974251e4674bf2f029ceeef1e673a  refs/heads/feat/bridge-push-manifest-flag-20261223
74be6ae8a75a8102e21ef13a1fa1f36a589ba81e  refs/heads/fix/cred-doctor-direct-20261223
(absent)                                  refs/heads/docs/cred-direct-executor-probe-r2-20261223
(absent)                                  refs/heads/feat/bridge-push-manifest-20261223 (8400 shadow)
```

| 候选支 | ls-remote 头 | 独有提交 | 结果 |
|---|---|---:|---|
| `fix/dash-db-applied-20261223`（8414） | `3038dbe007d0` == beta 基线 | 0 | **跳过：已含于 beta**（头==基线，非双合） |
| `feat/branch-delete-true-20261223`（8412） | `a7ec032d58f6` | 3 | **冲突跳过**：`docs/lifecycle-registry.md` `CONFLICT (content)`，已 `merge --abort`，未硬合；源支保留 |
| `feat/bridge-push-manifest-flag-20261223`（8401） | `70cff1cf44c9` | 4 | 干净并入 `7c42a604` |
| `fix/cred-doctor-direct-20261223`（8402） | `74be6ae8a75a` | 1 | 干净并入 `d9a4ed8c` |
| `docs/cred-direct-executor-probe-r2-20261223`（8415） | **不存在** | - | **跳过：ls-remote 无头** |
| `feat/bridge-push-manifest-20261223`（8400 shadow） | **不存在**（且任务注明不合） | - | **跳过：不双合** |

- 三支可合支均先核 `ls-remote` 头存在、头≠基线、独有提交>0、marker、冒烟节。
- marker：8401=`BRIDGE-PUSH-MANIFEST-FLAG-DONE`；8402=`CRED-DOCTOR-DIRECT-DONE`；8412=`BRANCH-DELETE-TRUE-DONE`（但冲突未合）。
- 合后代码树（本报告提交前）：`d9a4ed8c`。

## 2. 合后整树门与受影响模块冒烟

| 命令 | 结果 |
|---|---|
| `go build ./...` | `rc=0`（无输出） |
| `go vet ./...` | `rc=0`（无输出） |
| `TMPDIR=/tmp/bridge-r6-140902 go test ./cmd/acp-remote ./internal/archive ./internal/agents ./internal/config ./internal/credtools ./cmd/bridge` | 受影响包：`cmd/acp-remote ok 97.463s`、`internal/archive ok 0.086s`、`internal/agents ok 0.121s`、`internal/config ok 0.008s`、`cmd/bridge ok 62.093s`；`internal/credtools` 仅两个既有 install 测试 FAIL（见下） |
| `TMPDIR=/tmp/bridge-r6-140902 go test ./cmd/acp-remote -run '^TestWorkspacePushSmokeThreeModes$' -count=1 -v` | `rc=0`；`--- PASS: TestWorkspacePushSmokeThreeModes (0.03s)`，子测试 `on`/`shadow`/`off` 全 PASS；`ok github.com/stickland1101/bridge/cmd/acp-remote 0.040s` |
| 8402 真二进制：`env -i HOME=$PWD/home PATH=$PWD/bin:/usr/local/bin:/usr/bin:/bin BRIDGE_CRED_DIRECT_FETCH=1 ./bridge cred install -dir $PWD/bin -bridge $PWD/bridge` 后 `env -i HOME=$PWD/home PATH=$PWD/bin:/usr/local/bin:/usr/bin:/bin ./bridge cred doctor -no-broker` | install `rc=0` `CRED-INSTALL-OK`；doctor `rc=0`，原文：`[ok  ] broker-remote direct-fetch rewrite present: pushInsteadOf -> broker, fetch -> https://github.com/, helper --direct; hint: BRIDGE_CRED_DIRECT_FETCH is off (direct helper is active; set it or roll back with bridge cred install)` |
| `python3 scripts/validate-lifecycle-registry.py` | `rc=0`；`GREEN registry=docs/lifecycle-registry.md rows=117 cap=44 dead-code=7 dual-write=16 kill-switch=26 shadow=16 workaround=8` |

既有失败（非本批引入）：`internal/credtools` 的
`TestRunInstallWithBrokerURLDoctorAllGitConfigStates`、
`TestRunInstallWithoutBrokerURLInstallsDefaultRewrite` 在 `origin/beta`
基线 worktree 上同样 FAIL（`git config get-all ...insteadOf: exit status 1`）。
本批新增的 `TestDoctorDirect*` 四个测试全 PASS。

## 3. 登记面清单

| 面 | 本次改动 / 结论 | 证据 |
|---|---|---|
| registry / env 登记 | 8401 新增运行时 env：`BRIDGE_WORKSPACE_PUSH_MODE`、`BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR`、`BRIDGE_WORKSPACE_PUSH_MANIFEST_RETENTION_DAYS`、`BRIDGE_WORKSPACE_PUSH_MANIFEST_MAX_FILES`。已登记于 `internal/config/config.go` 常量、`deploy/acp-remote.env.example`、`deploy/docker/executor.env.example` 与 `docs/bridge-workspace-push-manifest-20261223.md`；**未**加 `docs/lifecycle-registry.md` 行（validator 仍 GREEN rows=117）。8402 只读既有 `BRIDGE_CRED_DIRECT_FETCH`，无新 key。 |
| 双写面 | 8401：本地 manifest 文件（`start`→`done`/`failed` 原子重写）与既有远端 manifest 路径并存；**无新增 DB writer**。8402：doctor 只读 gitconfig，无写。 |
| 与在飞 / 未合支文件重叠 | 与在飞 `feat/relay-zstd-20261223`、被跳过的 8412：**无重叠**。与同日未合支重叠：`fix/bridge-push-fd-leak-20261223`（`cmd/acp-remote/main.go`、`internal/archive/workspace_manifest.go`）、`fix/tool-result-truncate-dedup-r2-20261223`（`cmd/acp-remote/main.go`、`migrate.go`）、`fix/unicom-canary-next-1003-20261223`（`cmd/acp-remote/main.go`）、`fix/cred-flag-canary-next-0948-20261223`（`cmd/acp-remote/main.go`）。 |
| schema / 表登记 | **无**：合入支无 `internal/bridgedb/*` schema/migration/DDL 改动。 |
| 配置 / 部署面 | 仅 8401 的 env example 注释与文档；未开 flag、未部署。 |

## 4. 新问题

1. **8412 冲突未合**：`feat/branch-delete-true-20261223` 与 beta 在
   `docs/lifecycle-registry.md` 冲突；源支保留，建议 rebase 后重提。
2. **checkpoint 分支推送 403**：`git push -u origin merge/bridge-batch-r6-20261223-2203`
   与显式 refspec 重试均返回
   `error: RPC failed; HTTP 403 ... send-pack: unexpected disconnect`；
   本地 checkpoint 提交保留，beta 未因此改动。
3. **env 登记缺口**：8401 的四个 `BRIDGE_WORKSPACE_PUSH_*` key 未进入
   `docs/lifecycle-registry.md`（validator 未要求）；已在 deploy example 与专文登记。
4. **既有测试失败**：`internal/credtools` 两个 install 测试在基线 beta 同样失败
   （非本批引入）。

## 5. 目标 beta 与源支删除

- 初始 beta：`3038dbe007d0a1d7c6f8e4c57a85bd17d7ec712f`。
- 本报告提交后单次推送 `HEAD:refs/heads/beta`（本批唯一 beta 推送）。
- 源支删除尝试（8401、8402）在 beta 推送后执行，结果见本报告后续补记或结算消息；
  403 时逐支如实列出，不隐藏。
- 未推 `main`；未部署、未开 flag。
