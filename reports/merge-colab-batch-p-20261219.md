# MERGE-COLAB-BATCH-P-20261219：批 P 核头 / 祖先核（0 支实际合入）

- 分支：`fix/merge-colab-batch-p-20261219`
- Marker：`MERGE-COLAB-BATCH-P-DONE`
- 性质：merge 类（目标 `beta`）；本批实际合入 **0 支**：两项均为 `beta` 既有祖先或远端无 ref；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离目录：`/work/colab-merge-p1018`（独立 clone，未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/colab-merge-p-01a28c23/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `d487938ae0ea`（12 位 hex；未单独据此判沙箱，继续正面核验） |
| `/work/colab-lab` | 存在；`git rev-parse --is-inside-work-tree` = `true` |
| 磁盘 | `df -h /work`：overlay 108G，可用 `97G`（满足 ≥20G 门槛） |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`（`/tmp/.gitconfig`） |
| credential helper | `!cred-git-helper`（凭据走 capability，未读取/回显任何凭据值） |
| 隔离方式 | `git clone --filter=blob:none <broker-url> /work/colab-merge-p1018`；再 `git checkout -b fix/merge-colab-batch-p-20261219 beta` |

结论：Gate0 通过，未 BLOCKED。

## 合并前 ls-remote（原文）

```text
50cf0b503e6c4528408ada02043e6d122158bb1f	refs/heads/beta
05b1abaeed54b8c28d157e230e481ab8407c1b1c	refs/heads/main
```

- `beta` 头 = `50cf0b5`（与隔离 clone 一致）。
- `main` 头 = `05b1aba`，仅记录，本批未触碰/未合并 `main`。
- 按 batch-o / manifest / promote 模式扫 `git ls-remote origin`（62 个 heads）：无匹配 ref。

## 逐项核头、祖先核与处理

| 批次项 | 远端/本机实测 | 祖先核（beta） | 处理 |
|---|---|---|---|
| 6426 `merge-colab-O` 结算报告支 | `ls-remote` 无 `*batch-o*` / `*merge-colab-o*` ref；`git rev-parse --verify fix/merge-colab-batch-o-20261219` → `fatal: Needed a single revision`（rc=128） | batch O 合并提交 `50cf0b5` 即当前 `beta` 头（rc=0） | **no-op / 跳过**：无源支头可合；O 批已在 beta |
| 6414 `colab-promote-manifest@588bca0` | `588bca0` 存在于历史（`docs(reports): record concurrent PR #9 main advance ...`） | `git merge-base --is-ancestor 588bca0 beta` → rc=0；`git rev-list --count beta..588bca0` = 0 | **no-op**：已由 `50cf0b5` 合入 beta |

实际合入尝试（隔离 clone、`beta` 树，逐项一次）：

```text
$ git merge --no-ff --no-edit -m "Merge fix/colab-promote-deploy-manifest-20261219 (588bca0) into beta (batch P recheck)" 588bca0
Already up to date.
MERGE_MANIFEST_RC=0
$ git merge --no-ff --no-edit -m "Merge batch O beta head (50cf0b5) into beta (batch P recheck)" 50cf0b5
Already up to date.
MERGE_BATCHO_RC=0
```

- 冲突：0；跳过项：1（`merge-colab-O` 结算报告支远端无 ref）。
- `beta` 代码树未变（无新提交）。

## 合并后冒烟（确切命令 + 结果原文，已脱敏）

1) pytest（env_report + workspace per-repo env）：

```text
$ python -m pytest -q tests/test_env_report.py tests/test_workspace_provision_per_repo_env_20261218.py
2 failed, 13 passed in 40.92s
rc=1
# 失败均为 tests/test_env_report.py::CollectHostTest 对 /content 不存在的环境假设：
#   AssertionError: True is not false（test_keys_present / test_runtime_quirks_keys）
# 本宿主 /content 存在（Colab 镜像），与本批无代码改动无关。
```

2) pytest（可全绿相关子集）：

```text
$ python -m pytest -q tests/test_workspace_provision_per_repo_env_20261218.py tests/test_colab_provider_status_20261216.py
................                                                         [100%]
16 passed in 14.84s
rc=0
```

3) CLI 真跑（harness cred doctor）：

```text
$ python -m harness cred doctor
[warn ] config_dir  /tmp/.config/colab-lab 权限 0o755
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
CRED_DOCTOR_RC=0
```

4) CLI 真跑（env_report 采集关键路径）：

```text
$ python harness/env_report.py --out /tmp/colab-merge-p-01a28c23/env2.json --quiet
ENV_REPORT_RC=3
# rc=3 为无 GPU 宿主的预期判定；JSON 已生成且可解析：
schema: colab-lab/env_report/1
host: d487938ae0ea
verdict keys: {'is_gpu_runtime': False, 'usable': False, 'gpu_name': None}
```

- 本批为 0 支实际合入的纯核验/报告批，无被修改代码模块；以上为 beta 树相关测试与真实 CLI 调用，非 unit/build 替代。

## 源支删除尝试与结果

- **未发起删除**：本 lane 规则禁止删除分支。
- 403 清单：空（无尝试）。
- 备注：`fix/colab-promote-deploy-manifest-20261219` 在 `origin` 已无 ref；`merge-colab-O` 结算报告支同样无 ref，无头可删。

## 推送结算

- 仅推送本 lane 的 `fix/merge-colab-batch-p-20261219`（含本报告），**未推送 `beta`**（0 支实际合入，no-op），未推送/合并 `main`，未 force。
- 推后以 `ls-remote` 自核该分支头，并以 `lane_notify done` 的 `commit` 字段记录。
- 本结算为「已结算待合」：报告支待后续批次合入 `beta`。

## 新问题

- 非阻塞观察：`tests/test_env_report.py::CollectHostTest` 假设 `/content` 不存在；本宿主为 Colab 镜像、`/content` 实际存在，导致 2 项失败。证据：`ls -ld /content` 存在，断言 `self.assertFalse(out["content_dir_exists"])`（tests/test_env_report.py:135）。影响：该子集在本宿主不能全绿，与本批无代码改动无关。建议 executor：测试按 `/content` 是否存在 skip/分支，或在无 `/content` 的宿主跑该子集。
- 无阻塞性合并问题。
