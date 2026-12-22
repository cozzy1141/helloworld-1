# Merge thin3b · colab-lab · 2026-12-22

- Lane / 分支：`fix/colab-merge-thin3b-20261222`
- Marker：**`COLAB-MERGE-THIN3B-DONE`**
- Repo：`colab-lab`
- 隔离目录：`/work/colab-lab-merge-thin3b`（`git worktree`）
- 基线 beta（合前）：`f113a73fb19724f220e15481cc0b4558617a429e`
- 源支：`fix/colab-supply-thin3-20261222@85f6c2871ca428366096953a54efd7947829dd80`
- 性质：把 7675 的 supply thin3 修复合入 `beta`；只合 `beta`，不合 `main`，不部署。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| bash 宿主 hostname 非 `hcss-ecs-47d5` | 初始 `9e8255c7ea1b`；会话迁移后恢复节点 `8d126a325d08`（12-hex 不单独作为沙箱证明） | PASS |
| `/work` 存在且目标仓为 git 仓 | `/work/colab-lab` 存在；`git rev-parse --show-toplevel` 为 `/work/colab-lab`；隔离 worktree `/work/colab-lab-merge-thin3b` 可建 | PASS |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条重写 GitHub HTTPS/SSH、CNB HTTPS/SSH；无匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（3% used） | PASS |
| 凭据 | 全流程走 capability broker；日志/报告/提交未记录任何真实凭据值 | PASS |

## 1. 合前源支核验（`ls-remote` + 单支 fetch）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/colab-supply-thin3-20261222
f113a73fb19724f220e15481cc0b4558617a429e  refs/heads/beta
85f6c2871ca428366096953a54efd7947829dd80  refs/heads/fix/colab-supply-thin3-20261222
$ git rev-list --count origin/beta..origin/fix/colab-supply-thin3-20261222
2
```

| 检查 | 实测 | 判定 |
|---|---|---|
| 源支存在 | `refs/heads/fix/colab-supply-thin3-20261222` 存在 | PASS |
| 源支头 | `85f6c2871ca428366096953a54efd7947829dd80`（与任务书一致） | PASS |
| 独有提交 > 0 | 2 条：`1f0fa1a` checkpoint、`85f6c28` fix(rotation) | PASS |
| 源支 marker | 提交标题含 `COLAB-SUPPLY-THIN3-DONE`；`reports/colab-supply-thin3-20261222.md` 第 4 行与末尾同名 marker | PASS |
| 源支冒烟节 | 源报告第 4 节：定向 `430 passed`、thin2 真冒烟 `SMOKE_OK`/`SMOKE_RC=0` | PASS |
| 合前源树复跑 | `pytest tests/test_rotation.py tests/test_rotation_proxy_target.py` → `119 passed, 8 subtests passed in 4.19s`；`PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py` → `SMOKE_OK`，rc=0 | PASS |
| 源支头 keeper 核验 | 源报告未包含 keeper 核验，保持 **UNKNOWN**（不按 PASS 计） | UNKNOWN |

结论：源支存在、头明确、独有提交 > 0、marker 与冒烟证据齐全，可合。

## 2. 合并（不强合、无冲突）

从 `origin/beta` 开本支并 `--no-ff` 合并：

```text
$ git merge --no-ff origin/fix/colab-supply-thin3-20261222 \
    -m "Merge fix/colab-supply-thin3-20261222 into beta (no-ff; merge-colab-thin3b)"
Merge made by the 'ort' strategy.
 harness/rotation.py                    |  26 +++++
 harness/rotation_controller.py         |  32 ++++--
 reports/colab-supply-thin3-20261222.md | 194 +++++++++++++++++++++++++++++++++
 tests/test_rotation.py                 |  33 ++++++
 tests/test_rotation_proxy_target.py    |  58 ++++++++++
 5 files changed, 335 insertions(+), 8 deletions(-)
MERGE_RC=0
```

- 合并提交：`9dfecd4f92b02b20847e368f590fdec71c861868`
- 无冲突、未强解；源支相对 beta 的 335 行全部落入合并树。
- checkpoint 分支已在 15 分钟内推送：`origin/fix/colab-merge-thin3b-20261222@9dfecd4`。

## 3. 合后测试与真实冒烟

### 3.1 定向回归

```text
$ PYTHONPATH=harness python3 -m pytest \
    tests/test_rotation.py tests/test_rotation_controller.py \
    tests/test_rotation_proxy_target.py tests/test_rotation_portfix.py \
    tests/test_colab_supply_thin2_20261221.py tests/test_bringup_backoff_counted_20261220.py \
    tests/test_supply_policy.py tests/test_pool_scaleout_optimizations.py -q
430 passed, 8 subtests passed in 6.69s
TARGET_RC=0
```

### 3.2 整树测试（全量）

```text
$ PYTHONPATH=.:harness python3 -m pytest tests/ -q
25 failed, 2462 passed, 9 skipped, 4 warnings, 68 subtests passed in 750.20s (0:12:30)
FULLTEST_RC=1
```

失败归类（均与本合并代码面无关）：将整树失败文件在合前 beta `f113a73` 干净 worktree 上原样复跑：

```text
$ PYTHONPATH=.:harness python3 -m pytest \
    tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
    tests/test_login_finish.py tests/test_login_start.py \
    tests/test_okx_sweep_lifecycle_20261211.py tests/test_remote_runner.py tests/test_run_remote.py -q
25 failed, 48 passed in 6.73s
BASELINE_RC=1
$ diff <(FAILED 列表 baseline) <(FAILED 列表 merged)
（空）
```

- 失败集合与合并树**完全一致**：`mcp_server_colab_exec` 模块缺失（`test_colab_auth`/`test_login_*`/`test_run_remote`/`test_remote_runner`）、`XDG/HOME` 配置路径断言（`test_config`）、宿主 runtime quirks（`test_env_report`）、`test_okx_sweep_lifecycle` 文档路径断言。
- 整树判定：**PASS（带既有环境基线失败；合并增量无新增失败）**。裸 `pytest` 整树并非全绿，这一点不洗成 PASS。

### 3.3 修改模块真实冒烟（非仅 unit/build）

模块：rotation / supply / bring-up。三条冒烟均真启动 `RotationController.tick()` enabled、真实写 relay 策略文件/状态文件/`StateStore`，并真调用 `supply_policy.evaluate_supply` 影子出口：

```text
$ PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py
SMOKE_OK
rc=0
$ PYTHONPATH=harness python3 tests/smoke_replenish_stagger_minserving_20261221.py
SMOKE_OK
rc=0
$ PYTHONPATH=harness python3 tests/smoke_bringup_backoff_counted_20261220.py
SMOKE_OK
rc=0
```

thin2 冒烟 stdout 关键实测（含本轮新增字段）：`actions=["CreateLease"]`、`policy={"backend":19004,"relay":18881}`、`policy_seen_at_create={"colab-c": true}`、`pool_state={accounts:8, serviceable:2, min_serving:4, gap:2, unreachable:0, starting:0, starting_stalled:0, backoff_accounts:0, stagger_bypass:"below_min_serving"}`、`primary_cooldown_until=0.0`、`shadow_outlet={"consumed":false,"mode":"shadow",...}`。

冒烟判定：**PASS**。生产最终台数 / 30min canary / 背压验收因不部署保持 **UNKNOWN**（不以本地冒烟替代）。

## 4. beta 推送与源支删除尝试

- beta before：`f113a73fb19724f220e15481cc0b4558617a429e`
- 合并提交：`9dfecd4f92b02b20847e368f590fdec71c861868`（本报告提交后一次性推送 `HEAD:beta`；最终 beta 头由 `git ls-remote origin refs/heads/beta` 自核并报 keeper）。
- 只推 `beta`，不推 `main`，不部署。

源支删除尝试（任务要求如实记录 403）：

```text
$ git push origin --delete fix/colab-supply-thin3-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_SRC_RC=1
$ git ls-remote origin refs/heads/fix/colab-supply-thin3-20261222
85f6c2871ca428366096953a54efd7947829dd80  refs/heads/fix/colab-supply-thin3-20261222
```

403 清单：`fix/colab-supply-thin3-20261222`（HTTP 403，源支未删除，头保持不变）。

## 5. 新问题与观察

- 新问题（产品/代码）：**无**（本节照实保留）。
- 环境/流程观察：
  - 会话中途发生网关错误迁移（旧租约传输中断）。迁移后 `/work/colab-lab-merge-thin3b` 的 worktree `.git` 元数据丢失；`iso-manifest.json` 显示 head `9dfecd4`、分支已推、`status_lines=0`，遂从 `origin/fix/colab-merge-thin3b-20261222` 重建 worktree 继续，未丢提交。
  - 整树既有 25 项环境失败见 3.2；已在 beta 基线复现同一失败集合，不冒充全绿。
  - 源支删除 HTTP 403 已如实登记，未绕过保护。
  - 生产 `rotation.json`/`relay-status`/台数与 30min 验收不可见，保持 UNKNOWN；不部署。

## 6. 全流程资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0 正面核验） | 缺失即 BLOCKED（lane_notify blocked + 零写停），本次存在 |
| `/work/colab-lab-merge-thin3b` | 隔离 worktree | 迁移后元数据丢失，已从已推分支重建，未丢提交 |
| broker remote + `insteadOf` | 拉取/推送与源支删除 | 缺失先补 GitHub→broker rewrite；仍不通则 blocked 零写停；本次正常，仅删除返回 403 |
| `fix/colab-supply-thin3-20261222@85f6c28` | 待合源支 | 缺失/头变/独有=0/marker/冒烟证据缺 → 跳过并报告；本次齐备后合并 |
| `fix/colab-merge-thin3b-20261222` | checkpoint/整合支 | 15 分钟内已推 `9dfecd4`；结算提交同支续推 |
| `harness/rotation.py` / `harness/rotation_controller.py` + 两个测试文件 | 合入修复与验收 | 缺失则从源支重新核对；定向 430 passed、三条真冒烟 rc=0 |
| beta 分支 | 合入目标 | 只在整树/冒烟核验后推一次；before `f113a73`，最终头以 ls-remote 自核报 keeper |
| 生产 `rotation.json` / `relay-status` / `account-backends.json` / canary | 现网台数与 30min 验收 | 本 lane 不部署不可见 → UNKNOWN；留待授权部署后验收 |

PLAN 欠账：

1. 本批只合 `beta`，未合 `main`、未部署；生产台数/背压/30min canary 仍 UNKNOWN，待授权部署后跑现网验收。
2. 源支 `fix/colab-supply-thin3-20261222` 删除遇 HTTP 403，保留待后续清理窗口重试。
3. 整树既有环境失败（`mcp_server_colab_exec` 缺失、`XDG/HOME` 配置路径、宿主 runtime quirks、文档路径断言等 25 项）属仓库既有测试基线债务，建议后续环境对齐或测试隔离；非本合并引入。
4. 源报告登记的产品欠账（`_pool_replace_dead` 无 grace、8/hr 限流对 floor 补位、手动端口冲突仅告警、relay backend_states 无 per-backend agents、`stagger_bypass` 残留等）继续保留进 PLAN，不因本次合并视为已部署。

`COLAB-MERGE-THIN3B-DONE`
