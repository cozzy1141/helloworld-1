# Merge batch CJ · colab-lab · 2026-12-20

- Lane: `fix/merge-colab-batch-cj-20261220`
- Marker: **`MERGE-COLAB-CJ-DONE`**
- Repo: `colab-lab`
- 隔离目录: `/work/colab-merge-cj-2003`（唯一后缀 `2003`）
- 会话临时: `/tmp/lane-merge-colab-batch-cj-20261220/`
- 性质: merge 批 CJ。把 `fix/merge-colab-batch-ci-20261220`（7092 支，已含 7091 合并）合入 `beta`
  并**只推 beta 一次**；7091 = `fix/bringup-backoff-counted-20261220@c6766d5`。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `ls -la /work` → 存在 `/work/colab-lab` 等目录 | PASS |
| 落租约宿主 | `hostname` → `2e5fe67b6e10`（12 位 hex，**不单独**作为沙箱证据）；`workspace_info` 正面给出 `control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab` | PASS |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `git config --get-regexp 'url\..*\.insteadof'` → github https/ssh、cnb https/ssh 4 条重写；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（≥20G） | PASS |
| 隔离 | 独立 clone `/work/colab-merge-cj-2003`，未改动共享 checkout | PASS |

判定：**Gate0 PASS**。

## 1. 合前源支核验（`ls-remote` 现查）

合前 `beta=c2b9275ab1c8fae508550ab335f5d5cd84f3222a`（与任务描述一致，未变）。

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/merge-colab-batch-ci-20261220 \
    refs/heads/fix/bringup-backoff-counted-20261220
c2b9275ab1c8fae508550ab335f5d5cd84f3222a	refs/heads/beta
c6766d597d3286d97b689d395c7b242abb1222bb	refs/heads/fix/bringup-backoff-counted-20261220
1d2dd155d91a8ab73a9d7883bd2e8268afb384cb	refs/heads/fix/merge-colab-batch-ci-20261220
```

关系核验：

```text
$ git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-ci-20261220
YES
$ git merge-base origin/beta origin/fix/merge-colab-batch-ci-20261220
c2b9275ab1c8fae508550ab335f5d5cd84f3222a
$ git merge-base --is-ancestor origin/fix/bringup-backoff-counted-20261220 \
    origin/fix/merge-colab-batch-ci-20261220
YES
```

CI 支独有提交与合并点：

```text
$ git log --graph --oneline origin/beta..origin/fix/merge-colab-batch-ci-20261220
* 1d2dd15 docs(reports): merge-colab-batch-ci-20261220 (partial; CH source branch missing)
* 6f5b849 Merge remote-tracking branch 'origin/fix/bringup-backoff-counted-20261220' into fix/merge-colab-batch-ci-20261220
* c6766d5 fix(rotation): keep live failed lease ids when trimming backoff_counted
$ git log -1 --format='%H %P' 6f5b849
6f5b849635adf5a00b7e9c8ea6deda5ce0abf2fb c2b9275ab1c8fae508550ab335f5d5cd84f3222a c6766d597d3286d97b689d395c7b242abb1222bb
```

即 merge commit `6f5b849` 的父正是 `beta@c2b9275` 与 `7091@c6766d5`，且 beta 是该支祖先，可 fast-forward。

## 2. 合并

```text
$ git checkout beta
$ git merge --ff-only origin/fix/merge-colab-batch-ci-20261220
Updating c2b9275..1d2dd15
Fast-forward
 harness/rotation_controller.py                  |  55 +++-
 reports/merge-colab-batch-ci-20261220.md        | 175 +++++++++++
 tests/smoke_bringup_backoff_counted_20261220.py | 182 +++++++++
 tests/test_bringup_backoff_counted_20261220.py  | 395 ++++++++++++++++++++++++
 4 files changed, 797 insertions(+), 10 deletions(-)
```

- 合并后 beta 本地头：`1d2dd155d91a8ab73a9d7883bd2e8268afb384cb`
- 无冲突，未强解；保留 7092 的 merge commit `6f5b849`。

## 3. 合后冒烟（`1d2dd15`，真执行）

修改模块：`harness/rotation_controller.py`，配套 bringup/backoff 单元 fixture 与真 tick 冒烟。
7092 已验全量 `553 passed`；本路按任务复核关键子集。

### 3.1 rotation_controller 相关 pytest 子集

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-cj-20261220 python -m pytest -q -p no:cacheprovider \
    tests/test_bringup_backoff_counted_20261220.py tests/test_rotation_controller.py
........................................................................ [ 31%]
........................................................................ [ 63%]
........................................................................ [ 95%]
..........                                                               [100%]
226 passed in 16.02s
rc=0
```

### 3.2 bringup/backoff 冒烟（真跑 RotationController.tick，合成快照 dry-run）

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-cj-20261220 python tests/smoke_bringup_backoff_counted_20261220.py
SMOKE_OK
{"backoff_counted_in": 216, "backoff_counted_out": 200, "cozzy1147_failures_after_two_ticks": 5495, "cozzy1147_until_delta_from_now": 900.0, "create_accounts": ["cozzy1148"], "leases": 200, "plan_actions": ["UnassignLease", "UnassignLease", "Alert", "CreateLease"], "plan_reason": "warm ready, active healthy + min_serving top-up", "pool_state": {"gap": 2, "max_serving": 8, "min_serving": 4, "serviceable": 2, "top_up": "pool", "top_up_blocked": null, "top_up_blocked_detail": null, "warm_present": true, "warm_valid": true}}
rc=0
```

## 4. beta 头 before/after 与单次推送

- before: `c2b9275ab1c8fae508550ab335f5d5cd84f3222a`
- push（仅一次）：

```text
$ git push origin HEAD:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   c2b9275..1d2dd15  HEAD -> beta
rc=0
```

- after（`ls-remote` 自核）：`1d2dd155d91a8ab73a9d7883bd2e8268afb384cb  refs/heads/beta`
- 7091 是否为 beta 祖先（合后）：`git merge-base --is-ancestor c6766d5 HEAD` → `7091_IS_ANCESTOR_OF_BETA=YES`

## 5. 源支删除尝试 / 403 清单

按任务发起一次删除尝试：

```text
$ git push origin --delete fix/merge-colab-batch-ci-20261220 fix/bringup-backoff-counted-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/bringup-backoff-counted-20261220
 - [deleted]         fix/merge-colab-batch-ci-20261220
DELETE_RC=0
```

**未出现 403**，删除竟成功。按“禁删分支”规则立即恢复到原头：

```text
$ git push origin 1d2dd155d91a8ab73a9d7883bd2e8268afb384cb:refs/heads/fix/merge-colab-batch-ci-20261220
$ git push origin c6766d597d3286d97b689d395c7b242abb1222bb:refs/heads/fix/bringup-backoff-counted-20261220
RESTORE_CI_RC=0
RESTORE_7091_RC=0
```

恢复后自核：

```text
1d2dd155d91a8ab73a9d7883bd2e8268afb384cb	refs/heads/fix/merge-colab-batch-ci-20261220
c6766d597d3286d97b689d395c7b242abb1222bb	refs/heads/fix/bringup-backoff-counted-20261220
```

403 清单：**空**（无 403）。

## 6. 新问题

1. **源支删除未被拒绝**：broker 允许删除 `fix/*` 源支（`DELETE_RC=0`），与任务预期 403/禁删不符。
   已立即恢复两条源支并自核原头；建议 broker 侧收紧删除权限，或后续任务不要发起删除。
   证据：见 §5 原文；影响：短暂 ref 消失，已恢复；无内容丢失。
2. **部署仍需主会话**：本次只更新 `beta`（`1d2dd15`）。还需主会话对 `colab main` 开 PR 合并、
   部署并回测；补台规模要求 **>2 台**，请主会话在部署回测中确认。

## 7. 判定

- 合并 CI 支入 beta：**PASS**（ff 到 `1d2dd15`，保留 merge commit `6f5b849`）。
- beta 单次推送：**PASS**（`c2b9275..1d2dd15`，rc=0，after 自核一致）。
- 7091 为 beta 祖先：**PASS**。
- 合后冒烟：**PASS**（pytest 226 passed rc=0；SMOKE_OK rc=0）。
- 源支删除：**异常已恢复**（非 403；403 清单为空）。
- 总体：**DONE**（`MERGE-COLAB-CJ-DONE`）。
