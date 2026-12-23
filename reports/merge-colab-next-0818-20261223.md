# Colab merge batch 0818 · colab-lab · 2026-12-23

- 分支：`fix/merge-colab-next-0818-20261223`
- Marker：`MERGE-COLAB-NEXT-0818-DONE`
- 仓库：`colab-lab`；隔离 clone：`/work/colab-merge0818`（本 lane 专属，未用共享 checkout）
- 会话临时目录：`/tmp/colab-merge0818-7803`
- 基线：`origin/beta` = `b703e6391bbaa5759378027f5ddda700b002e33b`
- 合并头（本报告提交前）：`805213f`
- 性质：merge lane。只推 `beta` 一次，另推本 lane 的 `fix` 支；不推 `main`，不删分支。
- 状态：已合并（报告随 beta 推送）。

## 0. Gate0（正面条件）

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；`hostname=69b2d65de601`；`workspace_info`：`control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab`、control `/home/collin/colab-lab` ↔ executor `/work/colab-lab` | PASS（12-hex 主机名只作一项，不单独当沙箱证明） |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --abbrev-ref HEAD` → `main`；`status -b` → `## main...origin/main` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS/SSH、CNB HTTPS/SSH → `code.stickland.top`） | PASS |
| 磁盘 ≥20G | `df -h /work` → overlay 108G，可用 107G | PASS |
| 凭据 | capability broker / `cred-git-helper`；本报告与日志不含 token 值 | PASS |
| 隔离 | 独立 clone `/work/colab-merge0818`；`TMPDIR=/tmp/colab-merge0818-7803` | PASS |

## 1. 批次与逐支核头（ls-remote）

任务口径：`已结算待合 8182 instabox-true-lane-check / 8186 colab-supply-r6 / 8191 instabox-executor-canary`；
`8192 train 清单支不合（供整提 FF）`。编号与分支的对应以 `reports/instabox-executor-canary-20261223.md`
§Prior-lane cross-check 的 8182→true-lane-check、8186→supply-r6 记录为准（8191→executor-canary 按任务顺序；
编号映射见 §5 的 UNKNOWN 说明）。

| 项 | 分支 | 远端头（fresh `ls-remote`） | 独有 commit（`beta..branch`） | 冒烟节 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 8182 | `fix/instabox-true-lane-check-20261223` | `30bdd74`（存在，与本端一致） | 2 | 有（报告 §4 冒烟节） | 合入 |
| 8186 | `fix/colab-supply-r6-20261223` | `5d776d3`（存在，与本端一致） | 2 | 有（报告 §冒烟节） | 合入 |
| 8191 | `fix/instabox-executor-canary-20261223` | `1bae3e7`（存在，与本端一致） | 1 | 有（报告 §Smoke） | 合入 |
| 8192 | `fix/colab-beta-b703-train-20261223` | `34af5a1`（存在） | 1 | 有 | **不合**（任务指定；整提 FF 用） |

缺支/跳过：无（三支均存在且有独有 commit 与冒烟节）。

## 2. 合并结果

在 `/work/colab-merge0818` 从 `origin/beta` 建 `fix/merge-colab-next-0818-20261223`，逐支 `--no-ff` 合并：

| 顺序 | 源支 | merge commit | 冲突 |
| --- | --- | --- | --- |
| 1 | `fix/instabox-true-lane-check-20261223` | `9854e0d` | 无（ort 策略） |
| 2 | `fix/colab-supply-r6-20261223` | `3083a48` | 无（ort 策略） |
| 3 | `fix/instabox-executor-canary-20261223` | `805213f` | 无（ort 策略） |

合并内容：`harness/rotation_controller.py`、`harness/executor_canary.py`、相关 tests、3 份 lane 报告。
无冲突跳过项。`fix/colab-beta-b703-train-20261223` 未合入。

## 3. 整树门与冒烟

### 3.1 整树门：FAIL（既有红，无新增红）

命令：

```bash
python3 -m pytest -q
```

结果原文（脱敏）：

```text
30 failed, 2555 passed, 9 skipped, 4 warnings, 70 subtests passed in 756.61s (0:12:36)
rc=1
```

基线对照：把同一组 30 个 failed node id 在 `b703e63` 的独立 worktree 重跑：

```text
30 failed in 2.54s
rc=1
```

30/30 与基线同名同数 → 本批**未引入新红**；整树门仍如实判 **FAIL**（不是全绿，也未洗成 PASS）。

### 3.2 冒烟节（模块 / 确切命令 / 结果原文脱敏 rc）

| 模块 | 确切命令 | 结果原文（脱敏） | 判定 |
| --- | --- | --- | --- |
| 合并后定向单测（executor canary + supply r6） | `python3 -m pytest -q tests/test_executor_canary_20261223.py tests/test_colab_supply_thin2_20261221.py` | `23 passed in 0.67s`；rc=0 | PASS |
| laneq 免费额度/冷却/relay 真 CLI | `TMPDIR=/tmp/colab-merge0818-7803 python3 tests/smoke_laneq_free_cooldown_relay_20261223.py` | JSON 断言：`free_429_requeued_not_failed=true`、`free_retry_succeeded=true`、`no_duplicate_dispatch=true`、`relay_503_not_retried=true`、`relay_503_unknown=true`、`backoff_observed=true`；`requests={"canary-free-429":2,"canary-relay-503":1}`；rc=0 | PASS |
| executor canary 自测 | `python3 harness/executor_canary.py --self-test` | `SELFTEST=PASS cases=34`；rc=0 | PASS |

冒烟判定：**PASS**（真 CLI / 真进程路径，不只是 unit/build）。整树门与冒烟分开记：整树 **FAIL**，冒烟 **PASS**。

## 4. 登记面清单

| 面 | 本批情况 | 说明 |
| --- | --- | --- |
| registry | 分支 ref 已逐支 `ls-remote` 核对；`beta=b703e63` 合前复核 | 本执行端无统一 lane DB/inbox 可读（`/tmp/.local/state/bridge` 不存在）→ lane 编号映射部分 UNKNOWN |
| env | 无 | 合入内容未改 env/config/凭据文件；未写生产 state |
| 双写面 | 无 | 合入代码不涉及统一 DB / legacy 双写；本 lane 只做 git 合并 |
| 冲突面 | 无 | 三支 `--no-ff` 均无冲突；并发 beta 推进在推送前用 `ls-remote` 复核 |
| schema | 无 | 合入内容无 DB schema / 配置 schema 变更 |

## 5. 源支删除与偏差

- 删除尝试（`git push --dry-run origin --delete <branch>`，仅 dry-run）：
  - `fix/instabox-true-lane-check-20261223` → broker 未拒绝（dry-run 显示 `[deleted]`，rc=0）
  - `fix/colab-supply-r6-20261223` → 同上
  - `fix/instabox-executor-canary-20261223` → 同上
- 按“禁删分支”规则**未实际删除**，三支保留；无 403 可记（broker 未返回 403，与预期不同，见新问题）。
- `8192 train` 支未合，保留给整提 FF。

## 6. 新问题

1. **lane 编号映射歧义（低危，UNKNOWN）**：`reports/instabox-executor-canary-20261223.md` 写
   `8182 fix/instabox-true-lane-check-20261223`、`8186 fix/colab-supply-r6-20261223`；任务文本把
   `8186` 放在 true-lane-check 后、`8191` 放在 supply-r6 后。现象/证据如上；影响是审计时编号与分支可能对不上；
   建议 registry 输出显式 `issue → branch` 表。本 lane 按分支名合并，三支均已合入，映射不影响合入完整性。
2. **源支删除未出现预期 403（低危）**：dry-run 显示可删。影响：若误执行真删会丢源支；建议保持“禁删”规则或用受保护 ref。本 lane 未实际删除。

## 7. 结算

- `beta` 推送：本报告提交后只推一次（`origin HEAD:refs/heads/beta`，FF）。
- 自核：推送后 `ls-remote origin refs/heads/beta` 应等于本 lane 头。
- Marker：`MERGE-COLAB-NEXT-0818-DONE`。
