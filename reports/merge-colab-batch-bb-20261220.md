# MERGE-COLAB-BB-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bb-20261220`
- Marker：`MERGE-COLAB-BB-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `ea9e209549dc8`；合入并推送后 `ff8f8681b0c3`）
- 源支：`fix/merge-colab-batch-ba-20261220`（`ff8f8681b0c3`，`MERGE-COLAB-BA-DONE`；任务提示号 6805）
- 隔离目录：`/work/colab-bb-20261220-190124-292538/repo`（唯一后缀；未复用共享 checkout）
- 会话临时目录：`/tmp/colab-bb-20261220-190124-292538-FH9xB7/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `c3186ac57fe1`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID`/`BRIDGE_CRED_LANE` 已注入、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在；`/work/colab-lab` 为 git 仓（`test -d .git` → yes；`git status` 正常） | PASS |
| remote 经 insteadOf 指向 broker | `origin` 指向 `code.stickland.top` broker；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；未匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 101G（≥ 20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none --no-checkout <broker-url> /work/colab-bb-20261220-190124-292538/repo`；`git rev-parse --is-shallow-repository` → `false`；未使用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据。
- 本 lane 约 `18:55Z` 开始，`19:05Z` 前完成 beta 推送，未触发 30 分钟 checkpoint。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote origin refs/heads/fix/merge-colab-batch-ba-20261220 refs/heads/beta
ea9e209549dc86f27b9c5b5b671996a4ef23f6db  refs/heads/beta
ff8f8681b0c31f6ced6df27a5261278ffe1b9d65  refs/heads/fix/merge-colab-batch-ba-20261220
```

| 检查 | 实测 | 判定 |
|---|---|---|
| 结算头 | 报告 `# MERGE-COLAB-BA-DONE`、Marker `MERGE-COLAB-BA-DONE`；报告记 beta 合入前 `0f9e8cecdb84`、推送后 `ea9e209549dc8`；实际远程 beta = `ea9e209549dc8`，一致 | PASS |
| 冒烟节 | 报告 §3 存在，含 `冒烟判定：PASS`（pytest + CLI env-report/cred 真跑） | **有** |
| beta 祖先 | `git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-ba-20261220` → `rc=0`；`git rev-list --count origin/beta..origin/fix/merge-colab-batch-ba-20261220` = 1 | PASS |
| main 祖先 | `git merge-base --is-ancestor origin/main origin/beta` → `rc=0` | PASS |
| 净改动 | `reports/merge-colab-batch-ba-20261220.md`（+130） | 仅报告 |

- 处置：**合入**（fast-forward；缺冒烟才不合，本例冒烟节齐全）。

## 2. 合入结果

```text
$ git checkout -B beta origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-ba-20261220
Updating ea9e209..ff8f868
Fast-forward
 reports/merge-colab-batch-ba-20261220.md | 130 ++++++++++++++++++++++++++++++++
 1 file changed, 130 insertions(+)
FF_RC=0
```

- 合后 HEAD：`ff8f8681b0c31f6ced6df27a5261278ffe1b9d65`。
- 冲突跳过清单：**无**（0 冲突）。
- beta 推送（仅一次，首次即成功）：

```text
$ git push origin HEAD:beta
   ea9e209..ff8f868  HEAD -> beta
PUSH_BETA_RC=0
```

- broker 瞬时 502：推送后首次 `ls-remote` 返回 `error: 502`（rc=128）；退避 10s 重试 1 次即成功（rc=0），未判 blocked。
- 推送后 `git ls-remote origin refs/heads/beta` → `ff8f8681b0c31f6ced6df27a5261278ffe1b9d65`，与本地 HEAD 一致。

## 3. 冒烟（合后）

模块：harness 主入口 / env 采集 / cred（本批仅报告文件，无代码改动；无前端改动）。

pytest：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 11.70s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `ea9e209`，同一隔离仓的独立 worktree `$TMPD/base-ea9e209`）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 20.29s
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

本 lane 源支仅 `fix/merge-colab-batch-ba-20261220`（BA 自身的源支处理见其报告 §4）。

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-ba-20261220` | `git push origin --delete fix/merge-colab-batch-ba-20261220` | `rc=0`，`- [deleted]`（已合入 beta，安全） |

## 5. 新问题/观察

- 新问题：无（本节照实保留）。
- 观察（broker）：beta 推送成功后首次 `ls-remote` 遇瞬时 502，退避 10s 重试即恢复；非持续故障。
- 观察：`tests/test_env_report.py::CollectHostTest` 的两个失败依赖宿主是否存在 `/content`，合前/合后一致，建议后续把断言改为按实际目录自适应。
- 观察：`fix/merge-colab-batch-bb-20261220` 在本 lane 前不存在于远程，本 lane 新建并推送。
