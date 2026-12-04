# SNT3-SENTINEL-DONE — 哨兵槽接线报告

- 远端仓库：`https://github.com/stickland1101/colab-lab.git`
- 分支：`feat/snt3-sentinel-slots-20261204`（仅分支，未合 main）
- Marker：`SNT3-SENTINEL-DONE`
- 本 lane 只交付代码与测试；未激活任何真实 Kaggle 哨兵。

## 0. Gate0 与边界

Gate0 已通过：凭据 staging 复制为 `~/.config/git/credentials`、权限 0600，显式远端 `git ls-remote ... HEAD` 返回 rc=0。报告不记录凭据内容。

宿主 `/tmp/kaggle-s3-hostpatch-20261204.diff` 中的 TTL 7200 部分不折入本分支；只实现哨兵部分。真实哨兵的接班 kernel 标记与实测 expires 由看守在今晚杀验迁移落地后执行。

## 1. 骨架 checkpoint

- [ ] sentinel 模块与报告骨架
- [ ] Kaggle 多租约接线
- [ ] ModelScope 记录模式
- [ ] Colab 账号豁免与可见性
- [ ] 停止条件、版本 regime 事件
- [ ] 定向/全量测试及基线失败集对账

## 2. 实现

待补充。

## 3. 验收证据

待补充：单测输出、模拟 tick 序列、测试基线对账、远端分支提交。

SNT3-SENTINEL-DONE
turn_end: pending
