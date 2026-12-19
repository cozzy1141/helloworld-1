# MERGE-COLAB-AO-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ao-20261219`
- Marker：`MERGE-COLAB-AO-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `86d4f1be8952`；合入后 `7a91afe61155`）
- 隔离目录：`/work/colab-merge-ao-2218`（独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/colab-merge-ao-2218.OP87Xj/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `d3fe4c708024`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` + `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `/work/colab-lab` 的 `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；全局 `insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 104G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker origin> /work/colab-merge-ao-2218` → `rc=0`；`git rev-parse --is-shallow-repository` = `false` | PASS |

- 凭据走 capability broker（`credential.helper=!cred-git-helper`）；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 本轮远端访问均 `rc=0`，未遇 broker 522/5xx，无需重试退避。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/cleanup-colab11-20261219
86d4f1be89523b47060d76d1b391227aea1c7633  refs/heads/beta
e9c2adc061a7c72f8578a4579eda1318a3cb3447  refs/heads/fix/cleanup-colab11-20261219
$ git ls-remote --heads origin | wc -l
22
```

- `fix/cleanup-colab11-20261219` 非 `beta` 祖先：`git merge-base --is-ancestor <tip> beta` → `rc=1`。
- `git merge-tree --write-tree beta <tip>` → `rc=0`（tree `643844f5008b`），无冲突。
- 净改动：仅 `reports/cleanup-colab11-20261219.md`（+162 行），纯报告。
- 该支报告 §7 有冒烟节（`git ls-remote`、`tests/test_env_report.py`、`python3 -m harness env-report` 真跑，含 rc）。

## 3. 逐支核对与处置

### 3.1 实际合入（1 支）

| 源支 | head(12) | beta 祖先 | 净改动 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---|---:|---|---|---|
| `fix/cleanup-colab11-20261219` | `e9c2adc061a7` | no | `reports/cleanup-colab11-20261219.md`（+162） | `rc=0` | 有（§7） | `7a91afe`（父 `86d4f1b`、`e9c2adc`） |

- `--no-ff` 合入，0 冲突。
- 合后 `git diff --stat 86d4f1b..HEAD`：仅 1 个报告文件（+162 行），无代码/前端改动。

### 3.2 跳过 / 保留 / no-op

| 源支 | head(12) | 原因 |
|---|---|---|
| `fix/merge-colab-batch-an-20261219` | `c4a81cfca947` | 6686 batch-an 在飞未结算，按任务要求不收；保护不删 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | merge-tree `rc=1` 冲突（`reports/cleanup-colab5-20261219.md` 与已合原支同文件重复），按规则跳过 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 供 `main` 的 PR 支（在飞/映射未证实，cleanup11 报告列为保护）；不对 `beta` 合并 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | investigate 口径保护，无冒烟节 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | investigate 口径保护，无冒烟节 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | investigate 口径保护，无冒烟节 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | investigate 口径保护，无冒烟节 |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 含代码/测试改动，非纯报告支，保留 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 含代码/测试改动，非纯报告支，保留 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 含代码/测试改动，非纯报告支，保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 含代码/文档/测试改动，非纯报告支，保留 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 含测试改动，非纯报告支，保留 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 含测试改动，非纯报告支，保留 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 含代码/测试改动，非纯报告支，保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 一次性凭据探针记录（`.credretest-*`），非 `reports/`，保留 |
| `main`、`beta`、`colab-lab-backup-*` | — | 保护支 |

## 4. 合后验证与冒烟（推 beta 前，`7a91afe`）

修改内容仅 1 个报告 docs，无代码改动；仍真跑 cred/gitcred 相关测试与 CLI 关键路径，不仅 unit/build。

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 6.12s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ V=/tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/vault.json
$ K=/tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/key.bin
$ python3 -m harness cred --vault "$V" --key-file "$K" init
仓库已就绪：/tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/vault.json
密钥来源：/tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/key.bin
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" list
smoke-entry              2026-12-19T14:15:56Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" doctor
[ok   ] config_dir         /tmp/colab-merge-ao-2218.OP87Xj/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/colab-merge-ao-2218.OP87Xj/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "d766858803e1fc48"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（相关 pytest 102 passed；CLI init/put/get/list/doctor 全 `rc=0`，真调用关键路径）。纯报告支无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次）

```text
$ git push --dry-run origin HEAD:beta
   86d4f1b..7a91afe  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
   86d4f1b..7a91afe  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
7a91afe6115525f05d7f2561e47e623e7d481819  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/cleanup-colab11-20261219    head=e9c2adc061a7    deleted  DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 删除后 `ls-remote --heads`：22 → **21 支**（本报告支推送后再 +1）。
- 未删除：`main`、`beta`、备份支、供 PR 保护支、在飞/未结算支、冲突跳过支、无冒烟节支、代码/测试支。

## 7. 结算

- 合入：1 支（`fix/cleanup-colab11-20261219@e9c2adc`，报告支，0 冲突）。
- beta 推送：PASS（仅 1 次，`86d4f1b..7a91afe`）。
- pytest：PASS（102 passed，rc=0）。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：1/1 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-ao-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题

- 无阻塞性新问题；本轮未发 `blocked` 通知。
- 既有观察（非本批引入）：`fix/cleanup-colab5-20261219-fresh` 仍与已合 `reports/cleanup-colab5-20261219.md` 冲突；`fix/colab-beta-main-align2-20261219` 仍为供 `main` PR 的保护支；`fix/colab-beta-main-audit-20261218` 与 4 个 `investigate/*` 仍无冒烟节。

MERGE-COLAB-AO-DONE
