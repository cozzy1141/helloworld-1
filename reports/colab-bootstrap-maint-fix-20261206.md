# Colab 阻塞式 bootstrap 保活维护面饿死修复 — 2026-12-06

状态：**进行中**（分支-only 实现；不合 main、不部署、不动生产开关）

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
