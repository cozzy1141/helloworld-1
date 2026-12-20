# MERGE-COLAB-BL-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bl-20261220`
- Marker：`MERGE-COLAB-BL-DONE`
- 性质：merge 批 BL（kaggle-push 冒烟支 + BK 报告支合入 beta）
- 仓库：`stickland1101/colab-lab`
- 控制面主机：`hcss-ecs-47d5`（workspace_info 正面确认；12 位 hex 主机名不单独作证据）
- 隔离 worktree：`/work/colab-lab-mbl-202612200156-21835`（唯一后缀）
- 会话临时目录：`/tmp/mbl-202612200156-21835`
- 磁盘：`df -h /work` → 106G 可用（≥20G）

## 1. 合前核验

| 支 | ls-remote 头 | 与 beta 关系 | 独有提交 |
|---|---|---|---|
| `fix/kaggle-push-smoke-20261220` | `54315c69dedba3dce354ac5ef7a6da1fa993e711` | 非祖先；merge-base = main `2f16d16` | `ed4611f`（6893 代码）+ `54315c6`（冒烟报告） |
| `fix/merge-colab-batch-bk-20261220` | `d37f80e10e5beeb1f390977947e12dd06f5b2f94` | beta 是祖先；merge-base = `a8628aa` | `d37f80e`（仅报告） |
| `beta` | `a8628aa406dec2d0d9597be4e5ef099d77c77d17` | - | - |

- 冒烟节：kaggle-push 支报告含真冒烟（控制器一轮 + `kaggle kernels push` 子进程链，桩 CLI 离线、不联网）`SMOKE_RC=0`，pytest `124 passed`；BK 为纯报告支，报告注明无运行时冒烟（仅 CLI 校验）。
- 6893 源支此前因缺冒烟被 HOLD；本批 kaggle-push 冒烟支已在其头 `ed4611f` 上补齐真冒烟证据，故可合。
- 冲突预判：`git merge-tree --write-tree origin/beta <支>` 两支均 `rc=0`、0 冲突；第一次合入后对第二支复预判仍 `rc=0`、0 冲突。

## 2. 合入

- `git merge --no-ff origin/fix/kaggle-push-smoke-20261220` → `3d23654`，rc=0（10 文件 +637/-28）
- `git merge --no-ff origin/fix/merge-colab-batch-bk-20261220` → `9c3d5e9`，rc=0（1 文件 +158）
- 目标 beta 头：`a8628aa` → `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b`

## 3. 合后验证（目标头 `9c3d5e9`）

| 项 | 确切命令 | 结果 |
|---|---|---|
| 关键测试（合入支三文件） | `python3 -m pytest -q tests/test_kaggle_lease.py tests/test_kaggle_push_filenotfound_20261220.py tests/test_kaggle_autostart.py` | `124 passed in 16.96s`，rc=0 |
| 受影响区（50 文件） | `python3 -m pytest -q --tb=short $(ls tests/*.py \| rg -i 'kaggle\|lease\|cred\|rotation\|bridge')` | `1402 passed, 2 warnings, 39 subtests passed in 388.01s`，rc=0 |
| 冒烟（受影响模块：kaggle push 控制器/Builder/CLI 链） | `TMPDIR=/tmp/mbl-202612200156-21835 python3 reports/kaggle-push-smoke-20261220.py` | `CONTROLLER_ROUND_OK ... status=starting`；`PUSH_RECORD {"argv":["kernels","push"],"files":["kernel-metadata.json","script.py"],"kernel_id":"smoke-user/bridge-kaggle-balsercamps-1-20270115T080000"}`；`SMOKE_RC=0` |
| 真构建（Docker） | `docker build ...` | N/A：本机无 docker，未构建（不伪称 PASS） |
| 打包元数据 | `python3 -m pip wheel . --no-deps --no-build-isolation` | 失败：flat-layout 多顶层包，setuptools 拒绝自动发现；在 beta 基线 `a8628aa` 上复现同样错误 → 既有问题，非本批回归 |

- 全量 `pytest`（2463 项）单轮 >15 分钟未完成，超时终止；不作为本批验收门，见第 6 节。

## 4. 推送

- 首次 `git push origin HEAD:refs/heads/beta` → HTTP 502（broker 网关瞬时错误），beta 未变。
- 退避重试第 2 次 → `a8628aa..9c3d5e9  HEAD -> beta`，rc=0。
- `git ls-remote` 确认 `refs/heads/beta = 9c3d5e9`；未推 main。

## 5. 源支删除尝试

| 支 | 结果 |
|---|---|
| `fix/kaggle-push-smoke-20261220` | 已删除（`- [deleted]`，rc=0） |
| `fix/merge-colab-batch-bk-20261220` | 已删除（`- [deleted]`，rc=0） |

- 未触碰保护支（main/beta/备份等）。
- 观察：`fix/kaggle-push-filenotfound-20261220`（6893）仍在远端；它不是本批源支，其代码已随冒烟支进 beta，本批未删，留待其 lane 处理。

## 6. 新问题

- 全量测试套件 2463 项运行超过 15 分钟（两次均超时），未拿到最终摘要；受影响区已全绿。建议后续单独跑全量并归因非本区失败。
- 打包元数据在 beta 基线即失败（flat-layout 多顶层包），非本批引入；建议补 `[tool.setuptools] packages` 或 `packages.find`。
- broker push 偶发 502，重试即恢复；无残留问题。

## 7. 三态与最终头

| 项 | 值 |
|---|---|
| beta 合前 | `a8628aa406dec2d0d9597be4e5ef099d77c77d17` |
| beta 合后 | `9c3d5e9b3eab3bac3ec907a99ded19f63e9d526b` |
| 合后构建 | N/A（无 docker；打包问题既有） |
| 合后冒烟 | PASS（受影响区 1402 tests rc=0 + kaggle push `SMOKE_RC=0`） |
| 总判定 | **DONE（已合入 beta）** |

- 仅推送 beta 与本 lane 报告支；marker `MERGE-COLAB-BL-DONE` 已写入本报告。
