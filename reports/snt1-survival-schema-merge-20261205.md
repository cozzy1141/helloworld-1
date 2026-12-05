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

## 收尾检查点：双侧机器对账、定向测试、启用门

- 候选树：`2141ee3e0a364da577035dc8f913f8b0c0b881f6`；第一父 seg0：`952a7307ba381eb571c0d60a19e7cb512b161df7`。
- 基线树：`a9447b91e20074f3ef794a8559ce7125accaaa16`。
- 同一环境、同一命令：`env PYTHONPATH=harness python3 -m pytest -q --tb=no --junitxml=.snt1-junit.xml`。
- 候选 JUnit：1261 total，1236 passed，25 failed。
- 基线 JUnit：1244 total，1219 passed，25 failed。
- 机器化失败节点比较：candidate-baseline = `[]`；baseline-candidate = `[]`；对称差 = `0`。
- 候选定向命令：`env PYTHONPATH=harness python3 -m pytest -q tests/test_survival_log.py --tb=short` → `17 passed`。
- 新增 17 条测试归属 `tests/test_survival_log.py`，其通过数解释候选比基线多 17。

### 启用门逐项核对

- `floor.include_leased_pools`：候选树无该启用符号或新增引用；本合入未修改调度/启用配置。
- `evaluate_supply(..., enabled=False)`：默认仍为关闭；关闭时只写 shadow，不扣预算、不进全局计数、不建租约。
- `EffectiveInventory.deficit`：仍按 `floor - serviceable - in_flight` 计算；储备/Colab 作为补货来源另算，不直接计入服务 floor。
- `effective_min_serving` / `starts_budget_floor`：仍受 `max_serving=N-1` 约束，保留一个账号作轮换/故障储备。
- 结论：启用门保持关闭，储备不计入 floor 的既有语义未被 SNT1 改动。

- 回滚恒等：回滚目标 `a9447b91e20074f3ef794a8559ce7125accaaa16`；候选 merge 第一父为 seg0，seg0 第一父为该基线。

SNT1-MERGE-CHECKPOINT

## 终稿

- main 已从 `a9447b91e20074f3ef794a8559ce7125accaaa16` 普通 fast-forward 至合入头 `91c13a9920a35829050fad3ea1b7819cde7ef159`，并以显式远端回读确认。
- 双侧全量：候选 `1236 passed / 25 failed`，基线 `1219 passed / 25 failed`；总量差 17 来自新增 `tests/test_survival_log.py`，该 17 项全部通过。
- 失败节点机器化对账：候选减基线为空、基线减候选为空、对称差 `0`。
- 定向验证：`tests/test_survival_log.py` → `17 passed`。
- 启用门结论：`floor.include_leased_pools` 未被触碰并保持关闭；储备不计入 floor 的既有语义保持；`evaluate_supply` 默认 `enabled=False`。
- 回滚点：`a9447b91e20074f3ef794a8559ce7125accaaa16`；候选合入提交第一父链保持该回滚恒等。
- Docker/GHCR：本任务不执行本地打包，按交接由监督执行。

SNT1-MERGE-DONE
