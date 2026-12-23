# Merge batch 0633 · colab-lab · 2026-12-23

- Lane / 分支：`fix/merge-colab-batch-20261223-0633`
- Marker：**`MERGE-COLAB-BATCH-0633-DONE`**
- Repo：`colab-lab`
- 隔离目录：`/work/colab-merge0633`（唯一后缀；会话临时目录 `/tmp/colab-merge0633-4275`）
- 基线 beta（合前）：`8b87399bc8383dca8ea8c31d9f9d1964e6c0c9d4`（与任务给定 `8b87399` 一致）
- 本批源支：
  - 8146 `fix/colab-beta-promote-check-20261223@1d7cd6c4b25c7e1eb2ce0a32eef171813a0c076e`（纯报告）
  - 8156 `fix/relay-supply-r4-20261223@8e226217ba4b12ba061a909626599cd5c1438c06`（rotation 修复 + 回归夹具 + 报告）
- 8151 `merge-0603`：`fix/merge-colab-batch-20261223-0603@cac687b9daccb4156df99dde1cc7bf4688ee2de0`
- 性质：只合 `beta`，不合 `main`，不部署；只推本 lane `fix/merge-colab-batch-20261223-0633` 与一次 `beta`。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| 租约宿主 | 本 lane 运行于 bridge 租约沙箱：`PI_SESSION_ID=01a29fec-a97d-7734-891a-9678db3a7145`、`BRIDGE_TRACE_ID=bc5dd7d7`；hostname `6f82c4b397a9`（12-hex 仅作标识，不单独作为沙箱证明） | PASS |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条重写 GitHub HTTPS/SSH、CNB HTTPS/SSH；隔离克隆走该 broker，无匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 104G（≥20G） | PASS |
| 凭据 | 全流程走 capability broker；日志/报告/提交未记录任何真实凭据值 | PASS |

## 1. 合前核验（`ls-remote` + 祖先/独有/冲突预判）

```text
$ cd /work/colab-lab && git ls-remote origin 'refs/heads/*' | grep -Ei 'beta|promote|relay|merge|0603|8146|8156|8151'
8b87399bc8383dca8ea8c31d9f9d1964e6c0c9d4  refs/heads/beta
1d7cd6c4b25c7e1eb2ce0a32eef171813a0c076e  refs/heads/fix/colab-beta-promote-check-20261223
8e226217ba4b12ba061a909626599cd5c1438c06  refs/heads/fix/relay-supply-r4-20261223
cac687b9daccb4156df99dde1cc7bf4688ee2de0  refs/heads/fix/merge-colab-batch-20261223-0603
```

### 1.1 8151 `merge-0603` 状态（防双合）

- 隔离目录 `/work/colab-merge0603-01a29fcb` 工作树干净，`HEAD -> fix/merge-colab-batch-20261223-0603 = cac687b`，与远端该支头一致。
- `git merge-base --is-ancestor cac687b beta` → rc=0：**0603 的合并内容已在 `beta=8b87399` 中**（经 0518 批），本 lane **不重复合 0603**。
- 但 `git merge-base --is-ancestor 1d7cd6c cac687b` 与 `... 8e22621 cac687b` 均为 NO，且两者也不在 `beta` 中：**8151 没有合入 8146/8156**，因此本批仍需合并这两支。
- 重合面：0603 的 8095 曾改 `harness/rotation_controller.py`；本次 8156 也改该文件，实际 merge 为 auto-merge 成功、无冲突（见 §2）。

| 源支 | 头（与任务一致） | 已在 beta？ | merge-base | 独有提交 | 内容足迹 | 合前预判 |
|---|---|---|---|---|---|---|
| 8146 `fix/colab-beta-promote-check-20261223` | `1d7cd6c` | NO | `7fd7cee`（main，支自 main 分出） | 2：`c183262` checkpoint、`1d7cd6c` docs（`COLAB-BETA-PROMOTE-CHECK-DONE`） | `reports/colab-beta-promote-check-20261223.md` +193 | 纯报告，无冲突 |
| 8156 `fix/relay-supply-r4-20261223` | `8e22621` | NO | `7fd7cee`（main，支自 main 分出） | 3：`229fef4` fix(rotation)、`65fcbe7` docs、`8e22621` docs（`RELAY-SUPPLY-R4-DONE`） | `harness/rotation_controller.py` +14、`tests/test_bringup_backoff_counted_20261220.py` +21、报告 +115 | 与 0603 文件级重合但切面不同；实际无冲突 |

## 2. 合并（本 lane 分支，no-ff）

```text
$ git checkout -b fix/merge-colab-batch-20261223-0633 beta
$ git merge --no-ff --no-edit origin/fix/colab-beta-promote-check-20261223 -m 'Merge fix/colab-beta-promote-check-20261223 into beta (no-ff; merge-colab-batch-20261223-0633; 8146)'
Merge made by the 'ort' strategy.
 reports/colab-beta-promote-check-20261223.md | 193 +++++++++++++++++++++++++++
 1 file changed, 193 insertions(+)
# -> 4695eb4

$ git merge --no-ff --no-edit origin/fix/relay-supply-r4-20261223 -m 'Merge fix/relay-supply-r4-20261223 into beta (no-ff; merge-colab-batch-20261223-0633; 8156)'
Auto-merging harness/rotation_controller.py
Merge made by the 'ort' strategy.
 harness/rotation_controller.py                 |  14 +++
 reports/relay-supply-r4-20261223.md            | 115 +++++++++++++++++++++++++
 tests/test_bringup_backoff_counted_20261220.py |  21 +++++
 3 files changed, 150 insertions(+)
# -> b644a17
```

- 两支均干净合入，无冲突、无跳过。
- checkpoint 已推本 lane 分支：`fix/merge-colab-batch-20261223-0633@b644a17`（30 分钟内）。

## 3. 合后测试与真实冒烟

### 3.1 8146（纯报告支）

- 无产品模块可冒烟：仅新增 `reports/colab-beta-promote-check-20261223.md`，报告性质为只读核验 + 报告分支。
- 该报告冻结 `beta=372384d`、`main=7fd7cee` 并注明 SHA 口径只对冻结头有效；本批合前 `beta` 已推进到 `8b87399`，不把其拓扑结论套到新头。**无冒烟（纯报告）**。

### 3.2 8156（修改模块真实冒烟，非仅 unit/build）

轮转控制器无独立 CLI；该切面的可执行入口是既有 smoke 脚本，直接真跑控制器。

| 模块 | 确切命令 | 结果（脱敏原文 / rc） |
|---|---|---|
| `harness/rotation_controller.py` bringup backoff | `cd /work/colab-merge0633 && PYTHONPATH=.:harness python3 tests/smoke_bringup_backoff_counted_20261220.py` | 首行 `SMOKE_OK`；`{"backoff_counted_in": 216, "backoff_counted_out": 200, "leases": 200, "plan_actions": ["UnassignLease", "UnassignLease", "Alert", "CreateLease"], "plan_reason": "warm ready, active healthy + min_serving top-up", "pool_state": {"gap": 2, "min_serving": 4, "serviceable": 2, "top_up": "pool"}, ...}`；`SMOKE_RC=0` |
| 回归夹具 | `cd /work/colab-merge0633 && PYTHONPATH=.:harness python3 tests/test_bringup_backoff_counted_20261220.py` | `......` / `Ran 6 tests in 0.211s` / `OK`；`TEST_RC=0` |

## 4. 登记面清单

| 登记面 | 逐项结果 | 判定 |
|---|---|---|
| registry | **无**。未新增/修改 provider/account/port/pool/zone 注册，`harness/__main__.py` 的 `TOOLS` 不变。 | 无登记变更 |
| env | **无**。未新增/修改环境变量、默认配置或凭据注入方式。 | 无 env 变更 |
| 双写面 | **无**。改动只影响内存中 `_backoff` / `_backoff_counted` 的计算顺序，不涉及持久化双写或两处状态同步。 | 无双写 |
| 冲突面 | 文件级重合：0603/8095 与 8156 都改 `harness/rotation_controller.py`；实际 `Auto-merging` 成功，无冲突标记、无跳过。8146 为新报告文件，无重合。 | 已核验，无冲突 |
| schema | **无**。无 DB/SQLite/表迁移；未增删 `rotation.json` / `last_plan.pool_state` 字段，复用既有 `bringup_backoff` 结构。 | 无 schema 变更 |

## 5. 源支删除尝试 / 403 清单

```text
$ git push origin --delete fix/colab-beta-promote-check-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
# rc=1

$ git push origin --delete fix/relay-supply-r4-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
# rc=1
```

- 403 清单（均未删除，删除后 `ls-remote` 复核头不变）：
  - `fix/colab-beta-promote-check-20261223@1d7cd6c4b25c7e1eb2ce0a32eef171813a0c076e`
  - `fix/relay-supply-r4-20261223@8e226217ba4b12ba061a909626599cd5c1438c06`
- 未尝试删除其它 lane 的分支。

## 6. 新问题与观察

- **新问题（产品/代码）：无。** 合并未引入新的失败或缺陷；未触发需要 `lane_notify blocked` 的新故障。
- 观察（非新问题）：8151 的 `merge-0603` 内容已在 `beta`（0518 合入），但 8146/8156 未被其合入；本 lane 只合这两支，未重复合 0603。8146 报告冻结的旧 `beta` SHA 口径提醒仍然适用，不构成新缺陷。
- 生产部署/现网验收不可见，保持 UNKNOWN（本 lane 不部署）。

## 7. 结算

- 合前 `beta`：`8b87399bc8383dca8ea8c31d9f9d1964e6c0c9d4`
- 本 lane 合并头：`fix/merge-colab-batch-20261223-0633`（8146 → 8156；见 §2）
- `beta` 只推一次（fast-forward，本结算提交）；推送后以 `git ls-remote origin refs/heads/beta` 自核头。
- Marker：**`MERGE-COLAB-BATCH-0633-DONE`**

MERGE-COLAB-BATCH-0633-DONE
