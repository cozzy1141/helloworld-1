# MERGE-COLAB-BM-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bm-20261220`
- Marker：`MERGE-COLAB-BM-DONE`
- 性质：merge 批 BM。任务指定合 `fix/merge-colab-batch-bl-20261220` 与 6923 `fix/kaggle-push-smoke-20261220` 入 `beta`。
- 目标：`beta`。本 lane **未推送 beta**，头保持 `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`。
- 隔离目录：`/tmp/bridge-3b3fa0ee-bm`（唯一后缀 `3b3fa0ee`）；工作树 `/tmp/bridge-3b3fa0ee-bm/wt`，基线 `/tmp/bridge-3b3fa0ee-bm/beta-baseline`，会话 `TMPDIR=/tmp/bridge-3b3fa0ee-bm/tmp`。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `test -d /work` → `/work EXISTS`；当前 `cwd=/work/colab-lab` | PASS |
| 主机/租约 | 主机名为 12 位 hex `fd934cdd00af`，不能单独证明沙箱；`workspace_info` 正面给出 `control_host=hcss-ecs-47d5`、`local_root=/home/collin/colab-lab`、`remote_root=/work/colab-lab`；`BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_CRED_LANE=3b3fa0ee` | PASS |
| 磁盘 | `df -h /work /tmp` → overlay 108G，可用 107G（≥ 20G） | PASS |
| remote 走 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；未匿名直连 github | PASS |
| 隔离方式 | 从已配置 broker 的仓库建独立 worktree + 独立基线 worktree，未在共享 checkout 合入 | PASS |

## 1. 头核验与合入判定

| 源支 | 远端头 | 冒烟节 | 与 beta 关系 | 判定 |
|---|---|---|---|---|
| `fix/merge-colab-batch-bl-20261220` | **不存在**（`ls-remote` 空） | N/A | 规范名无 ref；beta 内也无同名报告 | 跳过；BL 的实际工作已由 `merge-colab-bl-202612200156-21835` 合入 beta（见 1.1） |
| `fix/kaggle-push-smoke-20261220`（任务提示号 6923） | `54315c69dedba3dce354ac5ef7a6da1fa993e711`（核验时） | **有**（报告 §3，树内 marker `KAGGLE-PUSH-SMOKE-DONE`） | `git merge-base --is-ancestor 54315c6 9c3d5e9` → `rc=0` | **已是 beta 祖先**；由 BL lane 合入，本 lane 不重复合 |

### 1.1 BL 规范支缺失，但 BL 工作已在 beta

```text
$ git ls-remote origin refs/heads/fix/merge-colab-batch-bl-20261220
（空）; rc=0
$ git rev-list --objects --all | grep merge-colab-batch-bl
（空）
```

beta `9c3d5e9` 的两个新提交来自 `merge-colab-bl-202612200156-21835`：

```text
9c3d5e9 Merge remote-tracking branch 'origin/fix/merge-colab-batch-bk-20261220' into merge-colab-bl-202612200156-21835
3d23654 Merge remote-tracking branch 'origin/fix/kaggle-push-smoke-20261220' into merge-colab-bl-202612200156-21835
```

即：规范报告支 `fix/merge-colab-batch-bl-20261220` 没有可合 ref；BL 的内容（`fix/merge-colab-batch-bk-20261220` `d37f80e` 与 `fix/kaggle-push-smoke-20261220` `54315c6`）已经在 beta 中。`--is-ancestor d37f80e 9c3d5e9` → `rc=0`。

### 1.2 6923 kaggle-push-smoke 核验

```text
$ git ls-remote origin refs/heads/fix/kaggle-push-smoke-20261220
54315c69dedba3dce354ac5ef7a6da1fa993e711	refs/heads/fix/kaggle-push-smoke-20261220
$ git ls-tree -r --name-only 54315c6 reports/ | grep kaggle-push
reports/kaggle-push-smoke-20261220.md
reports/kaggle-push-smoke-20261220.py
$ git grep -l -I 'KAGGLE-PUSH-SMOKE-DONE' 54315c6 -- .
54315c6:reports/kaggle-push-smoke-20261220.md
$ git merge-tree --write-tree origin/beta 54315c6    # 当时 beta=a8628aa
3689f1c9665efd5e5d5dffb876387af82d16e32a
MT_RC=0
```

- 0 冲突。本地试合得到 `172554b`（`Merge made by the 'ort' strategy`）。
- 推送 beta 前重新核头，beta 已前进到 `9c3d5e9`，且已包含 `54315c6`。试合提交无新增内容，已 `git reset --hard 9c3d5e9`，未推送该试合。

## 2. 合入结果

- beta 头：`9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`（本 lane 未改变）。
- 一次 `git push origin HEAD:beta` 被拒绝：`! [rejected] HEAD -> beta (fetch first)`。随后 fetch 确认 BL lane 已把目标内容合入；不重复合。
- 本 lane 无新合入提交；不把已祖先支重复合入。

## 3. 目标头验证（9c3d5e9）

### 3.1 关键包测试

```text
$ TMPDIR=/tmp/bridge-3b3fa0ee-bm/tmp python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_autostart.py tests/test_kaggle_push_filenotfound_20261220.py tests/test_kaggle_lease.py
124 passed in 14.95s
rc=0
```

### 3.2 扩展 kaggle/lease 包

```text
$ TMPDIR=/tmp/bridge-3b3fa0ee-bm/tmp python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_*.py tests/test_*lease*.py
FAILED tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry
1 failed, 752 passed, 2 warnings, 31 subtests passed in 348.82s
rc=1
```

失败原文（脱敏）：`OSError: [Errno 39] Directory not empty: '/tmp/bridge-3b3fa0ee-bm/tmp/tmp...'`（`shutil.rmtree` 清理）。在 beta 基线 worktree（`a8628aa`）单跑同一测试同样失败（`rc=1`），属既有基线，不是本批引入。

### 3.3 构建

```text
$ python3 -m pip wheel --no-deps --no-build-isolation --wheel-dir /tmp/bridge-3b3fa0ee-bm/dist .
error: Multiple top-level packages discovered in a flat-layout: ['kaggle', 'docker', 'harness', ...]
metadata-generation-failed
rc=1
```

beta 基线 `a8628aa` 同一命令同样 `rc=1`，属既有打包配置问题。`docker --version` → `command not found`（`rc=127`），无法做镜像构建。

### 3.4 受影响模块冒烟

模块：`harness.kaggle_lease` + `harness.kaggle_autostart`（kaggle push 控制器路径）。

```text
$ TMPDIR=/tmp/bridge-3b3fa0ee-bm/tmp python3 reports/kaggle-push-smoke-20261220.py
[kaggle-lease 02:28:24] started account=balsercamps backend=kaggle name_mode=shared slot=0 ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000
CONTROLLER_ROUND_OK ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000 status=starting
PUSH_RECORD {"argv": ["kernels", "push"], "files": ["kernel-metadata.json", "script.py"], "kernel_id": "smoke-user/bridge-kaggle-balsercamps-1-20270115T080000", "workdir": "/tmp/bridge-3b3fa0ee-bm/tmp/kaggle-push-smoke-v8s00de7/kernels/bridge-kaggle-balsercamps-1-20270115T080000"}
LAST_ERROR ''
rc=0
```

冒烟判定：**PASS**（控制器一轮成功，桩 CLI 收到 `kernels push -p <workdir>`，目录内为 `kernel-metadata.json` + `script.py`）。

## 4. 源支删除尝试

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bl-20261220` | 未尝试（远端 ref 不存在） | 无可删 |
| `fix/kaggle-push-smoke-20261220` | `git push origin --delete fix/kaggle-push-smoke-20261220` | `error: unable to delete ...: remote ref does not exist`（尝试时已被删除；非 403；未重试） |

- 403 清单：无。
- 保护名单未动：main / beta / 备份 / live / 在飞 / 供 PR 支均未删除。

## 5. beta 头与判定

| 项 | 值 |
|---|---|
| beta 本 lane 开始 | `a8628aa406dec2d0d9597be4e5ef099d77c77d17` |
| beta 推送冲突时 | `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b` |
| beta 最终 | `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`（本 lane 未改） |
| 三态 | **PASS（已合内容复核）**：关键包 pytest `rc=0`；受影响模块冒烟 `rc=0`；扩展包 1 个既有失败、构建既有失败，均已如实记录 |
| 总判定 | **DONE / no-op**：BL 规范支不存在且其内容已由 `merge-colab-bl-...` 合入；6923 冒烟支已是 beta 祖先 |

## 6. 新问题

- `fix/merge-colab-batch-bl-20261220` 规范报告支不存在；实际工作分支为 `merge-colab-bl-202612200156-21835`，且已合入 beta。后续任务应使用实际支名，或由 BL lane 补推规范报告支。
- 既有打包配置问题：`pip wheel` 因 flat-layout 多顶层包失败（beta 基线同样失败）。
- 既有测试失败：`tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry`（临时目录清理 `OSError`，beta 基线同样失败）。
- 其他：无。

## 7. 结算

- 本 lane 仅推送报告支 `fix/merge-colab-batch-bm-20261220`（含本报告）；未推送 main/beta，未改代码。
- marker `MERGE-COLAB-BM-DONE` 已写入本报告；推送后 `lane_notify` 发 `done`。
- 本报告是**已结算待合**：报告支合入后整个合并批才算完成；本报告不自称已合入。
