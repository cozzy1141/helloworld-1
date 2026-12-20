# MERGE-COLAB-AY-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ay-20261220`
- Marker：`MERGE-COLAB-AY-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `c984c8e4cd90`；合入后 `ba5f5a958945`）
- 源支：`fix/merge-colab-batch-ax-20261220`（`ba5f5a958945`，`MERGE-COLAB-AX-DONE`，lane 任务号 6778）
- 隔离目录：`/work/colab-ay-20261219T174546Z-12796`（唯一后缀 `20261219T174546Z-12796`，未在共享 checkout 内作业）
- 会话临时目录：`/tmp/colab-ay-20261219T174546Z-12796/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `60dcc9055a6f`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID=a668f883` 已注入、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在；`/work/colab-lab` 为 git 仓（`git status` 正常） | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；全局 `git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 105G（≥ 20G） | PASS |
| 隔离 clone | 由本地已有对象 clone 后 `remote set-url` 至 broker 路径；`git fetch` beta/AX/cleanup17 成功；未复用共享 checkout | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据；未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本 lane 于约 `17:44Z` 开始，`17:49Z` 内完成，未触发 30 分钟 checkpoint。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-ax-20261220 refs/heads/fix/cleanup-colab17-20261220
c984c8e4cd90897de5f6dc82572b0f792c20de92  refs/heads/beta
ba5f5a9589450651a8bd86350dc1d05819c5a7bc  refs/heads/fix/merge-colab-batch-ax-20261220
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/fix/cleanup-colab17-20261220
```

| 源支 | 任务号 | head(12) | marker | 冒烟节 | beta 祖先（合前） | 净改动 | 处置 |
|---|---|---|---|---|---|---|---|
| `fix/merge-colab-batch-ax-20261220` | 6778 | `ba5f5a958945` | `MERGE-COLAB-AX-DONE` | **有**（报告 §3，`冒烟判定：PASS`） | yes（`c984c8e` 为父） | `reports/merge-colab-batch-ax-20261220.md`（+114） | **合入**（fast-forward） |

- 任务编号 `6778`/`6780` 无可解析 git 对象（`git rev-parse --verify '6778^{commit}'`、`'6780^{commit}'` 均 `rc=128`），按对应结算支头核对。
- `git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-ax-20261220` → `rc=0`（beta 为 AX 祖先，可 FF）。
- `fix/cleanup-colab17-20261220` head = `2f16d16` = `main`，已在 beta 历史内、无独有提交：处于在飞状态，**未合入、未删除、未重复其工作**。
- AX 分支冒烟节存在，故未触发“缺冒烟不合”规则。

## 2. 合入结果

```text
$ git checkout -B fix/merge-colab-batch-ay-20261220 origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-ax-20261220
 reports/merge-colab-batch-ax-20261220.md | 114 ++++++++++++++++++++++++++++++
 1 file changed, 114 insertions(+)
FF_RC=0
```

- 合后 HEAD：`ba5f5a9589450651a8bd86350dc1d05819c5a7bc`。
- `git diff --stat origin/beta..HEAD`（合前 beta）：仅 `reports/merge-colab-batch-ax-20261220.md`（+114），无代码/前端改动。
- 冲突跳过清单：**无**（0 冲突）。
- beta 推送（仅成功一次，首次即成功）：

```text
$ git push origin HEAD:beta
   c984c8e..ba5f5a9  HEAD -> beta
PUSH_BETA_RC=0
```

- 推送后 `git ls-remote origin refs/heads/beta` → `ba5f5a958945`，自核与本地 HEAD 一致。

## 3. 冒烟（合后）

模块：harness 主入口 / env 采集 / cred（本批仅报告文件，无代码改动；无前端改动）。

pytest：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 8.71s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `origin/beta` = `c984c8e`，同一隔离 clone 的独立 worktree）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 5.66s
BASE_PYTEST_RC=1
```

- 两处失败均为 `tests/test_env_report.py::CollectHostTest`（`test_keys_present`、`test_runtime_quirks_keys`）的既有宿主假设（测试期望无 `/content`；本机存在 `/content`），合前/合后完全一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/smoke/env.json"
ENV_CLI_RC=3
schema= colab-lab/env_report/1 gpu_name= None usable= None
（rc=3 为代码文档化的“无 GPU”退出码；CLI 真实启动并完成采集/写报告）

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
| `fix/merge-colab-batch-ax-20261220` | `git push origin --delete fix/merge-colab-batch-ax-20261220` | `rc=0`，`- [deleted]`（已合入 beta，安全） |
| `fix/cleanup-colab17-20261220` | 未尝试（在飞，非本 lane 源支；删除会干扰 6780） | 仍存在 `2f16d16` |

## 5. 新问题/观察

- 新问题：无（本节照实保留）。观察：`tests/test_env_report.py::CollectHostTest` 的两个失败依赖宿主是否存在 `/content`，合前/合后一致，建议后续把断言改为按实际目录自适应。
- `fix/cleanup-colab17-20261220` 仍在飞（head = main `2f16d16`，无独有提交），本 lane 未触碰。
- broker 本次 beta 推送首次成功，无 5xx 重试。
