# SNT3 Sentinel Slots Merge Report

## 合入谱系

- 任务：合入 `feat/snt3-sentinel-slots-20261204` 至 `main`。
- 实现分支头：`9c30145f70c505792f00ce45fd867a978378b6b4`。
- 合入方式：`main` 从 `fb149d8a` ff 到实现头；随后报告骨架 `91d94e8`、定向记录 `e298551`。
- 当前合入头：`e298551a178da46050317bb0e34fac3bb5fb9c91`。
- 骨架分支检查点：`390f0a0e9dbd5e60c80dbfc23c1bc13276368239`，已推送并回读。
- 复验分支头：`41d2d76a6ff100327a289aa5c6ada638f4c073f5`，V1-V4 PASS。
- 基线回滚身份：`fb149d8a193d82524cb031b013185a65538039f6`。

## Gate0

- 远端 URL：`https://github.com/stickland1101/colab-lab.git`。
- 凭据落位、`git ls-remote`、main 头核验：通过。
- `9c30145` 是当前 main 的祖先：通过。

## 验证

- 定向：`pytest tests/test_sentinel.py -q` → 19 passed。
- 合入头全量：`python3 -m pytest -q -p no:cacheprovider` → 25 failed、1193 passed。
- 基线全量：同命令固定 `fb149d8` → 25 failed、1174 passed。
- 失败集对账：两侧各 25 个失败测试节点，按节点 ID 对称差 `0`；结论 PASS。

## 交接与推送

- GHCR 部署车与冒烟由监督执行；本任务未部署、未本地打包、未激活真实哨兵，未改启用门或做 sentinel 接线。
- `main` 报告收尾提交：待记录。
- `git push origin main` 与 `git ls-remote` 回读：待记录。
