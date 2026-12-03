# Hazard 入参校验修复合入记录

## 范围与约束

- 显式远端：`https://github.com/stickland1101/colab-lab.git`
- 被验修复：`fix/hazard-input-20261203`，原始头 `823d3ab`
- 独立复验：`verify/hazard-input-20261203`，头 `1eab46f`，结论 PASS
- 合入检查点：`hazard-merge-20261203`，当前头 `a46abaa`
- 当前 main 基线：`d56aa9e`
- 本 lane 不部署、不本地打包；不触及 Kaggle/H3 文件面。

## Gate0 与恢复

- 凭据文件仅完成存在性与字节数检查：存在，397 字节；未读取或记录其内容。
- `git ls-remote` 对显式远端成功。
- Gate0 四头核对通过：main `d56aa9e`、fix `823d3ab`、检查点 `a46abaa`、verify `1eab46f`。
- 在独占 `tree:0` sparse clone 中恢复检查点分支；sparse 范围包含 `artifacts/`、危害模块、报告和测试。

## 步1：rebase 与定向验证

- fix 分支已无冲突 rebase 到 main `d56aa9e`。
- rebase 后检查点：`a46abaa`。
- 定向命令：`python3 -m pytest -q tests/test_hazard.py tests/test_lease_params.py`
- 结果：58 passed。
- 其中 `tests/test_hazard.py` 定向验证通过，复验报告记录为 23 passed。

## 步2：双侧全量验证（待完成）

### merged-tree 侧

- 树：rebase 后检查点 `a46abaa`。
- 实测：1141 collected，1116 passed，25 failed。
- JUnit：应保存在 `artifacts/`；失败集中于既有环境相关测试。
- 待办：核实 JUnit 产物，按 nodeid 排序提取失败集。

### main 基线侧

- 基线头：`d56aa9e`。
- 状态：待在同一环境、同一参数下以脱离方式完成全量 pytest。
- JUnit：写入 `artifacts/`。
- 待办：记录 collected/passed/failed，按 nodeid 排序提取失败集。

### 失败集裁决

- 状态：待两侧 JUnit 齐备后逐条比较。
- 合入门槛：修复侧新增失败数必须为 0；共同失败按环境或测试树差异逐条登记。
- 复验背景：独立复验已报告 targeted 23 passed、被验新增失败 0、共同失败集一致；该背景不替代本 lane 同环境全量实测。

## 步3：待完成清单

1. 完成 main 基线全量并保存 JUnit。
2. 完成两侧排序失败集精确 diff 与逐条归因。
3. 比较 PASS 后，以 rebase 后树执行 `merge --no-ff` 合入 main。
4. 推送 main，并以 `ls-remote` 自证新 main 包含 `823d3ab` 祖先。
5. 将最终双侧读数、失败集结论、合入提交与回滚方法（revert 合并提交）补入本报告。

HAZARD-INPUT-MERGE-SEG0-DONE
