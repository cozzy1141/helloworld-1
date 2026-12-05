# DASH-D1 JS 修复合入报告

- 任务：bridge dash D1 JS 修复合入 main；本刀不处理移动端修复。
- 显式远端：`https://github.com/stickland1101/bridge.git`。
- 独占取仓：`tree:0 + sparse`；工作目录见本地 lane，未使用租约目录推断远端。

## Seg0 骨架

- Gate0：凭据安装、权限 `600`、`credential.helper=store`、显式 `ls-remote HEAD` 均通过。
- Gate0 远端 HEAD：`24731042e1abe8365f58bc2fed6b527b94860ac3`。
- 被验修复分支：`fix/dash-pools-ext-js-20261205`，当前头 `ad51251f39a9f2a56033e36bad3f9a9a6fafca56`。
- 验收报告：`verify/dash-pools-ext-js-fix-20261205` @ `c81787b07308d578a56bcd3b93b6c696b33f5f8f`。
- 验收报告 marker：`DASH-D1-VERIFY-DONE`；报告 VERDICT：PASS。
- 本检查点：`merge/dash-pools-ext-js-20261205` 基于 main @ `24731042`。
- 后续段：修复分支 rebase、双侧 `go test ./...` 失败集对账、`--no-ff` 合入、push 回读、Actions GHCR 镜像、390px 三池页冒烟、删旧镜像。
- 当前状态：SEG0 SKELETON；未合入、未部署、未本地打包 Docker。

## Seg1：rebase

- `fix/dash-pools-ext-js-20261205` 原头：`ad51251f39a9f2a56033e36bad3f9a9a6fafca56`。
- rebase 基线：`main@24731042e1abe8365f58bc2fed6b527b94860ac3`。
- 结果：17 个提交成功重放，0 冲突。
- rebase 后修复头：`6a91206196a6d1a4d6289ec08cf19c4adbc11951`；merge-base 等于 main 头。
- 检查点：已完成 rebase，待双侧全量测试。
