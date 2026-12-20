# MERGE-COLAB-AK-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-ak-20261219`
- Marker：`MERGE-COLAB-AK-DONE`
- 目标：`beta`（合入前 `42697c703c279ef0b04154c86f7ad1cd3f0d34f9`；合入后 `75e40065561f709ab26fad07146e9d738a89f2b0`）
- 任务项：`6647` AJ、`6650` cleanup8
- 隔离目录：`/work/colab-merge-ak-2048b-iso`（唯一后缀 `iso`；独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/colab-merge-ak-2048b/`
- 仓库：`stickland1101/colab-lab`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `4d8bc25e14ba`（12 位 hex，**不单独作为沙箱证明**；证据为 `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用 **107G ≥ 20G** | PASS |
| 隔离 clone | `git clone <broker-url> /work/colab-merge-ak-2048b-iso` → `rc=0`；`--is-shallow-repository` = `false` | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 会话迁移恢复：指定路径 `/work/colab-merge-ak-2048b` 里只剩 `.bridge-preserve/578e2c70`（`work.patch`、`untracked.txt` 均 0 字节），`.git` 与工作树不在。按恢复包提示在新唯一后缀目录重建 clone；恢复包原样保留，未强 apply。
- 未使用 `--unshallow`、`--no-filter`、`--find-object`。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/merge-colab-batch-aj-20261219 refs/heads/fix/cleanup-colab8-20261219
42697c703c279ef0b04154c86f7ad1cd3f0d34f9  refs/heads/beta
5a67c33e973dfa6908366280efdd2a7056160efd  refs/heads/fix/cleanup-colab8-20261219
7439c9d32210208af794f738a1e1f6746c090401  refs/heads/fix/merge-colab-batch-aj-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

## 3. 任务列名项逐支核对

| 项 | 分支 | head(12) | beta 祖先 | 处置 |
|---|---|---|---|---|
| 6647 AJ | `fix/merge-colab-batch-aj-20261219` | `7439c9d32210` | no（基于 beta 头，领先 1） | `--no-ff` 合入 → `881ab5b` |
| 6650 cleanup8 | `fix/cleanup-colab8-20261219` | `5a67c33e973d` | no（基于 main，领先 2） | `--no-ff` 合入 → `75e4006` |

- 两支相对 beta 的净改动均只有 `reports/*.md`（AJ 1 个报告、cleanup8 1 个报告），无代码/测试改动。
- `git merge-tree --write-tree origin/beta <head>`：两支均 `rc=0`，无冲突。

## 4. 已结算待合报告支扫描与合入

口径（沿用 AJ 批次）：非保护、未合 beta、相对 beta 仅含 `reports/`、`merge-tree` 无冲突、报告内有冒烟节。逐支一次 `--no-ff`。

### 4.1 实际合入（2 支）

| 源支 | head(12) | beta 前/后 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---:|---|---|---|
| `fix/merge-colab-batch-aj-20261219` | `7439c9d32210` | 1/0 | rc=0 | 有 | `881ab5b` |
| `fix/cleanup-colab8-20261219` | `5a67c33e973d` | 2/13 | rc=0 | 有 | `75e4006` |

- 合入后 `beta` 头：`42697c7` → `75e4006`。
- 合后相对 beta 仅新增 2 个报告文件：`reports/merge-colab-batch-aj-20261219.md`、`reports/branch-cleanup-colab8-20261219.md`。

### 4.2 no-op / 跳过 / 保留

| 源支 | head(12) | 原因 |
|---|---|---|
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 已是 beta 祖先（no-op）；供 PR 保护，不合不删 |
| `colab-lab-backup-20261207` | `3b04c7892fa3` | 已是 beta 祖先（no-op）；备份保护 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | merge-tree 冲突：`reports/cleanup-colab5-20261219.md`（与已合原支同文件重复），按规则跳过 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 纯报告且有冒烟节，但 cleanup 报告列为在飞/供 PR 6544（映射未证实）保护，不合不删 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 备份支，保护 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 纯报告但无冒烟节，保留（investigate 口径） |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 纯报告但无冒烟节，保留（investigate 口径） |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 含代码/测试改动，非报告支，保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 一次性凭据探针记录，非 `reports/`，保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 含代码/测试改动，非报告支，保留 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 含测试改动，非纯报告支，保留 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 含测试改动，非纯报告支，保留 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 含代码/测试改动，非报告支，保留 |

## 5. 合后验证与冒烟

修改模块：本批仅报告 docs，无生产代码模块改动；仍真跑 cred 相关测试与 CLI 关键路径，不仅 unit/build。

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 13.91s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/colab-merge-ak-2048b/vault-smoke/vault.json \
    --key-file /tmp/colab-merge-ak-2048b/vault-smoke/key.bin init
仓库已就绪：/tmp/colab-merge-ak-2048b/vault-smoke/vault.json
密钥来源：/tmp/colab-merge-ak-2048b/vault-smoke/key.bin
rc=0

$ ... put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
rc=0

$ ... get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
rc=0

$ ... list
smoke-entry              2026-12-19T13:13:34Z  {"env": "smoke"}
rc=0

$ ... doctor
[ok   ] config_dir         /tmp/colab-merge-ak-2048b/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/colab-merge-ak-2048b/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/colab-merge-ak-2048b/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "9962be6824ce3dcc"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 102 passed；CLI init/put/get/list/doctor 全 `rc=0`；真调用关键路径，非仅 unit）。

## 6. beta 推送（仅 1 次）

```text
$ git push --dry-run origin HEAD:beta
   42697c7..75e4006  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
   42697c7..75e4006  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
75e40065561f709ab26fad07146e9d738a89f2b0  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次 beta 推送；`main` 未动（`2f16d16`）。

## 7. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/merge-colab-batch-aj-20261219    deleted  DELETE_RC=0
fix/cleanup-colab8-20261219          deleted  DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 删除后 `ls-remote --heads`：22 → **20 支**。
- 未删除：`main`、`beta`、备份支、供 PR 保护支、冲突跳过支、无冒烟节支、代码/测试支。

## 8. 结算

- 合入：2 支（AJ、cleanup8，均为报告支，0 冲突）。
- beta 推送：PASS（仅 1 次，`42697c7..75e4006`）。
- pytest：PASS（102 passed，rc=0）。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：2/2 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-ak-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 9. 新问题

- 无阻塞性新问题。
- 非阻塞观察：`fix/cleanup-colab5-20261219-fresh` 与已合 `fix/cleanup-colab5-20261219` 修改同一报告文件，merge-tree 冲突，本轮继续跳过；建议后续只保留一支或人工取较新版本。
- 非阻塞观察：`fix/colab-beta-main-audit-20261218` 与 4 个 `investigate/*` 纯报告支无冒烟节，本轮未合，保留待后续处理。
- 非阻塞观察：`fix/colab-beta-main-align2-20261219`、`fix/colab-beta-promote-integrate2-20261219` 被列为在飞/供 PR 保护，本 lane 未动。
- 非阻塞观察：会话迁移后指定隔离路径无 `.git`，恢复包 `work.patch`/`untracked.txt` 均为 0 字节；已在 `/work/colab-merge-ak-2048b-iso` 重建完整 clone 继续。

MERGE-COLAB-AK-DONE
