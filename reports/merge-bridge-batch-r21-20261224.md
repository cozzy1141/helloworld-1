# Merge bridge batch r21 → beta（MERGE-BRIDGE-R21-DONE）

marker: MERGE-BRIDGE-R21-DONE

- repo: `bridge`，主 workdir `/work/bridge`，本路 linked worktree
  `/work/bridge-wt-merge-r21-20261224`
- 工作分支: `merge/bridge-batch-r21-20261224`（只合 beta，未直推 main）
- 作业时间: 2026-12-23T20:38Z–20:57Z 前后（UTC）
- 目标 beta 起点: `5a639600ceedb62c04db9828813300efda1a8724`
  （ls-remote 实核，与任务给定 `beta5a639600` 一致）
- main 起点: `4b51cb8bd2a5d290948b2fb75ca71f744e28c204`
  （开工 ls-remote 实核，与任务给定已部署 sha 一致；结算时远端已变为
  `511fe76d`，本路未 fetch 新对象，见“新问题”）
- 本批唯一一项: `feat/unified-retention-r2-20261224` `eb3faab8`（8480）

## 0. Gate0

- `hostname` = `62588b9c1c8d`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`），
  `ls /work` 存在，Gate0 通过，未 BLOCKED、未零写。
- 仓库绑定：`origin` fetch=`https://github.com/stickland1101/bridge.git`
  （直连 read token 单仓 TTL）；pushurl=broker
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  （保 ref_allow）。
- 先 `git ls-remote origin refs/heads/beta refs/heads/main` 核头后才写结算：
  `beta=5a639600`、`main=4b51cb8b`；目标支 `eb3faab8`。绑仓正确。
- 本路复用共享仓库 `/work/bridge` 与已有对象，只做显式 ls-remote 与本地
  merge；未 clone、未 fetch、未使用 insteadOf 绕行。传输字节量级：
  本路无 clone/fetch，push 字节量 git 未报告 → **UNKNOWN**。

## 1. 逐支核头、判定与合并结果

| 支 | ls-remote 头 | 独有提交 | 祖先关系（开工时） | 判定 |
|---|---|---|---|---|
| `beta` | `5a639600`（起点） | 对 main 独有 10 | ahead 10 / behind 0（vs `4b51cb8b`） | 合并目标 |
| `feat/unified-retention-r2-20261224` | `eb3faab8`（实核一致） | 对 beta 独有 3（beta 领先 109） | merge-base `bf580c5c`，非 beta 祖先 | 合入 beta |

- `git rev-list --left-right --count 5a639600...eb3faab8` → `109 3`。
- 该支 3 个提交：`22f8aad4` unify growth sources、`02e7f3b6` register five
  legacy hand cron surfaces、`eb3faab8` checkpoint docs。
- 支上冒烟节（`reports/unified-retention-r2-20261224.md`）：manifest checker
  rc=0 PASS；unified dry-run rc=0；13 个 retention 单测全 OK；`go build`/
  `go vet` rc=0。
- 支上登记面：JSON schema `bridge-retention-surface-manifest/v1`，无新 env；
  三条双写面（legacy cron vs unified、lane-inbox alert vs status file、
  `retention_audit` rows vs manifest JSON）；无 DB schema/表变更。
- 支上新问题：报告写“无”。

### 冲突与语义解（deploy/disk-retention.py，7 hunks）

| # | 原冲突行 | 区域 | 解 |
|---|---|---|---|
| 1 | 237 | `_resolve_roots` 返回表 | 同时保留 beta 的 `manifest` 与 source 的 claude/audit/db-baks/acp-binaries/docker inventory roots |
| 2 | 3007 | 计划后 guard | 先跑 source 的 deleted-open dispatch hold，再跑 beta 的 per-item apply guard；两者都计数 |
| 3 | 3088 | manifest 阶段 | 先建 source 的统一 dry-run manifest，再做 beta 的 apply-manifest preflight（失败 rc=2 且零删） |
| 4 | 3176 | apply 记录初始化 | 同时保留 beta `deleted_records/failed_records/planned_selected_bytes` 与 source `applied_records` |
| 5 | 3191 | apply 分支 | 保留 beta guard + 全部原 op，并保留 source 新增 op（claude/audit/db-bak/acp/docker）；失败与成功同时写两套记录 |
| 6 | 3273 | 失败记录 | 同时 append beta failed record（含 rollback）与 source applied-failed record |
| 7 | 3295 | 成功记录 | 同时 append beta deleted record（含 rollback）与 source applied record |

冲突外的最小集成改动：

- argparse 两个 `--manifest` 冲突：beta 的 `--manifest`（apply manifest）
  保留；source 的 dry-run manifest 改用新 `--dry-run-manifest`；
  `--apply-manifest` 保留。这样 dry-run 绝不会写 apply manifest。
- 统一 retention op 由 `UNIFIED_APPLY_OPS` 显式认领：它们有各自的
  verified archive/delete helper，不进入 beta 的 regenerable-only
  `APPLY_RULES` 白名单；未知 op 仍然 fail-closed。
- beta apply manifest 的 `regenerable_only` 改为按实际 deleted 记录计算，
  并新增 `unified_apply_ops` 字段；`manifest_path` 不再被 source 的
  apply-manifest 分支覆盖。
- 两个测试夹具适配合并后的规划器：R2 safety 固定旧 transcript 窗口并关闭
  watermark accel（accel 由 unified 套件覆盖）；unified 套件改用
  `--dry-run-manifest`。

合入 merge commit `3d4e1021`。**PASS**。

## 2. 合后整树门（build + vet）

```
$ go version
go version go1.27.5 linux/amd64
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

（HEAD `3d4e1021`，无输出。）

## 3. 受影响模块冒烟（模块 / 确切命令 / rc 与结果原文）

模块：`deploy/disk-retention.py` + `deploy/retention_unified.py`
（retention dry-run / apply-guard 关键路径，全部临时目录夹具，未触碰生产数据）。

17 个 retention 套件（真实子进程夹具，不只 build）：

```
$ for t in deploy/test_disk_retention.py \
    deploy/test_disk_retention_apply_gate.py deploy/test_disk_retention_apply_r2.py \
    deploy/test_disk_retention_cron_install.py deploy/test_disk_retention_enable_r2.py \
    deploy/test_disk_retention_r2_safety.py deploy/test_disk_retention_wiring.py \
    deploy/test_disk_watermark_governor.py deploy/test_image_retention.py \
    deploy/test_provider_status_retention.py deploy/test_retention_apply_prod.py \
    deploy/test_retention_surface_manifest.py deploy/test_session_archive_retention.py \
    deploy/test_session_backups_retention.py deploy/test_tmp_build_artifact_retention.py \
    deploy/test_transcript_retention.py deploy/test_unified_retention.py; do
    python3 "$t"; done
全部 rc=0；合计 149 tests OK
```

脚本真跑（临时树 `/tmp/r21-retention-smoke`，policy 副本把 deleted-open
`proc_root` 指向空夹具目录、settle=0）：

```
# dry-run
$ python3 deploy/disk-retention.py --config <SM>/policy/policy.json \
  --root <SM>/tree1 --index <SM>/run-dry/index.jsonl --lock <SM>/run-dry/lock \
  --state <SM>/run-dry/state.json --bridge-db <SM>/run-dry/bridge.db \
  --codeg-db <SM>/run-dry/missing-codeg.db --no-alert --now <NOW> \
  --disk-free-bytes 8000000000 \
  --dry-run-manifest <SM>/run-dry/unified-manifest.json
RC=0
{'event': 'summary', 'mode': 'dry-run', 'tier': 'critical', 'halted': False,
 'skipped': 7, 'reclaimed_bytes': 4054, 'actions': 2, 'guard_blocked': 0,
 'deleted_open': {'bytes': 0, 'files': 0, 'state': 'ok', 'stop_bytes': 2147483648},
 'dispatch_hold': 0, 'errors': 0, 'apply_gate': 'not-requested'}
TREE_UNCHANGED=yes

# apply without ack（apply gate）
$ ...same... --apply
RC=2
{'event': 'summary', 'mode': 'dry-run', 'halted': True, 'reclaimed_bytes': 0,
 'actions': 0, 'apply_gate': 'blocked'}
TREE_UNCHANGED=yes

# apply with ack but --manifest is a directory（beta manifest preflight）
$ ...same... --apply --apply-ack keeper-reviewed-dryrun \
  --manifest <SM>/run2-bad/manifest-is-dir
RC=2
{'event': 'summary', 'mode': 'apply', 'halted': False,
 'skipped': 'manifest-preflight-failed', 'reclaimed_bytes': 0, 'actions': 0,
 'apply_gate': 'passed'}
TREE_UNCHANGED=yes

# apply with ack（真实归档/删除，全部在临时树）
$ ...same... --apply --apply-ack keeper-reviewed-dryrun \
  --manifest <SM>/run-ok/apply-manifest.json \
  --apply-manifest <SM>/run-ok/unified-apply-manifest.json
RC=0
{'event': 'summary', 'mode': 'apply', 'tier': 'critical', 'halted': False,
 'skipped': 7, 'reclaimed_bytes': 4014, 'actions': 2, 'guard_blocked': 0,
 'deleted_open': {'bytes': 0, 'files': 0, 'state': 'ok', 'stop_bytes': 2147483648},
 'dispatch_hold': 0, 'errors': 0, 'apply_gate': 'passed'}
UNKNOWN_KEPT=yes
SETTLED_PLAIN=no SETTLED_GZ=yes
MANIFEST_SCHEMA=bridge-disk-retention-apply-manifest/v1
```

## 4. 登记面清单

- **registry/env**：本合并本身无新 env。source 的 manifest schema
  `bridge-retention-surface-manifest/v1` 已在 `docs/disk-retention.md` 登记；
  合并后的 policy 新增 `claude_projects/audit_log/db_baks/acp_binaries/docker/
  guards/threshold_registry` 等配置键，均登记在
  `deploy/disk-retention-policy.json`。
- **双写面**：注册而非新建：(1) legacy hand cron vs unified
  `deploy/disk-retention.py` schedule；(2) `disk-watermark-alerts` lane-inbox
  vs status-file fallback；(3) `retention_audit` DB rows vs manifest JSON；
  (4) 合并后同一 apply 轮同时写 beta apply-manifest（`--manifest`）与
  source unified manifest（`--dry-run-manifest` / `--apply-manifest`），
  文件不同、内容不同，不互相覆盖。
- **与在飞/已结算未合支重叠**：有。`deploy/disk-retention.py` 仍被未合
  refs 改过：`fix/merge-conflict-8380-8266-20261223`（`3340036de`）、
  `fix/disk-retention-apply-gate-20261222`（`ad3f73cae`）、
  `fix/disk-session-git-next-1118-20261223`（`1f9fb26da`）；
  `docs/disk-retention.md` 与前者及 session-git-next 重叠。这些支本批
  未合、未删，留待后续批次按 keeper 排序处理。
- **schema/表登记**：本合并无新 DB DDL。沿用 `retention_audit` 表（8419 已有）；
  新增/保留的是 JSON 文档 schema：`bridge-retention-manifest/v1`、
  `bridge-retention-apply-manifest/v1`、
  `bridge-retention-surface-manifest/v1`、`bridge-retention-dispatch-hold/v1`。

## 5. 全流程节（资源清单 + 生命周期）

- 资源清单：共享仓库 `/work/bridge`（复用对象）；linked worktree
  `/work/bridge-wt-merge-r21-20261224`；本地分支
  `merge/bridge-batch-r21-20261224`；远端 `beta`；source 支 worktree
  `/work/bridge-wt-unified-retention-r2-20261224`；两个只读诊断 detached
  worktree `/tmp/r21-beta-check`、`/tmp/r21-src-check`；临时冒烟目录
  `/tmp/r21-retention-smoke`。无后台服务、无容器、无凭据落盘。
- 生命周期：诊断 worktree 与冒烟目录为一次性资源，结算前已 remove；
  merge worktree 为一次性合并资源，结算后可 `git worktree remove`；
  本地合并分支保留作记录；`beta` 持久；共享对象库持久复用。
- 不适用项：本批不启动服务、不改 systemd/cron、不迁移数据库、不部署，
  因此无生产资源生命周期变化。

## 6. 推送、源支删除尝试与 403

- `git push origin HEAD:beta` →
  `5a639600c..3d4e10211  HEAD -> beta`，`PUSH_RC=0`（经 broker pushurl）。
- 源支删除尝试：
  `git push origin --delete feat/unified-retention-r2-20261224`
  → `- [deleted]  feat/unified-retention-r2-20261224`，`DELETE_RC=0`。
  **实际结果不是 403，而是删除成功**；与 r20 的实测一致。如实记录，
  若策略本应禁止则请 keeper 核 ref_allow。
- `main` 未动：本路没有向 main 推送。

## 7. 新问题

无阻塞新问题。记录三点：

1. 源支删除没有返回预期的 403，实际 rc=0 删除成功（见上）。本 executor 无
   `lane_notify` 可执行入口（`command -v lane_notify` 未找到），故在此结算
   记录，请 keeper 判断是否收紧 ref_allow。
2. P1 年龄无数据源（见第 8 节），属既有缺口，不是本批引入。
3. 合并期间远端 `main` 从 `4b51cb8b` 变为 `511fe76d`。本路只合 beta、
   未 fetch 新 main 对象，因此对当前 main 的 ahead/behind 无法本地重算
   （缺口：无对象且禁全量 fetch）。第 8 节的发车数按开工时实核的
   `4b51cb8b` 计算。
4. source 的 `_plan_transcripts` 把 `recent_guard_h` 同时作为 recent guard
   与 archive-after 窗口传入 `RU.transcript_decision`；policy 设了
   `recent_guard_hours=24` 后，`archive_after_days=14` 不再约束 transcript
   归档窗口（只归档/压缩，不删除；DB ACTIVE 与未 settled tail 仍跳过）。
   本合并保留 source 行为，R2 safety 夹具显式固定旧窗口；请 keeper 判断
   这是否是有意统一语义。

## 8. 发车三数

实测时间 2026-12-23T20:56Z（推送 merge 后、写本报告前）。

| 数 | 值 | 来源 / 说明 |
|---|---|---|
| ahead | 起点 `ahead(main..beta)=10`；合后 `ahead(main..HEAD)=14` | `git rev-list --left-right --count 5a639600...4b51cb8b` / `HEAD...4b51cb8b` |
| behind | 起点 `behind=0`；合后 `behind=0` | 同上；vs 开工时 `4b51cb8b` |
| 最老未提 | 起点 `93cfa0b4`，`ct=1798052933` = 2026-12-23T19:08:53Z，年龄约 **90m**；合后最老为 `22f8aad4`（2026-12-23T14:59:33Z，约 **357m**） | `git log --reverse --format='%ct %h' <main>..HEAD \| head -1` |
| P1 年龄 | **UNKNOWN / FAIL** | 缺口：本 executor 无 taskboard / lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段，git 历史不含 P1 标记 |

## 9. 目标 beta 与自核

- 起点 ls-remote beta=`5a639600`（与任务一致）；main=`4b51cb8b`
  （与任务给定部署 sha 一致）。
- merge 推送后 beta=`3d4e1021107e30f0e92d655ef804c95347a6e4f7`。
- 结算报告（本文件）随后再推一次 beta，最终头以
  `git ls-remote origin refs/heads/beta` 为准。
- 部署健康 `sha-4b51cb8b healthy`、`BRIDGE_RELAY_ZSTD=on`、
  `BRIDGE_PUSH_SHADOW` 未启用属控制面事实，本 executor 不重复核验；
  此处只核到开工时 main SHA 与给定部署 SHA 一致。

## 10. 逐项最终判定

| 项 | 判定 | 依据 |
|---|---|---|
| 逐支核头/独有>0/祖先 | **PASS** | `eb3faab8`，独有 3，merge-base `bf580c5c`，非祖先 |
| 7 hunks 语义合并（两边功能都留） | **PASS** | 见第 1 节表与集成改动 |
| 整树 build/vet | **PASS** | rc=0 / rc=0 |
| retention 脚本真跑（dry-run/apply-guard/apply） | **PASS** | 17 套件 149 tests OK；临时树 dry-run rc=0、无 ack rc=2 gate blocked、坏 manifest rc=2 零删、正常 apply rc=0 |
| 登记面 | **PASS** | 见第 4 节 |
| 全流程资源/生命周期 | **PASS** | 见第 5 节 |
| 新问题 | 无阻塞；3 点记录 | 见第 7 节 |
| 源支删除 | 已尝试，实际成功删除（非 403） | `DELETE_RC=0`，如实列 |
| 发车三数 | ahead/behind/最老未提 **有数**；P1 年龄 **FAIL（缺口点名）** | 见第 8 节 |
