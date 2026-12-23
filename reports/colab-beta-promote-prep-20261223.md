# Colab beta promote prep · colab-lab · 2026-12-23

- Lane / 分支：`fix/colab-beta-promote-prep-20261223`
- 结算 marker：`COLAB-BETA-PROMOTE-PREP-DONE`
- 性质：**只读拓扑核验 + beta 头整树测试 + 报告分支**。未改代码，未合/推 `main`/`beta`，未删任何分支，未部署；只推本支。
- 待核 beta 头：`1673f092a1c6d891c224520962cee2af753194e5`
- 当前 main 头：`7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`
- 判定：**作废（no-op）**。`beta@1673f09` 已是 `main@7fd7cee` 的祖先：beta 独有提交 = **0**，两树完全相同（`7aa35ead...`），没有可整提或 cherry-pick 的内容。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| 租约宿主 / 非控制面 | 会话带 `BRIDGE_CRED_*` 租约环境；执行端 hostname `1bec8bc3dd96`（12-hex 不单独作为沙箱证明，另由 `/work`、git 仓、broker remote 共同佐证） | PASS |
| `/work` 存在且目标仓为 git 仓 | `/work/colab-lab` 存在，`git rev-parse --is-inside-work-tree` = `true` | PASS |
| remote 经 `insteadOf` 指向 broker | 全局 rewrite：GitHub HTTPS/SSH、CNB HTTPS/SSH → `https://code.stickland.top/v1/cred/v1/git/git/...`；`origin` 实际显示为 broker 地址；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘充足 | `/work` 与 `/tmp` 同 overlay，108G 总量、约 106G 可用（≥ 20G 门限） | PASS |
| 凭据 | 全程走 capability broker；报告/日志/提交不含任何 token、口令或身份值 | PASS |
| 隔离 | 独立全量 clone `/work/colab-promote-61fc177d`（唯一后缀，未用共享 checkout）；会话临时目录 `/tmp/colab-promote-61fc177d`。未使用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

## 1. 基线（`ls-remote`，只读）

```text
$ git ls-remote origin refs/heads/main refs/heads/beta
1673f092a1c6d891c224520962cee2af753194e5	refs/heads/beta
7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a	refs/heads/main
```

| 分支 | 头 |
|---|---|
| `beta` | `1673f092a1c6d891c224520962cee2af753194e5`（`docs(reports): merge batch 2148 (MERGE-COLAB-BATCH-2148-DONE)`） |
| `main` | `7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`（`Merge pull request #19 from stickland1101/beta`） |

## 2. 拓扑 / 独有提交清单 / 三选一判定

```text
$ git merge-base origin/main origin/beta
1673f092a1c6d891c224520962cee2af753194e5
$ git merge-base --is-ancestor origin/main origin/beta ; echo rc=$?
rc=1
$ git merge-base --is-ancestor origin/beta origin/main ; echo rc=$?
rc=0
$ git rev-list --left-right --count origin/main...origin/beta
2	0
$ git log --oneline origin/main..origin/beta
（空）
$ git log --oneline origin/beta..origin/main
7fd7cee Merge pull request #19 from stickland1101/beta
971bb4d Merge pull request #18 from stickland1101/beta
```

- **祖先方向**：`beta` 是 `main` 的祖先；`main` 不是 `beta` 的祖先。
- **beta 独有提交 = 0**；main 独有提交 = 2，且两条都是 merge 胶水：
  - `7fd7cee` 两父为 `971bb4d`、`1673f09`（PR #19 直接把 beta 头合入 main）。
  - `971bb4d` 两父为 `b553320`、`55ef46a`（PR #18 合入更早的 beta 头）。
- **逐独有提交分类**：无 beta 独有提交，故没有“代码 / 报告 / 已取代”条目可分类。

```text
$ git rev-parse origin/main^{tree} origin/beta^{tree}
7aa35eaddf03490921a687d9347ccab88d9173e8
7aa35eaddf03490921a687d9347ccab88d9173e8
$ git merge-tree --write-tree origin/main origin/beta
7aa35eaddf03490921a687d9347ccab88d9173e8
MERGE_TREE_RC=0
$ git diff --stat origin/beta origin/main
（空）
```

### 2.1 三选一明确建议

| 选项 | 判定 | 理由 |
|---|---|---|
| **整提** | **NO** | beta 已完整包含在 main；把 main 指向 beta 反而会丢掉 PR #18/#19 的 merge 结构，且不是 fast-forward。做 merge 也是 no-op。 |
| **cherry-pick** | **NO** | beta 独有提交为 0，没有可挑的提交；挑任何一个都是空操作。 |
| **作废** | **YES（推荐）** | 待提升积压为 0，PR 材料应按“已包含 / no-op”关闭，不重复合并、不强推。 |

- **冻结 SHA**：`beta=1673f092a1c6d891c224520962cee2af753194e5`，`main=7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`，共同树=`7aa35eaddf03490921a687d9347ccab88d9173e8`。
- **回滚点**：`main=7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`（本次不改）；若误产生 merge/推送，回滚到 `7fd7cee`。`beta` 保持 `1673f09`，无需回滚。
- **canary 判据**：本次 no-op **不适用 canary**。若后续确有真实提升/部署，再按：**台数** = 先 1 台 canary，通过后最多 2–3 台，不全量；**spawn** = canary 上真启动进程 rc=0、连续 3 次重启成功、健康端点 200；**真行** = 至少 1 次真实 lease/rotation 或真实 CLI 关键路径（unit/build 不算），观察 30 分钟无新增 ERROR；任一项失败即回滚。
- 若目标是把落后的 `beta` 刷新到 `main`，那是**另一个同步动作**（fast-forward beta → main，需 merge lane 且只推 beta 一次），不在本提升预检授权内；本 lane 未执行。

## 3. 验收（隔离 clone，beta 头真跑）

### 3.1 beta 头整树测试

在 `origin/beta@1673f09` detached 树上按仓库 README 的全量入口真跑：

```text
$ cd /work/colab-promote-61fc177d/tests
$ COLAB_LAB_CONFIG=/tmp/colab-promote-61fc177d/lab-config \
  TMPDIR=/tmp/colab-promote-61fc177d \
  python3 -m unittest discover
Ran 1862 tests in 431.469s

FAILED (failures=3, errors=21, skipped=9)
UNITTEST_RC=1
```

**不判整树全绿**。失败分类（均与本次提升无关；`beta` 与 `main` 树完全相同）：

| 类别 | 数量 | 明细 |
|---|---:|---|
| 缺 `mcp_server_colab_exec` | 21 errors | `test_colab_auth` 7、`test_login_finish` 3、`test_login_start` 4、`test_remote_runner` 2、`test_run_remote` 5；均为 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'` |
| 宿主环境断言 | 2 failures | `test_env_report.CollectHostTest.test_keys_present`（期望 Python 3.11，本机 3.13.18）；`test_env_report.CollectHostTest.test_runtime_quirks_keys`（本机存在 `/content`） |
| HOME 路径 | 1 failure | `test_config.NamedAccessorsTest.test_defaults_with_clean_env`（`HOME=/tmp` 时实际 `/tmp/.config/colab-lab`，期望 `/root/.config/colab-lab`） |

定向复核（只针对 3 条 failure，`HOME=/root`）：

```text
$ HOME=/root TMPDIR=/tmp/colab-promote-61fc177d \
  COLAB_LAB_CONFIG=/tmp/colab-promote-61fc177d/lab-config \
  python3 -m unittest -v test_config.NamedAccessorsTest.test_defaults_with_clean_env \
  test_env_report.CollectHostTest.test_keys_present test_env_report.CollectHostTest.test_runtime_quirks_keys
test_defaults_with_clean_env ... ok
test_keys_present ... FAIL
test_runtime_quirks_keys ... FAIL
Ran 3 tests in 1.315s
FAILED (failures=2)
TARGETED_RC=1
```

即 HOME 项在 `HOME=/root` 下通过；剩余 2 条是 Python 版本与 `/content` 的宿主差异，不是仓库回归。

### 3.2 修改模块冒烟

- **无修改模块**：本 lane 无代码/测试/配置改动，故**无模块冒烟**；不把 unit/build 冒充冒烟。
- 真实 CLI 环境证据（非提升路径、不判 PASS）：`PYTHONPATH=.:harness python3 harness/env_report.py --out /tmp/.../env-report.json --skip-net` → `ENV_REPORT_RC=3`，输出 `usable=False`（本机无 GPU）。仅登记宿主限制。

## 4. 登记面清单（逐项）

| 登记面 | 本 lane 内容/位置 | 状态/理由 |
|---|---|---|
| 代码改动 | **无** | 纯核验/报告；不改产品代码、测试、部署配置 |
| 报告文件 | `reports/colab-beta-promote-prep-20261223.md`（本文件） | 新增，仅本支提交 |
| 结算 marker | `COLAB-BETA-PROMOTE-PREP-DONE` | 报告末尾单独一行 |
| 推送分支 | `fix/colab-beta-promote-prep-20261223`（基于 `origin/main=7fd7cee` + 本报告） | 只推本支；不推 `main`/`beta`，不删支 |
| PR / 提升元数据 | 源 `beta@1673f09` → 目标 `main@7fd7cee` | **作废/no-op**：无独有提交、树相同；不建议开提升 PR |
| 冲突面 | 共享 `/work/colab-lab` 未触碰；其他 lane 内部态不可见 | 无本地写冲突；其他 lane 状态 **UNKNOWN**，不冒充已核对 |
| shadow | 无新增/修改 shadow 分支或开关 | **shadow 无** |
| 远端受保护/备份分支 | `main`、`beta` 等 | 未改、未删；推送后再次 `ls-remote` 自核头未变 |
| 分支删除 | 无删除尝试 | 无 403 可登记 |

## 5. 新问题与观察

- **新问题：无**（无新增仓库缺陷、无新增回归、无阻塞）。
- 既有环境基线债务（整树非全绿的原因）：缺 `mcp_server_colab_exec`（21）、宿主 Python 3.13/存在 `/content`（2）、`HOME=/tmp` 路径断言（1，`HOME=/root` 即过）。与 `beta`/`main` 树差异无关，本 lane 不修复。
- 任务前提“待提升积压”在本次核验时为 **0**：`beta@1673f09` 已在 `main@7fd7cee` 内，且 main 只多两个 merge 提交。若 keeper 侧仍显示积压，应以本次 `ls-remote` 为准并重新核对；其他 lane 可能随时推进 refs。
- 宿主观察：`/content` 存在、Python 3.13.18、`HOME=/tmp`，与测试期望的 3.11/无 `/content` 不同；属执行端环境差异，不是仓库问题。
- 生产部署/canary 状态本执行端不可见 → **UNKNOWN**，未部署、不按 PASS。

COLAB-BETA-PROMOTE-PREP-DONE
