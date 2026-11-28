# Colab 运行时收尾报告（D1–D6）— closeout-colab-runtime-20261128

- 协调员：D 组
- 时间：2026-11-28 19:31–19:52 CST
- 基线（动手前自核，与总协调员 19:29 基线一致）：bridge 远端 main `de2fc63`；colab-lab 远端 main `32358d8`；控制器跑 workflow 镜像 `78e335166661` healthy；代理 PID 137023（18:54 重启）；租约 colab-d `8ef89a2a3852` active 至 2026-11-29 03:21:29。
- 分支：`closeout-colab-runtime-20261128`（自 colab-lab origin/main `32358d8`）。**本分支只有本报告，无代码改动，未合 main，未部署，未重启任何服务。**不合 main 的原因：纯验证报告，合入会触发 colab-lab docker workflow 无意义重建镜像；需要时可随时 fast-forward 合入。

## 总表

| 项 | 结论 | 一句话证据 |
|---|---|---|
| D1 权重选路 live 分流 | **未 live 验证** | 全程 single 模式，只 colab-d 在线；权重分流无从触发。代码已验（见下）。 |
| D2 扩容 OR 门 live 触发 | **未 live 验证** | load/cpu 最高 5.04，未达扩容阈值 7.5；拒单 tick 0。代码已验。 |
| D3 缩容守门 live 验证 | **未 live 验证** | 池为空，无成员可缩。代码已验。 |
| D4 qoder Initialize 极慢 | **DONE（根因已定）** | 35MB JS bundle 解析约 5s CPU，2 核满载下膨胀到 21–35s（仅 `--version`）；完整 Initialize 53s，满载时 60s 超时。 |
| D5 代理日志无写入 | **DONE（根因已定，日志已恢复）** | 磁盘满（ENOSPC，11-26～11-28 上午）致日志 handler 写失败；清理后已恢复，稳态无写入是设计行为。 |
| D6 sched colab resource 不可用 | **已解决（瞬时，根因已确认）** | `resource` = bridge `remoteFits` load 门（Load1 > 2核×5.0=10.0）；19:47 live 复现 `colab load 10.08 > 10.00`，admit=false；19:29 曾恢复（load 3.19）。 |

## D1 权重选路 — 未 live 验证

现状（19:31→19:47 多次采样）：代理 status 全程 `mode=single, targets=[colab-d], weights={colab-d: 1}`，generation 36；colab-d 连接数 9→16，其余后端 0；`rotation.json`：`pool=[]`、`warm=null`、`last_plan.reason=healthy`。多后端在线是分流的前提，当前不满足。

代码核实（colab-lab @32358d8，干净 worktree `/tmp/colab-runtime-closeout`）：
- 代理 `harness/colab_proxy.py::_select_target`：均衡模式取最小 `连接数 / 权重`，平局字典序首个；权重 ≤0 的目标被 `_parse_balance` 摘出。合成验证（40 次选路，权重 1:2:1）：`{'colab-a': 10, 'colab-b': 20, 'colab-c': 10}`，精确 1:2:1；权重 0 目标从未被选中。
- 控制器 `harness/rotation_controller.py::_dynamic_weight`：`free_sessions / (1 + load_per_cpu)`，钳到 [0.1, 10]，读不到负载回落 1.0；`_apply_dynamic_weights` 要求 `len(targets) >= 2`，single 模式直接跳过——与现状一致。
- 单元测试：`tests/test_colab_proxy.py + tests/test_rotation.py + tests/test_rotation_controller.py` 共 **134 passed（2.81s）**，含 `test_balance_picks_least_connections_with_equal_weights`、`test_balance_heavy_weight_attracts_new_connections`、`test_balance_zero_weight_target_is_removed`、`test_balance_all_zero_weights_keeps_previous_set`。
- 历史证据（仅佐证模式曾出现，非 live 分流证明）：代理 jsonl 显示今天 14:36–16:32 CST 曾有 balance 模式（`[colab-b,colab-c]`、`[colab-d,colab-c]`，权重各 1.0）；代理不记每连接日志，故无法从日志还原当时的分流比。

下一步：轮转窗口观测已排期——租约 03:21:29 到期，lead 3600s，warm 租约预计 ~02:21 CST 出现，届时代理应进 balance 模式。已设一次性观测任务（2026-11-29 02:35 CST 起采样 ~50 分钟，只读：代理 status + rotation.json + sched，只记录不派发、不干预），结果写 `~/workspace/d1-rotation-watch-20261129.log`，由该任务回报 D1 是否 live 验证通过。

## D2 扩容 OR 门 — 未 live 验证

阈值（`rotation.json` pool 段 + `rotation.py`）：`scale_out_load_per_cpu=7.5`、`scale_out_ticks=3`、`POOL_REJECT_TICKS=2`（固定值）。OR 门（`_pool_scale_out`）：任一在池后端连续 3 tick 每核 load 超 7.5，或连续 2 tick 因 load 拒新会话，即新建 1 台 pool 租约（每 tick 最多 1 台）。

实测：19:31 load 3.42 → 19:38 load 9.60 → 19:47 load 10.08（2 核，即 load/cpu 最高 **5.04**），会话 12/34，未达 7.5；拒单 tick 0。未触发，未造负载（纪律：不压垮池子）。

代码核实：单元测试通过，含 `test_scale_out_from_empty_pool_uses_active_load`、`test_scale_out_needs_consecutive_hot_ticks`、`test_scale_out_on_rejected_new_sessions`、`test_scale_out_any_pool_member_hot_is_enough`、`test_scale_out_on_reject_while_other_backend_cool`、`test_scale_out_blocked_in_rotation_lead_window` 等。`_update_pool_load_state` 的 hot/reject 连续计数逻辑已读。

**设计发现（请注意）**：bridge 准入门限 load/cpu ≤5.0（`remoteFits`，见 D6）**低于**池扩容阈值 7.5/核。19:47 已 live 证实：load/cpu 5.04 时新会话即被拒（admit=false），而池扩容仍未触发。也就是说，仅靠新会话进不来把 load 顶到 7.5，扩容只能靠存量会话自身的 CPU 消耗把 load 推过 15.0。阈值是否要对齐（例如扩容 7.5 → 4.5 左右），需另行决策，本次未改。

## D3 缩容守门 — 未 live 验证

池为空，无成员可缩；`_pool_scale_in` 无执行机会。

代码核实（`rotation.py::_pool_scale_in` / `_pool_low_enough`）：三条守门全部在位——
1. 全局不热（active 与所有在池后端都不 hot/rejected，否则直接 return；测试 `test_scale_in_blocked_while_active_hot`）；
2. 成员寿命 ≥30 分钟（`POOL_MIN_AGE_S=1800`，由 expires_at − 11h TTL 反推；测试 `test_scale_in_skips_member_younger_than_30_minutes`、`test_scale_in_skips_unknown_age`）；
3. 候选无活连接（`connections == 0`，读不到按未知处理、保守不缩）+ 低负载持续 ≥10 分钟（`scale_in_minutes=10`）+ 会话数 < 上限一半（测试 `test_scale_in_requires_full_window`、`test_scale_in_requires_sessions_below_half`）。

## D4 qoder Initialize 极慢 — DONE（根因已定）

### 观测（Initialize 耗时）

| 时间 | 会话/尝试 | 结果 |
|---|---|---|
| 19:06 前后 | 探针第 1 次 | 60s 超时 |
| 19:06 前后 | 探针第 2 次 | 53.19s 才通、turn_end |
| 19:37:14–19:38:14 | 本组 qoder 探针 c03bd3ad | **Initialize TIMED OUT after 60.0025s**（codeg 日志原文） |
| 19:37:03–19:38:03 | B 组 qoder 08cdc632 | **Initialize TIMED OUT after 60.0071s**（同时段第二路） |
| 对照 | Pi 探针 | 5.18s 即通 |

### 租约上直接测量（`bridge exec -backend colab`，无需 codeg 会话）

| 测量（19:43–19:44 CST，租约 load 9.58→8.72，2 核） | 结果 |
|---|---|
| `node --version` | v22.23.4，0.045s |
| `qoderclicn --version` 第 1 次 | **21.48s**（user 5.06s，sys 0.79s） |
| `qoderclicn --version` 第 2 次 | **23.82s**（user 5.04s，sys 0.54s） |
| `qoderclicn --version` 第 3 次（紧接热启动） | **34.99s**（user 5.28s，sys 0.47s），无热加速、反而更慢 |

### 根因

- adapter 是 Node 脚本：`/work/qoderclicn/node_modules/.bin/qoderclicn` → `../@qodercn-ai/qoderclicn/bundle/qoderclicn.js`，**单文件 34,657,710 字节（约 35MB）**，另有 `qoder-worker-runtime.mjs` 34,565,645 字节；`/work/qoderclicn` 共 110M，node_modules 仅 357 个文件；`/work` 在本地 overlay 盘（108G，9%），不是网络文件系统。
- Node 解析该 bundle 固定耗约 **5s CPU**（三次 user 时间 5.04–5.28s，高度稳定；`node --version` 只要 0.045s，5s 全是 bundle 自身）。
- 租约 2 核、load ~9 时，5s CPU 在运行队列里排队膨胀 4–7 倍 → 21–35s 墙钟（与 load/核 ≈4.5 的排队模型吻合）。完整 ACP Initialize 在 `--version` 之上还要 spawn、握手、工具/MCP 初始化与鉴权，故低负载 53s、满载 60s+ 超时。
- 未发现 update-check/联网嫌疑：`--help` 有 `update` 子命令但无自动检查旗标；墙钟已可由 CPU×负载完全解释；租约上无 strace，无法再分网络耗时，但无证据指向网络。Pi/opencode 是原生二进制，故初始化只要 5s 左右。

### 结论与建议

- **不要只调大超时掩盖**，但 60s 确实已不够：`--version` 单项最坏 35s，低负载完整 Initialize 已 53s。建议 codeg 侧 qoder-cn-remote 的 Initialize 超时 **60s → 120s**（约 2 倍余量）。注意：该超时在 codeg 服务端（日志 `Sending Initialize (protocol=1, timeout=60s)`），不在 bridge/colab-lab 仓库，需 codeg 侧改，本次未动。
- 真正的修法在上游：把 35MB JS bundle 换成编译产物（如打包成单二进制），或削 bundle 体积；我方能做的是降负载（少并行、及时扩容，见 D2 的阈值发现）。
- 操作建议：派 qoder 会话尽量选租约负载低时；超时后重试一次（之前第 2 次 53.19s 成功过）。
- 附带：19:40 左右 Pi 探针 3f9e7953 也连不上（Initialize 后 1.3s 即 `Error -> Disconnected`；另一路 Pi 2ecb0936 `Initialize failed in 304ms: incoming transport closed`），说明当时不只是 qoder 慢，整条 colab 传输路径都在满载下抖动。测量改走 `bridge exec` 后才拿到数据。

## D5 代理日志无写入 — DONE（根因已定，日志已恢复）

### 根因：磁盘满

- `colab-proxy.out`：186 行 `--- Logging error ---`，4092 字节，最后写入 14:31。
- `colab-proxy.jsonl`：37 条 `status_write_failed`，全部是 **`[Errno 28] No space left on device`**，时间 2026-11-26T20:14Z 至 2026-11-28T01:44Z（最后一条 11-28 09:44 CST）。
- 机制：控制面磁盘满 → `RotatingFileHandler` 写 jsonl 失败 → logging 模块 `handleError` 向 stderr 打印 `--- Logging error ---`（重定向到 .out）；traceback 本身也写不到满盘上，故只有 header 行、无 traceback。状态文件写失败则记 `status_write_failed`（同一次磁盘满事件的两面）。
- 清理后已恢复：jsonl 在 18:54 重启时写了 3 行启动记录；状态文件 `updated` 19:31:58 仍在更新；live 进程 PID 137023 的 fd 3 以写模式持有 `colab-proxy.jsonl`，fd 1/2 指向 `.out`。离线验证：`logging_setup.configure` + emit 在临时目录正常写出一行合法 JSONL。

### 为什么 18:54 之后 jsonl 仍无写入——是设计行为，不是故障

- 代理以 `--log-no-console` 启动，stderr 平时静默，只有 handler 出错才写 `.out`。
- 代理只在控制变化/启动/停止/上游失败/状态写失败时写 jsonl，**不记每条连接**（`_handle` 只调 `_write_status` 写状态文件）。稳态无控制事件时 jsonl 自然零增长。

### 决定：不加心跳日志、不重启代理

曾考虑给代理加周期心跳日志行，让 jsonl“看起来活着”。否决：部署它要重启代理，会瞬间断掉当时 16 条 live 代理连接（含在跑会话）；而日志本身已证明工作正常，收益不配代价。如以后需要，在 `_poll_loop` 里加即可（改动点已确认）。

### 遗留风险：磁盘又在涨

- 19:32：40G 盘已用 33G、可用 5.4G（86%）→ 19:47：已用 34G、可用 **4.3G（89%）**。近 30 分钟内有多个 50MB+ 文件写入 `~/.npm/_cacache`（疑似某会话 npm 操作）。按此速度 ENOSPC 可能数小时内重现，D5 会复发。建议：清 npm 缓存并盯盘，本次未动手清理（不属 D 组任务范围，且在跑会话可能正在用缓存）。

## D6 sched colab resource 不可用 — 已解决（瞬时，根因已确认）

- `resource` 的含义（bridge `internal/sched/decide.go:886`）：`candidateAdmission` 里 `!remoteFits(...)` → `"resource"`。`remoteFits` 的五道门：宿主内存余量、cgroup 余量、**Load1 > CPU × MaxLoadPerCPU（colab 策略 5.0，即 2 核 >10.0）**、会话数达上限、PSI full10 超限。
- 19:06 事件无快照留存，无法事后逐门排除；但 19:47 **live 复现了同一原因串**：`bridge sched why colab` 显示 `backend colab ok=true ... load=10.08 cpu=2 ... admit=false reason=colab load 10.08 > 10.00`。内存（7786MB 可用）、会话数（12/34）当时均充裕，唯一踩线的是 load 门。19:29 总协调员复查时 load 3.19、admit=true——同一日内已自愈一次，属瞬时过载。
- 负载爬坡（佐证过载是并行会话堆出来的，非单点故障）：3.42（19:31）→ 5.51 → 9.60（19:38）→ **10.08（19:47）**；代理连接数同期 9→16。relay 本身健康（`/v1/health ok=true`），`RELAY-STREAM-DROP` 大量出现是会话流正常关闭/抖动。
- 另注意：同一时段控制面本地 adapter 预算也吃紧（`headroom 2–66MB < need 184MB`，`sched why` 的 would-be 判 queue），新会话可能先被本地预算挡住，与 colab 后端 admit 无关。两道门要分开看。

## 部署验证

无。无代码改动、无合入、无部署、无重启。离线测试在干净 worktree 跑过（见 D1，134 passed）。

## 遗留项

1. **D1**：等轮转窗口观测结果（一次性任务 2026-11-29 02:35 CST，日志 `~/workspace/d1-rotation-watch-20261129.log`）。若窗口内出现 balance 模式且连接按权重分流，D1 可补 DONE；否则继续记未验证。
2. **D2/D3**：无 live 触发条件。D2 需 load/cpu >7.5 持续 3 tick 或连续 2 tick 拒单；D3 需先有 pool 成员。另：扩容阈值 7.5 与准入门限 5.0 的错位（见 D2）建议另行决策是否对齐。
3. **D4**：qoder Initialize 超时 60s→120s 需 codeg 侧改；上游 bundle 瘦身不可控；派 qoder 尽量避开高负载时段。
4. **D5**：磁盘 89%（4.3G 可用）且在涨，`~/.npm/_cacache` 是近期增长点，建议清理与盯盘，否则 ENOSPC 复发会再次打断代理日志与状态写。
5. **D6**：已解决，无待办；但 19:47 租约 load 10.08 已超准入门限，新会话会被拒，直到负载回落——这是过载保护在正常工作，不是故障。
