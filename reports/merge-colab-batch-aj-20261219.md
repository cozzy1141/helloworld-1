# MERGE-COLAB-AJ-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-aj-20261219`
- Marker：`MERGE-COLAB-AJ-DONE`
- 目标：`beta`（合入前 `e2e1ddd2b39b0738b6c95deb98df6ffd8fa4c941`；合入后 `42697c703c279ef0b04154c86f7ad1cd3f0d34f9`）
- 隔离目录：`/work/colab-merge-aj-2018c`（唯一后缀 `2018c`，独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/lane-merge-colab-aj-2018c/`
- 仓库：`stickland1101/colab-lab`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 主机名 | `b0f0ce00f784`（12 位 hex，**不单独作为沙箱证明**） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS（经 broker，非匿名直连） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` | PASS |
| credential helper | `!cred-git-helper`（凭据走 capability 通路，未读取/回显任何凭据值） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 103G | PASS（≥20G） |
| 隔离 clone | `git clone <broker-url> /work/colab-merge-aj-2018c` | PASS |

结论：Gate0 **PASS**，未 BLOCKED。全程未匿名克隆私仓，未把 12 位 hex 主机名单独当沙箱证明。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/main
e2e1ddd2b39b0738b6c95deb98df6ffd8fa4c941  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main

$ git ls-remote origin refs/heads/fix/merge-colab-batch-ai-20261219 \
    refs/heads/fix/merge-colab-batch-ah-20261219 refs/heads/fix/cleanup-colab6-20261219
（空；RC=0，远端无这些 ref）
```

## 3. 任务列名项逐支核对

| 项 | 分支/证据 | 祖先核 | 处置 |
|---|---|---|---|
| 6623 `merge-AI` | `fix/merge-colab-batch-ai-20261219` 远端无 ref；beta 基线 `e2e1ddd` 即 `MERGE-COLAB-AI-DONE` 结算提交 | `e2e1ddd` 是 beta 头（rc=0） | **no-op**：内容已在 beta |
| 6618 `AH` | `fix/merge-colab-batch-ah-20261219` 远端无 ref；beta 含 `fffd157`（batch AH; 6608; colab mirror missing-image fix） | `git merge-base --is-ancestor fffd157 origin/beta` → rc=0 | **no-op**：内容已在 beta |
| 6610 `cleanup6` | `fix/cleanup-colab6-20261219` 远端无 ref；beta 含 `a0a8d4c`（batch AI; 6610）与 `e5e3f23`（cleanup6 报告头） | `a0a8d4c`、`e5e3f23` 均为 beta 祖先（rc=0） | **no-op**：内容已在 beta |

## 4. 已结算待合报告支扫描与合入

口径：非保护、未合 beta、相对 beta 仅含 `reports/` 文件、`merge-tree` 无冲突、报告内有冒烟节。逐支一次 `--no-ff`。

### 4.1 实际合入（5 支）

| 源支 | head(12) | 独有/落后 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---:|---|---|---|
| `fix/merge-colab-batch-n-20261219` | `b9f72af81fd9` | 1/70 | rc=0 | 有（4 处） | `2c296b7` |
| `fix/branch-audit-colab-20261219` | `041767715af9` | 1/130 | rc=0 | 有（2 处） | `c1901a5` |
| `fix/branch-cleanup-colab-3-20261219` | `b5f89e71c904` | 2/31 | rc=0 | 有（2 处） | `d9481a5` |
| `fix/cleanup-colab5-20261219` | `e07569952d83` | 1/26 | rc=0 | 有（2 处） | `9030da7` |
| `fix/colab-beta-main-align-20261218` | `4bd50ccc4faa` | 2/104 | rc=0 | 有（15 处） | `42697c7` |

- 5 支相对 beta 均只新增 `reports/*.md`（`git diff --name-status origin/beta...<head>` 无代码/测试改动）。
- `cleanup5` 的报告文件与 beta 既有 `fix/cleanup-colab5-20261219-v2` 合入内容相同，merge 后树无变化但仍形成合并提交。
- 合入后 `beta` 头：`e2e1ddd` → `42697c7`。

### 4.2 no-op / 跳过 / 保留

| 源支 | head(12) | 原因 |
|---|---|---|
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 已是 beta 祖先；且 cleanup5 报告列为「供 PR 保护」，保留 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | cleanup5 报告列为「在飞/供 PR 保护」，不合不删 |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | merge-tree 冲突：`CONFLICT (content): Merge conflict in reports/cleanup-colab5-20261219.md`（与已合原支同文件重复），按规则跳过 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | 纯报告但无冒烟节，保留 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | 纯报告但无冒烟节，保留 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | 纯报告但无冒烟节，保留 |
| `fix/colab-integration-20261215` | `fe0f1034f42a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215` | `174af7ac688a` | 含代码/测试改动，非报告支，保留 |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd` | 含代码/测试改动，非报告支，保留 |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb2` | 含代码/测试改动，非报告支；merge-tree 另有冲突，保留 |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b` | 含测试改动，非纯报告支，保留 |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96` | 含测试改动，非纯报告支，保留 |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 含代码/测试改动，非报告支，保留 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 一次性凭据探针记录，非 `reports/`，保留 |
| `colab-lab-backup-20261207-local` | `e8c3c395f1bc` | 备份支，保留 |

## 5. 合后验证与冒烟

修改模块：本批仅报告 docs，无生产代码模块改动；仍真跑 cred 相关测试与 CLI 关键路径，不仅 unit。

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 6.79s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/lane-merge-colab-aj-2018c/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-aj-2018c/vault-smoke/key.bin init
仓库已就绪：/tmp/lane-merge-colab-aj-2018c/vault-smoke/vault.json
密钥来源：/tmp/lane-merge-colab-aj-2018c/vault-smoke/key.bin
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
smoke-entry              2026-12-19T12:38:06Z  {"env": "smoke"}
rc=0

$ ... doctor
[ok   ] config_dir         /tmp/lane-merge-colab-aj-2018c/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/lane-merge-colab-aj-2018c/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/lane-merge-colab-aj-2018c/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "9a5a4f3415cf7cf6"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 102 passed；CLI init/put/get/list/doctor 全 `rc=0`；真调用关键路径，非仅 unit）。

## 6. beta 推送（仅 1 次）

```text
$ git push --dry-run origin HEAD:beta
   e2e1ddd..42697c7  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   e2e1ddd..42697c7  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
42697c703c279ef0b04154c86f7ad1cd3f0d34f9  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次 beta 推送；`main` 未动（`2f16d16`）。

## 7. 源支删除尝试（合后）

逐支先 `ls-remote` 核头后再删，每支只尝试一次：

```text
fix/merge-colab-batch-n-20261219            deleted  DELETE_RC=0
fix/branch-audit-colab-20261219             deleted  DELETE_RC=0
fix/branch-cleanup-colab-3-20261219         deleted  DELETE_RC=0
fix/cleanup-colab5-20261219                 deleted  DELETE_RC=0
fix/colab-beta-main-align-20261218          deleted  DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 未删除：保护/PR 支、冲突跳过支、无冒烟节支、代码支、备份支。

## 8. 结算

- 合入：5 支（均为报告支，0 冲突），另有 3 个任务列名项为 no-op（内容已在 beta）。
- beta 推送：PASS（仅 1 次，`e2e1ddd..42697c7`）。
- pytest：PASS（102 passed，rc=0）。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：5/5 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-aj-20261219` 为「已结算待合」，待后续批次合入 `beta`。

## 9. 新问题

- 无阻塞性新问题。
- 非阻塞观察：`fix/cleanup-colab5-20261219-fresh` 与已合 `fix/cleanup-colab5-20261219` 修改同一报告文件，merge-tree 冲突，本轮跳过；建议后续只保留一支或人工取较新版本。
- 非阻塞观察：`fix/colab-beta-main-audit-20261218` 与 4 个 `investigate/*` 纯报告支无冒烟节，本轮未合，保留待后续处理。
- 非阻塞观察：`fix/colab-beta-main-align2-20261219`、`fix/colab-beta-promote-integrate2-20261219` 被 cleanup5 报告标为在飞/供 PR 保护，本 lane 未动。

MERGE-COLAB-AJ-DONE
