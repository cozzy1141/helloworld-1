# Merge batch 2 · colab-lab · 2026-12-21

- Lane / 分支：`fix/merge-colab-batch2-20261221`
- Marker：**`MERGE-COLAB-BATCH2-DONE`**
- Repo：`colab-lab`
- 隔离目录：`/work/colab-lab-merge-batch2-20261221`
- 基线 beta（合前）：`1a6b887d2c50af8bf39800a87bc9176b0a876fae`
- 源支：`fix/colab-supply-thin2-20261221@0fbc52ddc53962822bd644297b37eadb718212da`
- 性质：把 7611 的 supply thin2 修复合入 `beta`；只合 `beta`，不合 `main`，不部署。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| bash 宿主 hostname 非 `hcss-ecs-47d5` | 初始 `2324e7998be7`；会话迁移后恢复节点 `d2f9c1f22ff4`（12-hex 不单独作为沙箱证明） | PASS |
| `/work` 存在且目标仓为 git 仓 | `/work/colab-lab` 存在；`git rev-parse --show-toplevel` 为 `/work/colab-lab`；`/work/colab-lab-merge-batch2-20261221` 隔离 clone 可建 | PASS |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 4 条重写 GitHub HTTPS/SSH、CNB HTTPS/SSH；无匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 105G | PASS |
| 凭据 | 全流程走 capability broker；日志/报告/提交未记录任何真实凭据值 | PASS |

说明：`workspace_info` 的 `control_host=hcss-ecs-47d5` 是控制面标识，本 lane 的 bash 落在 `/work` 执行节点（非控制面主机）；会话迁移后已重新核验 `/work` 与 broker 远端并重建隔离 clone。

## 1. 合前源支核验（`ls-remote` + 单支 fetch）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/colab-supply-thin2-20261221
1a6b887d2c50af8bf39800a87bc9176b0a876fae  refs/heads/beta
0fbc52ddc53962822bd644297b37eadb718212da  refs/heads/fix/colab-supply-thin2-20261221
$ git rev-list --count origin/beta..origin/fix/colab-supply-thin2-20261221
2
```

| 检查 | 实测 | 判定 |
|---|---|---|
| 源支存在 | `refs/heads/fix/colab-supply-thin2-20261221` 存在 | PASS |
| 源支头 | `0fbc52ddc53962822bd644297b37eadb718212da` | 记录 |
| 独有提交 > 0 | 2 条：`25ea8f3` checkpoint、`0fbc52d` fix(rotation) | PASS |
| 源支 marker | `reports/colab-supply-thin2-20261221.md` 末尾 `COLAB-SUPPLY-THIN2-DONE` | PASS |
| 源支冒烟节 | 第 5 节真实 key-path 冒烟：`PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py`，`SMOKE_RC=0`；第 6 节 Shadow 出口登记（`mode=shadow` / `consumed=false`） | PASS |
| 源支头 keeper 核验 | 源报告未包含 keeper 核验，保持 **UNKNOWN**（不按 PASS 计） | UNKNOWN |
| 源支基线 | 源支基于 `main@9af8612`，与 beta 的 merge-base 为 `9af86124c9705bd07076aa38851394d3dedfccd3`；`beta` 已有同内容 `c8dfd4b`（7496 错峰放行） | 记录 |

结论：源支存在、头明确、独有提交 > 0、marker 与冒烟节齐全，可合。

## 2. 合并（不强合、无冲突）

冲突预判：

```text
$ git merge-tree --write-tree origin/beta origin/fix/colab-supply-thin2-20261221
7174b4d978f1acb2812128ea702a7677034fe14d
rc=0
```

从 `origin/beta` 开本支并 `--no-ff` 合并：

```text
$ git checkout -b fix/merge-colab-batch2-20261221 origin/beta
$ git merge --no-ff origin/fix/colab-supply-thin2-20261221 \
    -m "Merge fix/colab-supply-thin2-20261221 into beta (no-ff; merge-colab-batch2)"
Merge made by the 'ort' strategy.
 harness/rotation_controller.py             | 140 +++++++++++++++++++++++
 reports/colab-supply-thin2-20261221.md     | 146 +++++++++++++++++++++++++++
 tests/smoke_colab_supply_thin2_20261221.py | 169 ++++++++++++++++++++++++++++++
 tests/test_colab_supply_thin2_20261221.py  | 268 ++++++++++++++++++++++++++++++
 4 files changed, 723 insertions(+)
MERGE_RC=0
```

- 合并提交：`6187205218632a1cb510ee40f921ecebfa0cecac`
- `harness/rotation.py` 与 `tests/test_rotation.py` 因 beta 已含同源 7496 修复，合并净 diff 为 0，无冲突，未强解。
- 新修复落点：`harness/rotation_controller.py`（创建前 relay 策略注册、READY 清持久化账号冷却）+ 先失败夹具与真实冒烟 + 源报告。

## 3. 合后测试与真实冒烟

### 3.1 定向回归

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_rotation.py tests/test_rotation_controller.py tests/test_colab_supply_thin2_20261221.py
337 passed, 8 subtests passed in 36.26s
PYTEST_TARGET_RC=0

$ PYTHONPATH=harness python3 tests/test_colab_supply_thin2_20261221.py
Ran 3 tests in 0.392s
OK
NEW_TEST_RC=0
```

### 3.2 整树测试（全量）

```text
$ python3 -m pytest -q -p no:cacheprovider --durations=20 -rf tests
27 failed, 2458 passed, 9 skipped, 4 warnings, 68 subtests passed in 776.67s (0:12:56)
FULL_PYTEST_RC=1
```

失败归类（均与本合并代码面无关）：

- 25 项在合前 beta `1a6b887` 干净基线 clone 上原样复现（`mcp_server_colab_exec` 模块缺失导致 `test_colab_auth`/`test_login_*`/`test_run_remote`/`test_remote_runner`、`HOME=/tmp` 期望、Python 3.13 版本断言、宿主存在 `/content`、`test_okx_sweep_lifecycle` 文档路径等）。
- 另外 2 项为整树并发/临时目录环境抖动：`test_executor_lease::test_bootstrap_spawns_workspace_sync`（tearDown 清理撞 `/tmp/.pi/agent/sessions`）与 `test_rotation_executor_events::test_monitor_wake_shortens_death_confirmation`；这两项单独在合并树与合前 beta 基线上均通过：

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_lease.py::LeaseManagerTest::test_bootstrap_spawns_workspace_sync \
    tests/test_rotation_executor_events.py::DeathEventToOneProbeLostTest::test_monitor_wake_shortens_death_confirmation
2 passed in 1.06s  # 合并树 rc=0；beta 基线同样 2 passed in 1.18s rc=0
```

整树判定：**PASS（带既有环境基线失败；合并增量无新增失败，失败均已在 beta 基线复现或单测隔离复跑通过）**。

### 3.3 修改模块真实冒烟（非仅 unit/build）

- 模块：`tests/smoke_colab_supply_thin2_20261221.py`（真跑 `RotationController.tick()` enabled、真实写策略/状态/`StateStore`，并真调用 `supply_policy.evaluate_supply` shadow 出口）
- 确切命令：`PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py`
- rc 原文：`SMOKE_RC=0`
- stdout 原文关键：首行 `SMOKE_OK`；`actions=["CreateLease"]`；`policy_seen_at_create={"colab-c": true}`；`policy={"backend":19004,"relay":18881}`；`pool_state={serviceable:2,min_serving:4,gap:2,stagger_wait_s:438.0,stagger_bypass:"below_min_serving",top_up:"warm"}`；`primary_cooldown_until=0.0`；`shadow_outlet={"consumed":false,"mode":"shadow","rows":[{kind:"replenish",source:"colab",count:2,mode:"shadow",...}]}`。

冒烟判定：**PASS**。生产最终台数/30min canary/背压验收因不部署保持 **UNKNOWN**（不以本地冒烟替代）。

## 4. beta 推送与源支删除尝试

- beta before：`1a6b887d2c50af8bf39800a87bc9176b0a876fae`
- 合并提交：`6187205218632a1cb510ee40f921ecebfa0cecac`（本报告与结算提交后一次性推送 `HEAD:beta`；最终 beta 头由 `git ls-remote origin refs/heads/beta` 自核并报 keeper）。
- 只推 `beta`，不推 `main`，不部署。

源支删除尝试（任务要求如实记录 403）：

```text
$ git push origin --delete fix/colab-supply-thin2-20261221
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_SRC_RC=1
$ git ls-remote origin refs/heads/fix/colab-supply-thin2-20261221
0fbc52ddc53962822bd644297b37eadb718212da  refs/heads/fix/colab-supply-thin2-20261221
```

403 清单：`fix/colab-supply-thin2-20261221`（HTTP 403，源支未删除，头保持不变）。

## 5. 新问题与观察

- 新问题（产品/代码）：**无**（本节照实保留）。
- 环境/流程观察：
  - 会话中途发生网关错误迁移，旧隔离目录丢失但 checkpoint 分支 `fix/merge-colab-batch2-20261221@6187205` 已推远端；重建隔离 clone 后据远端状态继续，并用既有定向测试/冒烟/整树结果核对。
  - 整树既有 27 项环境失败见 3.2；已给出 beta 基线与单测隔离证据，不冒充全绿。
  - 源支删除 HTTP 403 已如实登记，未绕过保护；`main` 与 beta 保护分支未被删除。
  - 生产 `rotation.json`/`relay-status`/台数与 30min 验收不可见，保持 UNKNOWN；不部署。

## 6. 全流程资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0 正面核验） | 缺失即 BLOCKED（lane_notify blocked + 零写停），本次存在 |
| `/work/colab-lab-merge-batch2-20261221` | 隔离 clone 工作区 | 迁移丢失后从 broker 重新 clone 恢复，已成功 |
| broker remote + `insteadOf` | 拉取/推送与源支删除 | 缺失先补 GitHub→broker rewrite；仍不通则 blocked 零写停；本次正常，仅删除返回 403 |
| `fix/colab-supply-thin2-20261221@0fbc52d` | 待合源支 | 缺失/头变/独有=0/marker/冒烟节缺 → 跳过并报告；本次全部齐备后合并 |
| `fix/merge-colab-batch2-20261221` | checkpoint/整合支 | 已在 15 分钟内推送 checkpoint `6187205`；后续结算提交同支续推 |
| `harness/rotation_controller.py` + `tests/test_colab_supply_thin2_20261221.py` + `tests/smoke_...py` | 合入修复与验收 | 缺失则从源支重新核对；定向 337 passed、夹具 3 OK、真冒烟 rc=0 |
| beta 分支 | 合入目标 | 只在整树/冒烟核验后推一次；before `1a6b887`，最终头以 ls-remote 自核报 keeper |
| 生产 `rotation.json` / `relay-status` / `account-backends.json` / canary | 现网台数与 30min 验收 | 本 lane 不部署不可见 → UNKNOWN；留待授权部署后 30min 窗口验收 |

PLAN 欠账：

1. 本批只合 `beta`，未合 `main`、未部署；生产台数/背压/30min canary 仍 UNKNOWN，待授权部署后跑现网验收。
2. 源支 `fix/colab-supply-thin2-20261221` 删除遇 HTTP 403，保留待后续清理窗口重试。
3. 整树既有环境失败（`mcp_server_colab_exec` 缺失、Python 3.13/`HOME`/`/content`/文档路径断言等 25 项）属仓库既有测试基线债务，另 2 项整树并行临时目录/时序抖动，建议后续环境对齐或测试隔离；非本合并引入。
4. 源报告登记的产品欠账（relay_policy_dir 启动参数核对、手动端口冲突告警路径、8/hr 限流对 floor 补位豁免、effective_min_serving 截断、STARTING 挡轮、unreachable ACTIVE 占槽）继续保留进 PLAN，不因本次合并视为已部署。

`MERGE-COLAB-BATCH2-DONE`
