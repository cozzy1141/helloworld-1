# MERGE-COLAB-AQ-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-aq-20261219`
- Marker：`MERGE-COLAB-AQ-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `f13431bb7ab4`；合入后 `f66b090e9bf8`）
- 隔离目录：`/work/colab-merge-aq-2300`（独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/colab-merge-aq-2300.pDyeYK/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `f0a98703758c`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` + `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 105G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker origin> /work/colab-merge-aq-2300` → `rc=0`；`git rev-parse --is-shallow-repository` → `false` | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本轮远端访问均成功，未遇 broker 522/5xx，无需重试退避。

## 2. 源支核头与祖先

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/cleanup-colab12-20261219 \
    refs/heads/fix/merge-colab-batch-ap-20261219
f13431bb7ab4c30543a4588bef9852123c30773f  refs/heads/beta
69740ec1adeee7b19ce2ee93d07ed2c94698e8ae  refs/heads/fix/cleanup-colab12-20261219
（fix/merge-colab-batch-ap-20261219 无输出：远端 ref 已不存在）
```

- `batch-ap` 报告支末头（preserve manifest）：`f13431bb7ab4`，与当前 `beta` 同头。
  `git merge-base --is-ancestor f13431b origin/beta` → `rc=0`，**已是 beta 祖先，no-op**。
- `fix/cleanup-colab12-20261219`：`merge-base --is-ancestor` → `rc=1`（非祖先）；
  `git rev-list --left-right --count origin/beta...<tip>` → `32  1`。
- `git merge-tree --write-tree origin/beta origin/fix/cleanup-colab12-20261219` → `rc=0`（tree `ac81fbfd08f3`），无冲突。
- 净改动：仅 `reports/cleanup-colab12-20261219.md`（+160 行），纯报告；源报告 §7 有冒烟节（`git ls-remote`、`tests/test_env_report.py`、`python3 -m harness env-report` 真跑并附 rc）。

## 3. 逐支核对与处置

| 源支 | head(12) | beta 祖先 | 净改动 | merge-tree | 冒烟节 | 处置 |
|---|---|---|---:|---|---|---|
| `fix/merge-colab-batch-ap-20261219`（6704 / batch-ap 报告） | `f13431bb7ab4`（末头） | **yes**（`rc=0`） | 0（已在 beta 内） | trivial | 报告文件缺失，无法查收 | **no-op**；不重复合并 |
| `fix/cleanup-colab12-20261219` | `69740ec1adee` | no（`rc=1`） | `reports/cleanup-colab12-20261219.md`（+160） | `rc=0` | 有（§7） | **合入** `--no-ff`，0 冲突 |

- 合并提交：`f66b090e9bf8`（父 `f13431b`、`69740ec`）。
- 合后 `git diff --stat origin/beta..HEAD`：仅 1 个报告文件（+160 行），无代码/前端改动。
- 跳过：`fix/cleanup-colab5-20261219-fresh` 仍与已合 `reports/cleanup-colab5-20261219.md` add/add 冲突（`merge-tree rc=1`），按规则跳过、不强解。
- 保护/保留：`main`、`beta`、备份支、`investigate/*`、`fix/colab-beta-main-align2-20261219`（供 PR）、无冒烟节的纯报告支，以及含代码/测试改动的历史支，均未合并、未删除。

## 4. 合后验证与冒烟（推 beta 前，`f66b090`）

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 8.13s
PYTEST_CRED_RC=0

$ python3 -m pytest -q tests/test_env_report.py
2 failed, 10 passed in 6.04s
PYTEST_ENV_RC=1
```

- `test_env_report` 失败为既有环境口径；`origin/beta` 基线 worktree 同命令同样 `2 failed, 10 passed`（`BASELINE_ENV_RC=1`），**非本批引入**。

CLI 真冒烟（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env.json"
ENV_CLI_RC=3
env.json: schema=colab-lab/env_report/1 gpu_name=None
（rc=3 为代码文档化的“无 GPU”退出码，CLI 真实启动并完成采集/写报告）

$ python3 -m harness cred --vault "$V" --key-file "$K" init        → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value <fake> --meta env=smoke → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list        → rc=0（smoke-entry）
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor      → rc=0（权限/KDF/逐条解密全 ok）
```

冒烟判定：**PASS**（cred 相关 pytest 102 passed；CLI env-report 与 cred init/put/get/list/doctor 均真实启动并走关键路径，rc 已记录）。纯报告支无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次）

```text
$ git push --dry-run origin f66b090:beta
   f13431b..f66b090  f66b090e9bf8dd8c1e326008d638e7bf474e1e56 -> beta
DRYRUN_RC=0

$ git push origin f66b090:beta
   f13431b..f66b090  f66b090e9bf8dd8c1e326008d638e7bf474e1e56 -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
f66b090e9bf8dd8c1e326008d638e7bf474e1e56  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/cleanup-colab12-20261219    head=69740ec1adee    deleted  DELETE_RC=0
$ git ls-remote origin refs/heads/fix/cleanup-colab12-20261219
（无输出，LS_REMOTE_RC=0）
```

- **403 清单：空**（无失败、无重试）。
- `fix/merge-colab-batch-ap-20261219` 远端早已不存在，无删除动作。
- 删后 `ls-remote --heads` 为 21 支：删除期间并发出现 `fix/cleanup-colab13-20261219`（头 `2f16d16`，他 lane 在飞，未触碰），故总数未净减。

## 7. 结算

- 合入：1 支（`fix/cleanup-colab12-20261219@69740ec`，纯报告，0 冲突）；`batch-ap` 支 no-op（已是 beta 祖先）。
- beta 推送：PASS（仅 1 次，`f13431b..f66b090`）。
- pytest：cred 相关 PASS（102 passed，rc=0）；`test_env_report` 2F 为既有基线。
- CLI 真冒烟：PASS（env-report `rc=3` 无 GPU；cred init/put/get/list/doctor 全 `rc=0`）。
- 源支删除：1/1 `rc=0`，403 清单空。
- 本报告支 `fix/merge-colab-batch-aq-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题节

- `batch-ap` 报告缺失：所有 `origin/*` ref 均无 `reports/merge-colab-batch-ap-*` 文件，AP 支已删且末头恰为 `beta`。任务 ID `6704` 因此无法从仓库数据映射到具体分支清单；本 lane 仅能对 AP 做 no-op 并将该缺口记入 `lane_notify` milestone。建议 AP lane 补发报告或把 6704 payload 附到任务。
- `fix/cleanup-colab5-20261219-fresh` 仍与已合 `reports/cleanup-colab5-20261219.md` 冲突，需源支 owner rebase 后重走验收。
- `test_env_report` 的 2 个失败（Python 版本与 `/content` 环境假设）为既有问题，非本批引入。
- 无前端改动；无阻塞性新问题。

MERGE-COLAB-AQ-DONE
