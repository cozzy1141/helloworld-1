# Bridge beta 批合报告（MERGE-BRIDGE-BETA8-0948-DONE）

- lane_id: lane-mergebridge80948
- 目标分支: beta
- marker: MERGE-BRIDGE-BETA8-0948-DONE
- 基线 beta: f8607c239a766ecbda765b0547366aa4c2efb828
- 隔离目录: /work/lane-mergebridge80948/repo
- 临时目录: /tmp/lane-mergebridge80948
- 约束: 只合 beta、只 push 一次、不 force、不推 main、不部署/重启/改生产配置

## Gate0

- hostname: `c7f73a69c8ba`（12 位 hex，未单独作为沙箱证明）
- 正面核验: `/work` 存在且可写；目标仓 `stickland1101/bridge` 经 capability 凭据 URL `ls-remote` 可达
- 磁盘预检: `df -h /work` 显示 overlay 108G，可用约 106G（>=20G）
- 使用 capability 凭据（`cred-git-helper`）clone 到隔离目录，未匿名克隆私仓，未读取/打印真实密钥

## 分支核查与合并

逐支 `git ls-remote origin refs/heads/<branch>` 核头，并以 `git merge-base --is-ancestor` 判定是否已是 beta 祖先（beta 基线 `f8607c2`）：

1. `fix/dash-windows-command-20261216` @ `4ef05e4fe9a2dd79b046af6db8b31c5e0b9989e7`
   - 与任务指定 `@4ef05e4` 一致
   - 判定：`ANCESTOR_OF_BETA`（已由既有 beta 历史合入），按规则跳过，不重复 merge
2. `fix/bridge-keeper-integration-internal-20261216` @ `73c8e5242204cc35964dc24a637db6727d0a0021`
   - 判定：`NOT_MERGED`
   - 执行：`git merge --no-ff`，无冲突
   - 合并提交：`c914961`（`docs/keeper-integration-internal-20261216.md`，+299 行）
3. `fix/keeper-snapshot-integration-20261216` @ `2bdbe46742b6943505876688a219358b0a8ff9f7`
   - 以 `ls-remote` 远端头为准
   - 判定：`ANCESTOR_OF_BETA`（已被既有 beta 历史合入），按规则跳过，不重复 merge

结论：本批实际新增合入仅 `fix/bridge-keeper-integration-internal-20261216`；其余两支已合入，无需重复合并。未发生冲突，未强解、未回滚他支。

## 验收与回测

环境：`go version go1.27.5 linux/amd64`；在隔离 checkout 内执行。

```bash
go build ./...
go vet ./...
go test -count=1 -p=2 ./...
```

结果：

```text
BUILD_RC=0
VET_RC=0
TEST_RC=0
```

全量测试统计：63 个包 `ok`，8 个包无测试文件，0 FAIL / 0 panic。关键包均通过，包括 `cmd/bridge`、`internal/credbroker`、`internal/dash`、`internal/lanequeue`、`internal/branchcleanup`、`internal/server`。完整输出见 `/tmp/lane-mergebridge80948/logs/{build,vet,test}.log`（本机临时目录，不随仓库交付）。

## 推送与源分支清理

- push 前复核 `ls-remote origin refs/heads/beta`：仍为 `f8607c239a766ecbda765b0547366aa4c2efb828`（未移动）
- 仅向 `beta` 执行一次非 force push；不推 `main`
- push 后再次 `ls-remote` 核验 beta 新头，并逐支核验合入祖先（结果见 lane 结算消息 / `lane_notify`）
- push 成功后按合入后删源分支协议尝试删除已合源分支；403/无 delete 权限只记录、不 force、不绕过：
  - `fix/dash-windows-command-20261216`（已祖先）
  - `fix/bridge-keeper-integration-internal-20261216`（本批合入）
  - `fix/keeper-snapshot-integration-20261216`（已祖先）
  - `main` / `beta` 永不删除

## 新问题

- 无。并发批次未在 push 前移动 beta；三支核查无冲突，未发现需要 blocked 的新问题。
- 备注：`fix/dash-windows-command-20261216` 与 `fix/keeper-snapshot-integration-20261216` 虽在任务清单中，但远端头已是 beta 祖先，按“已合入跳过”处理，不属于遗漏或失败。
