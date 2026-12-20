# MERGE-COLAB-AM-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-am-20261219`
- Marker：`MERGE-COLAB-AM-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `a390495d6e33`；合入后 `de7c86dd1e95`）
- 隔离目录：`/work/colab-merge-am-2133`（独立 clone，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/colab-merge-am-2133.FEpQvz/`

## 1. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `cc29d19d2091`（12 位 hex，**不单独作为沙箱证明**；证据为 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` + `/work` 租约目录 + 隔离 clone + broker remote） | 记录 |
| `/work` | 存在 | PASS |
| `/work/colab-lab` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`） | PASS（非匿名直连） |
| 磁盘 | `df -h /work` → overlay 108G，可用约 101G（≥ 20G） | PASS |
| 隔离 clone | `git clone https://code.stickland.top/.../colab-lab.git /work/colab-merge-am-2133` → `rc=0`；`--is-shallow-repository` = `false` | PASS |

- 凭据走 capability broker；未读取、未回显任何真实凭据，未匿名克隆私仓。
- 未使用 `--unshallow`、`--no-filter`、`--find-object`。
- 本轮远端访问均 `rc=0`，未遇 broker 522/5xx，无需重试退避。

## 2. 合并前核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/cleanup-colab9-20261219 \
    refs/heads/fix/merge-colab-batch-al-20261219
a390495d6e33d810c608d667327bce8f4acae87c  refs/heads/beta
6560701771b2fe407cb0dc1f3cc324298f96bdda  refs/heads/fix/cleanup-colab9-20261219
fc9cf739442cdb548d1c919aa67a22be38586bae  refs/heads/fix/merge-colab-batch-al-20261219
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 两支均非 `beta` 祖先：`git merge-base --is-ancestor <tip> origin/beta` → `rc=1`。
- `git merge-tree --write-tree origin/beta <tip>`：cleanup9 `rc=0`（tree `7603cb75e156`）、AL `rc=0`（tree `4e481fe111b4`），无冲突。

## 3. 逐支核对与处置

### 3.1 实际合入（2 支）

| 源支 | head(12) | beta 祖先 | 净改动 | merge-tree | 冒烟节 | 合并提交 |
|---|---|---|---:|---|---|---|
| `fix/cleanup-colab9-20261219` | `6560701771b2` | no | `reports/branch-cleanup-colab9-20261219.md`（+152） | `rc=0` | 有（§5） | `6969d89` |
| `fix/merge-colab-batch-al-20261219` | `fc9cf739442c` | no | `reports/merge-colab-batch-al-20261219.md`（+169） | `rc=0` | 有（§4） | `de7c86d` |

- 合并顺序：cleanup9 → AL（按结算时间旧→新）；均 `--no-ff`，0 冲突。
- `6969d89` 父：`a390495`、`6560701`；`de7c86d` 父：`6969d89`、`fc9cf73`。
- 合入后净改动：2 个报告文件，+321 行，无代码改动。

### 3.2 跳过 / 保留 / no-op

| 源支 | head(12) | 原因 |
|---|---|---|
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d58` | merge-tree 冲突（与已合原支同文件重复），按规则跳过 |
| `fix/colab-beta-main-align2-20261219` | `2ce4126d1066` | 在飞/供 PR 6544（映射未证实），保护不合不删 |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058` | 纯报告但无冒烟节，保留 |
| `investigate/colab-beta-ready-d29ca34-20261215` | `5d11eb1c21ad` | investigate 口径保护，无冒烟节 |
| `investigate/colab-beta-ready-dab7ddf-20261215` | `dd7169da6a49` | investigate 口径保护，无冒烟节 |
| `investigate/colab-deploy-backtest-a336453-20261215` | `59c381031972` | investigate 口径保护，无冒烟节 |
| `investigate/executor-units-verify-20261215` | `a56194f28f7a` | investigate 口径保护，无冒烟节 |
| `fix/colab-beta-promote-integrate2-20261219` | `1205839bc1f8` | 已是 beta 祖先，no-op；PR 6529 保护 |
| `fix/colab-integration-20261215` 等代码/测试支 | — | 非纯报告支，保留人工判 |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c81` | 一次性凭据探针记录，非 `reports/` |
| `fix/provision-auth403-20261218` | `35aed7770be7` | 含代码/测试改动，非报告支 |
| `main`、`beta`、`colab-lab-backup-*` | — | 保护支 |

## 4. 合后验证与冒烟（推 beta 前，`de7c86d`）

修改内容仅 2 个报告 docs，无代码改动；仍真跑 cred/gitcred 相关测试与 CLI 关键路径，不仅 unit/build。

```text
$ python3 -m pytest -q tests/test_cred.py tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_cred_refresh_broker_url_20261217.py tests/test_cred_refresh_resign_20261217.py \
    tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py \
    tests/test_gitcred_renew_socket_provision_20261218.py
........................................................................ [ 70%]
..............................                                           [100%]
102 passed in 83.89s (0:01:23)
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ V=/tmp/colab-merge-am-2133.FEpQvz/vault-smoke/vault.json
$ K=/tmp/colab-merge-am-2133.FEpQvz/vault-smoke/key.bin
$ python3 -m harness cred --vault "$V" --key-file "$K" init
仓库已就绪：/tmp/colab-merge-am-2133.FEpQvz/vault-smoke/vault.json
密钥来源：/tmp/colab-merge-am-2133.FEpQvz/vault-smoke/key.bin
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
smoke-entry              2026-12-19T13:42:57Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault "$V" --key-file "$K" doctor
[ok   ] config_dir         /tmp/colab-merge-am-2133.FEpQvz/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/colab-merge-am-2133.FEpQvz/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/colab-merge-am-2133.FEpQvz/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "c820d276dfc37505"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 102 passed；CLI init/put/get/list/doctor 全 `rc=0`；真调用关键路径，非仅 unit）。纯报告支无代码/前端改动，前端冒烟 N/A。

## 5. beta 推送（仅 1 次）

```text
$ git push --dry-run origin HEAD:beta
   a390495..de7c86d  HEAD -> beta
DRYRUN_RC=0

$ git push origin HEAD:beta
   a390495..de7c86d  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
de7c86dd1e9565ec12fe2c4b01feba37598a5dc3  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
```

- 非 force、仅 1 次实际 beta 推送；`main` 未动（`2f16d16`）。

## 6. 源支删除尝试（合后）

逐支先 `ls-remote` 核头、确认已是 beta 祖先，再删；每支只尝试一次：

```text
fix/cleanup-colab9-20261219          head=6560701771b2  ancestor_rc=0  deleted  DELETE_RC=0
fix/merge-colab-batch-al-20261219    head=fc9cf739442c  ancestor_rc=0  deleted  DELETE_RC=0
```

- **403 清单：空**（无失败、无重试）。
- 删除后 `ls-remote --heads`：20 支（本报告支推送后再 +1）。
- 未删除：`main`、`beta`、备份支、供 PR 保护支、冲突跳过支、无冒烟节支、代码/测试支。

## 7. 结算

- 合入：2 支报告支（cleanup9@`6560701`、AL@`fc9cf73`），0 冲突；`promote-integrate2` 已祖先 no-op。
- beta 推送：PASS（仅 1 次，`a390495..de7c86d`）。
- pytest：PASS（102 passed，rc=0）。
- CLI 真冒烟：PASS（init/put/get/list/doctor 全 rc=0）。
- 源支删除：2/2 rc=0，403 清单空。
- 本报告支 `fix/merge-colab-batch-am-20261219` 为「已结算待合」，待后续批次合入 `beta`；合并后才算最终完成。

## 8. 新问题

- 无阻断性新问题；本轮未发 `blocked` 通知。
- 观察（非阻断）：cleanup9 快照 21 支后又新增 AL 报告支，分支快照存在并发竞态；任何删除前必须重新 `ls-remote` 并重复祖先/保护判定。
- 观察（非阻断）：`fix/cleanup-colab5-20261219-fresh` 仍与已合 `reports/cleanup-colab5-20261219.md` 冲突，建议后续只保留一支或人工取较新版本。
- 观察（非阻断）：`fix/colab-beta-main-align2-20261219` 仍为在飞/供 PR 6544 保护支；`fix/colab-beta-main-audit-20261218` 与 4 个 `investigate/*` 仍无冒烟节，保留待后续处理。
- 观察（非阻断）：`main` 仍是 `beta` 祖先（落后），提升方向为 beta → main。

MERGE-COLAB-AM-DONE
