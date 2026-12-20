# MERGE-COLAB-AR-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ar-20261219`
- Marker：`MERGE-COLAB-AR-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `f66b090e9bf8`；合入后 `7b8293c4a163`）
- 隔离目录：`/work/colab-ar-2303-14beb753`（独立 clone，未使用共享 checkout）
- 会话临时目录：`/tmp/colab-ar-2303-14beb753/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `14beb75304d6`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` + `/work` 租约目录 + 独立 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `origin` 经 `insteadOf` 指向 `code.stickland.top` broker；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 105G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker origin> /work/colab-ar-2303-14beb753` → `rc=0`；非 shallow | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本轮远端访问均成功，未遇 broker 522/5xx，无需重试退避。

## 2. 源支核头与祖先（合入前）

```text
$ git ls-remote --heads origin   # 相关行
f66b090e9bf8dd8c1e326008d638e7bf474e1e56  refs/heads/beta
deecd008de3dc97f7b2b95b23ff34c1aef1a98f6  refs/heads/fix/merge-colab-batch-aq-20261219
ea96c09a7b977a0c1a57e625ca078b53c83823f8  refs/heads/fix/cleanup-colab13-20261219
```

- `fix/merge-colab-batch-aq-20261219`（6711 / merge-AQ 报告支）：`merge-base --is-ancestor` → `rc=1`（非祖先）；`beta..支` 1 commit，净改动仅 `reports/merge-colab-batch-aq-20261219.md`（+139），纯报告。
- `fix/cleanup-colab13-20261219`（6716 / cleanup-colab13 报告支）：`merge-base --is-ancestor` → `rc=1`（非祖先）；`beta..支` 1 commit，净改动仅 `reports/cleanup-colab13-20261219.md`（+164），纯报告。
- 两支源报告均含冒烟节（AQ §4；cleanup13 §7），已查收。

## 3. 逐支核对与处置

| 源支 | head(12) | beta 祖先（合前） | 净改动 | 合并结果 | 冒烟节 | 处置 |
|---|---|---|---|---|---|---|
| `fix/merge-colab-batch-aq-20261219`（6711 / batch-AQ 报告） | `deecd008de3d` | no（`rc=1`） | `reports/merge-colab-batch-aq-20261219.md`（+139） | fast-forward `f66b090..deecd00`，0 冲突 | 有（§4） | **合入** |
| `fix/cleanup-colab13-20261219`（6716 / cleanup13 报告） | `ea96c09a7b97` | no（`rc=1`） | `reports/cleanup-colab13-20261219.md`（+164） | 3-way merge `7b8293c`，0 冲突 | 有（§7） | **合入** |

- 合并提交：`7b8293c4a163`（父 `deecd008de3d`、`ea96c09a7b97`）。
- 合后 `git diff --stat origin/beta..HEAD`：仅 2 个报告文件（+303 行），无代码/前端改动。
- 无冲突跳过项。

## 4. 合后验证与冒烟（推 beta 前，`7b8293c`）

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py
2 failed, 17 passed in 4.30s
POSTMERGE_PYTEST_RC=1

# 基线复核（origin/beta f66b090，同一隔离仓 detached）
$ python3 -m pytest -q tests/test_harness_main.py tests/test_env_report.py
2 failed, 17 passed in 7.46s
BASELINE_PYTEST_RC=1
```

- 2 个失败均为 `test_env_report.CollectHostTest` 的既有宿主环境假设（test 期望 Python 3.11、且本机无 `/content`；本机为 Python 3.13 且存在 `/content`）。合并前基线同命令同样 `2 failed, 17 passed`，**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env-postmerge.json"
ENV_CLI_RC=3
env.json schema=colab-lab/env_report/1 gpu_name=None usable=False
（rc=3 为代码文档化的“无 GPU”退出码，CLI 真实启动并完成采集/写报告）

$ python3 -m harness cred --vault "$V" --key-file "$K" init        → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list        → rc=0（smoke-entry）
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor      → rc=0（权限/KDF/逐条解密全 ok）
```

冒烟判定：**PASS**（CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径；pytest 无非回归失败，2 个失败与基线一致）。纯报告合并无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次）

```text
$ git push --dry-run origin 7b8293c:beta
   f66b090..7b8293c  7b8293c4a16333a5ed58caa6222eafaaa6ff77e2 -> beta
DRYRUN_RC=0

$ git push origin 7b8293c:beta
   f66b090..7b8293c  7b8293c4a16333a5ed58caa6222eafaaa6ff77e2 -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
7b8293c4a16333a5ed58caa6222eafaaa6ff77e2  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
LS_REMOTE_RC=0
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/merge-colab-batch-aq-20261219  head=deecd008de3d  deleted  DELETE_RC=0
fix/cleanup-colab13-20261219       head=ea96c09a7b97  deleted  DELETE_RC=0
```

- **403 清单：空**（2/2 删除成功，无失败、无重试）。
- 删后 `ls-remote` 相关 ref 仅剩 `beta@7b8293c`。

## 7. 结算

- 合入：2 支（`fix/merge-colab-batch-aq-20261219@deecd00`、`fix/cleanup-colab13-20261219@ea96c09`，均纯报告，0 冲突）。
- beta 推送：PASS（仅 1 次，`f66b090..7b8293c`）。
- pytest：相关入口 17 passed；2 个 `CollectHostTest` 环境假设失败与基线一致（非回归）。
- CLI 真冒烟：PASS（env-report `rc=3` 无 GPU；cred init/put/get/list/doctor 全 `rc=0`）。
- 源支删除：2/2 `rc=0`，403 清单空。
- 本报告支 `fix/merge-colab-batch-ar-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题节

无新增问题。`test_env_report.CollectHostTest` 的 2 个失败为合并前基线既有的宿主环境口径问题，不计为本批新问题。

MERGE-COLAB-AR-DONE
