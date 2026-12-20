# MERGE-COLAB-AN-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-an-20261219`
- Marker：`MERGE-COLAB-AN-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `de7c86dd1e95`；合入后 `86d4f1be8952`）
- 隔离目录：`/work/colab-merge-an-2148`（独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/colab-merge-an-2148.w4yPgm/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `d3fe4c708024`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` + `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 105G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker origin> /work/colab-merge-an-2148` → `rc=0`；非 shallow | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本轮远端访问均成功，未遇 broker 522/5xx，无需重试退避。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/merge-colab-batch-am-20261219 \
    refs/heads/fix/cleanup-colab10-20261219
de7c86dd1e9565ec12fe2c4b01feba37598a5dc3  refs/heads/beta
2e0a1092ca111bdfe403fbc1f6fcd1724cf95a7b  refs/heads/fix/cleanup-colab10-20261219
5403837543b1e15ddddfd5f83102996be8ad2b4d  refs/heads/fix/merge-colab-batch-am-20261219
```

- 两支均非 `beta` 祖先（各有 1 个报告提交）。
- `git merge-tree --write-tree origin/beta <tip>`：AM `rc=0`（tree `bfdb034e8553`）、cleanup10 `rc=0`（tree `57845cc74c0f`），无冲突。

## 3. 逐支核对与处置

| 源支 | head(12) | beta 祖先 | 净改动 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---|---:|---|---|---|
| `fix/merge-colab-batch-am-20261219` | `5403837543b1` | no | `reports/merge-colab-batch-am-20261219.md`（+168） | `rc=0` | 有（pytest + CLI） | `1118c47`（父 `de7c86d`、`5403837`） |
| `fix/cleanup-colab10-20261219` | `2e0a1092ca11` | no | `reports/cleanup-colab10-20261219.md`（+138） | `rc=0` | 有（pytest env-report） | `86d4f1b`（父 `1118c47`、`2e0a109`） |

- 均 `--no-ff` 合入，0 冲突；无跳过支。
- 合后 `git diff --stat origin/beta..HEAD`（推送前）：仅 2 个报告文件，共 +306 行，无代码/前端改动。

## 4. 合后验证与冒烟（推 beta 前，`86d4f1b`）

相关定向 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py
38 passed in 3.14s
rc=0

$ python3 -m pytest -q tests/test_env_report.py
2 failed, 10 passed
rc=1
```

- `test_env_report` 失败原因：`AssertionError: True is not false`（断言“本机没有 /content”），实测本机存在 `/content`。
- 基线复核：`origin/beta`（合入前）同一命令同样 `2 failed, 10 passed`，**非本批引入**（本批仅报告文件）。
- 全量 `pytest -q` 在 600s 超时（约 50%，未跑完），不作为门禁；以相关定向测试为准。

CLI 真冒烟（临时 vault，`/tmp/colab-merge-an-2148.w4yPgm/vault-smoke/`）：

```text
$ python3 -m harness cred --vault "$V" --key-file "$K" init        → rc=0（仓库已就绪）
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value <redacted> --meta env=smoke → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → rc=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list        → rc=0（smoke-entry）
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor      → rc=0（权限/KDF/逐条解密全 ok）
```

冒烟判定：**PASS**（相关 pytest 38 passed；CLI init/put/get/list/doctor 全 `rc=0`，真调用关键路径）。纯报告支无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次）

```text
$ git push origin HEAD:beta
   de7c86d..86d4f1b  HEAD -> beta
   rc=0

$ git ls-remote origin refs/heads/beta refs/heads/main
86d4f1be89523b47060d76d1b391227aea1c7633  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/merge-colab-batch-am-20261219   head=5403837543b1   deleted   DELETE_RC=0
fix/cleanup-colab10-20261219        head=2e0a1092ca11   deleted   DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 删除后两源支已不在 `ls-remote --heads`（同批另有并发支 `fix/cleanup-colab11-20261219`，未触碰）。
- 未删除：`main`、`beta`、备份支、供 PR 保护支、investigate 支及非纯报告支。

## 7. 结算

- 合入：2 支（AM 报告支 `5403837`、cleanup10 报告支 `2e0a109`），0 冲突。
- beta 推送：PASS（仅 1 次，`de7c86d..86d4f1b`）。
- 相关 pytest：PASS（38 passed，rc=0）；`test_env_report` 2 项为基线既有环境失败（`/content` 存在），非本批引入。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：2/2 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-an-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题

- 无本批引入的新问题；未发 `blocked` 通知。
- 既有环境观察：本机存在 `/content`，使 `tests/test_env_report.py` 2 项断言失败（beta 基线同样失败）；建议测试改为可注入路径或跳过，而非依赖“无 /content”。
