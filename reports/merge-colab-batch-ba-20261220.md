# MERGE-COLAB-BA-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ba-20261220`
- Marker：`MERGE-COLAB-BA-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `0f9e8cecdb84`；合入并推送后 `ea9e209549dc8`）
- 源支：
  - `fix/merge-colab-batch-az-20261220`（`ea9e209549dc8`，`MERGE-COLAB-AZ-DONE`，lane 任务号 6795）
  - `fix/cleanup-colab18-20261220`（`2f16d16886bf`，lane 任务号 6797）
  - `fix/merge-colab-batch-ay-20261220`（无 ref；结算报告在 beta `0f9e8cecdb84`，`MERGE-COLAB-AY-DONE`，lane 任务号 6788）
- 隔离目录：`/work/colab-ba-ba-20261220-183342-16617`（唯一后缀；未在共享 checkout 内作业）
- 会话临时目录：`/tmp/colab-ba-session-ba-20261220-183342-16617/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `f35b8fff820f`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID`/`BRIDGE_CRED_LANE` 已注入、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在；`/work/colab-lab` 为 git 仓（`git rev-parse --is-inside-work-tree` → `true`） | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（≥ 20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none --no-checkout --depth=1 --branch main <broker-url> /work/colab-ba-ba-20261220-183342-16617`；`git rev-parse --is-shallow-repository` → `true`（深度受限，未 `--unshallow`）；未复用共享 checkout | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据；未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本 lane 约 `18:33Z` 开始，`18:35Z` 前完成 beta 推送，未触发 30 分钟 checkpoint。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote --heads origin
0f9e8cecdb8441e6a9969c309d951f33167b27a4  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
ea9e209549dc86f27b9c5b5b671996a4ef23f6db  refs/heads/fix/merge-colab-batch-az-20261220
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/fix/cleanup-colab18-20261220
```

| 源支 | 任务号 | head(12) | marker | 冒烟节 | beta 祖先（合前） | 净改动 | 处置 |
|---|---|---|---|---|---|---|---|
| `fix/merge-colab-batch-az-20261220` | 6795 | `ea9e209549dc` | `MERGE-COLAB-AZ-DONE` | **有**（报告 §3，`冒烟判定：PASS`） | yes（`0f9e8ce` 为父） | `reports/merge-colab-batch-az-20261220.md`（+119） | **合入**（fast-forward） |
| `fix/cleanup-colab18-20261220` | 6797 | `2f16d16886bf` | 无结算报告（head = `main`） | **无** | yes（`main` 在 beta 历史内） | 0 | **跳过**（缺冒烟不合；在飞，不重复、不删除） |
| `fix/merge-colab-batch-ay-20261220` | 6788 | 无 ref（结算报告在 beta `0f9e8cecdb84`） | `MERGE-COLAB-AY-DONE` | **有**（报告 §3，`冒烟判定：PASS`） | yes（已合入 beta 历史） | 0（已合入） | **no-op**（不重复合） |

- 任务编号 `6795`/`6797`/`6788` 无可解析 git 对象（`git rev-parse --verify '6795^{commit}'` 等均 `rc=128`），按 lane 提示映射到对应支头核对（与 AY/AZ 报告同一先例）。
- `git merge-base --is-ancestor origin/beta origin/merge-az` → `rc=0`；`git rev-list --count origin/beta..origin/merge-az` = 1（仅 AZ 报告提交）。
- `git merge-base --is-ancestor origin/main origin/beta` → `rc=0`；`git merge-base --is-ancestor origin/cleanup18 origin/beta` → `rc=0`；`git rev-list --count origin/beta..origin/cleanup18` = 0。
- merge-AY 支已由 AZ lane 删除（见 AZ 报告 §4），故以 beta 头 `0f9e8ce` 上的结算报告核对 marker 与冒烟节。
- `fix/cleanup-colab18-20261220` 无独有提交且缺冒烟节，按“缺冒烟不合”规则**未合入**。

## 2. 合入结果

```text
$ git checkout -B fix/merge-colab-batch-ba-20261220 origin/beta
$ git merge --ff-only origin/merge-az
Updating 0f9e8ce..ea9e209
Fast-forward
 reports/merge-colab-batch-az-20261220.md | 119 ++++++++++++++++++++++++++++++++
 1 file changed, 119 insertions(+)
 create mode 100644 reports/merge-colab-batch-az-20261220.md
FF_RC=0
```

- 合后 HEAD：`ea9e209549dc86f27b9c5b5b671996a4ef23f6db`。
- `cleanup18` 与 `merge-AY` 均为祖先：无操作，未重复合入。
- `git diff --stat origin/beta..HEAD`（合前 beta）：仅 `reports/merge-colab-batch-az-20261220.md`（+119），无代码/前端改动。
- 冲突跳过清单：**无**（0 冲突）。
- beta 推送（仅成功一次，首次即成功）：

```text
$ git push origin HEAD:beta
   0f9e8ce..ea9e209  HEAD -> beta
PUSH_BETA_RC=0
```

- 推送被拒处理：未触发（无 fetch/rebase 重试）。
- 推送后 `git ls-remote origin refs/heads/beta` → `ea9e209549dc86f27b9c5b5b671996a4ef23f6db`，与本地 HEAD 一致（本报告提交仅在 lane 分支，不在 beta）。

## 3. 冒烟（合后）

模块：harness 主入口 / env 采集 / cred（本批仅报告文件，无代码改动；无前端改动）。

pytest：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 13.09s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `origin/beta` = `0f9e8ce`，同一隔离 clone 的独立 worktree `/work/colab-ba-ba-20261220-183342-16617-base`）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 10.20s
BASE_PYTEST_RC=1
```

- 两处失败均为 `tests/test_env_report.py::CollectHostTest`（`test_keys_present`、`test_runtime_quirks_keys`）的既有宿主假设（测试期望无 `/content`；本机存在 `/content`），合前/合后完全一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env.json"
ENV_CLI_RC=3
schema= colab-lab/env_report/1 gpu_name= None usable= None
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
| `fix/merge-colab-batch-az-20261220` | `git push origin --delete fix/merge-colab-batch-az-20261220` | `rc=0`，`- [deleted]`（已合入 beta，安全） |
| `fix/cleanup-colab18-20261220` | 未尝试（在飞、无结算/冒烟、无独有提交） | 仍存在 `2f16d16` |
| `fix/merge-colab-batch-ay-20261220` | 无需尝试（已被 AZ lane 删除） | 不存在 |

## 5. 新问题/观察

- 新问题：无（本节照实保留）。
- 观察：`tests/test_env_report.py::CollectHostTest` 的两个失败依赖宿主是否存在 `/content`，合前/合后一致，建议后续把断言改为按实际目录自适应。
- `fix/cleanup-colab18-20261220` 仍在飞（head = main `2f16d16`，无独有提交、无结算报告/冒烟节），本 lane 未合入、未删除、未重复其工作。
- 观察（infra）：会话迁移（网关错误）导致上一隔离目录 `/work/colab-ba-ba-20261220-183101-223489` 只剩空的 `.bridge-preserve` 补丁；已在新隔离目录重建并完成，仓库内容无丢失。
- broker 本次 beta 推送首次成功，无 522/5xx 重试。
