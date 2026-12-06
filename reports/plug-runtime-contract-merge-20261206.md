# plug-runtime 契约修复合入报告（20261206，串行 main 写者，只合入不部署）

- 显式远端（唯一认）：`https://github.com/stickland1101/bridge.git`
- 候选：`fix/plug-runtime-contract-20261206` @ `97bef3b7f551b8bb9dfae671fb657ba35c74b22c`
- 前提 main：`3034f0738a0a76bacf5b0dc7d16c18d42f030ae2`
- 第6步复验：`verify/plug-runtime-contract-20261206` @ `20797ae9053d5795f311bec007f172e47269a541`，报告 `reports/plug-runtime-contract-step6-20261206.md`，marker `PLUG-RUNTIME-CONTRACT-STEP6-PASS`（双侧47包对称差0，口径 main `3034f07`；API Testing MCP 子项 NOT-TESTED 已登记，不阻塞合入）
- 检查点/骨架分支：`merge/plug-runtime-contract-20261206`（本骨架先推防双写）
- 本 lane 约束：串行 main 唯一写者；只合入不部署；禁止重启任何容器/进程；禁止本地打包 Docker；禁止改 `sched.json`/启用门；构建/测试只在租约执行端，禁止控制面构建；3768 flake 修复分支不在本刀范围。

## Gate0（PASS，骨架时点）

- `mkdir -p ~/.config/git` rc=0；凭据双路径核验：`~/.config/git/credentials` 可达（执行端，600，值未回显）、`~/.git-credentials` 不存在，按「任一可达」判过。
- `git ls-remote https://github.com/stickland1101/bridge.git refs/heads/main refs/heads/fix/plug-runtime-contract-20261206 refs/heads/verify/plug-runtime-contract-20261206` rc=0，回读：main=`3034f0738a0a76bacf5b0dc7d16c18d42f030ae2`、候选=`97bef3b7f551b8bb9dfae671fb657ba35c74b22c`、verify=`20797ae9053d5795f311bec007f172e47269a541`，骨架分支尚不存在；与任务前提逐字一致，无漂移。

## 待追加

- 合入方式（merge/rebase、冲突面、`merge-tree` 复核）
- 双侧全量对账（合并后头 vs `3034f07` 基线，`go test -count=1 ./...`，失败集对称差；flake 复跑隔离登记）
- 头变化与远端回读（push main 后 `ls-remote`）

（骨架先推，后续分块回填。）
