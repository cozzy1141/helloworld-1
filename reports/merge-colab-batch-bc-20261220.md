# MERGE-COLAB-BC-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bc-20261220`
- Marker：`MERGE-COLAB-BC-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `ff8f8681b0c3`；合入并推送后 `1b8195d0bcf2`）
- 源支：
  - `fix/merge-colab-batch-bb-20261220`（`1b8195d0bcf2`，`MERGE-COLAB-BB-DONE`；任务提示号 6812）→ **合入**
  - `fix/cleanup-colab19-20261220`（`5a6421f24fae`；任务提示号 6813）→ **缺冒烟节，跳过**
- 隔离目录：`/work/colab-bc-20261219T200957Z-6407`（唯一后缀；未复用共享 checkout）
- 会话临时目录：`/tmp/colab-bc.bNvaSS/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID`/`BRIDGE_CRED_LANE` = `89c8d007` 已注入；`hostname` = `f9085bea0f33`（12 位 hex，**不单独作为沙箱证明**） | PASS |
| `/work` | 存在；`/work/colab-lab` 为 git 仓（`git status` 正常） | PASS |
| remote 经 insteadOf 指向 broker | `origin` 指向 `code.stickland.top` broker；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；未匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker-url> /work/colab-bc-20261219T200957Z-6407`；`git rev-parse --is-shallow-repository` → `false`；未使用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据。
- 会话迁移后旧隔离目录只剩 `.bridge-preserve`，本 lane 以新唯一后缀重新 clone；共享 `/work/colab-lab` 未用于本 lane 操作。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/cleanup-colab19-20261220 refs/heads/fix/merge-colab-batch-bb-20261220
ff8f8681b0c31f6ced6df27a5261278ffe1b9d65  refs/heads/beta
5a6421f24faef6283d2a9c9d280959fa6a7e4cd2  refs/heads/fix/cleanup-colab19-20261220
1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca  refs/heads/fix/merge-colab-batch-bb-20261220
```

| 源支 | 结算头 | 冒烟节 | beta 祖先 | 净改动 | 判定 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-bb-20261220` | `# MERGE-COLAB-BB-DONE（colab-lab）`，Marker 一致；报告记 beta 合入前 `ea9e209`、推送后 `ff8f868`，与实测 remote beta 一致 | §3 存在，`冒烟判定：PASS`（pytest + CLI env-report/cred 真跑） | 非祖先；`git rev-list --count origin/beta..origin/fix/merge-colab-batch-bb-20261220` = 1 | `reports/merge-colab-batch-bb-20261220.md`（+119）仅报告 | **合入** |
| `fix/cleanup-colab19-20261220` | `# Cleanup Report - COLAB19 (2026-12-20)`，无 marker | **无冒烟节**（仅 `Verification` 的 ls-remote 概述，无模块/确切命令/结果 rc） | 非祖先（基于 main；main 为 beta 祖先） | `CLEANUP-COLAB19-20261220.md`（+24）仅报告 | **不合（缺冒烟，跳过）** |

- `git merge-base --is-ancestor origin/main origin/beta` → `rc=0`。
- 两支均非 beta 祖先，未触发“已合跳过”。
- 处置：只合入 BB；cleanup19 按“缺冒烟不合”保留在远端，不删。

## 2. 合入结果

```text
$ git checkout -B beta origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-bb-20261220
Updating ff8f868..1b8195d
Fast-forward
 reports/merge-colab-batch-bb-20261220.md | 119 ++++++++++++++++++++++++++++++++
 1 file changed, 119 insertions(+)
FF_RC=0
```

- 合后 HEAD：`1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca`。
- 冲突跳过清单：**无**（0 冲突）。
- beta 推送（仅一次，首次即成功）：

```text
$ git push origin HEAD:beta
   ff8f868..1b8195d  HEAD -> beta
PUSH_BETA_RC=0
```

- 推送后 `git ls-remote origin refs/heads/beta` → `1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca`，与本地 HEAD 一致。
- 本次未遇 broker 522/5xx。

## 3. 冒烟（合后）

模块：harness 主入口 / env 采集 / cred（本批仅报告文件，无代码改动；无前端改动）。

pytest：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 32.71s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `ff8f868`，同一隔离仓独立 worktree）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 24.06s
BASE_PYTEST_RC=1
```

- 两处失败均为 `tests/test_env_report.py::CollectHostTest`（`test_keys_present`、`test_runtime_quirks_keys`）的既有宿主假设（测试期望无 `/content`；本机存在 `/content`），合前/合后完全一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env.json"
ENV_CLI_RC=3
schema=colab-lab/env_report/1
（rc=3 为代码文档化的“非 GPU runtime”退出码；CLI 真实启动、完成采集并写出 env.json）

$ python3 -m harness cred --vault "$V" --key-file "$K" init     → CRED_INIT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → CRED_PUT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → CRED_GET_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list     → CRED_LIST_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor   → CRED_DOCTOR_RC=0
```

冒烟判定：**PASS**（CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径；pytest 无新增失败，2 个失败与既有基线一致；前端冒烟 N/A）。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bb-20261220` | `git push origin --delete fix/merge-colab-batch-bb-20261220` | `rc=0`，`- [deleted]`（已合入 beta，安全） |
| `fix/cleanup-colab19-20261220` | 未删 | 保留（未合入：缺冒烟节跳过） |

## 5. 新问题/观察

- 新问题：无（本节照实保留）。
- 观察：`fix/cleanup-colab19-20261220` 的结算报告无冒烟节（无模块/确切命令/结果 rc），按规则不合入；建议补冒烟节后再入批。
- 观察：`tests/test_env_report.py::CollectHostTest` 两个失败依赖宿主是否存在 `/content`，合前/合后一致，建议后续把断言改为按实际目录自适应。
- 环境：本会话发生一次迁移（旧租约传输中断，控制面快照恢复），旧隔离 clone 只剩 `.bridge-preserve`，已用新唯一后缀重建；不影响本 lane 结论。

## 6. 结算

- `fix/merge-colab-batch-bc-20261220` 已推（marker 提交）；`git ls-remote` 自核头与本地一致。
- beta 已推一次至 `1b8195d0bcf2`；本报告所在 fix 分支为**已结算待合**。
