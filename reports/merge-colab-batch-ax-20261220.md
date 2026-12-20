# MERGE-COLAB-AX-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ax-20261220`
- Marker：`MERGE-COLAB-AX-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `909ddfc145fa`；合入后 `c984c8e4cd90`）
- 源支：`fix/cleanup-colab16-20261220`（`4738c1f2c007`，任务 6765）、`fix/merge-colab-batch-aw2-20261220`（`c984c8e4cd90` / `MERGE-COLAB-AW2-DONE`，任务 6767）
- 隔离目录：`/work/colab-ax-40038c8d`（唯一后缀 `40038c8d`，未在共享 checkout 内作业）
- 会话临时目录：`/tmp/colab-ax-40038c8d/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `ade2293a8574`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID=40038c8d` 已注入、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在；`/work/colab-lab` 为 git 仓（`git rev-parse --is-inside-work-tree` → `true`） | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 97G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker 路径> /work/colab-ax-40038c8d` 完成，`git remote -v` 指向 broker；未复用共享 checkout | PASS |

- 凭据走 capability broker：全局 `http.https://code.stickland.top.extraheader` 的令牌请求返回 403；本次用 `git -c http.https://code.stickland.top.extraheader= ...` 空值覆盖，由已配置的 `!cred-git-helper` 提供凭据后 `ls-remote`/clone/push 正常。未回显、未落盘任何真实凭据。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`；clone 未加 filter 参数。
- 30 分钟 checkpoint：`fix/merge-colab-batch-ax-20261220` 于 `17:32Z` 前推送到远端（本 lane 开始约 `17:24Z`）。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/cleanup-colab16-20261220 refs/heads/fix/merge-colab-batch-aw2-20261220
909ddfc145fa6f347f17a79f7c3b6fb55b21949f  refs/heads/beta
4738c1f2c00757b744132b44ab809717b0c94ea0  refs/heads/fix/cleanup-colab16-20261220
c984c8e4cd90897de5f6dc82572b0f792c20de92  refs/heads/fix/merge-colab-batch-aw2-20261220
```

| 源支 | 任务号 | head(12) | marker | 冒烟节 | beta 祖先（合前） | 净改动 | 处置 |
|---|---|---|---|---|---|---|---|
| `fix/cleanup-colab16-20261220` | 6765 | `4738c1f2c007` | 无（仅 `CLEANUP_REPORT.md` 一行） | **无** | no（基于 `main 2f16d16`；`main` 是 beta 祖先） | `CLEANUP_REPORT.md`（+1） | **不合**（缺冒烟节；保留） |
| `fix/merge-colab-batch-aw2-20261220` | 6767 | `c984c8e4cd90` | `MERGE-COLAB-AW2-DONE` | 有（§3，`冒烟判定：PASS`） | no，但 merge-base = `beta 909ddfc`（beta 为其父） | `reports/merge-colab-batch-aw2-20261220.md`（+159） | **合入**（fast-forward） |

- 任务编号 `6765`/`6767` 无可解析 git 对象（`git rev-parse --verify '6765^{commit}'`、`'6767^{commit}'` 均 `rc=1`），按对应结算支头核对。
- `git rev-list --left-right --count origin/beta...origin/fix/cleanup-colab16-20261220` → `46	1`；merge-base = `2f16d16`。
- `git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-aw2-20261220` → `rc=0`（beta 为 AW2 祖先）。

## 2. 合入结果

```text
$ git checkout -B fix/merge-colab-batch-ax-20261220 origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-aw2-20261220
 reports/merge-colab-batch-aw2-20261220.md | 159 ++++++++++++++++++++++++++++++
 1 file changed, 159 insertions(+)
FF_RC=0
```

- 合后 HEAD：`c984c8e4cd90897de5f6dc82572b0f792c20de92`。
- `git diff --stat origin/beta..HEAD`（合前 beta）：仅 `reports/merge-colab-batch-aw2-20261220.md`（+159），无代码/前端改动。
- 冲突跳过清单：**无**（0 冲突）；`fix/cleanup-colab16-20261220` 因缺冒烟节未合，非冲突。
- beta 推送（仅成功一次）：首次与重试 1 均 broker `HTTP 502`；重试 2 成功：

```text
$ git push origin HEAD:beta
   909ddfc..c984c8e  HEAD -> beta
PUSH_BETA_RC=0
```

- 推送后 `git ls-remote origin refs/heads/beta` → `c984c8e4cd90`，自核与本地 HEAD 一致。

## 3. 冒烟（合后）

pytest（相关测试：harness 主入口、env 采集、cred）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 60.51s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `origin/beta` = `909ddfc`，同一隔离 clone）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 12.96s
BASE_PYTEST_RC=1
```

- 两处失败均为 `tests/test_env_report.py::CollectHostTest`（`test_keys_present`、`test_runtime_quirks_keys`）的既有宿主假设（测试期望无 `/content`；本机存在 `/content`），合前/合后一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env-postmerge.json"
ENV_CLI_RC=3
schema= colab-lab/env_report/1 gpu_name= None usable= None
（rc=3 为代码文档化的“无 GPU”退出码；CLI 真实启动并完成采集/写报告）

$ python3 -m harness cred --vault "$V" --key-file "$K" init     → CRED_INIT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → CRED_PUT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → CRED_GET_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list     → CRED_LIST_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor   → CRED_DOCTOR_RC=0
```

冒烟判定：**PASS**（CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径；pytest 无非回归失败，2 个失败与既有基线一致）。本批仅报告文件，无修改模块；前端冒烟 N/A。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-aw2-20261220` | `git push origin --delete fix/merge-colab-batch-aw2-20261220` | `rc=0`，`- [deleted]` |
| `fix/cleanup-colab16-20261220` | 未尝试（未合入，删除会丢唯一提交） | 仍存在 `4738c1f2c007` |

## 5. 新问题/观察

- `fix/cleanup-colab16-20261220` 仅一行 `CLEANUP_REPORT.md`，无结算/冒烟节 → 按“缺冒烟不合”跳过并保留；建议产出 lane 补冒烟节后再入批。
- broker 在 beta 推送时出现瞬时 `HTTP 502`，按退避重试后成功，仅一次成功推送。
- 全局 `http.https://code.stickland.top.extraheader` 的令牌请求返回 403；空值覆盖后由 `!cred-git-helper` 取凭据正常。未回显任何凭据。
