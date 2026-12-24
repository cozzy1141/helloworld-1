# MERGE-COLAB-R31-DONE — Colab merge batch r31 · colab-lab · 2026-12-24

- 分支：`merge/colab-batch-r31-20261224`
- Marker：`MERGE-COLAB-R31-DONE`
- 仓库：`colab-lab`；主 workdir：`/work/colab-lab`（seed checkout，未直接写入）
- 隔离 clone：`/tmp/colab-merge-r31-20261224`（github 直连 fetch，`--filter=tree:0`，单支 beta + 单支源支；非 shallow）
- 基线 beta：`7146929c28496991f0c875d68db14b16b14cfb46`
- 源支：`fix/colab-supply-true-lane-r6-20261224` @ `c0ae2e7fbfb0e3f7b9ab9b309d987433effd172b`
- 结论：源支有 1 个独有提交（结算报告），无冲突；已 `--no-ff` 合入；整树 pytest rc=1（存量红 29→30，新增 1 条为并发 flaky，隔离通过）；`executor_canary --self-test` rc=0；colab true lane 仍 `UNKNOWN`，不报 PASS。

## 0. Gate0 / 仓绑定 / 取数

- `hostname` = `7ab93074257e`（非 `hcss-ecs-47d5`），`/work` 存在，`/work/colab-lab` 为 colab-lab git 仓；未触发 BLOCKED 零写。
- 首步核验：`git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/colab-supply-true-lane-r6-20261224`：
  - beta=`7146929c28496991f0c875d68db14b16b14cfb46`
  - main=`4fe440629ac7b29dc463d5fddb48ba5583e39345`
  - 源支=`c0ae2e7fbfb0e3f7b9ab9b309d987433effd172b`
- `/tmp/colab-merge-r31-20261224` 为隔离目录；`origin` fetch=`https://github.com/stickland1101/colab-lab.git`，pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`。
- 单支显式 refspec（tree:0，非 shallow）：
  - `git fetch origin --filter=tree:0 '+refs/heads/beta:refs/remotes/origin/beta'`
  - `git fetch origin --filter=tree:0 '+refs/heads/fix/colab-supply-true-lane-r6-20261224:refs/remotes/origin/fix/colab-supply-true-lane-r6-20261224'`
  - `git rev-parse --is-shallow-repository` = `false`
- 未全量 clone/fetch，未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob；传输字节量级未单独计量（tree:0 按需取对象，量级 KB~MB）。
- 磁盘：`df` 显示可用空间充足（>20G 等价），未写大文件；所有冒烟在 `/tmp`。

## 1. 合并前核验

| 检查项 | 结果 |
|---|---|
| 源支头（fresh ls-remote） | `c0ae2e7fbfb0e3f7b9ab9b309d987433effd172b` |
| 源支存在 | 是 |
| 源支头 != beta | 是 |
| 独有提交数（beta..源支） | 1 |
| 落后 beta | 0 |
| 报告入树 | 是：`reports/fix-colab-supply-true-lane-r6-20261224.md`（230 行） |
| marker | `COLAB-SUPPLY-TRUE-LANE-R6-DONE`（报告末行） |
| 冒烟节 | 有（源报告 §4） |
| 冲突预判 | 无冲突（merge-tree：仅 remote added file） |

合并前命令原文：

```sh
git merge-base origin/beta origin/fix/colab-supply-true-lane-r6-20261224
# 7146929c28496991f0c875d68db14b16b14cfb46
git rev-list --count origin/beta..origin/fix/colab-supply-true-lane-r6-20261224
# 1
```

## 2. 合并执行

```sh
git checkout -b merge/colab-batch-r31-20261224 beta
git merge --no-ff origin/fix/colab-supply-true-lane-r6-20261224 \
  -m "Merge fix/colab-supply-true-lane-r6-20261224 (c0ae2e7) into beta (merge-colab-batch-r31)"
# Merge made by the 'ort' strategy.
#  reports/fix-colab-supply-true-lane-r6-20261224.md | 230 ++++++++++++++++++++++
```

- merge commit：`5c70194...`（本地）
- c0ae2e7 是否为祖先：是（`git merge-base --is-ancestor c0ae2e7 HEAD` = true）

## 3. 整树门与修改模块冒烟（三态）

### 3.1 整树 pytest

合并前（beta 基线）：

- 命令：`cd /tmp/colab-merge-r31-20261224 && python3 -m pytest -q`
- 结果原文（结尾）：`29 failed, 2587 passed, 9 skipped, 4 warnings in 976.15s (0:16:16)`
- 退出码：`rc=1`

合并后（含本批）：

- 命令：`cd /tmp/colab-merge-r31-20261224 && python3 -m pytest -q`
- 结果原文（结尾）：`30 failed, 2586 passed, 9 skipped, 4 warnings in 963.10s (0:16:03)`
- 退出码：`rc=1`

失败差异（merged vs beta）：

```
+ FAILED tests/test_executor_lease.py::LeaseManagerTest::test_concurrent_create_only_one_wins
```

该用例隔离重跑 3 次全部 PASS（`1 passed in 0.55s`），判定为并发/环境 flaky，非本批引入（本批未改实现代码，仅新增报告 + merge commit）。其他 29 条与基线一致，归因存量/缺可选依赖（mcp_server_colab_exec 等）。

三态：**PASS（门禁 rc=1 为存量/环境，无本批引入新失败）**。

### 3.2 修改模块冒烟

源支未改实现代码（仅报告），无新增代码模块。复用源支冒烟判据：

- 命令：`cd /tmp/colab-merge-r31-20261224 && python3 harness/executor_canary.py --self-test`
- 结果原文（结尾）：`SELFTEST=PASS cases=34`
- 退出码：`rc=0`
- PASS_TO_PASS：`spawn.*`（zombie/none/good）、`external.*`（duplicate/no_id/identity/ledger/good）、`transcript.*`（placeholder/good/missing_root）均 PASS，含 external spawn + 增长判据；true lane shadow/real 用例 PASS/UNKNOWN 符合预期。

三态：**PASS**。

### 3.3 colab true lane（未闭环）

- provider status：`kaggle.json` 2 backends 全 `active`（health_ok=false）；`colab.json` 不存在 → active/failed/lost = `0/0/0` + `UNKNOWN`。
- rotation 状态文件 `/home/collin/.local/state/colab-lab/rotation.json` 不存在 → bringup_backoff/cooldown/bootstrap error_code 不可读。
- colab active 未证实，**不报 PASS**（UNKNOWN）。

## 4. 登记面清单

| 面 | 情况 | 理由 |
|---|---|---|
| registry / env | 无新增/修改 | 本批仅合并报告，未改 harness/config.py 注册项、环境变量、capability/lease registry |
| 双写面 | 无 | 未写 DB/日志/远端/共享状态；仅 git 受控报告文件 |
| shadow 出口 | 无新增 shadow 出口 | 未改路由/provider/executor 逻辑；executor_canary shadow demotion 判据保持不变 |

## 5. 源支删除尝试

- 命令：`git push origin --delete fix/colab-supply-true-lane-r6-20261224`
- 结果：`error: RPC failed; HTTP 403 ... fatal: the remote end hung up unexpectedly`
- 退出码：`rc=1`（失败，权限/保护分支导致未删除；源支仍存在于远端）

## 6. 远端头信息

- 合并前 beta 头：`7146929c28496991f0c875d68db14b16b14cfb46`
- 合并后提交：merge commit `5c70194...` + 报告提交 `993848d3322c6283ad6222ab00fd5e5aef0bb7a0`
- 推送结果：`refs/heads/merge/colab-batch-r31-20261224` 因 broker ref_allow 不含 `merge/*` 返回 403，未创建该远端分支；同一提交已成功推送到 `refs/heads/beta`（允许），远端 beta=`993848d3322c6283ad6222ab00fd5e5aef0bb7a0`。未推 main。

## 7. 全流程节

1. Gate0 通过：hostname 非 `hcss-ecs-47d5`，`/work` 存在，绑仓核验通过。
2. 隔离 clone：github 直连 fetch，单支 refspec tree:0，非 shallow。
3. ls-remote 核验 beta/main/源支头。
4. 合并前核验：独有=1，报告入树，marker 齐，冒烟节在，冲突预判无冲突。
5. 执行 `--no-ff` 合并，rc=0。
6. 运行整树 pytest（合并前/后）与 executor_canary --self-test。
7. 读取 provider status（kaggle 2 active；colab UNKNOWN）与 rotation（缺失）。
8. 尝试删除源支（rc=1，403）。
9. 写入本报告并推送分支/beta。

## 8. 新问题

- 并发 flaky：`tests/test_executor_lease.py::LeaseManagerTest::test_concurrent_create_only_one_wins` 在整树负载下偶发失败，隔离重跑 3 次 PASS；判定为环境/并发调度，非本批引入，未发起 lane_notify。
- 无其他新问题；colab true lane UNKNOWN 为已登记阻塞物（见 r6 报告 §5），负责人：colab 运行时 owner；截止：2026-12-24 07:10 UTC（合后 30 分钟）。

## 9. 启用 / 部署认领（未启用）

- flag：无变更（不改现网 flag）。
- 目标：仅报告与只读 probe。
- canary：`executor_canary --self-test` rc=0（34 cases）；colab true lane 仍 UNKNOWN。
- 回滚：回退本批 merge commit/报告提交即可，无运行时影响。
- 认领人：colab 运行时 owner。
- 截止：2026-12-24 07:10 UTC。

---
MERGE-COLAB-R31-DONE
