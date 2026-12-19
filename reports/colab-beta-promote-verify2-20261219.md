# COLAB-BETA-PROMOTE-VERIFY2 结算报告（20261219）

- Marker：`COLAB-BETA-PROMOTE-VERIFY2-DONE`
- 分支：`fix/colab-beta-promote-verify2-20261219`
- 仓库：`colab-lab`
- 隔离工作目录：`/work/colab-verify2-20261219072120-8424`
- 会话临时目录：`/tmp/lane-colab-verify2`
- 性质：纯核验；**未合并 beta 到 main、未部署、未改 main/beta**，只推送本报告分支。

## Gate0 / 环境预检

- 落点：`/work` 存在，`/work/colab-lab` 为目标仓 checkout；主机名 `af5daafb8da4`，**不是** `hcss-ecs-47d5`，不触发 BLOCKED。
- 磁盘：`df -h /work` 可用约 `107G`，高于 `20G` 下限。
- 凭据：全局 `url.https://code.stickland.top/...insteadOf https://github.com/` 已存在；克隆/抓取均走 broker URL，**未使用匿名克隆**。
- 隔离：`git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git /work/colab-verify2-20261219072120-8424`。

## 头复核（以 fetch/ls-remote 为准）

```text
674f91b99d80cb153af49c43911be81dcda071a0  refs/heads/beta
33305706178acea72886f67eda303481e00bd067  refs/heads/main
```

- main = `3330570`（与任务提示一致）。
- beta = `674f91b`，**不是**任务提示的 `8d4a631`。`8d4a631` 是 beta 历史内的一个批次 AB merge 提交；fetch 后 beta 又前进了 `fd03604`（AC 结算报告）与 `674f91b`（AC 合入）。以 fetch 为准。

## 双向祖先 / merge-base / 计数

```text
merge-base = 70ff3e6  merge: fix/merge-colab-batch-r-20261219@807f7d0 into beta (batch S)
git merge-base --is-ancestor beta main  => 否
git merge-base --is-ancestor main beta  => 否
git rev-list --left-right --count main...beta => 2    19
  beta-only (main..beta) = 19
  main-only (beta..main) = 2
```

### 按提交族分类

| 侧 | 族 | 数量 |
| --- | --- | ---: |
| beta-only | merge（批次合入） | 9 |
| beta-only | docs(reports)（结算报告） | 10 |
| main-only | merge（PR #10 合入） | 1 |
| main-only | docs(reports)（integrate 结算） | 1 |

### 按路径族分类

| 侧 | 路径族 | 文件数 | 增/删 |
| --- | --- | ---: | ---: |
| beta-only | `reports/` | 10 | +1472 / -0 |
| main-only | `reports/` | 1 | +138 / -0 |

- 两侧都**只动 `reports/`**，无代码、测试、配置变更。
- 两侧新增文件路径无交集：beta 10 个 report，main 1 个 `reports/colab-promote-integrate-settle-20261219.md`。

beta-only 新增报告：`merge-colab-batch-s/t/u/v/w/y/z/aa/ab-20261219.md`、`colab-promote-verify-20261219.md`。

## merge-tree 冲突预判

```text
$ git merge-tree --write-tree --name-only origin/main origin/beta
b58ebab17f3718423a9929512952c8b2d09e4479
rc=0
```

- 冲突数：**0**（无冲突路径输出）。
- 原因：两侧改动均为 `reports/` 下互不相交的新文件。

## 定版建议（三选一）：**整提**

带数据的选择：

1. **整提（推荐）**：把 beta 整体 merge 进 main（main 已领先 2 个提交，无法 fast-forward，需生成 merge commit）。19 个 beta-only 提交全部是 docs/merge，0 冲突，保留完整批次历史。
2. **cherry-pick**：仅在要求线性历史时考虑；需挑 10 个 docs 提交（或含 merge 的 19 个），收益为零且易丢批次拓扑，不推荐。
3. **作废**：不成立。beta 比 main 多 10 个 main 没有的 report 文件（+1472 行），且无代码风险；作废会丢文档。

## 冒烟（真跑 beta 头 `674f91b`）

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 0.62s
PYTEST_RC=0

$ python3 harness/cred.py doctor
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
DOCTOR_DEFAULT_RC=0

$ python3 harness/cred.py --vault /tmp/lane-colab-verify2/vault.json \
    --key-file /tmp/lane-colab-verify2/master.key init
INIT_RC=0
$ ... doctor
[ok   ] config_dir  /tmp/lane-colab-verify2 权限 0o700
[ok   ] master_key  /tmp/lane-colab-verify2/master.key 权限 0o600
[ok   ] vault       /tmp/lane-colab-verify2/vault.json 权限 0o600
[info ] kdf         {"algo": "keyfile", "key_id": "595ab10a3b1ecc2f"}
DOCTOR_TMP_RC=0
```

## PR 支撑清单

- [x] Gate0：`/work` 落点、broker `insteadOf`、可用磁盘 `107G >= 20G`。
- [x] 头复核：main `3330570`，beta `674f91b`（fetch 为准）。
- [x] 双向祖先：互不为祖先；merge-base `70ff3e6`。
- [x] 计数：beta 领先 19、落后 2（`2  19`）。
- [x] 族分类：beta-only 9 merge + 10 docs；main-only 1 merge + 1 docs；路径仅 `reports/`。
- [x] 冲突预判：`merge-tree` rc=0，0 冲突。
- [x] 冒烟：beta 头 `pytest tests/test_cred.py -q` 15 passed（rc=0）+ CLI doctor rc=0。
- [x] 建议：整提（merge，非 ff）；不 cherry-pick、不作废。
- [ ] 未执行：合并/部署（本 lane 纯核验，不做）。

## 新问题

1. **beta 头漂移**：任务提示约 `8d4a631`，实际 fetch 为 `674f91b`（多 2 个 AC 相关提交）。后续按 `ls-remote`/fetch 复核，勿用旧提示值。
2. 默认路径 `cred doctor` 报 vault 不存在（`/tmp/.config/colab-lab/vault.json`），非 strict 下 rc=0；属环境未初始化，不是仓内回归。隔离临时 vault 的 doctor 全 ok。
3. beta-only 无任何代码变更；若本轮期望的是代码提升，beta 相对 main 并没有新代码，只有报告文档。

## 结论

- 可整提：0 冲突、docs-only、冒烟通过。
- 本次未合入、未部署；仅推送本报告分支。
