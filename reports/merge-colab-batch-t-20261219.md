# MERGE-COLAB-BATCH-T 结算报告（20261219）

- 车道：`fix/merge-colab-batch-t-20261219`
- 仓库：`colab-lab`
- 目标：`beta`（bridge/colab 目标支）
- 隔离工作目录：`/tmp/merge-colab-batch-t-20261219-01a28ca8/repo`（全史隔离克隆，唯一后缀 `20261219-01a28ca8`）
- 会话临时目录：`/tmp/merge-colab-batch-t-20261219-01a28ca8`
- 执行时间：2026-12-19（容器时钟）

## Gate0 / 环境预检

- `hostname` 非 `hcss-ecs-47d5`，但正面核验：`/work` 存在（`drwxr-xr-x`）、可写（`test -w /work` 通过）。Gate0 通过。
- 磁盘：`/work` 与 `/tmp` 可用约 `103G`，高于 20G 下限。
- 凭据：沿用已注入的 broker `insteadOf` rewrite + `credential.helper`；本报告不记录任何凭据值。
- 开工 `ls-remote`：beta=`f02a3ca`，6486 支=`d13a471`，main=`3330570`。

## 逐支核验与处置

### 6486 `fix/colab-promote-verify-20261219@d13a471`：已合入

- `ls-remote` 头：`d13a4716110df0b0aa85ef2f203558e5c85d49c6`，与任务给定一致。
- 祖先核验（全史）：非 beta 祖先；merge-base=`fb05771`；`rev-list --left-right --count beta...支` => `10  2`（beta 独有 10 / 支独有 2：`05b1aba`、`d13a471`）。
- 支相对 merge-base 的 diff：仅 `reports/colab-promote-verify-20261219.md`（+149），纯报告，无代码/测试/配置变更。
- 冒烟节查收：报告含「## 冒烟」节（pytest 关键集 + CLI `--help`），不缺冒烟。
- 冲突预判：`git merge-tree --write-tree origin/beta origin/fix/colab-promote-verify-20261219` => rc=0，tree `d47c7ab`，无冲突。

### 6471 `fix/merge-colab-batch-s-20261219`：跳过（核不到）

- 全史克隆 `ls-remote --heads` 与本地 refs 均无该支；远端不存在，无法核头。
- 旁证：beta 头 `f02a3ca` 即 `MERGE-COLAB-BATCH-S-DONE` 结算提交（其工作已合入 beta），源支早已删除。
- 处置：no-op，入清理清单（已删除，无需再删）。按要求核不到即跳过并如实报告。

## 合并与推送（beta 仅一次）

```text
$ git merge --no-ff --no-edit -m "merge: fix/colab-promote-verify-20261219@d13a471 into beta (batch T)" origin/fix/colab-promote-verify-20261219
Merge made by the 'ort' strategy.
 reports/colab-promote-verify-20261219.md | 149 ++++++++++++++++++++++++++++++++
 1 file changed, 149 insertions(+)
MERGE_RC=0
# 合并提交 07a996dcb92e8fa771cbe559b52411c61cfd8df4

$ git diff --stat origin/beta beta
 reports/colab-promote-verify-20261219.md | 149 ++++++++++++++++++++++++++++++++
 1 file changed, 149 insertions(+)

$ git push origin beta:beta
   f02a3ca..07a996d  beta -> beta
PUSH_RC=0
```

推后 `ls-remote`：`07a996dcb92e8fa771cbe559b52411c61cfd8df4  refs/heads/beta`。`main` 未推未动，未 force，未部署。

## 冒烟（合后目标头 `07a996d`）

判定：**PASS**（pytest 与真 CLI 均 rc=0）。

聚焦 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.81s
PYTEST_RC=0
```

真 CLI 执行（`COLAB_LAB_CONFIG=/tmp/merge-colab-batch-t-20261219-01a28ca8/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/merge-colab-batch-t-20261219-01a28ca8/credtest/vault.json
密钥来源：/tmp/merge-colab-batch-t-20261219-01a28ca8/credtest/master.key
RC_INIT=0

$ python3 harness/cred.py put demo/smoke --from-file ../secret.txt
已写入 demo/smoke
RC_PUT=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC_GET=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T05:01:08Z  {}
RC_LIST=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/merge-colab-batch-t-20261219-01a28ca8/credtest 权限 0o700
[ok   ] master_key        /tmp/merge-colab-batch-t-20261219-01a28ca8/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/merge-colab-batch-t-20261219-01a28ca8/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "274500cfe64f0857"}
[ok   ] entry:demo/smoke  解密通过
RC_DOCTOR=0
```

冒烟含真 CLI 调用（非仅 unit/build）。

## 源支删除尝试与结果

```text
$ git push origin --delete fix/colab-promote-verify-20261219
 - [deleted]         fix/colab-promote-verify-20261219
DEL_RC=0
```

`fix/merge-colab-batch-s-20261219`（6471）：远端本就不存在，已删除，无需操作。删除后 `ls-remote` 复核两 ref 均为空。

## 判定（三态）

- 6486 合并：**PASS**（无冲突，合后树仅 +1 报告文件）。
- pytest 关键集：**PASS**（15 passed）。
- CLI 真启动冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 6471：**UNKNOWN**（支不存在，无法核头；工作已在 beta）。

## 供 PR e980bed 的定版建议

6486 报告结论：**GO，docs-only**（PR 相对 main 仅新增报告，无代码/测试/配置差异；不部署）。建议：**整提**（merge commit；PR 落后 main 1 个提交，不能 fast-forward，合前再 `ls-remote` 复核 main 未继续前进）。无需 cherry-pick，不建议作废。

## 新问题

- `/work/colab-lab` 为浅克隆，shallow 边界是 `05b1aba`，其父对象缺失，导致在该 checkout 里 `merge-base beta 6486` 误判为无共同祖先。已改用全史隔离克隆核验，结论以全史为准。建议后续车道不要用该 checkout 做祖先判定。
- 6471 源支已不存在（已结算删除），无法核头；属既有状态，非本次引入。

MERGE-COLAB-BATCH-T-DONE
