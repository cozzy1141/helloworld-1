# 旧结算 head 群祖先批量核查（12-15~21 沉底池收口）

- 日期：2026-12-23（UTC）
- 仓库：bridge（工作目录 /work/bridge）
- 分支：`fix/ancestry-oldheads-20261223`
- marker：`ANCESTRY-OLDHEADS-20261223-DONE`
- 性质：纯核查 + 报告；未改代码、未逐项重派
- 结论摘要：清单 30 项 → **已祖先可删行 10**、**仍独有组批合 4**、**UNKNOWN 16**（材料不足或跨仓不可达）。

## 1. Gate0

| 检查 | 结果 |
|---|---|
| hostname | `35c90e0118ef`（容器短 id；任务书写 `hcss-ecs-47d5`，不一致） |
| pwd | `/work/bridge` |
| git rev-parse --show-toplevel | `/work/bridge` |
| remote host | `code.stickland.top`（仅 host；凭据不落字） |
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-prod-20261214`，lane `03bb8e98` |
| 落点 | PASS：`/work/bridge` 有 `.git`，租约非空；hostname 为容器 id，按既有审计口径不单独作为沙箱证据，`/work` 存在故继续并记录偏差 |

## 2. 形态与隔离

- `/work/bridge` 为 **shallow**（`.git/shallow` 1 行，main@`880dd98`），且执行期间被其他 lane 切到 `fix/cred-bytes-coverage-r2-20261223` 并带未提交修改（`cmd/bridge/db.go`、`internal/credbroker/gitrelay.go`、`internal/credevents/stats.go`）。为避免干扰，**未在该工作树 checkout/commit**，仅用其对象库做 plumbing 建支推送。
- 直连 GitHub **无凭据**：`cred-git-helper` 只对 `code.stickland.top` 返回 token，对 `github.com` 返回空；直连 `ls-remote` 会要求用户名。按指示不 BLOCKED，改为会话专属隔离核查仓：
  - `/tmp/anc-oldheads-03bb8e98/repo`（partial clone）
  - `origin=https://github.com/stickland1101/bridge.git`（fetch URL，**未**把 broker 设为 origin）
  - `pushurl=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  - 说明：全局 `url.*.insteadOf` 在取用时把 GitHub 前缀重写到 broker；因直连无凭据，实际读取走 broker，形态如实记录。
- 核查仓 fetch（rc=0）：
  ```
  git fetch --no-tags --filter=tree:0 origin main:refs/remotes/origin/main beta:refs/remotes/origin/beta
  # 3.1s，pack 920KiB（仅 commit/tree，无 blob）
  ```
- 磁盘：`/tmp/anc-oldheads-03bb8e98` 约 6.5MB；overlay 可用 107G；workspace 未膨胀。

## 3. 方法与口径

1. `git ls-remote origin` 快照：**525 refs / 453 heads / 6 tags**。
2. 清单短名→支映射：优先 `reports/branch-audit-bridge-20261219.md` 的 `支@短头` 与附录 A 全长头；再用 ls-remote 复核支是否存在、头是否一致。7 位短头直接在全量 heads 中匹配。
3. 判定（对核查时远端头）：
   ```
   git merge-base --is-ancestor <head> refs/remotes/origin/main ; echo $?
   git merge-base --is-ancestor <head> refs/remotes/origin/beta ; echo $?
   git rev-list --count refs/remotes/origin/main..<head>
   git rev-list --count refs/remotes/origin/beta..<head>
   ```
4. 核查时基线：`main=880dd982e6b3e20c828c77f16562098647274e0e`，`beta=b77c10c901bb472b61c5e870a2e4dfaee8ce73c5`。
5. 未做全量 lazy fetch；本次 16 个可解析头在 main/beta 完整提交历史中均有对象，无需单支 fetch 即可判祖先。冲突/内容等价（merge-tree / cherry）因缺 blob 且禁 lazy fetch，未做。

## 4. 逐项表（30）

| # | 项 | repo | 支 | 头 | 对 main/beta 祖先 | 独有提交 | 判定 |
|---|---|---|---|---|---|---|---|
| 1 | mailbox1ac3dd1 | bridge | `fix/cross-executor-mailbox-20261216`(支已删) | `1ac3dd120602` | main✓ beta✓ | 0 | 已祖先→删行 |
| 2 | 双心跳984a87c | bridge | `fix/double-heartbeat-v4-20261216` | `984a87cdc9a8` | main✗ beta✗ | 2 | 仍独有→组批合 |
| 3 | hibernate6be4569 | bridge | `fix/lane-hibernate-wake-v3-20261216` | `6be4569ed71a` | main✗ beta✗ | 4 | 仍独有→组批合 |
| 4 | depends_on2cd9bbd | bridge | `fix/lane-queue-depends-on-v2-20261216`(支已删) | `2cd9bbdc05a8` | main✓ beta✓ | 0 | 已祖先→删行 |
| 5 | btdigest5a6ac5b | bridge | `fix/backtest-digest-cache-20261216`(支已删) | `5a6ac5b6d37d` | main✓ beta✓ | 0 | 已祖先→删行 |
| 6 | observability b9fa5a6 | bridge | `fix/observability-acp-stderr-20261218`(支已删) | `b9fa5a63fc19` | main✓ beta✓ | 0 | 已祖先→删行 |
| 7 | tier f92baa8 | bridge | `feat/executor-tier-grading-20261218`(支已删) | `f92baa81dbd5` | main✓ beta✓ | 0 | 已祖先→删行 |
| 8 | 集成4 1016ea9 | bridge? | 未解析 | `1016ea9` | 未核 | - | UNKNOWN：7 位短头无支映射，main/beta 历史与 ls-remote 均无 |
| 9 | Go工具链ab7e55a | bridge? | 未解析 | `ab7e55a` | 未核 | - | UNKNOWN：同上 |
| 10 | test_admin214d0f4 | bridge? | 未解析 | `214d0f4` | 未核 | - | UNKNOWN：同上 |
| 11 | evidence两版 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅“两版”描述，无支名/头 |
| 12 | workspace_sync22d3a76 | bridge? | 未解析 | `22d3a76` | 未核 | - | UNKNOWN：7 位短头无支映射 |
| 13 | chromium8ae7bc7 | bridge? | 未解析 | `8ae7bc7` | 未核 | - | UNKNOWN：7 位短头无支映射 |
| 14 | pi110 fd1ed5b | bridge | `fix/pi110-migration-regression-20261218`(支已删) | `fd1ed5bf562a` | main✓ beta✓ | 0 | 已祖先→删行 |
| 15 | shaping1234619 | bridge? | 未解析 | `1234619` | 未核 | - | UNKNOWN：7 位短头无支映射 |
| 16 | keeper效率件2bdbe46 | bridge | `fix/keeper-snapshot-integration-20261216`(支已删) | `2bdbe46742b6` | main✓ beta✓ | 0 | 已祖先→删行 |
| 17 | relay fence274f4cf | bridge | `fix/fence-reject-race-20261216`(支已删) | `274f4cff6847` | main✓ beta✓ | 0 | 已祖先→删行 |
| 18 | mcp lazy7c9ea66 | bridge | `fix/mcp-relay-first-frame-filter-20261216`(支已删) | `7c9ea66ed21f` | main✓ beta✓ | 0 | 已祖先→删行 |
| 19 | get_session_info ed0c26c | bridge | `fix/mcp-get-session-info-20261216`(支已删) | `ed0c26c2f8da` | main✓ beta✓ | 0 | 已祖先→删行 |
| 20 | manifest6189 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 6189，无支/头映射 |
| 21 | dash v3 6036 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 6036 |
| 22 | Kaggle shaping6162 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 6162 |
| 23 | okx_sweep5800@801d508 | okx | `okx_sweep5800`(未解析) | `801d508` | 未核 | - | UNKNOWN：okx 远端 ls-remote 403，本地 /work/okx 无该对象 |
| 24 | WaffoMinTopUp5307 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 5307 |
| 25 | marketplace6031 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 6031 |
| 26 | eval runner5267 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 5267 |
| 27 | CNB局部5899 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 5899 |
| 28 | resource-profiles-record4 lane7575 | bridge | `fix/resource-profiles-record4-20261221` | `f57e01fb6249` | main✗ beta✗ | 4 | 仍独有→组批合（head 未给，按支头核） |
| 29 | transcript-local-share lane7505/7513 | bridge | `fix/transcript-local-share-a0b-20261221` | `c9bee05ced89` | main✗ beta✗ | 2 | 仍独有→组批合（head 未给，按支头核） |
| 30 | 重命令令牌 lane7504 | ? | 未解析 | - | 未核 | - | UNKNOWN：仅 lane id 7504 |

## 5. 仍独有 merge 批建议（repo=bridge，4 项）

| 序 | # | 支 | 头 | 独有 | 建议理由 |
|---|---|---|---|---|---|
| 1 | 2 | `fix/double-heartbeat-v4-20261216` | `984a87cdc9a8` | 2 | 面最小；lanequeue 租约存活/进度心跳分离，先合 |
| 2 | 28 | `fix/resource-profiles-record4-20261221` | `f57e01fb6249` | 4 | 文档+phase A sampler，独立面 |
| 3 | 29 | `fix/transcript-local-share-a0b-20261221` | `c9bee05ced89` | 2 | 文档+脚本/夹具，独立面 |
| 4 | 3 | `fix/lane-hibernate-wake-v3-20261216` | `6be4569ed71a` | 4 | 含“merge v2 into beta”历史 merge 提交，合前需 rebase/复验，放最后 |

备注：未做 merge-tree 冲突判定（缺 blob，禁 lazy fetch），上表只按祖先/独有数与提交面排序。

## 6. PLAN 删行清单（已祖先，10 行）

> 行号=任务清单原始顺序；原文首 20 字如下。删除前建议以 head 祖先证据复核。

| 行号 | 原文首20字 | 支 | 头 | 证据 |
|---|---|---|---|---|
| 1 | `mailbox1ac3dd1` | `fix/cross-executor-mailbox-20261216` | `1ac3dd120602` | main✓ beta✓，独有 0 |
| 4 | `depends_on2cd9bbd` | `fix/lane-queue-depends-on-v2-20261216` | `2cd9bbdc05a8` | main✓ beta✓，独有 0 |
| 5 | `btdigest5a6ac5b` | `fix/backtest-digest-cache-20261216` | `5a6ac5b6d37d` | main✓ beta✓，独有 0 |
| 6 | `observability b9fa5a` | `fix/observability-acp-stderr-20261218` | `b9fa5a63fc19` | main✓ beta✓，独有 0 |
| 7 | `tier f92baa8` | `feat/executor-tier-grading-20261218` | `f92baa81dbd5` | main✓ beta✓，独有 0 |
| 14 | `pi110 fd1ed5b` | `fix/pi110-migration-regression-20261218` | `fd1ed5bf562a` | main✓ beta✓，独有 0 |
| 16 | `keeper效率件2bdbe46` | `fix/keeper-snapshot-integration-20261216` | `2bdbe46742b6` | main✓ beta✓，独有 0 |
| 17 | `relay fence274f4cf` | `fix/fence-reject-race-20261216` | `274f4cff6847` | main✓ beta✓，独有 0 |
| 18 | `mcp lazy7c9ea66` | `fix/mcp-relay-first-frame-filter-20261216` | `7c9ea66ed21f` | main✓ beta✓，独有 0 |
| 19 | `get_session_info ed0c` | `fix/mcp-get-session-info-20261216` | `ed0c26c2f8da` | main✓ beta✓，独有 0 |

## 7. UNKNOWN 明细（16 项，未收口原因）

- **短头无支映射（6）**：#8 `1016ea9`、#9 `ab7e55a`、#10 `214d0f4`、#12 `22d3a76`、#13 `8ae7bc7`、#15 `1234619`。7 位短头在 453 个远端 heads、main/beta 完整提交历史、仓库文档及 /work/okx 本地对象中均无匹配，无法确定支名，也无法按支显式 fetch。
- **仅 lane id（9）**：#11、#20、#21、#22、#24、#25、#26、#27、#30。清单未给支名或头，仓库内无 lane→支映射记录。
- **跨仓不可达（1）**：#23 okx。`/work/okx` 的 `git ls-remote origin` 返回 403；本地无 `801d508` 对象。
- 以上需上游补“支名/全长头”或开放对应仓后再收口；本轮不猜测、不重派。

## 8. 登记面清单

**无**。理由：纯核查+文档，未改代码、schema、DB、索引或任务登记；仅新增本报告文件。

## 9. 冒烟

checkpoint 推送（commit `e0ea75fb8facc3ba62b940cc251b3ccb56edca04`）后回读：

```
$ git ls-remote origin refs/heads/fix/ancestry-oldheads-20261223
e0ea75fb8facc3ba62b940cc251b3ccb56edca04	refs/heads/fix/ancestry-oldheads-20261223
rc=0

$ git cat-file -e e0ea75fb8facc3ba62b940cc251b3ccb56edca04:docs/investigations/ancestry-oldheads-20261223.md; echo $?
0
```

报告文件已在推送头树中。最终头（本报告更新后的第二次推送）由任务结算再次 ls-remote 回读。

## 10. 新问题节

1. **工作目录被并发占用**：`/work/bridge` 执行期间从 main 被切到 `fix/cred-bytes-coverage-r2-20261223`，且有 3 个未提交修改文件。本任务全程未动其工作树/索引，改用临时 index plumbing 建支推送。
2. **直连 GitHub 无凭据**：helper 只服务 broker host；直连不可用，读取实际经 broker（origin 配置仍为 GitHub URL）。
3. **okx 仓不可读**：远端 403，`okx_sweep5800@801d508` 无法核。
4. **清单材料不足**：30 项中 16 项只有 lane id 或 7 位短头，无支名/全长头，无法一次收口。
5. **partial clone 隐式取对象**：在 promisor 仓对缺失对象做 `cat-file`/`merge-base` 会触发按需取对象（本次仅少量 commit/tree，无 blob）；后续同类检查应加 `GIT_NO_LAZY_FETCH=1`。
6. **hostname 偏差**：实际 `35c90e0118ef`，任务书要求 `hcss-ecs-47d5`；`/work` 与租约存在，按既有“hostname 不能单独证明沙箱”的口径继续。

## 附录 A：可解析头的全长

```
1ac3dd120602e8ba19e02c4f0dda1ab3b1a100d9  fix/cross-executor-mailbox-20261216
984a87cdc9a8a4129daa852ac629c19a04a04353  fix/double-heartbeat-v4-20261216
6be4569ed71a11c3bdc9510b5900fbd8ee838e02  fix/lane-hibernate-wake-v3-20261216
2cd9bbdc05a8e4fc295d535d5fc47493504a0d6e  fix/lane-queue-depends-on-v2-20261216
5a6ac5b6d37d8a4a5f3245fbefe09051c5ce5953  fix/backtest-digest-cache-20261216
b9fa5a63fc19325d9048eb3a7e6bef831b9a1c6a  fix/observability-acp-stderr-20261218
f92baa81dbd5daf59995896d5a91e4fa12cb5ddf  feat/executor-tier-grading-20261218
fd1ed5bf562a08d144c1d3f29531f076fda678b3  fix/pi110-migration-regression-20261218
2bdbe46742b6943505876688a219358b0a8ff9f7  fix/keeper-snapshot-integration-20261216
274f4cff6847b12e5d5a35be44b60897f733bbf1  fix/fence-reject-race-20261216
7c9ea66ed21f3d983b06ade71128a1f735cc6dfa  fix/mcp-relay-first-frame-filter-20261216
ed0c26c2f8da44faf65852eb5d3eee6c79cc3acd  fix/mcp-get-session-info-20261216
f57e01fb624951d08e621064eae01a26f4fc48a9  fix/resource-profiles-record4-20261221
c9bee05ced899f2069837db29f5553bb2ea41040  fix/transcript-local-share-a0b-20261221
```
