# MERGE-COLAB-AU-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-au-20261219`
- Marker：`MERGE-COLAB-AU-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `c86ceabe5cbe`；合入后 `82a8c2bced5d4`）
- 源支：`fix/merge-colab-batch-at-20261219`（`82a8c2bced5d4` / `MERGE-COLAB-AT-DONE`）
- 隔离目录：`/work/colab-au-20261219-155556-49700`（唯一后缀 `20261219-155556-49700`，未在共享 checkout 内作业）
- 会话临时目录：`/tmp/colab-au-20261219-155556-49700/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `bad7336b840d`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_TASK_ID=fd68f61e`、`/work` 租约目录、独立 clone、broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git -C /work/colab-lab status --short --branch` → `## main...origin/main`；`git log -1` → `2f16d16` | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 102G（≥ 20G） | PASS |
| 隔离 clone | `git clone --no-hardlinks /work/colab-lab /work/colab-au-20261219-155556-49700` → `rc=0`；随后 `git remote set-url origin <broker URL>`；`git fetch --depth=100 origin beta fix/merge-colab-batch-at-20261219` → `rc=0` | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`；本 clone 为 shallow（`git rev-parse --is-shallow-repository` → `true`），按 `--depth=100` 取所需分支。

## 2. 源支核头与祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-at-20261219 refs/heads/main
c86ceabe5cbef78dc0210547a47acae2ddc39221  refs/heads/beta
82a8c2bced5d4f4b932670c65f4bcc4adb9af4af  refs/heads/fix/merge-colab-batch-at-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 源支头 `82a8c2b`，报告 marker `MERGE-COLAB-AT-DONE` 存在（`git show 82a8c2b:reports/merge-colab-batch-at-20261219.md`）。
- 源报告声称的 beta 合入后头 `c86ceab` 与远端实测一致。
- `git merge-base beta <源支>` → `c86ceab`；`git merge-base --is-ancestor beta <源支>` → `rc=0`；`git rev-list --left-right --count beta...<源支>` → `0	1`。
- `git diff --name-status beta 82a8c2b`：仅 `A reports/merge-colab-batch-at-20261219.md`（+130），纯报告，无代码/前端改动。
- 任务文本中的 `6736` 在仓库内无可解析对象（`git rev-parse --verify 6736^{commit}` 失败；`reports/docs` grep 仅命中无关浮点数），故按 `merge-AT` 结算支头 `82a8c2b` 核对。
- 远端初始无 `fix/merge-colab-batch-au-20261219`；本 lane 在合后 beta 上创建该结算支。

## 3. 逐支核对与处置

| 源支 | head(12) | beta 祖先（合前） | 净改动 | 合并结果 | 冒烟节 | 处置 |
|---|---|---|---|---|---|---|
| `fix/merge-colab-batch-at-20261219`（merge-AT 报告） | `82a8c2bced5d4` | yes（`rc=0`） | `reports/merge-colab-batch-at-20261219.md`（+130） | fast-forward `c86ceab..82a8c2b`，0 冲突 | 有（§4） | **合入** |

- 合并命令：`git merge --ff-only origin/fix/merge-colab-batch-at-20261219` → `MERGE_RC=0`。
- 合后 `git diff --stat origin/beta..HEAD`：仅 1 个报告文件（+130），无代码/前端改动。
- 无冲突跳过项。

## 4. 冒烟（源支头与合后同树）

源支头 `82a8c2b`（合入前）：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py
2 failed, 17 passed in 25.91s
PREMERGE_PYTEST_RC=1
```

合后 `beta` = `82a8c2b`：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py
2 failed, 17 passed in 8.83s
POSTMERGE_PYTEST_RC=1
```

- 2 个失败均为 `test_env_report.CollectHostTest` 的既有宿主环境假设（测试期望无 `/content`；本机存在 `/content`），合前/合后一致，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env-premerge.json"
ENV_CLI_RC=3
env.json schema=colab-lab/env_report/1 gpu_name=None usable=None
（rc=3 为代码文档化的“无 GPU”退出码，CLI 真实启动并完成采集/写报告）

$ python3 -m harness cred --vault "$V" --key-file "$K" init     → CRED_INIT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → CRED_PUT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → CRED_GET_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list     → CRED_LIST_RC=0（smoke-entry）
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor   → CRED_DOCTOR_RC=0（权限/KDF/逐条解密全 ok）
```

合后同组 CLI（独立 `post/` 临时目录）：`ENV_CLI_RC=3`、`CRED_INIT/PUT/GET/LIST/DOCTOR_RC=0`，结果一致。

冒烟判定：**PASS**（CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径；pytest 无非回归失败，2 个失败与既有基线一致）。纯报告合并无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次成功）

```text
$ git push --dry-run origin HEAD:beta
   c86ceab..82a8c2b  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
fatal: unable to access '.../colab-lab.git/': The requested URL returned error: 502
PUSH_BETA_RC=128

$ sleep 10; git push origin HEAD:beta
   c86ceab..82a8c2b  HEAD -> beta
PUSH_RETRY_1_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
82a8c2bced5d4f4b932670c65f4bcc4adb9af4af  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 首次实际推送遇 broker 502（瞬时），按规则退避重试 1 次后成功；仅 1 次成功 beta 推送，非 force。
- `main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

先 `ls-remote` 核头后再删：

```text
fix/merge-colab-batch-at-20261219  head=82a8c2bced5d4

$ git push origin --delete fix/merge-colab-batch-at-20261219
error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502
DELETE_RC=1

$ sleep 10; git push origin --delete fix/merge-colab-batch-at-20261219
 - [deleted]         fix/merge-colab-batch-at-20261219
DELETE_RETRY_1_RC=0

$ git ls-remote origin refs/heads/fix/merge-colab-batch-at-20261219
（无输出）
```

- **403 清单：空**（1/1 删除成功；首次 502 瞬时失败，退避重试 1 次成功，无权限失败）。
- 删后 `ls-remote` 该 ref 无输出。

## 7. 结算

- 合入：1 支（`fix/merge-colab-batch-at-20261219@82a8c2b`，纯报告，0 冲突）。
- beta 推送：PASS（1 次成功，`c86ceab..82a8c2b`；首次 502 后重试）。
- pytest：17 passed；2 个 `CollectHostTest` 宿主环境假设失败与既有基线一致（非回归）。
- CLI 真冒烟：PASS（env-report `rc=3` 无 GPU；cred init/put/get/list/doctor 全 `rc=0`）。
- 源支删除：1/1 成功，403 清单空。
- 本报告支 `fix/merge-colab-batch-au-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题节

无新增问题。首次 beta 推送与首次源支删除各遇一次 broker 502（瞬时），退避重试后均成功，不计为仓库新问题。`test_env_report.CollectHostTest` 的 2 个失败为既有宿主环境口径问题，不计为本批新问题。

MERGE-COLAB-AU-DONE
