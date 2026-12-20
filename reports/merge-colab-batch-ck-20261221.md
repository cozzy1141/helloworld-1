# Merge batch CK · colab-lab · 2026-12-21 (run 2026-12-20T16:41Z)

- Lane: `fix/merge-colab-batch-ck-20261221`
- Marker: **`MERGE-COLAB-CK-DONE`**
- Repo: `colab-lab`
- 隔离目录: `/work/colab-lab-merge-ck-0018`（唯一后缀 `0018`）
- 会话临时: `/tmp/colab-merge-ck-0018/`
- 性质: merge 批 CK。核 `beta` 头与源支存在；核 Kaggle shaping（账本记 `1234619` 待合）
  与 `7074` kaggle-push 是否已 beta 祖先；把唯一待合的上一批报告支
  `fix/merge-colab-batch-cj-20261220@8ddc2e9` 合入 `beta` 并只推一次。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `ls -la /work` → 存在 `/work/colab-lab` 等目录 | PASS |
| 落租约宿主 | `hostname` → `e20560505640`（12 位 hex，**不单独**作为沙箱证据）；`workspace_info` 正面给出 `control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab` | PASS |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `git config --get-regexp insteadOf` → github https/ssh、cnb https/ssh 4 条重写；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥20G） | PASS |
| 隔离 | broker URL 独立 clone `/work/colab-lab-merge-ck-0018`，未改动共享 checkout | PASS |

判定：**Gate0 PASS**。

## 1. 合前源支核验（`ls-remote` 现查）

```text
$ git ls-remote origin refs/heads/beta
1d2dd155d91a8ab73a9d7883bd2e8268afb384cb	refs/heads/beta
$ git ls-remote origin refs/heads/fix/merge-colab-batch-cj-20261220
8ddc2e93fb6b241fdaebdffac6a708c045abefb4	refs/heads/fix/merge-colab-batch-cj-20261220
$ git ls-remote origin | grep -i shaping
（0 行）
```

合前 `beta=1d2dd155d91a8ab73a9d7883bd2e8268afb384cb`。

| 项 | ls-remote | 与 beta 关系 | 独有提交 | 变更文件 | 处置 |
|---|---|---|---|---|---|
| 源支 `fix/merge-colab-batch-cj-20261220` | `8ddc2e93fb6b` | beta 是其祖先（可 ff） | 1（`8ddc2e9`） | `reports/merge-colab-batch-cj-20261220.md` | 合入 |
| Kaggle shaping `1234619` | shaping 支 **0 行**（不存在） | **已是 beta 祖先** | 0 | 0 | no-op，不合 |
| `7074` kaggle-push | 支已删 | **已是 beta 祖先**（`c2b9275`） | 0 | 0 | no-op，不合 |

### 1.1 源支 cj 祖先/独有/冲突预判

```text
$ git merge-base origin/beta 8ddc2e9
1d2dd155d91a8ab73a9d7883bd2e8268afb384cb
$ git merge-base --is-ancestor origin/beta 8ddc2e9; echo $?
0
$ git log --oneline origin/beta..8ddc2e9
8ddc2e9 docs(reports): merge-colab-batch-cj-20261220
$ git merge-tree --write-tree origin/beta 8ddc2e9
cecd579d29af8ef613806473655ab0f9db237295
rc=0
$ git diff --stat 1d2dd15..8ddc2e9
 reports/merge-colab-batch-cj-20261220.md | 166 +++++++++++++++++++++++++++++++
 1 file changed, 166 insertions(+)
```

无冲突（merge-tree rc=0），纯报告变更，可合。

### 1.2 Kaggle shaping `1234619`

- 账本条目对应的支名据 `reports/branch-audit-colab-20261219.md:88`
  为 `fix/kaggle-shaping-conflict-20261218@1234619fed8e`。
- 现查 `ls-remote | grep -i shaping` **0 行**：远端正无 shaping 支（此前 cleanup 已删）。
- 对象仍在且已合：

```text
$ git cat-file -t 1234619
commit
$ git log -1 --format='%H %s' 1234619
1234619fed8e63be41e74de9b91cb4c39f7cb051 docs(kaggle-stagger): shaping conflict report + marker KAGGLE-SHAPING-CONFLICT-DONE
$ git merge-base --is-ancestor 1234619 origin/beta; echo $?
0
```

结论：`1234619_IS_ANCESTOR_OF_BETA=YES`。账本“真待合”在当前远端状态**不可复现**：
无支可合，内容已在 beta，按 no-op 处理，不用其它支冒充。

### 1.3 `7074` kaggle-push

`7074` 是 lane 号（kaggle-push-silence），其合入提交在 beta：

```text
$ git log -1 --format='%H %P %s' c2b9275
c2b9275ab1c8fae508550ab335f5d5cd84f3222a 36fc69a3467bbd5863a84a4b51771d03d7dcc667 d905f6889f5502658abcf653dc56f66a106e46fc Merge fix/kaggle-push-silence-20261220 into beta (no-ff; PLAN§3)
$ git merge-base --is-ancestor c2b9275 origin/beta; echo $?
0
```

`7074_IS_ANCESTOR_OF_BETA=YES`（第二父 `d905f68` 即 kaggle-push-silence 报告支头）。

## 2. 合并

从 `origin/beta`（`1d2dd15`）开本支，ff 合入 cj 报告支：

```text
$ git checkout -b fix/merge-colab-batch-ck-20261221 origin/beta
$ git merge --ff-only 8ddc2e9
Updating 1d2dd15..8ddc2e9
Fast-forward
 reports/merge-colab-batch-cj-20261220.md | 166 +++++++++++++++++++++++++++++++
 1 file changed, 166 insertions(+)
```

- 合并后头：`8ddc2e93fb6b241fdaebdffac6a708c045abefb4`
- 无冲突，未强解；shaping / 7074 无 ref 可合（已祖先），不伪造合并提交。

## 3. 合后冒烟（`8ddc2e9`，真执行）

改动仅 `reports/merge-colab-batch-cj-20261220.md`（纯报告），无代码模块变更；
对任务点名的 shaping / kaggle-push 相关测试真跑：

```text
$ TMPDIR=/tmp/colab-merge-ck-0018 python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_push_silence_20261220.py
......                                                                   [100%]
6 passed in 1.52s
rc=0
```

三态判定：

| 项 | 判定 | 依据 |
|---|---|---|
| shaping / kaggle-push 相关 pytest | **PASS** | 6 passed，rc=0 |
| 控制器关键路径 | **N/A** | 本批无代码变更（仅 reports/*.md），无可启动的修改模块 |
| 合并冲突 | **PASS** | merge-tree rc=0，ff 合并 |

## 4. beta 头 before/after 与单次推送

- before: `1d2dd155d91a8ab73a9d7883bd2e8268afb384cb`
- 首次尝试（瞬时 502，未变更任何 ref）：

```text
$ git push origin 8ddc2e9:beta
fatal: unable to access '...colab-lab.git/': The requested URL returned error: 502
PUSH_RC=128
$ git ls-remote origin refs/heads/beta   # 重试
1d2dd155d91a8ab73a9d7883bd2e8268afb384cb	refs/heads/beta
```

- 成功推送（仅一次）：

```text
$ git push origin 8ddc2e93fb6b241fdaebdffac6a708c045abefb4:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   1d2dd15..8ddc2e9  8ddc2e93fb6b241fdaebdffac6a708c045abefb4 -> beta
PUSH_RC=0
```

- after（`ls-remote` 自核）：`8ddc2e93fb6b241fdaebdffac6a708c045abefb4  refs/heads/beta`

## 5. 源支删除尝试 / 403 清单

按任务发起一次删除尝试：

```text
$ git push origin --delete fix/merge-colab-batch-cj-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-cj-20261220
DELETE_RC=0
```

**未出现 403**（与“禁删”预期不符）。按守则立即恢复原头：

```text
$ git push origin 8ddc2e93fb6b241fdaebdffac6a708c045abefb4:refs/heads/fix/merge-colab-batch-cj-20261220
RESTORE_RC=0
$ git ls-remote origin refs/heads/fix/merge-colab-batch-cj-20261220
8ddc2e93fb6b241fdaebdffac6a708c045abefb4	refs/heads/fix/merge-colab-batch-cj-20261220
```

403 清单：**空**。shaping 支本就不存在，无可删；`7074` 支亦已不存在。

## 6. 新问题

1. **账本 shaping 条目陈旧**：账本记 `1234619` 真待合，但远端无 shaping 支，且
   `1234619` 已是 beta 祖先（rc=0）。现象：条目不可复现；证据：§1.2；
   影响：该条永久 no-op，易被误当待合；建议：executor 更新账本或标注已合。
2. **源支删除未被拒绝**：broker 允许删除 `fix/*`（`DELETE_RC=0`），与“禁删/403”预期不符；
   已立即恢复并自核。证据：§5；影响：短暂 ref 消失，已恢复；建议 broker 收紧删除权限。
3. **`fix/merge-colab-batch-cg-20261220` 仍未合**：其头 `d61a917` 仅是对 CF 报告的
   5 行修正（`reports/merge-colab-batch-cf-20261220.md`），与本次 beta 更新无冲突，
   本批未指定，未动；建议后续批次处理。

## 7. 判定

- 源支核验（beta 头 / cj 存在 / shaping 不存在）：**PASS（shaping 记为 no-op）**
- 祖先/独有/冲突预判：**PASS**（merge-tree rc=0，纯报告）
- 合并入 beta：**PASS**（ff `1d2dd15` → `8ddc2e9`）
- beta 单次推送：**PASS**（`1d2dd15..8ddc2e9`，rc=0，after 自核一致）
- `1234619` shaping 为 beta 祖先：**PASS**（no-op）
- `7074` kaggle-push 为 beta 祖先：**PASS**
- 合后冒烟：**PASS**（6 passed rc=0；控制器路径 N/A，无代码变更）
- 源支删除：**异常已恢复**（非 403；403 清单为空）
- 总体：**DONE**（`MERGE-COLAB-CK-DONE`）
