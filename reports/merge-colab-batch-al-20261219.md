# MERGE-COLAB-AL-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-al-20261219`
- Marker：`MERGE-COLAB-AL-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `75e40065561f`；合入后 `a390495d6e33`）
- 隔离目录：`/work/colab-merge-al-2118`（独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/lane-merge-colab-al-2118-20261219-132617-58790/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `cc29d19d2091`（12 位 hex，**不单独作为沙箱证明**；证据为 `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；insteadOf 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 102G（≥ 20G） | PASS |
| 隔离 clone | `git clone https://code.stickland.top/.../colab-lab.git /work/colab-merge-al-2118` → `rc=0`；`--is-shallow-repository` = `false` | PASS |

- 凭据走 capability broker（`credential.helper=!cred-git-helper`）；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--unshallow`、`--no-filter`、`--find-object`。
- 首次远端访问 `rc=0`，本轮未遇 broker 522/5xx，无需重试退避。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/merge-colab-batch-ak-20261219 \
    refs/heads/fix/colab-beta-main-align2-20261219 \
    refs/heads/fix/cleanup-colab5-20261219-fresh
75e40065561f709ab26fad07146e9d738a89f2b0  refs/heads/beta
30476b045d581025c712482a9d260929c1df7bdb  refs/heads/fix/cleanup-colab5-20261219-fresh
2ce4126d10666ab1c53f4ca53d27bb4410fd2f90  refs/heads/fix/colab-beta-main-align2-20261219
ad8936016255e4e76379f244f9f55c00ce2ce33e  refs/heads/fix/merge-colab-batch-ak-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 任务中的 `6662` 按 `6662360`（批 AE 源支头）核对：`git merge-base --is-ancestor 6662360 beta` → `rc=0`，已是 beta 祖先，**no-op**。
- `fix/colab-beta-promote-integrate2-20261219@1205839` 同为 beta 祖先，no-op；备份支保护。

## 3. 逐支核对与处置

### 3.1 实际合入（1 支）

| 源支 | head(12) | beta 祖先 | 净改动 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---|---:|---|---|---|
| `fix/merge-colab-batch-ak-20261219` | `ad8936016255` | no | `reports/merge-colab-batch-ak-20261219.md`（+181） | `rc=0` | 有（pytest 102 + CLI） | `a390495` |

- `merge-base(beta, ak)=75e4006`；`--no-ff` 合入，0 冲突。
- 合入后 beta 头：`75e4006` → `a390495`（父：`75e4006`、`ad89360`）。

### 3.2 跳过 / 保留 / no-op

| 源支 | head(12) | 原因 |
|---|---|---|
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 纯报告、merge-tree `rc=0`、有冒烟节；但在飞/供 PR 6544（映射未证实），cleanup8 报告列为保护，按既有口径不合不删 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | merge-tree `rc=1` 冲突：`reports/cleanup-colab5-20261219.md`（与已合原支同文件重复），按规则跳过 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 纯报告但无冒烟节，保留（investigate 口径） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 含代码/测试改动，非报告支，保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 含代码/文档/测试改动，非纯报告支，保留 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 含测试改动，非纯报告支，保留 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 含测试改动，非纯报告支，保留 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 含代码/测试改动，非报告支，保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 一次性凭据探针记录（`.credretest-*`），非 `reports/`，保留 |
| `main`、`beta`、`colab-lab-backup-*` | — | 保护支 |

## 4. 合后验证与冒烟（推 beta 前，`a390495`）

修改内容：仅报告 docs（`reports/merge-colab-batch-ak-20261219.md`），无代码改动；仍真跑 cred/gitcred 相关测试与 CLI 关键路径，不仅 unit/build。

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 87.00s (0:01:26)
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ V=/tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/vault.json
$ K=/tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/key.bin
$ python3 -m harness cred --vault "$V" --key-file "$K" init
仓库已就绪：/tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/vault.json
密钥来源：/tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/key.bin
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
smoke-entry              2026-12-19T13:31:58Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" doctor
[ok   ] config_dir         /tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/lane-merge-colab-al-2118-20261219-132617-58790/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "649c55a9cdaa404a"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 102 passed；CLI init/put/get/list/doctor 全 `rc=0`；真调用关键路径，非仅 unit）。

## 5. beta 推送（仅 1 次）

```text
$ git push --dry-run origin HEAD:beta
   75e4006..a390495  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
   75e4006..a390495  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
a390495d6e33d810c608d667327bce8f4acae87c  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/merge-colab-batch-ak-20261219    head=ad8936016255    deleted  DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 删除后 `ls-remote --heads`：21 → **20 支**（本报告支推送后再 +1）。
- 未删除：`main`、`beta`、备份支、供 PR 保护支、冲突跳过支、无冒烟节支、代码/测试支。

## 7. 结算

- 合入：1 支（`fix/merge-colab-batch-ak-20261219@ad89360`，报告支，0 冲突）；`6662` 已祖先 no-op。
- beta 推送：PASS（仅 1 次，`75e4006..a390495`）。
- pytest：PASS（102 passed，rc=0）。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：1/1 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-al-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 8. 新问题

- 无阻塞性新问题；本轮未发 `blocked` 通知。
- 非阻塞观察：`fix/cleanup-colab5-20261219-fresh` 仍与已合 `reports/cleanup-colab5-20261219.md` 冲突，建议后续只保留一支或人工取较新版本。
- 非阻塞观察：`fix/colab-beta-main-align2-20261219` 仍为在飞/供 PR 6544（映射未证实）保护支；4 个 `investigate/*` 与 `fix/colab-beta-main-audit-20261218` 仍无冒烟节，保留待后续处理。

MERGE-COLAB-AL-DONE
