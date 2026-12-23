# colab-lab beta promote 0918（2026-12-23）

- Lane: `fix/colab-beta-promote-0918-20261223`
- Marker: `COLAB-BETA-PROMOTE-0918-DONE`
- Repo: `colab-lab`
- 审计时刻: 2026-12-23T01:28Z（keeper 快照为 09:20 +08 = 01:20Z）
- 隔离目录: `/work/colab-lab-0918-promote`，日志 `/tmp/keeper0918-colabpromote`
- Gate0: hostname `6e4bc90348a5`（执行面容器，不是控制面 `hcss-ecs-47d5`），`/work` 存在 → PASS，可写。
- 结论先行: **live beta 已完全包含在 main 中（ahead=0），本次代码整提应作废/NO-OP；不要 cherry-pick，也不能 FF。**

## 1. 头与领先/落后

| 项 | 值 | 来源 |
|---|---|---|
| keeper 快照 beta | `6561fa4` | 任务单 09:20 ls-remote |
| keeper 快照 main | `7fd7cee` | 任务单 09:20 ls-remote |
| live beta | `6561fa48487cc8fd69a5d30bfa545a30786ce76f` | 本次 ls-remote |
| live main | `0f0ff76476a23a1c5c912e9fe37801953314c798` | 本次 ls-remote |
| 8212 `fix/merge-colab-next-0848-20261223` | `109024b12fbba4ebc50df8514e54cf52fa2c9166` | 只读核头，未重开内容 |

计数（隔离仓库，完整 commit 图，`--filter=tree:0`，非 shallow）：

| 基线 | main..beta（beta 领先） | beta..main（beta 落后） | 祖先关系 | 可 FF 整提? |
|---|---:|---:|---|---|
| live main `0f0ff76` | **0** | **1** | `0f0ff76` 的父为 `7fd7cee` + `6561fa4`；beta 是 main 祖先 | **否**（main 已在 beta 之上） |
| keeper 快照 main `7fd7cee` | **50** | **0** | `7fd7cee` 是 beta 祖先 | **是**（快照时点） |

- live：`git merge-base --is-ancestor origin/main origin/beta` → rc=1；`... origin/beta origin/main` → rc=0。
- `origin/main` 是 GitHub PR #20（from beta）的 merge commit，第二父正是 `6561fa4`。即 09:20 之后 main 已把 beta 合入。
- keeper 快照的 main 已过期；以 live `0f0ff76` 为准。

## 2. beta 独有载荷清单

### live（相对 `0f0ff76`）
**空**：`git rev-list origin/main..origin/beta` 无输出，0 条。没有待提代码载荷。

### keeper 快照（相对 `7fd7cee`，历史参考）
50 条；最老未提：

- `9f076a6` 2026-12-22T18:49:11Z `fix(rotation): clear stale stagger bypass when rate limit drops floor top-up (RELAY-SUPPLY-THINNING-R2-DONE)`
- 年龄：keeper 快照 01:20Z 时 **6h30m49s**；审计时刻 01:28Z 时 **6h38m57s**。

按来源归纳（快照时点）：
- `merge-colab-next-0818`: instabox-true-lane-check、colab-supply-r6、instabox-executor-canary（beta 头 `6561fa4` 即该批报告）。
- `merge-colab-next-0703`: unicom-canary-verify-r3、kaggle-supply-check。
- merge batch 0303/0418/0518/0603/0633: 各批 relay/supply/rotation/routing/canary 与报告提交。
- promote check/prep、supply watermark、lease supply refill、cred S2 mirror 等报告与修复。

<details>
<summary>50 条完整列表（git log --reverse 7fd7cee..6561fa4）</summary>

```
- 9f076a6 12-22 18:49 fix(rotation): clear stale stagger bypass when rate limit drops floor top-up (RELAY-SUPPLY-THINNING-R2-DONE)
- f0b214d 12-22 19:07 docs(reports): colab beta promote prep check 20261223 (COLAB-BETA-PROMOTE-PREP-DONE)
- ad577ef 12-22 19:22 Merge fix/relay-supply-thinning-r2-20261223 into beta (no-ff; merge-colab-batch-20261223-0303; 8071)
- acbd321 12-22 19:22 Merge fix/colab-beta-promote-prep-20261223 into beta (no-ff; merge-colab-batch-20261223-0303; 8081 report)
- 2ffee60 12-22 19:36 test(cred): add S2 mirror fail-first gates and minimal wiring spec
- ecdad53 12-22 19:46 docs(reports): instabox provider verify successor (pure report; head/marker and canary gaps)
- 23cfe2a 12-22 19:52 fix(rotation): sample relay agents in water level and back off failed creates (LEASE-SUPPLY-REFILL-CLOSURE-DONE)
- b4ada1c 12-22 19:54 docs(reports): merge batch 0303 (MERGE-COLAB-BATCH-0303-DONE)
- 076c607 12-22 19:56 unicom: read-only win acceptance + alignment gap list (UNICOM-TRUE-CANARY-SUCCESSOR-DONE)
- 80051ac 12-22 20:11 fix(rotation): sample supply watermark from real relay agent rows
- c55f119 12-22 20:23 docs(supply): settle watermark alert lane
- 98ec8fe 12-22 20:25 Merge fix/cred-traffic-s2-mirror-gate-20261223 into beta (no-ff; merge-colab-batch-20261223-0418; 8097)
- b90b6eb 12-22 20:25 Merge fix/lease-supply-refill-closure-20261223 into beta (no-ff; merge-colab-batch-20261223-0418; 8103)
- d9e66f0 12-22 20:25 Merge fix/instabox-provider-verify-successor-20261223 into beta (no-ff; merge-colab-batch-20261223-0418; 8104)
- df30ed3 12-22 20:42 feat(canary): executor real-lane fail-first acceptance (checkpoint)
- 6899ca7 12-22 20:54 feat(canary): executor fail-first acceptance + live witness report (INSTABOX-EXECUTOR-CANARY-PREP-DONE)
- 79f57aa 12-22 21:05 feat(routing): measured-input shadow candidate scoring (checkpoint)
- 372384d 12-22 21:11 docs(reports): merge batch 0418 (MERGE-COLAB-BATCH-0418-DONE)
- 814cd34 12-22 21:12 feat(routing): measured-input shadow scoring + real 8101 smoke (UNICOM-ROUTING-SHADOW-DONE)
- f4cfdf9 12-22 21:26 Merge fix/instabox-executor-canary-prep-20261223 into beta (no-ff; merge-colab-batch-20261223-0518; 8120)
- de80fb7 12-22 21:26 Merge fix/supply-watermark-alert-20261223 into beta (no-ff; merge-colab-batch-20261223-0518; 8095)
- cac687b 12-22 21:26 Merge fix/unicom-routing-shadow-20261223 into beta (no-ff; merge-colab-batch-20261223-0518; 8127)
- c183262 12-22 22:00 docs(reports): colab beta promote check 20261223 checkpoint
- 1d7cd6c 12-22 22:21 docs(reports): colab beta promote check 20261223 (COLAB-BETA-PROMOTE-CHECK-DONE)
- 229fef4 12-22 22:29 fix(rotation): active serving lease wins over stale failed lease in bringup backoff
- 65fcbe7 12-22 22:31 docs(supply): settle relay supply r4 bringup backoff facet
- 8e22621 12-22 22:32 docs(supply): point r4 settlement at lane_notify head self-check
- 8b87399 12-22 22:33 docs(reports): merge batch 0518 (MERGE-COLAB-BATCH-0518-DONE)
- 59e72fb 12-22 22:38 docs(reports): unicom canary verify r3 checkpoint [UNICOM-CANARY-VERIFY-R3-WIP]
- 7e3e382 12-22 22:42 docs(reports): unicom canary verify r3 - slice verdict UNKNOWN, preflight alias gap [UNICOM-CANARY-VERIFY-R3]
- 4695eb4 12-22 22:46 Merge fix/colab-beta-promote-check-20261223 into beta (no-ff; merge-colab-batch-20261223-0633; 8146)
- b644a17 12-22 22:46 Merge fix/relay-supply-r4-20261223 into beta (no-ff; merge-colab-batch-20261223-0633; 8156)
- 547fb08 12-22 22:48 docs(reports): merge batch 0633 (MERGE-COLAB-BATCH-0633-DONE)
- f7a82a4 12-22 22:49 docs(reports): merge batch 0603 (MERGE-COLAB-BATCH-0603-DONE)
- b42aa24 12-22 22:49 checkpoint: kaggle supply autostart/backoff/alert facet (Gate0 + baseline)
- fdef0d3 12-22 22:50 Merge origin/beta (547fb08) into merge-colab-batch-20261223-0603 (reconcile concurrent batch 0518/0633)
- e212dde 12-22 22:51 docs(reports): merge batch 0603 reconcile concurrent beta (MERGE-COLAB-BATCH-0603-DONE)
- 930657e 12-22 22:57 fix(kaggle-autostart): treat zombie child as dead; report supply stale-threshold risk
- 4adb53b 12-22 23:13 Merge fix/unicom-canary-verify-r3-20261223 into beta (no-ff; merge-colab-next-0703; 8157)
- 2d34041 12-22 23:13 Merge fix/kaggle-supply-check-20261223 into beta (no-ff; merge-colab-next-0703; 8168)
- a3df4a0 12-22 23:21 checkpoint: instabox true-lane canary pre-check (Gate0, free relay, cred doctor)
- b703e63 12-22 23:24 docs(reports): merge-colab-next-0703 (8157 unicom-canary-verify-r3, 8168 kaggle-supply-check) [MERGE-COLAB-NEXT-0703-DONE]
- 30bdd74 12-22 23:26 instabox true-lane canary pre-check: free quota/cooldown/relay stability facet
- 671d67d 12-22 23:36 fix(rotation): tolerate corrupt account cooldown fields
- 5d776d3 12-22 23:37 docs(reports): colab supply r6 bringup/cooldown/watermark check
- 1bae3e7 12-22 23:59 test(executor): require true-lane registration identity
- 9854e0d 12-23 00:28 Merge fix/instabox-true-lane-check-20261223 into beta (no-ff; merge-colab-next-0818; 8182)
- 3083a48 12-23 00:28 Merge fix/colab-supply-r6-20261223 into beta (no-ff; merge-colab-next-0818; 8186)
- 805213f 12-23 00:28 Merge fix/instabox-executor-canary-20261223 into beta (no-ff; merge-colab-next-0818; 8191)
- 6561fa4 12-23 00:43 docs(reports): merge-colab-next-0818 (8182 instabox-true-lane-check, 8186 colab-supply-r6, 8191 instabox-executor-canary) [MERGE-COLAB-NEXT-0818-DONE]
```
</details>

## 3. 定版建议（keeper 发车判定材料）

- **定版: 作废（VOID / NO-OP）代码整提**。live beta 独有=0，main 已含 beta；没有可提代码。
- 不建议 cherry-pick：没有独有提交可挑。
- 不能 FF：main 比 beta 多 1 个 merge commit；FF 方向不成立。
- **冻结 SHA**: beta `6561fa48487cc8fd69a5d30bfa545a30786ce76f`；main `0f0ff76476a23a1c5c912e9fe37801953314c798`。
- **回滚点**: beta → `6561fa4`；main → `0f0ff76`（更早基线 `7fd7cee`）。
- **PR 清单**:
  - PR #20（beta → main）：已 MERGED，merge commit `0f0ff76`，第二父 `6561fa4`。
  - PR #19（更早 beta → main）：已 MERGED，`7fd7cee`（keeper 快照基线）。
  - 代码侧**无需新 PR**。若 keeper 要留审计记录，只需 docs-only 报告 PR；不要带代码。
  - 8212 `fix/merge-colab-next-0848-20261223`：head `109024b` 只读核对通过，已结算，不并入本判定。

## 4. 冒烟（beta 头 `6561fa4`，隔离仓库稀疏检出）

```
$ python3 --version
Python 3.13.18
rc=0

$ python3 -m harness
用法：python3 -m harness <tool> [args...]
可用工具：...（17 个工具）
rc=2            # 无参数打印用法，预期

$ python3 -m harness cred --help
usage: cred.py [-h] [--vault VAULT] [--key-file KEY_FILE] ...
rc=0

$ python3 -m harness env-report --help
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]
rc=0

$ python3 tests/test_claim.py -v
Ran 53 tests in 25.814s
OK
rc=0
```

- 说明：首次跑 `test_claim` 为 rc=1（19 errors），原因是稀疏检出缺 `kaggle/bootstrap.py`，不是代码失败；`git sparse-checkout add kaggle` 后重跑 53/53 OK（rc=0）。
- 原始日志：`/tmp/keeper0918-colabpromote/smoke_test_claim.log`。

## 5. 登记面 / schema / 冲突面

- 登记面：本 lane 无新表、无 registry、无 env 变更。
- schema：无。
- 冲突面：8212 已结算支仅只读核头（`109024b`），未重开内容；无代码冲突。
- 红笔单列（不扣押整班）：
  1. keeper 快照 main `7fd7cee` 已过期，live 为 `0f0ff76`（beta 已被 PR #20 合入）。发车前需重新 ls-remote。
  2. `/work/colab-lab` 本地工作副本仍停在 `7fd7cee`，本次所有祖先/计数均在 `/work/colab-lab-0918-promote/repo` 隔离仓库核对。
  3. beta `6561fa4` 是 0818 批头；0848 支已结算，不在本 lane 重开。

## 6. 结算

`COLAB-BETA-PROMOTE-0918-DONE`
