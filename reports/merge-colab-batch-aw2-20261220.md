# MERGE-COLAB-AW2-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-aw2-20261220`
- Marker：`MERGE-COLAB-AW2-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `a75a589ab559`；合入后 `909ddfc145fa`）
- 源支：`fix/merge-colab-batch-av-20261220`（`6822d00330a9` / `MERGE-COLAB-AV-DONE`）、`fix/cleanup-colab15-20261219`（`8116bc6926d8` / `CLEANUP-COLAB15-DONE`）
- 隔离目录：`/work/colab-aw2-1797699623-11013`（唯一后缀 `1797699623-11013`，未在共享 checkout 内作业）
- 会话临时目录：`/tmp/colab-aw2-1797699623-11013/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `d807077cba3a`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE`/`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID` 已注入、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 102G（≥ 20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none <broker URL> /work/colab-aw2-1797699623-11013` → `rc=0`；未复用共享 checkout，未匿名直连 `github.com` | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未写入日志或本报告。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`；clone 使用 `--filter=blob:none`（按需取对象）。

## 1. 源支核头、冒烟节与祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-av-20261220 refs/heads/fix/cleanup-colab15-20261219 refs/heads/main
a75a589ab559488ff7fd08b8ce1f870c4f1d07a3  refs/heads/beta
6822d00330a9c4f9eff0ce7c994bffeb13794946  refs/heads/fix/merge-colab-batch-av-20261220
8116bc6926d81aa95ea8df7b5b765ef0195febb9  refs/heads/fix/cleanup-colab15-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

| 源支 | head(12) | marker | 冒烟节 | beta 祖先（合前） | 净改动 | 处置 |
|---|---|---|---|---|---|---|
| `fix/merge-colab-batch-av-20261220` | `6822d00330a9` | `MERGE-COLAB-AV-DONE` 存在 | 有（§4，`冒烟判定：PASS`） | yes（`beta`+1 报告提交） | `reports/merge-colab-batch-av-20261220.md`（+137） | **合入**（fast-forward） |
| `fix/cleanup-colab15-20261219` | `8116bc6926d8` | `CLEANUP-COLAB15-DONE` 存在 | 有（纯报告；基线抽测 `1 failed, 5 passed`，失败与本轮无关） | no（基于 `main 2f16d16`；但 `main` 是 `beta` 祖先） | `reports/cleanup-colab15-20261219.md`（+119） | **合入**（merge commit） |

- `git merge-base --is-ancestor beta <AV>` → `rc=0`；`git rev-list --left-right --count beta...<clean15>` → `41\t2`，merge-base = `2f16d16`（`main` 为 `beta` 祖先，故 clean15 的两笔纯报告提交可干净合入）。
- 任务编号 `6749`/`6745`/`6758` 无可解析 git 对象，按对应结算支头核对；`6758` spawn 已取消并换形重派为本 lane。
- 合后祖先复核：`6822d00`、`8116bc6` 均为 `HEAD` 祖先（`git merge-base --is-ancestor <sha> HEAD` → `rc=0`）。

## 2. 合入结果

```text
$ git checkout -b fix/merge-colab-batch-aw2-20261220 origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-av-20261220
Updating a75a589..6822d00
Fast-forward
 reports/merge-colab-batch-av-20261220.md | 137 +++++++++++++++++++++++++++++++
FF_RC=0

$ git merge --no-edit origin/fix/cleanup-colab15-20261219
Merge made by the 'ort' strategy.
 reports/cleanup-colab15-20261219.md | 119 ++++++++++++++++++++++++++++++++++++
MERGE_RC=0
```

- 合后 HEAD：`909ddfc145fa6f347f17a79f7c3b6fb55b21949f`。
- `git diff --stat origin/beta..HEAD`：仅 2 个报告文件（+256），无代码/前端改动。
- 冲突跳过清单：**无**（0 冲突）。

## 3. 冒烟（合后）

pytest（相关测试：harness 主入口、env 采集、cred）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 8.63s
POSTMERGE_PYTEST_RC=1
```

基线对照（合前 `origin/beta` = `a75a589`，独立 worktree）：

```text
$ python3 -m pytest -q tests/test_env_report.py
2 failed, 10 passed in 5.27s
BASE_PYTEST_RC=1
```

- 2 个失败均为 `test_env_report.CollectHostTest`（`test_keys_present`、`test_runtime_quirks_keys`）的既有宿主环境假设（测试期望无 `/content`；本机存在 `/content`），合前/合后一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env-postmerge.json"
ENV_CLI_RC=3
schema= colab-lab/env_report/1 gpu_name= None usable= None
（rc=3 为代码文档化的“无 GPU”退出码，CLI 真实启动并完成采集/写报告）

$ python3 -m harness cred --vault "$V" --key-file "$K" init     → CRED_INIT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → CRED_PUT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → CRED_GET_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list     → CRED_LIST_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor   → CRED_DOCTOR_RC=0
```

冒烟判定：**PASS**（CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径；pytest 无非回归失败，2 个失败与既有基线一致）。纯报告合并无代码/前端改动，前端冒烟 N/A。

## 4. beta 推送（仅 1 次成功）

```text
$ git ls-remote origin refs/heads/beta refs/heads/main
a75a589ab559488ff7fd08b8ce1f870c4f1d07a3  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main

$ git push --dry-run origin HEAD:beta
   a75a589..909ddfc  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
   a75a589..909ddfc  HEAD -> beta
PUSH_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
909ddfc145fa6f347f17a79f7c3b6fb55b21949f  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 本次无 5xx 重试；仅 1 次成功 beta 推送，非 force。
- `main` 未动（`2f16d16`）。

## 5. 源支删除尝试（合后）

先 `ls-remote` 核头后再删：

```text
fix/merge-colab-batch-av-20261220  head=6822d00330a9
fix/cleanup-colab15-20261219        head=8116bc6926d8

$ git push origin --delete fix/merge-colab-batch-av-20261220
 - [deleted]         fix/merge-colab-batch-av-20261220
DELETE_RC=0

$ git push origin --delete fix/cleanup-colab15-20261219
 - [deleted]         fix/cleanup-colab15-20261219
DELETE_RC=0

$ git ls-remote origin refs/heads/fix/merge-colab-batch-av-20261220 refs/heads/fix/cleanup-colab15-20261219
（无输出，LS_RC=0）
```

- **403 清单：空**（2/2 删除成功，无权限失败，无需重试）。

## 6. 结算

- 合入：2 支（`fix/merge-colab-batch-av-20261220@6822d00` fast-forward；`fix/cleanup-colab15-20261219@8116bc6` merge commit；均纯报告，0 冲突）。
- beta 推送：PASS（1 次成功，`a75a589..909ddfc`，无重试）。
- pytest：32 passed；2 个 `CollectHostTest` 宿主环境假设失败与既有基线一致（非回归）。
- CLI 真冒烟：PASS（env-report `rc=3` 无 GPU；cred init/put/get/list/doctor 全 `rc=0`）。
- 源支删除：2/2 成功，403 清单空。
- 本轮耗时 < 30 分钟；本报告支推送即 checkpoint。

## 7. 新问题节

无新增问题。`test_env_report.CollectHostTest` 的 2 个失败为既有宿主环境口径问题，不计为本批新问题。

MERGE-COLAB-AW2-DONE
