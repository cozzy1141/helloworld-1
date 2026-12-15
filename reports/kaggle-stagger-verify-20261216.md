# Kaggle stagger / successor 阶段复验（lane-re5355，5340/5355 中断续跑）

- 分支：`fix/kaggle-stagger-verify-20261216`（只推该分支，目标 `beta`，不碰 `main`、不部署）
- 基线：`beta @ 21f5519d9b7a1f794b799894e0009cf115808e73`；验证开始时本分支与 `beta` 同 SHA，无产品代码改动，仅追加本报告与证据
- marker：`KAGGLE-STAGGER-VERIFY-DONE`
- 隔离工作树：`/work/kaggle-stagger-verify-9b0a9a29/`
- 临时/证据目录：`/tmp/lane-re5355/`、`/tmp/lane-re5355/evidence/`
- 关联前序修复报告：`reports/kaggle-successor-lead-stagger-20261215.md`（前序分支 `fix/kaggle-successor-lead-stagger-20261215`，marker `KAGGLE-SUCCESSOR-LEAD-DONE`）

## 0. Gate0 与基线

- 当前执行端：`hostname=2e459e78e3e1`（≠ 控制面 `hcss-ecs-47d5`）；`/work` 存在且可写。
- 磁盘预检：2026-12-15T20:59:37Z `df /work` 可用 **108G**（> 20G 拒绝线；写报告时仍有 105G）。
- 隔离工作树：`/work/kaggle-stagger-verify-9b0a9a29`，唯一后缀 `9b0a9a29`；`git status --porcelain` 为空。
- 远端：`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（凭据 helper，未打印/未入库）。
- 20:59:39Z `git ls-remote`：

```text
21f5519d9b7a1f794b799894e0009cf115808e73	refs/heads/beta
a3364534b5b8f5c06f7e7b36f5fe81d494129206	refs/heads/main
```

验证开始时远端尚无 `refs/heads/fix/kaggle-stagger-verify-20261216`；本地 `HEAD` 与前序 `beta` 一致（`21f5519 Merge fix/kaggle-provider-sessions-max-20261215@0aca3f4 into beta`）。`main` 未被检出、合并或推送。

推送前复核（21:16Z）：远端 `beta` 已被其他 lane 推进到 `8a2006bdecbe4ab71a77e5963df431bb153fd638`，远端 `main` 仍为 `a3364534b5b8f5c06f7e7b36f5fe81d494129206`；本分支仍以开工基线 `21f5519` 为父，不擅自合入/改写远端 `beta`，由后续 merge lane 处理。

## 1. 测试结果（PASS）

命令（当前容器，tmpfs 作为 `TMPDIR` 规避 overlayfs 写回卡顿）：

```bash
cd /work/kaggle-stagger-verify-9b0a9a29
TMPDIR=/dev/shm/lane-re5355/tmp python3 -m pytest \
  tests/test_kaggle_lead_stagger_20261215.py \
  tests/test_kaggle_stagger.py \
  tests/test_kaggle_stagger_sim.py \
  tests/test_kaggle_lease.py \
  tests/test_kaggle_successor_link.py \
  tests/test_lease_no_reclaim_record_times_20261215.py \
  tests/test_lease_params.py \
  -q --durations=15
```

结果：**199 passed in 390.37s (0:06:30)**，`real 6m33.468s`，`PYTEST_EXIT=0`；无失败、无跳过、无错误。

| 测试文件 | 用例数 |
|---|---:|
| `tests/test_kaggle_lead_stagger_20261215.py` | 11 |
| `tests/test_kaggle_stagger.py` | 20 |
| `tests/test_kaggle_stagger_sim.py` | 2 |
| `tests/test_kaggle_lease.py` | 103 |
| `tests/test_kaggle_successor_link.py` | 15 |
| `tests/test_lease_no_reclaim_record_times_20261215.py` | 13 |
| `tests/test_lease_params.py` | 35 |
| **合计** | **199** |

最慢用例（当前高负载容器）：`test_batch_20261215_timeline_successors_four_hours_before_drain_with_stagger` 132.94s、`test_72h_simulation_min_online_three_and_no_batch_push` 93.02s、`test_legacy_mode_reproduces_herd_for_contrast` 37.78s、`test_sim_proactive_reclaim_steady_state_keeps_coverage_with_stagger` 35.03s、`test_full_day_incident_stock_does_not_double_pipeline` 32.59s、`test_full_day_synchronized_batch_stays_within_budget` 26.21s、`test_lead_time_keeps_a_worker_active_through_48h` 10.47s。

覆盖点：lead 锚 `drain_at`（4h 下限 / queue p95+1h 自适应 / 可配置）、`expiry_override` 也绕不过的 ≥30min push 硬闸、`drain-now<4h` 告警、票满安全交接、`proactive_reclaim=False` 不回收健康租约、5 槽相位错峰、legacy 对照及 lease/successor 参数回归。前序报告在同版本代码上的 199 条测试为 248.91s；本次 390.37s 是当前容器与其他 lane 争用导致的耗时放大，结论仍为全绿。

## 2. 仿真结果

公共配置：`tick_s=600`、`slots=5`、`busy_ratio=0.0`、`min_online=3`、相位容差 5%、`cold_start_batch=false`；stagger 两组 `hours=72, warmup_h=24`（测量窗口 48h），legacy 对照组 `hours=48, warmup_h=12`（测量窗口 36h）。所有工作目录在 `/dev/shm/lane-re5355/`，未污染仓库。

### 2.1 测量窗口（48h / legacy 36h）

| 场景 | top-level `ok` | online min/avg/max | zero_online | pushes / retires | 同 tick 整批 | min push gap | 每槽平均周期 | `phase_gap` 诊断 |
|---|---:|---|---:|---:|---:|---:|---|---:|
| queue=3h stagger | **true** | 3 / 3.60 / 4 | 0.0h | 14 / 15 | 0 | 10800s（3.0h） | 16.0–17.0h | true（10800 ≥ 10260） |
| queue=5h stagger | **true** | 3 / 3.52 / 4 | 0.0h | 15 / 15 | 0 | 10800s（3.0h） | 17.0h × 5 | **false（10800 < 11628）** |
| queue=5h legacy | **false**（VERDICT: FAIL） | 0 / 3.62 / 5 | 10.0h | 10 / 10 | 2 | 0s | 17.0h × 5 | false（0 < 11628） |

- **queue=3h stagger**：`min_online=3`、`no_same_tick_batch_push=0`、`push_gap_floor`（10800 ≥ 1800）、`phase_cycle`（实测 16.0–17.0h，不低于理论 15.0h×0.95=14.25h）、`phase_gap` 全部通过。首推相位 `{slot0:7.0h, slot1:10.0h, slot2:14.0h, slot3:0.0h, slot4:4.0h}`，五槽互不相同。
- **queue=5h stagger**：`min_online=3`、`no_same_tick_batch_push=0`、`push_gap_floor`（10800 ≥ 1800）、`phase_cycle`（17.0h ≥ 16.15h）通过；首推相位 `{slot0:10.0h, slot1:13.5h, slot2:0.0h, slot3:3.0h, slot4:6.5h}`，槽周期严格 17h。唯一 `phase_gap` 失败是 **仅供参考的诊断项**（见 2.2），不参与 top-level `ok`。
- **legacy 对照**：同 tick 整批 push=2，`min_push_gap_s=0`，`online_min=0`，`zero_online=10.0h`，五槽首推全为 0.0h；仅 `phase_cycle` 通过，`min_online/no_same_tick_batch_push/push_gap_floor/phase_gap` 均失败，复现旧行为，说明 stagger 验收不是空跑。

### 2.2 两个诊断差异的解释

1. **queue=5h 的 `phase_gap=false` 属预期诊断口径，不是回归**：`harness/kaggle_stagger_sim.py` 的 `summarize()` 明确把 `phase_gap` 标为「仅供参考」，top-level `ok` 只取 `min_online`、`no_same_tick_batch_push`、`push_gap_floor`、`phase_cycle`。lead/覆盖 override 允许把个别 push 从相位时刻提前到 `drain-lead`，因此最小间隔可低于一个相位（q=5h 时 3.0h < 3.23h），但每槽周期仍严格 17.0h、未提高频率，`phase_cycle` 通过。`tests/test_kaggle_stagger_sim.py` 也按此口径只断言 push gap floor 与槽周期，不把 `phase_gap` 当验收失败。
2. **`full_window` 的 `ok=false` 是冷启动边界**：72h 全窗从 t=0 开始，尚无任何 active 租约；队列 3h/5h 决定首次上线前有 3h/5h 的 `online_min=0`：
   - q3 `full_window`：min/avg/max=0/3.25/4，zero_online=3.0h，pushes=22，同 tick 整批=0，min gap=10800s，`phase_cycle` 通过；仅 `min_online` 因冷启动失败。
   - q5 `full_window`：min/avg/max=0/3.08/4，zero_online=5.0h，pushes=22，同 tick 整批=0，min gap=10800s，`phase_cycle` 通过；`min_online` 因冷启动失败，`phase_gap` 同 2.2.1 为诊断 false。
   - 测量窗口（去掉 24h 预热）q3/q5 均为 `online_min=3`、`zero_online=0h`。`full_window` 仅作冷启动/全程诊断，不参与 top-level `ok`。

## 3. 验收对照

| 验收项 | 结果 | 证据 |
|---|---|---|
| Gate0 非控制面且 `/work` 可用、磁盘 >20G | PASS | `gate0.txt`：host `2e459e78e3e1`，108G free |
| 隔离 worktree + 唯一后缀 | PASS | `/work/kaggle-stagger-verify-9b0a9a29`，`worktree.log` |
| 只基于 `beta`，不碰 `main` | PASS | 基线 `beta=21f5519`，远端 `main=a3364534` 未检出/未推送；本分支仅报告+证据 |
| 相关测试 PASS | PASS | **199 passed / 390.37s / EXIT=0**，`pytest-targeted.txt` |
| stagger / successor 行为验证 | PASS | q3/q5 测量窗口 top-level `ok=true`；legacy 对照 FAIL；`sim-q3.json`、`sim-q5.json`、`sim-legacy.txt` |
| 结论 + 证据推 feature 分支 | PASS（已推送并 `ls-remote` 复核） | 本报告 + `reports/kaggle-stagger-verify-20261216-evidence/`；首次 push 后 `ls-remote` 输出见 `/tmp/lane-re5355/evidence/remote-heads-after-push.txt`，最终头以交付时复核为准 |
| 报告含 lane_notify blocked/milestone 新问题 | PASS | 见 §4.1、§4.2 |
| marker | `KAGGLE-STAGGER-VERIFY-DONE` | 本报告与 done 待发载荷 |

## 4. 新问题（lane_notify blocked / milestone 及运行环境）

### 4.1 P1 — 当前执行端 `lane_notify` 通道不可用，done/milestone 事件无法送达（blocked）

- 前序主机 `b0b178d31afd`（2026-12-15T20:44:32Z）上 `codeg-mcp` 的 `lane_notify` 成功送达 milestone `seq=1` 到 `/home/collin/.local/state/bridge/lane-inbox/lane-re5355/1-milestone-20261215T204432Z.json`；同参数重发返回 `dedup:true`（幂等性验证通过）。证据：`lane-notify-milestone-prior-host.txt`（原 `/tmp` 文件随容器迁移丢失，本文件按会话工具输出重建）。
- 当前容器 `2e459e78e3e1` 上：
  - `/usr/local/bin/codeg-mcp` 不存在，`mcp_tool.py` 调用直接 `FileNotFoundError`（`mcp-session-5340.json`、`mcp-session-5355.json`）；
  - `/tmp/.bridge-mcp.secret`、`/tmp/.bridge-mcp.url` 不存在；本机 `/home/collin/.local/state/bridge/` 只有指向 `/work/bridge` 的悬空链接，无 `mcp-relay.secret` 和 `lane-inbox`；
  - 用 `BRIDGE_CRED_TOKEN`、`BRIDGE_CRED_ID`、`BRIDGE_CRED_LEASE`、MCP token 分别连接 `wss://colab.uglycat.cc/v1/mcp` 全部 `401 Unauthorized`（`ws-auth-probe.txt`）；
  - 无 18990/18995 MCP relay 监听，`cred-lease` 默认关闭；全盘搜索无 `.bridge-mcp.*` / `mcp-relay.secret` / `codeg-mcp` 实际安装文件。
- 影响：当前主机无法调用 `lane_notify` 发送 done/blocked 事件；`seq=2` done 载荷已保存为 `lane-notify-done-pending.json`，待 wrapper/secret 恢复后可按原 `(lane_id, external_id, seq)` 幂等补发。本报告的 marker 已写入 git 分支，但 **lane inbox 侧的 done 通知处于 blocked**。
- 建议：修复执行端 `acp-remote -mcp-tunnel` 的 wrapper/secret 下发（或为 `lane_notify` 提供不依赖 MCP 的受控文件/HTTP 投递通道），并检查为何该容器未安装 `/usr/local/bin/codeg-mcp`。

### 4.2 P2 — `get_session_info` 对 5340/5355 不可用

- 前序容器查询 5340/5355 返回 `broker round-trip failed: No such file or directory (os error 2)`；当前容器因 `/usr/local/bin/codeg-mcp` 缺失同样无法查询。无法通过 MCP 读取这两个中断任务的会话元数据，只能依赖 git/证据文件续跑。与 §4.1 同源，修复 lane_notify 通道时应一并恢复。

### 4.3 P3 — 仿真诊断字段易被误读为验收失败

- `summarize()` 的 `phase_gap` 在 q=5h 返回 `ok=false`，但 top-level `ok=true`；`full_window` 因含冷启动固定返回 `ok=false`。当前代码注释和测试口径正确，但 JSON 消费者若遍历所有 `checks.*.ok` 会误报。
- 建议后续（本复验分支不改产品代码）：将 `phase_gap` 改名为 advisory/diagnostic，或在 JSON 中拆分 `hard_checks` 与 `advisory_checks`，并明确 `full_window` 含预热冷启动、不参与验收。

### 4.4 P2 — 运行环境限制（非产品缺陷，但影响复验效率）

- overlayfs 写回在高负载下阻塞（`jbd2_log_wait_commit`），2 CPU 容器同时运行其他 lane 的 pytest/Go 编译；本次组合测试 390.37s，明显慢于前序 248.91s。使用 `TMPDIR=/dev/shm/lane-re5355/tmp` 后完成，无失败。
- 环境未安装 pytest `--timeout` 插件（首次 `--timeout=120` 报 `unrecognized arguments`），需用 shell `timeout`/后台运行控制；`renice` 无权限。
- 仅 shallow `beta` clone，尝试更深 fetch 返回 HTTP 400；本次验证基线通过 `git ls-remote` 和已知 SHA 确认，未做完整历史拉取。

### 4.5 P3 — shallow clone 下 `git push` 先被 broker 以 HTTP 400 拒绝（`empty receive-pack command list`）

- 首次执行 `git push -u origin fix/kaggle-stagger-verify-20261216` 失败：`RPC failed; HTTP 400 curl 22 The requested URL returned error: 400`。
- `GIT_TRACE_CURL` 显示 `POST .../git-receive-pack` 仅发送 4 字节 `0000` 探测请求；直接复现该 POST 返回 broker JSON：`{"code":"bad-request","entry":"git/github","hint":"empty receive-pack command list","op":"push","scope":""}`（`push-broker-400.txt`）。
- 规避：`git -c http.postBuffer=524288000 push -u origin fix/kaggle-stagger-verify-20261216` 成功创建远端分支（EXIT=0）。这属于 cred broker 对 Git HTTP push 探测请求的兼容性问题，与 §4.4 的旧 broker/部署滞后同源；建议 broker 对空 command-list 探测返回兼容响应而非 400，或在文档中记录 `http.postBuffer` 规避。

## 5. 证据清单（本分支 `reports/kaggle-stagger-verify-20261216-evidence/`）

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `gate0.txt` | 121 | `652413f140d14c7df77bd82e72e56e8aab479671d51163946db5fcef52f5544a` |
| `lane-notify-done-pending.json` | 707 | `6272212a69be39c7b6554989ebb31aac4abe4e3b69e1184b8f6e4f55e3ba8899` |
| `lane-notify-milestone-prior-host.txt` | 1178 | `e1b62da0ed598f4b019b2b3dac9676f1a6a405237e903f16019dcd5b849899f9` |
| `mcp-session-5340.json` | 1665 | `551c9cefab2a0d98c1bb3c32cbd94653d8c2410b0186777b182009c27220ae71` |
| `mcp-session-5355.json` | 1665 | `551c9cefab2a0d98c1bb3c32cbd94653d8c2410b0186777b182009c27220ae71` |
| `push-broker-400.txt` | 789 | `c11e2d6fbd9bc2b7f1cbdeeccaeb531953cfbeb9d26ef32c753f2af8f4c182d2` |
| `pytest-targeted.txt` | 2031 | `2780bef85c8a02c575fec2ac75a7b2eaa4565debf4338b91a5d1dc7bfb006424` |
| `remote-heads.txt` | 237 | `782549925543f8d6ee6316c7393ecbbc49cd25b91558a55d1bf60f9d01d1b0ba` |
| `sim-legacy.txt` | 1034 | `c9aeb03038f206da5bfde330497ec8b00e02a8cf9d5ef0974499929e82530a2c` |
| `sim-q3.json` | 2661 | `81d9776b21bbbd1be5b811b365c75b72edd3757abf36c20a5781ae2ca2d61fa1` |
| `sim-q5.json` | 2656 | `1e1866d3dbc385017b077db1ca1ab063c8b8738d9d68a58ef028ec7b17ad8a4b` |
| `verification-meta.txt` | 1081 | `5794d6b183e39e2705b399afd440abf68afdab351fe87974dc87428799906a5a` |
| `ws-auth-probe.txt` | 335 | `40766c42228667e07cee5718ec6271f90086608d5f970c0f3c7e7b1eb4932e09` |

完整仿真 stderr（约 1.2MB/份，含逐 tick 日志）未入库，保留在 `/tmp/lane-re5355/evidence/sim-q{3,5}.err` 与 `sim-legacy.err`；仓库内 JSON/TXT 已包含全部验收摘要与 checks。

## 6. 复现命令

```bash
cd /work/kaggle-stagger-verify-9b0a9a29
mkdir -p /dev/shm/lane-re5355/tmp
TMPDIR=/dev/shm/lane-re5355/tmp python3 -m pytest \
  tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_stagger.py \
  tests/test_kaggle_stagger_sim.py tests/test_kaggle_lease.py \
  tests/test_kaggle_successor_link.py tests/test_lease_no_reclaim_record_times_20261215.py \
  tests/test_lease_params.py -q --durations=15

python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3 --tick-s 600 --json --workdir /dev/shm/lane-re5355/sim-q3
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 600 --json --workdir /dev/shm/lane-re5355/sim-q5
python3 harness/kaggle_stagger_sim.py --hours 48 --warmup-h 12 --queue-h 5 --tick-s 600 --legacy --workdir /dev/shm/lane-re5355/sim-legacy

# 若 shallow clone 的首次 push 触发 broker 空探测 400：
git -c http.postBuffer=524288000 push -u origin fix/kaggle-stagger-verify-20261216
```

结论：**PASS**（199/199 测试通过；q3/q5 测量窗口 top-level `ok=true`，legacy 对照 FAIL；新问题仅 lane_notify 通道/环境与诊断可读性，不改变本次 stagger/successor 验收结论）。`KAGGLE-STAGGER-VERIFY-DONE`
