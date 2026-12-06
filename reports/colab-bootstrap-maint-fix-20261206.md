# Colab 阻塞式 bootstrap 保活维护面饿死修复 — 2026-12-06

状态：**完成（分支-only，未合 main、未部署、生产开关未动）**

- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 分支：`fix/colab-bootstrap-maint-20261206`（骨架 @ `11ea578` = main 头，ls-remote 回读一致）
- 背景报告：`reports/colab-bootstrap-ab-20261206.md` @ `52dd0e2`（exp 分支，KA-AB-FAIL）
- 本机：executor `ccf032aff9b8` → 会话迁移后 `57e6e88056cb` → `294163fb3a8b`（Gate0 每机重证：credstage 复制+chmod 600+store，ls-remote rc=0 同头）

## Seg0 Gate0（PASS）

| 项 | 实测 |
| --- | --- |
| 凭据 | `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`、`chmod 600`、`git config --global credential.helper store`（值未打印） |
| ls-remote | `git ls-remote <显式远端> HEAD` rc=0 → `11ea578d2f64b4b2aa631f9b6ca573024006eb4c`，与题面 main 头一致 |
| 骨架分支 | `fix/colab-bootstrap-maint-20261206` 已推，ls-remote 回读同为 `11ea578…` |
| 生产开关 | 未动：`BRIDGE_BOOTSTRAP_BLOCKING` 默认关、`bootstrap_blocking=False` 默认、`blocking_maintenance_policy="queue"` 默认（本刀不改默认值） |

## Seg1 诊断：被饿死的维护面（基线 `11ea578` 行号）

机制（AB 报告实证）：`_BOOTSTRAP_TEMPLATE` 的 `start_bridge()` 以
`start_new_session=True`（colab_templates.py:595）脱离启动 serve，阻塞开时
`_bootstrap`（executor_lease.py:1651）第二阶段同 kernel 再发 wait cell，
`wait_for_bridge`（colab_templates.py:653）占住 kernel 执行直到 serve pid
死亡。serve 进程本身不受影响，但**一切经同 kernel `execute_code`
（default_execute_code:506 → 外部 colab_runtime）提交的维护 cell 全部串行
排队在 wait cell 之后**，客户端超时先到、cell 永不开始。

| # | 维护面 | 调用链（基线行号） | blocking 开时后果 |
| --- | --- | --- | --- |
| 1 | monitor 探活 | `_monitor_loop:2220` → `_probe_active:2443` → `_probe_once:2353` → `build_probe_script:773`/`_PROBE_TEMPLATE`（colab_templates.py:713）经 `execute_code` | +119s 起 queued 超时（AB 实测），60min 成功 0 次 |
| 2 | serve 原地重启 | `_probe_active:2443` 达 degraded 阈值 → `_restart_serve:2391` → 同 kernel bootstrap cell；blocking 开时超时拉到 13h 且无 300s 封顶 | monitor 线程冻结 3390s（AB），全堆租约探活/TTL/轮换连带停摆 |
| 3 | kill（stop/取消竞态） | `_stop_worker:1909` / `_kill_remote:926` → `build_kill_script:769`/`_KILL_TEMPLATE`（colab_templates.py:679）同 kernel，超时 60s | queued 超时，cleanup_error；AB 靠 unassign 整机释放 |
| 4 | env 读/运维探针 | 运维脚本同 kernel `execute_code`（AB env 探针） | 120.8s queued 超时（AB 实测） |
| 5 | workspace sync 全链 | `sync_workspace:1364`（init/分片×N/extract）、`_sync_git_credentials:1498`、`_start_npm_ci:1555` 全部同 kernel cell | 逐片 queued 超时整单失败（worker 线程，不冻 monitor，但同步永不成功） |
| 6 | rotation 接班 | `maybe_rotate:2258` → `_rotate_worker:2305` → `stop(old)`（kill 见 #3）→ `create`；monitor 内 TTL 到期 stop 同理 | 接班被 kill 排队拖住；monitor 冻于 #2 时轮换检查整体停摆 |
| 7 | 完整恢复 | `_recover:2070` create_session + 同 kernel 探活 cell | 若新 session 仍同一 kernel 则同样排队（仓内不可见外部语义，列未证） |

既有预留：`blocking_maintenance_policy` 三值校验（:215-217）与字段（:270，默认
`queue`）已在仓，但全仓无分支引用（"三值同行为"，见 colab-blocking-bootstrap
报告与 AB Seg4）。本刀即实现 `bridge`（优先）与 `interrupt`（注入点）两值，
`queue` 逐字保持现状。另注意：serve 的 `/v1/kill` 端点有"拒绝杀服务自身"
边界（Go bridge server 实现），故 kill-serve 不能用该端点，必须经隧道 exec
由子进程杀 serve pid（或等价手段），见 Seg2。

## Seg2 修复设计（`bridge` 优先、`interrupt` 注入点、`queue` 不变）

门控总则：`_effective_maint_policy()` —— `bootstrap_blocking=False` 时恒
`queue`（legacy 逐字不变，与策略配置无关）；阻塞开才按
`blocking_maintenance_policy`（默认仍 `queue`，admin env
`BRIDGE_BLOCKING_MAINTENANCE_POLICY` 只能选值，非法回退 queue）。

**bridge（隧道 serve 面）**：bridge serve 是脱离 kernel 的独立进程且已
WSS 注册 relay；relay 按后端本地端口转发 HTTP 到 serve。新增
`harness/serve_client.py`（纯标准库）：`GET /v1/health` 免签只读；
`POST /v1/exec` HMAC v2 签名与 Go `internal/auth` 逐字一致（token 即
bootstrap 注入 serve 的 relay token/`BRIDGE_TOKEN`，签名测试以独立
拼串与本地假 serve 双向核对）。LeaseManager 新注入面
`serve_health`/`serve_exec`/`serve_url_for`（admin_app main 在
RotationController 建好后以其实时 `proxy_upstreams()` 绑定端口映射；
未接线时显式警告并降级 queue，绝不静默假装）。

| 维护面 | bridge 策略行为 |
| --- | --- |
| 探活 `_probe_once` | 先 `/v1/health`：ok 且 name/runtime_id（=lease_id）身份对上即 alive；不可达则 runtime_alive 改只读 assignments 查活（不发 kernel cell）；身份不符记 mismatch。健康面未接线才降级 kernel 探活 |
| restart `_restart_serve` | serve 真死时 wait cell 30s 轮询自退、kernel 自空：首 cell 同 `_bootstrap` 两阶段只启 serve（不含等待段）、超时恢复封顶 `min(bootstrap_timeout_s,300)`；探活确认走 health 面；第二阶段 wait 拆独立线程 `_blocking_wait_worker`（13h 语义保留），monitor 立即返回 |
| kill `_stop_worker`/`_kill_remote` | 先隧道 exec 杀 serve（pidfile+pgrep 的 shell 版，括号技巧避自匹配；回帧丢失属预期，以 rc+marker 或 kill 后 health 不可达为成功）；失败降级原 kernel kill cell |
| sync/gitcred/npm | 传输开始时定一次：bridge 全程隧道（分片经 exec stdin，避 128KB argv 超限；init/extract/gitcred/npm 经 `python3 -c` 同段代码）；中途失败整单失败由 deferred 重试，不半路换道 |
| rotation/TTL | 不改调度逻辑：stop 的 kill 与 monitor 的 restart 已脱离队列，`_rotate_worker` predecessor 随之可达；`_recover` 不在 bridge 面内（其 create_session 语义仓内未证，Seg1 #7） |

**interrupt**：`_maint_execute_code` 在发 cell 前调注入的
`kernel_interrupt(...)`；默认实现只认外部库同名 `interrupt_kernel`
（本仓无可核签名，不宣称生产可用），缺失/失败按 kernel 节流警告并降级
queue。**queue**：完全保留 AB 时语义（含 restart 13h 不封顶，存量测试锁定）。

## Seg3 测试

定向（tests/test_executor_lease.py，基线 89P → 本刀 101P，新增 12）：

| 新增测试 | 覆盖断言 |
| --- | --- |
| `BridgeMaintPolicyTest.test_bridge_probe_uses_health_not_kernel` | health ok+身份对 → alive 且 execute_code 调用数 0；_probe_active 全链路清零 |
| `…test_bridge_probe_health_down_falls_back_to_assignments_not_kernel` | health 不可达 → runtime_alive 走只读 assignments、零 kernel cell |
| `…test_bridge_probe_identity_mismatch_is_not_alive` | runtime_id 不符 → 非 alive（防同名旧 serve 冒充） |
| `…test_bridge_restart_bounded_first_cell_and_detached_wait` | 首 cell 无 wait 段、超时=封顶值非 13h；wait 已发独立线程且 restart 先返回 |
| `…test_bridge_kill_via_tunnel_stop_no_kernel_kill_cell` | stop 经隧道 exec kill、零 kernel kill cell、cleanup_error=None |
| `…test_bridge_kill_falls_back_to_kernel_when_tunnel_unwired` | 隧道未接线 → 显式降级原 kill cell 且 stop 完成 |
| `…test_bridge_policy_inert_when_blocking_off` | blocking 关 + policy=bridge → 仍走 legacy kernel 探活（面不被调用） |
| `…test_queue_policy_probe_still_kernel_under_blocking` | queue 策略逐字不变（存量 restart 13h 测试另锁定） |
| `…test_interrupt_policy_interrupts_before_probe_cell` | 注入假中断：先中断同 kernel 再发原探活 cell |
| `…test_bridge_sync_chunks_via_tunnel_stdin_no_kernel` | kernel_id=None 时 sync 全程隧道：3 分片经 stdin 拼接等于 b64 原 blob、零 sync kernel cell |
| `ServeClientTest` ×2 | HMAC v2 独立拼串核对 + 本地假 serve 真实 HTTP 往返（health 文档、exec NDJSON、签名头逐字） |

全量双侧对账（终值）：baseline `11ea578` vs candidate `53977de`
（代码面 `a707f89`，其后仅报告/检查点提交），60 文件逐文件
`pytest -q -p no:randomly --tb=short`（文件级 200s 超时）双侧同解释器
交错重跑；原始进度逐行存 `reports/colab-bootstrap-maint-20261206-bilateral-progress.jsonl`
（会话迁移三次，检查点分段续跑，共 120 行）。

| 侧 | 结果 |
| --- | --- |
| baseline `11ea578` | 26F / 1338P，超时集 `{test_snt2_hazard_estimator.py}` |
| candidate `53977de` | 26F / 1350P，超时集同上；ΔP=+12 恰为本刀新增定向测试 |
| 失败集原始对称差 | 2（仅 test_cpu_runner 两条计时测试对调：baseline 挂 `test_timeout_kills_whole_process_group`、candidate 挂 `test_abort_event_terminates_quickly`） |
| 稳定共同失败集 | 25 条双侧逐字同集（colab_auth 7、run_remote 5、login_start 4、login_finish 3、env_report 2、remote_runner 2、admin_app 1、config 1，均为本机缺凭据/依赖类） |

cpu_runner 对调定性为负载 flake 并重跑对账：该文件双侧各重跑 2 次——
baseline 先后挂 timeout、abort 两条后干净通过，candidate 两次干净
19P；本刀 diff 不含 cpu_runner（仅 executor_lease/serve_client/
admin_app/executor_lease 测试四文件）。同步重跑口径下失败集对称差为 0，
超时集对称差 0。定向在四台迁移 executor 上复证同为 101P。

## Seg4 修复后 A/B 复验计划（预登记，本刀不执行、不部署）

前置：须先有授权部署 lane 把本分支部署到实验台并核对部署产物提交全长；
生产开关仍默认关，实验台以独立 store/独立 LeaseManager 运行，与 AB 同纪律。
三臂（同账号依次、非并行，每臂 n≥3、观察窗 ≥2h 空闲无负载）：

| 臂 | 配置 | 目的 |
| --- | --- | --- |
| A legacy | `bootstrap_blocking=False`（env 未设/显式 0） | 对照基线 |
| B blocking+queue | `bootstrap_blocking=True`、`blocking_maintenance_policy=queue` | 复现 AB 饿死（维护腿预期仍破裂，作阴性对照） |
| C blocking+bridge | `bootstrap_blocking=True`、`blocking_maintenance_policy=bridge` + serve_url_for 接线 | 验修复 |

逐臂记录（每维护请求三时刻：请求/开始/完成）：ACTIVE 时刻、serve pid、
每 ~60s 探活走哪条面（health/kernel）与结果、degraded/restart 事件与
restart 首cell→health 确认时长、窗终 stop 的 kill 面与时长、env 实读
（经隧道 exec `printenv`，不经 kernel）、unassign 与否、孤儿 holding 复查。
窗终用 `stop()` 计时（另以隧道 env 探针验 serve 死活，区分新旧 proxy）。

**维护腿判据（主判据，先于生存腿）**：C 臂探活成功率 = 成功探活次数 /
应探次数 ≥95%（2h 窗、60s 间隔，允许 health 瞬时抖动按失败计数但不得
出现 queued 超时形态）；restart 时长门控 = 任一次 `_restart_serve`
从触发到 health 确认 ≤300s（封顶值）且 monitor 线程有后续 tick 证据
（下一租约/同租约下一次探活按期发生），无 3390s 级冻结。kill 门控：
窗终 stop 经隧道 kill ≤60s 达 STOPPED 且 cleanup_error 为空（或仅
unassign 失败类），无 kernel kill queued 超时。任一门控破 = C 臂 FAIL。
生存腿（次判据）：各臂报 n=3 存活样本（自然死亡/删失分类同 AB 口径：
idle reclaim / 12h cap / 窗终删失 / 其他附原文），报中位与删失数；
不以单样本外推。B 臂若维护腿仍破而 C 臂全过，方证归因于策略；
三臂同破则查隧道面本身（relay 端口映射/签名）而非回滚结论。interrupt
臂不入本轮（中断面签名未对装机库验证，须先独立核对 `interrupt_kernel`
真实语义再预登记）。

## Seg5 收尾、局限与读回

提交链（本分支）：骨架 `195c946` → serve_client `b0bba4f` →
维护面实现 `82ce795` → 定向测试 `a707f89` → 报告 Seg1 `ef2ef82` /
Seg2 `53977de` / Seg3+Seg4 `32928cb` → 对账检查点若干 → Seg3 终值
`75d3fe2` → 本段所在提交（其后继）。代码 diff 四文件：
`harness/serve_client.py`（新）、`harness/executor_lease.py`、
`harness/admin_app.py`、`tests/test_executor_lease.py`。

局限（如实申报）：① `interrupt` 策略默认实现未对装机
`mcp-server-colab-exec` 验证（本机无该库），仅注入点+显式降级；
② `_recover` 的 create_session 后同 kernel 探活未纳入 bridge 面
（Seg1 #7）；③ bridge 探活依赖 serve health 的 runtime_id 与
lease_id 同源绑定（bootstrap 注入 `BRIDGE_RUNTIME_ID`），identity
不符即判死走 restart——若未来 serve 侧改名须同步；④ 隧道 exec 的
kill 回帧可能随进程死亡丢失，实现已以 health 不可达兜底；
⑤ Seg4 三臂复验未执行（须部署授权 lane），本刀不宣称修复已在
真实 Colab 上验证，只宣称代码级定向+双侧对账通过。

终读回：本机 executor `57e66ce6ac38`；Gate0 本机重证 rc=0；
`main` 仍 `11ea578d2f64b4b2aa631f9b6ca573024006eb4c`（ls-remote）；
本分支写入 Seg3 终值时为 `75d3fe2b79c51ea86c899a579998fb56b8f4d502`，
本段提交后以该提交的 ls-remote 回读为准（见执行日志终报）。
agent 未在本机留下服务进程（对账 runner 已结束，无常驻）。

**KA-MAINT-FIX-DONE**
