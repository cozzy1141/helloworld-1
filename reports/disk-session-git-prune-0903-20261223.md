# session-git 磁盘 P0：写入者/增长机制/安全 prune（2026-12-23）

- Lane：`fix/disk-session-git-prune-0903-20261223`；marker `DISK-SESSION-GIT-PRUNE-0903-DONE`
- 仓库：`bridge`；基线/合入目标 `origin/beta @ b30a096`
- 代码 checkpoint：`d49e525`（已推本分支）；报告提交后的分支头以
  `origin/fix/disk-session-git-prune-0903-20261223` 的 ls-remote 为准
- 范围：只做 session-git 切面。**未部署、未改生产配置、未删任何生产数据、未合入/推送 beta/main**。
  控制面只通过 workspace MCP 只读访问；不碰 8217 retention-check 的切面。

## 0. Gate0

- `hostname` = `b7ee6bd610a4`（不是控制面 `hcss-ecs-47d5`）；`/work` 存在；`df -h /work`
  = `overlay 108G 1.8G 106G 2%`，高于 20G 租约预检线。
- 隔离目录：`/work/bridge-disk-session-git-prune-0903-0903`（独立 worktree，分支
  `fix/disk-session-git-prune-0903-20261223`）；会话临时目录
  `/tmp/disk-session-git-prune-0903-0903`。
- clone 配方：`git config --get-regexp insteadOf` 已有全局 broker rewrite；`origin` 是
  `https://code.stickland.top/.../stickland1101/bridge.git`，未匿名直连 GitHub 私仓。
  只 `git fetch --depth=1 origin beta`，未 `--unshallow`/`--no-filter`/`--find-object`。

## 1. 结论（根因）

现有 `deploy/disk-retention.py` 的 session-git 规则**已经覆盖该目录**，但在控制面生产形态下
**永远无法回收**：快照记录的是执行器隔离目录的 repo path（如 `/tmp/lane-*`、
`/work/<lane>-*`），租约回收后这些路径在控制面不存在，分类器对每个文件返回
`uncertain-repo-missing`；根级 `<trace>.json` 72h 后同样卡在该原因。于是 writer 每 90s
写、每会话保留 8 份 + 64MiB，目录只增不减。

本支把“repo path 已消失”从无限期 uncertain 改为**有界年龄窗**，同时保留最新恢复点、
在飞 writer、dirty/畸形快照和可见仓库的未合入分支保护；水位 tier、apply gate、逃生开关、
单轮 cap 不变。

## 2. 写入者与增长机制

| 项 | 事实 | 证据 |
|---|---|---|
| 唯一 writer | `cmd/acp-remote/session_git_snapshot.go:writeGitSnapshot`，每 90s（`BRIDGE_SESSION_GIT_INTERVAL`）写根级 `<trace>.json` 与 `<sid>/snapshot-<unixnano>.json` | 源码；`docs/session-git-snapshot-20261218.md` |
| writer 自限 | 每会话最新 8 份且连续字节预算 64MiB（`gitSnapshotKeepHistory=8`、`gitSnapshotHistoryMaxBytes=64<<20`）；仅裁历史文件，不删会话目录和根级 latest | 同上 |
| 增长机制 | 会话数量无界 ×（8 份历史 + 1 个根级 latest）；writer 从不按年龄删除整个会话，retention 又因 repo path 缺失跳过 → 无界累积 | 下方生产证据 |
| 消费者/恢复 | `latestControlPlaneSnapshot` 同时看根级 latest 与历史目录最新一份，取 `at` 最大者；迁移源不可达时用它恢复 dirty 态 | `session_git_snapshot.go:831-900`、`migrate.go:1337` |

## 3. 现有 retention 覆盖与生产形态证据（P0）

现有 policy `session_git`：`keep_per_session=8`、`history_max_bytes=64MiB`、
`settled_after_hours=24`、`latest_max_age_hours=72`、`integration_refs`、
`in_flight=recent snapshot, dirty worktree, missing repo/head, ... uncertain is kept`。
覆盖了“可证明已推/已合”的情况，未覆盖“repo path 随租约消失”的生产常态。

控制面只读证据（`workspace_list/workspace_read`，2026-12-23）：

- `~/.local/state/bridge/session-git` 根目录：**1719 个 `<trace>.json`，合计
  559,990,816 B（0.52 GiB）**；另有 **1705 个会话历史目录**。任务书 df 实测 session-git
  总计约 **4.6G**，即历史目录约占 4.1G。
- 抽样历史目录（`01a28bb2…`、`01a28c08…`、`01a28d25…`）：分别 8、8、5 份
  `snapshot-*.json`，mtime 均为 2026-12-19，已多日空闲；即 writer 的 8 份帽已满而无人删除。
- 抽样快照 `00797649.json`：`trace=00797649`，`repos[0].path=/work/okx-validate-bs-2218`；
  `01a28d25…/snapshot-…json`：`repos` 指向
  `/work/colab-merge-ab-20261219071302-16635`、`/work/colab-lab` 等执行器目录。
  这些隔离目录在控制面不存在（本会话自身也刚从控制面快照恢复），故旧分类器全部 skip。
- 根因复现：在隔离树构造“干净、有效 head、10 天前、repo path 不存在”的 10 份历史 +
  根级 latest，critical tier dry-run 输出 2×`uncertain-repo-missing` + 8×
  `keep-newest-per-session:8`，`actions=0/reclaimed_bytes=0`。

## 4. 安全 prune 设计

Policy 新增（`deploy/disk-retention-policy.json`，单一真相源）：

| 键 | 默认 | 作用 |
|---|---|---|
| `source_gone_after_hours` | 168（7d） | 所有 repo path 都不存在且快照干净时，超过该年龄才可回收非最新历史 |
| `source_gone_keep_per_session` | 1 | 每会话永远保留的最新恢复点份数（最小 1） |
| `session_max_age_hours` | 720（30d） | 会话整体空闲超过该年龄，才可回收包括最新一份在内的整会话 |

判定顺序（fail-closed）：

1. **在飞保护**：历史最新一份或根级 writer 在 `settled_after_hours=24h` 内、最新快照
   dirty/畸形 → 整个会话 skip（`keep-inflight-session:*`）。
2. **可见仓库**：repo path 存在时沿用原判定（`merge-base --is-ancestor` 对
   integration refs / remote contains）；未合入、head 缺失 → skip。
3. **源已消失**：所有 repo path 不存在且无 dirty，年龄 ≥168h → 非最新历史为
   `settled-source-gone` 候选；<168h 为 `uncertain-source-gone-grace` 保留。
4. **最新恢复点**：每会话最新 1 份始终保留，直到 `session_max_age_hours=720h`。
5. **根级 latest**：<72h 保留；历史最新一份 `at`/mtime 不旧于它时视为冗余，可随 3 回收；
   否则按会话年龄保留到 720h；无历史目录的孤儿 latest 同样保留到 720h。
6. **水位/上限/回滚**：只有 low/critical 的 `reclaim_session_git` 动作生效；normal 显式
   `defer-tier-normal`。沿用 2GiB 单轮 cap、flock、`--apply-ack` 门、
   `BRIDGE_DISK_RETENTION_DISABLED=1` 逃生开关和 shadow hard expiry（2026-12-28）。
   apply 前复验 inode/regular/symlink；不删目录、不碰 codeg 保护路径。
7. **回滚**：数据删除不可逆，因此回滚面是“停破坏性 writer”：设逃生开关 → 回到 dry-run
   安装（`install.sh --enable` 不带 `--apply`）→ 必要时 revert 本 policy/代码分支。
   本支未部署，不存在生产回滚动作。

## 5. 先红验收 + dry-run 证据

验收脚本：`deploy/test_session_git_prune_acceptance.py`（生产形态：repo path 已消失、
多日空闲、根级 latest、in-flight/dirty/畸形/超龄会话）。

- **先红**（基线 `b30a096` + 验收脚本）：
  `python3 deploy/test_session_git_prune_acceptance.py` → rc=1
  `FAILED (failures=1)`，`AssertionError: Items in the second set but not the first`
  （旧历史与根级 latest 全部未被回收）。
- **后绿**（本支）：
  `SG_ACCEPT_EVIDENCE=1 python3 deploy/test_session_git_prune_acceptance.py` → rc=0 `OK`，
  `DRY_RUN_SUMMARY {"actions": 14, "candidate_reasons": ["settled-source-gone"],
  "candidates": 14, "mode": "dry-run", "reclaimed_bytes": 3184, "tier": "critical",
  "session_git": {"keep_per_session": 8, "latest_max_age_hours": 72,
  "session_max_age_hours": 720, "settled_after_hours": 24,
  "source_gone_after_hours": 168, "source_gone_keep_per_session": 1,
  "history_max_bytes": 67108864}}`。
  同脚本随后在隔离树 apply：`reclaimed_bytes` 与 dry-run 完全一致，第二次 apply
  `reclaimed_bytes=0/actions=0`。
- **规模 dry-run**（200 会话 × 8 份 × 64KiB 生产形态，108M 树）：
  `python3 deploy/disk-retention.py --root <tmp>/tree --config deploy/disk-retention-policy.json
  --index <tmp>/idx --lock <tmp>/lock --state <tmp>/state --disk-free-gib 5` → rc=0，
  `SUMMARY {"actions": 1600, "errors": 0, "max_reclaim_bytes": 2147483648,
  "mode": "dry-run", "reclaimed_bytes": 92114400, "tier": "critical",
  "limit_hits": {"protected_paths": 0, "round_cap": 0, "total": 0}}`
  （108M 中 87.9MiB 可回收；200 会话各保留最新 1 份，200 个冗余 latest 入选）。

## 6. 冒烟（模块 + 确切命令 + rc/结果原文）

| 模块 | 命令 | rc/结果 |
|---|---|---|
| 验收（新 prune 路径，真跑 dry-run+apply） | `python3 deploy/test_session_git_prune_acceptance.py` | rc=0 `Ran 1 test ... OK`；基线 rc=1 `FAILED (failures=1)` |
| 统一 retention 回归 | `python3 deploy/test_disk_retention.py` | rc=0 `Ran 19 tests in 31.094s OK` |
| Makefile 接线 | `make test-disk-retention` | rc=0；先 19 tests OK，再 acceptance `OK` |
| policy 加载/规模 dry-run | 第 5 节规模命令 | rc=0；`actions=1600, reclaimed_bytes=92114400, limit_hits.total=0` |
| lifecycle registry | `python3 scripts/validate-lifecycle-registry.py` | rc=0 `GREEN registry=docs/lifecycle-registry.md rows=111 cap=42 ...` |
| 合并面 | `git merge-tree --write-tree origin/beta HEAD` | rc=0（本支基于 beta，快进可合） |
| 语法 | `python3 -m py_compile deploy/disk-retention.py deploy/test_session_git_prune_acceptance.py` | rc=0 |

`docs/disk-retention.md` 为纯文档，无运行时冒烟；其内容已由上述 policy/summary 字段核对。

## 7. 登记面清单

| 面 | 登记/变更 | 结论 |
|---|---|---|
| registry/env 登记 | 无新增 env var；无新增 registry 行。现有 `disk-retention-dryrun-owner`（shadow）、`disk-retention-round-cap-2gib`、`disk-alert-cooldown-3600s`、`disk-alert-lane-inbox`、`disk-retention-disabled` 均未改 | 复用现有登记；新增的是 `disk-retention-policy.json` 内配置键，不是 env/资源。理由：同一工具、同一 shadow/cap/escape，无新生命周期对象 |
| 双写面 | 无新增。session-git 是 Go writer + Python retention deleter（生产者/消费者），不是双写；`disk-watermark-alerts` lane 双写面未动 | 无 |
| 与在飞/已结算未合支冲突面 | **8217 retention-check 在飞**：本支未 fetch/未改其分支；但双方可能都改 `deploy/disk-retention.py`。本支 hunk 仅限 session-git 分类/规划、policy session_git、docs 与新增验收脚本，未动 transcripts/backups/lane-inbox/bridge.db 切面 | 合入前需与 8217 分支做一次 merge/rebase 审阅；本支不声称与它无文本冲突 |
| schema/表登记 | 无 DB schema/表变更。快照 JSON 仍是 `version=2`（只读取既有 `sid/trace/at/dirty/repos[]`）；policy 仍是 `bridge-disk-retention-policy/v1`，只加可选键 | 无迁移、无表登记 |
| 生产接线 | 未部署、未启用 apply；控制面 shadow/heartbeat 现状仍 UNKNOWN | 主会话/keeper 现场启用 |

## 8. 全流程/READINESS 轻表

| 资源 | 现状 | 不存在/空/旧版时行为 | 欠账/UNKNOWN |
|---|---|---|---|
| broker insteadOf / origin | 全局 rewrite 存在，broker remote 可用 | 缺失时按配方手动补 rewrite 后重试，不匿名直连 | 无 |
| `/work/bridge` checkout | 存在（shallow，main 头随恢复变化） | 缺失/不可用时重新隔离 clone | 浅仓只取 beta，未做全量历史比对 |
| 控制面 `session-git/` | 存在：1719 latest（0.52GiB）+1705 历史目录；总计约 4.6G（任务书 df） | 缺失 → summary `missing_roots`，不崩溃；空 → 0 候选 | 当前空闲空间未在本执行器复测（UNKNOWN） |
| 快照内 repo path | 控制面不存在（租约已回收） | 新逻辑按 168h/720h 年龄窗；不删最新恢复点 | 无法离线证明“已推/已合”，只能保守保留恢复点 |
| integration refs | repo 不存在时不可查 | `uncertain-*` 保留；不联网、不输出凭据 | 同上 |
| bridge.db / lane-inbox | 控制面存在 | 本支未改；原工具 missing/空/旧版路径保持 | 8217 切面归其分支 |
| disk-retention shadow/heartbeat | 控制面未见产物（历史报告） | dry-run 照常；apply 门拒绝时 rc=2 零写 | 生产 apply 启用=UNKNOWN，hard expiry 2026-12-28 |
| 8217 retention-check | 在飞，内容未取 | 不双修、不假设其结论 | 合并顺序待定 |
| lifecycle registry | 存在，validator GREEN | 缺失/坏行 → validator rc=1，部署门应拒绝 | 无新增行 |
| 磁盘 P0 | 任务书 09:03-09:12 实测 0.88G/98% | 低于 watermark → critical tier；单轮 2GiB cap | 现测值 UNKNOWN；本支不执行生产 apply |

## 9. 新问题 / 残余风险

1. **源已消失时无法离线证明已推/已合**：新规则用“保留最新恢复点 + 168h 历史窗 +
   720h 整会话窗”有界化，而不是证明。仍需 keeper 审阅 dry-run 后再启用 apply。
2. **与 8217 在飞分支同文件**：`deploy/disk-retention.py` 可能重叠；本支未碰其切面，
   但合入前需一次 merge/rebase 实测。
3. **生产 apply 仍 UNKNOWN**：本支只推分支、不部署；控制面实际启用由主会话/keeper 按
   shadow 出口（2026-12-28 hard expiry）执行。
