# server-flake-merge-20261206：internal/server 时序 flake 修复合入（骨架）

- 任务：bridge internal/server 时序 flake 修复合入刀（串行 main 写者，本仓唯一写者；只合入不部署）
- 显式远端：https://github.com/stickland1101/bridge.git
- workdir：/home/collin/bridge（执行端 /work/bridge），folderId 153
- 骨架分支：merge/server-flake-20261206（自前提 main 建，防双写先行推送）

## Gate0 回读

- main = 287abdf3a43b0182abc88051c1b50ae6a19d3cbc
- 候选 = fix/server-flake-tests-20261206 @ a9758d122184f1fa1aa92664371e8e89823cec0c
- 独立复验 = verify/server-flake-fix-20261206 @ ec169bb92efa8da6aafd7408632db1a15436bcae
- ls-remote rc=0，三头与前提逐字一致（原文见执行记录，最终稿补全）

## 合入方式与冲突面

TODO：merge-tree 模拟、--no-ff 合入或并集保留式解冲突登记。

## 双侧全量对账

TODO：基线 @287abdf 与合并头 `go test -count=1 ./...` 同命令顺序双跑；
失败集逐名对称差须为 0；基线 flake 按既有程序定性原文登记。

## 定向复跑

TODO：internal/server 相关时序测试 -count=20 复跑（登记命令与结果）。

## 头变化链与推送回读

TODO：骨架推送回读、合并提交、push origin main 回读、docs 提交回读。

## 范围纪律

- 只合入不部署；不重启容器；不本地打包 Docker；不改 sched.json/启用门；
- 不碰 3809/3835/3834 在飞 branch-only lane 分支。

SERVER-FLAKE-MERGE-DONE
