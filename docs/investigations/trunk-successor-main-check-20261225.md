# trunk successor 985fd935 与 PR#103（beta 29745dc 合 main）关系核查

2026-12-25 19:23 CST 派发，本地只读核查（未 SSH、未推仓、未联网）。术语 session。
PR#103 beta `29745dc` 已合 main 为派发方给定前提；本地文件/memory 无此句柄记录（见下），其树内容本地不可证。

## 判定

**successor 未入 main（本地证据口径）；PR#103 合入的是 beta 29745dc，不等于 successor 入 main。**
唯一保留：29745dc 的树内容无本地证据，若 beta 锁持有方在 19:19 后、PR#103 前未经登记直接把 successor 塞进 beta，则本地账面看不见——须以 beta/main 树回读两脚本 sha（见「还差什么」第 0 步）二值销账，在此之前不得报已入 main。

## successor 是什么（实算句柄）

- 包：`hidden_files/u2-trunk-wire-20261225-1900.tgz`，sha256 `985fd935b40d0a68c1b3eb847aa2253799a573780ae0e69d787d4466bc50585e`（985fd935 是 tgz 哈希前缀，非 commit），5056B，18:55 CST 落盘。
- 内容：验收报告 `report.md` + 对抗 checker `check_trunk_wire.py` + red/green/selftest.log + `successor/` 4 文件。
- successor 4 文件 sha256：`scripts/trunk-combination-gate.py`（87 行）`8361278f…`、`scripts/trunk-canary-probe.py`（71 行）`136033d9…`、`run-selftests.sh` `3cd68fd4…`、`reports/trunk-wire-20261225.md` `68f0b2fb…`。
- 与原包 `trunk-wire-20261225.tgz`（sha256 `e02bfdd3…`，原脚本 `5ac43c3a…`/`5be716f6…`）diff 实算：仅两脚本 +8 行（gate 空 beta_head/main_head→UNKNOWN `empty:<k>`；canary true_rows/frames/agents/fatal 类型断言 bool 除外→UNKNOWN `bad_type:<k>`、agents<0→UNKNOWN）；run-selftests.sh 与 reports 与原包逐字相同。
- fail-first：原包对抗 14 例红 6（空 head 假 PASS、agents=-1 假 PASS、true_rows 字符串 traceback、bool 冒充数值）→ successor 14/14 绿 rc0；本 session 复跑 successor `sh run-selftests.sh` 6/6+6/6 rc0 `TRUNK-WIRE-SELFTEST-OK`。
- 性质：两个独立 python 判定脚本（组合门 packages tests+smoke+无冲突+ff；canary sha 一致+healthy+fatal=0+true_rows/frames>0，healthy 单独 UNKNOWN、agents=0 UNKNOWN，exit PASS0/FAIL1/UNKNOWN3）。**包内无 caller/自动化接线**，合入≠接线≠真行。

## 未入 main 的本地证据（四路一致）

1. **push-queue 未登记**：`keeper-state/push-queue.json`（updated 2026-12-25 19:19，queue 328 包）全文 trunk/985fd935/29745dc/PR#103 命中均为 0——successor 从未登记入队，更无 merged 状态。注：该文件 beta_head/main_head/发车字段为陈旧值（1623a80f/0d53f7f），头句柄不可作准，仅登记面可用。
2. **task-table 仍 ready 队尾**：`keeper-state/task-table.json`（updated 19:19，beta_head `1f241bc`=PR#102 的 beta）`trunk-wire` 状态 ready、owner merge 侧聊（beta 锁队列）、下一步「beta 锁队列末：登记 successor 合 beta 回测」，排在 queue13/retention/storage/heldred19 之后（bottleneck-train-a7 验收句柄同序）。19:19 时 successor 连 beta 都未合。
3. **memory 同口径**：`memory/2026-12-25.md` L2216（18:35–19:03 keeper 报告）「successor 985fd935 14/14 绿入 beta 队列…尚未合 beta/部署/真行」；L2201「截至 19:03 仍无组合门/canary 生产真行…不得报已接线」；L2205 PR#102 后部署仍 sha-8ab88d2、真行 Δ0。memory 无 PR#103/29745dc 记录（memory_search 三查无命中）。
4. **时间线**：successor 18:55 出包 → 19:19 账面仍 ready 队尾、beta=1f241bc → PR#103（beta 29745dc）合 main 在 19:19 后至 19:23 派发前。successor 若在该窗入 beta，须跳过队前四项且零登记，与全部本地账面矛盾；`merge-20261225-1917.md`（19:18）只记「CNB 配额耗尽，colab 镜像 PR 待额度。部署 sha-8ab88d2 healthy」，无 trunk 字样。

## 还差什么（按序，owner=beta 锁持有方/merge 侧聊）

0. **先二值销账 29745dc**：回读 main（PR#103 合入后）树中 `scripts/trunk-combination-gate.py`、`scripts/trunk-canary-probe.py` 是否存在及 sha 是否 = `8361278f…`/`136033d9…`。ABSENT 或 sha 不符 = successor 确未入 main，走 1–6；一致才可改判已入（且须补登记账面）。
1. 登记 successor 包 queued，原包 e02bfdd3 标 superseded 勿推。
2. beta checkout 断言 successor 4 文件 ABSENT（在则逐文件三方，禁盲盖）。
3. 应用 successor/ 4 文件，beta 副本跑 `sh run-selftests.sh` rc0 + 对抗 checker 14/14。
4. 合 beta 后回读两脚本 sha 与 successor 一致，销账 push-queue/task-table。
5. 下一班 PR beta→main → CNB 构建 → SHA 部署（当前阻塞：CNB 配额耗尽，merge-1917；部署仍 sha-8ab88d2）。
6. 接线与真行：给组合门/canary 配 caller（shadow 先行），部署后喂 deployed/expected sha、healthy、true_rows、frames、agents、fatal 判读；当前 agents=0、frames Δ0，canary 只能 UNKNOWN，healthy 单独不 PASS。beta 删 12 门不在本包范围。

## 证据指针

- `hidden_files/u2-trunk-wire-20261225-1900/report.md`（FAIL 判定+合 beta 清单）、`green.log`/`red.log`/`selftest.log`
- `hidden_files/trunk-wire-20261225.md`（原包 e02bfdd3）
- `hidden_files/keeper-state/task-table.json`（19:19，trunk-wire ready）、`keeper-state/push-queue.json`（19:19，328 包 trunk 0 命中）
- `hidden_files/merge-20261225-1917.md`；`memory/2026-12-25.md` L2201/L2205/L2216
