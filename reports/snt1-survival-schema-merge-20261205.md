# SNT1 哨兵生存 schema V1/V3 合入报告

## seg0：骨架自证

- 显式远端：`https://github.com/stickland1101/colab-lab.git`。
- Gate0：`git ls-remote ... HEAD` 返回 `a9447b91e20074f3ef794a8559ce7125accaaa16`，rc=0。
- 合入分支：`merge/snt1-v13-20261205`；仓内作者沿用 `lane <lane@localhost>`。
- main 双侧基线：`a9447b91e20074f3ef794a8559ce7125accaaa16`。
- feat 双侧基线：`261f6036dafd9cd8e743eaa5d9eef0f623648ec8`。
- 预定 rebase 点：`a9447b91e20074f3ef794a8559ce7125accaaa16`。
- `git merge-tree --write-tree main feat`：rc=0，冲突输出为空。
- 预演候选树：`0733f540be8c2a3453c8f44d1288c0f54e118104`。
- 候选树自证：两头固定、零冲突、候选树可解析；后续真实合入须复核树差异。
- 回滚恒等：合入提交第一父为 main 基线；回滚目标恒为上述 main 基线。
- 启用门：`floor.include_leased_pools` 保持关闭；本 lane 不触碰启用逻辑。

## 后续门

- feat rebase 到 main 后以 `--no-ff` 合入候选。
- 合入树与 main 基线使用同一环境、同一命令做双侧全量对账。
- 失败集对称差为 0 后才允许推送 main；计数差异逐项归类。

SNT1-MERGE-SEG0
