# MERGE-COLAB-BO-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bo-20261220`
- Marker：`MERGE-COLAB-BO-DONE`
- 性质：merge 批 BO（6939 BN spawn cancelled 后的换形重派）。任务指定把 `fix/merge-colab-batch-bm-20261220`（6930 报告）与 `fix/kaggle-push-smoke-20261220`（6923 报告）干净合入 `beta`，beta 只 push 一次；已祖先的源支按 no-op 跳过。
- 目标：`beta`。本 lane 已推送 beta 一次：`9c3d5e9..1375b09`。
- 隔离目录：`/work/colab-merge-bo1133`（唯一后缀 `bo1133`）；会话专属临时目录 `TMPDIR=/tmp/colab-merge-bo1133`。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `test -d /work` → 存在；`cwd=/work/colab-lab` | PASS |
| 主机/租约 | 主机名 12 位 hex `de3778cb8c04`，**不能单独证明沙箱**；`workspace_info` 正面给出 `control_host=hcss-ecs-47d5`、`local_root=/home/collin/colab-lab`、`remote_root=/work/colab-lab`；`BRIDGE_CRED_LEASE`/`BRIDGE_CRED_LANE` 已设置（值不落日志） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| remote 走 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；未匿名直连 github | PASS |
| 隔离方式 | 从 broker URL 独立 clone 到 `/work/colab-merge-bo1133`，未在共享 checkout 合入或改动 | PASS |

## 1. 头核验与合入判定

`ls-remote` 核验时 beta 现头：`9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`。

| 源支 | 远端头 | 与 beta 关系 | 判定 |
|---|---|---|---|
| `fix/merge-colab-batch-bm-20261220` | `5eea50bb03e11598d95fcc2de9f073f0ec35a948` | `git merge-base --is-ancestor 5eea50b 9c3d5e9` → `rc=1`（非祖先）；其唯一提交是在 beta 头之上的报告提交 | **合入** |
| `fix/kaggle-push-smoke-20261220` | **不存在**（`ls-remote` 空）；该工作已由 `54315c6` 合入 beta | `git merge-base --is-ancestor 54315c6 9c3d5e9` → `rc=0` | **已祖先 no-op，跳过** |

bm 分支内容：仅新增 `reports/merge-colab-batch-bm-20261220.md`（148 行），无代码改动。

## 2. 合入与推送

```text
$ git merge --no-ff -m "Merge remote-tracking branch 'origin/fix/merge-colab-batch-bm-20261220' into beta" 5eea50b
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-bm-20261220.md | 148 ++++++++++++++++++++++++++++++++
 1 file changed, 148 insertions(+)
rc=0
# 新头 1375b09df915b0b8c1d394d998af790f3f9c6273

$ git push origin HEAD:beta
   9c3d5e9..1375b09  HEAD -> beta
rc=0

$ git ls-remote origin refs/heads/beta
1375b09df915b0b8c1d394d998af790f3f9c6273	refs/heads/beta
```

- 无冲突；kaggle-smoke 已祖先，未重复合。
- beta 仅 push 一次（`rc=0`），未强推，未合 main。

## 3. 合后验证

### 3.1 pytest 子集

```text
$ TMPDIR=/tmp/colab-merge-bo1133 python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_autostart.py tests/test_kaggle_push_filenotfound_20261220.py tests/test_kaggle_lease.py
124 passed in 36.06s
rc=0
```

### 3.2 CLI 真跑冒烟

模块/路径：`harness.kaggle_lease` 控制器一轮 + 真实子进程 `kaggle kernels push -p <dir>` 调用链（仅最外层 `kaggle` 可执行文件为桩；不联网、不读真实 token）。

```text
$ TMPDIR=/tmp/colab-merge-bo1133 python3 reports/kaggle-push-smoke-20261220.py
[kaggle-lease 03:44:13] started account=balsercamps backend=kaggle name_mode=shared slot=0 ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000
CONTROLLER_ROUND_OK ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000 status=starting
PUSH_RECORD {"argv": ["kernels", "push"], "files": ["kernel-metadata.json", "script.py"], "kernel_id": "smoke-user/bridge-kaggle-balsercamps-1-20270115T080000", "workdir": "/tmp/colab-merge-bo1133/kaggle-push-smoke-aod56k26/kernels/bridge-kaggle-balsercamps-1-20270115T080000"}
LAST_ERROR ''
rc=0
```

冒烟判定：**PASS**。另跑统一 CLI 入口：

```text
$ TMPDIR=/tmp/colab-merge-bo1133 python3 -m harness kaggle-lease --help
usage: python3 harness/kaggle_lease.py [-h] ... {status,tick,run,smoke-list,stop} ...
rc=0
```

## 4. 源支删除尝试

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bm-20261220` | `git push origin --delete fix/merge-colab-batch-bm-20261220` | `- [deleted]`，`rc=0` |
| `fix/kaggle-push-smoke-20261220` | `git push origin --delete fix/kaggle-push-smoke-20261220` | `error: unable to delete ...: remote ref does not exist`，`rc=1`（非 403；已在更早 lane 删除） |

- 403 清单：无。
- 未动保护分支：main / beta / 备份 / live / 在飞 / 供 PR 支。

## 5. 头与判定

| 项 | 值 |
|---|---|
| beta 本 lane 开始 | `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b` |
| beta 本 lane 最终 | `1375b09df915b0b8c1d394d998af790f3f9c6273`（已 `ls-remote` 自核） |
| 三态 | **PASS**：pytest 子集 `rc=0`；CLI 真跑冒烟 `rc=0`；源支删除已记录 |
| 总判定 | **DONE**：bm 已合入 beta，kaggle-smoke 已祖先 no-op，beta 推送一次成功 |

## 6. 新问题

无。

## 7. 结算

- 本 lane 推送 beta 一次（`9c3d5e9..1375b09`，`rc=0`），并推送报告支 `fix/merge-colab-batch-bo-20261220`。
- marker `MERGE-COLAB-BO-DONE` 已写入本报告；报告支推送后 `lane_notify` 发 `done`。
- 本报告是**已结算待合**：报告支尚未合入 beta，后续 merge lane 可 fast-forward 合入。
