# Colab 阻塞式 bootstrap 保活实验设计

- 日期：2026-12-05
- 分支：`feat/colab-blocking-bootstrap-20261205`
- 执行后端：remote（本 lane）；租约 hostname：未分配，本 lane 不执行生产切换
- 代码仓库：`https://github.com/stickland1101/colab-lab.git`
- 状态：代码已实现，V3 修复（F1–F4）已完成本轮实测，实验待主代理排期

## 背景与假设

Colab 官方口径是 idle timeout 只在代码执行终止后计时。现版 bootstrap cell 启动后台 `bridge serve` 后立即返回，kernel 进入 idle；既有生存数据为 KM 中位存活 6.1 分钟、10 分钟内死亡 72.8%。

本实验让 bootstrap cell 在 `serve` 前台等待，保持 kernel executing，验证空闲租约的生存是否显著延长。代码开关默认关闭，生产维护路径默认不改变。

## 实现

`harness/colab_templates.py` 保留原 bootstrap 主体，并追加由渲染侧控制的等待段。等待段读取 `BRIDGE_BOOTSTRAP_BLOCKING`：值为 `1`、`true`、`yes` 或 `on` 时轮询 serve PID，每 30 秒打印 UTC 时间戳和 PID 心跳；PID 消失后读取日志尾，打印 `__BRIDGE_EXIT__` 并以状态码 2 结束 cell。PID 不存活的路径有 mock 覆盖。

`harness/executor_lease.py` 新增 `LeaseConfig.bootstrap_blocking` 与 `bootstrap_blocking_timeout_s`。默认值分别为 `False` 和 13 小时。超时口径经 V3/F2 修正后准确表述为：默认关时 `_bootstrap` 仍用 `bootstrap_timeout_s`（默认 900s）单 cell；阻塞配置开时 `_bootstrap` 首阶段 cell 只用 `bootstrap_timeout_s` 启动 serve，ACTIVE 后同 kernel 的独立 wait cell 用 `max(bootstrap_timeout_s, bootstrap_blocking_timeout_s)`（默认 13h）；`_restart_serve` 阻塞开时同样用该式，默认关仍为 `min(bootstrap_timeout_s, 300)`。不得再表述为「启用配置时所有 bootstrap 请求都至少 13h」（旧过宽表述已在本节修正）。`harness/admin_app.py` 从 `BRIDGE_BOOTSTRAP_BLOCKING` 读取实验配置，默认关闭。模板默认渲染仍使用 `BOOTSTRAP_BLOCKING_DEFAULT = False`，远端环境变量可单独开启等待。

`blocking_maintenance_policy` 是显式选项，当前默认值为 `queue`，可取 `queue`、`interrupt`、`bridge`。本 lane 只实现并验证 `queue`，其余值作为后续实验处置选项保留，不改变现有维护语义。诚实口径保持不变：除 `LeaseConfig.__post_init__` 的三值校验与字段声明外，全仓无分支引用该策略，故三值当前同行为（实际均为 queue 的既有调用链与顺序），没有静默实现的 interrupt/bridge 语义。

## V1 裁决（已定，不改字节）

默认关渲染字节不一致、行为等价一节已由主代理裁决接受：feat 默认关渲染比 main 多尾部阻塞后缀（复验原文：feat 26053 字节、main 25119 字节、差 934 字节，feat 以 main 为严格前缀、差异仅尾部追加），但 env 未设且 `BOOTSTRAP_BLOCKING_DEFAULT=False` 时 `wait_for_bridge` 立即返回，不调用 `os.kill`、不 sleep、不打印心跳，主 bootstrap 完成路径逐字不变。**不要为字节一致改渲染分支**：本轮 `build_bootstrap(include_blocking_wait=True)` 默认值保持恒追加后缀，仅阻塞配置下 `_bootstrap` 首阶段显式传 `False`。接受的代价与风险须如实记录：(i) 体积 +934 字节；(ii) 后缀在场是 env 开关 `BRIDGE_BOOTSTRAP_BLOCKING` 覆盖渲染默认的设计前提——远端若预置该变量为真值，默认渲染也会阻塞，启用/观测前须清除或显式记录该 env，不得以 `BOOTSTRAP_BLOCKING_DEFAULT=False` 推定远端不会阻塞。

## Kernel 占用冲突与维护调用点（F1 全表，11 项）

下表按本轮代码逐一核对全部真实执行点：`LeaseManager` 内各 `self.execute_code(...)` 调用点（`executor_lease.py` 转发 `default_execute_code` 不单列）以及仓内其余两条 `cr.execute_code` 通道（`bridge_executor.py`、`remote_runner.py`）。行号为本轮续推后代码。阻塞开指控制面 `LeaseConfig.bootstrap_blocking=True`；「排队」指同 kernel 上按 `queue` 预期串行，实际开始时刻与外部队列/取消语义须在 A/B 中按下方 F3 的观测点实测，本仓代码只转发 `mcp_server_colab_exec`，不定义该语义。

| # | 调用点 | kernel 身份 | 脚本 / 超时 | 阻塞开时超时与排队行为 | 默认关处置 |
|---|---|---|---|---|---|
| 1 | `_bootstrap`（`executor_lease.py:1698` 首阶段、`:1767` wait） | `create_session` 新建、存入 `_live[lease_id].kernel_id` 的 live kernel；两阶段共用它 | 默认关：`build_bootstrap` 单 cell（含后缀）/ `bootstrap_timeout_s`（默认 900s）。阻塞开：首阶段 `build_bootstrap(include_blocking_wait=False)` 只启 serve / `bootstrap_timeout_s`（900s）；二阶段 `build_blocking_wait_script(pid)` / `max(bootstrap_timeout_s, bootstrap_blocking_timeout_s)`（默认 46800s=13h） | 二阶段 wait cell 占住 kernel（每 30s 心跳至 pid 死亡后 `SystemExit(2)`）；其前已完成 rc/marker 检查与 `STARTING→ACTIVE`（F3）。wait 的 rc 只记日志（`blocking_bootstrap_wait_done`）、抛异常只记 warning，均不把已 ACTIVE 租约拖回失败态，死活由 probe/monitor 接管。后续同 kernel 维护 cell 按 queue 排在 wait 之后 | 单 cell 路径、超时与 ACTIVE 时序不得变化（`include_blocking_wait=True` 默认渲染不变，见 V1） |
| 2 | `_restart_serve`（`:2381`，execute `:2400`；`_probe_active` degraded 时调用） | 传入 `live` 的 `_live` kernel | `build_bootstrap` 单 cell（含后缀，渲染默认随 `bootstrap_blocking`）。超时：默认关 `min(bootstrap_timeout_s or 900, 300)=300`；阻塞开 `max(bootstrap_timeout_s, bootstrap_blocking_timeout_s)`（默认 13h，F2 去掉 300s 封顶） | 阻塞开时重启 cell（含等待循环）占 `_live` kernel 且占 monitor 线程至 pid 死亡或客户端超时；函数内随后的 `_probe_once` 同 kernel 排队（30s）。cell 返回后才做 rc/marker 检查，`SystemExit(2)` 的 rc 映射同第 1 项须 A/B 实测 | 300s 封顶、返回 False 不改状态、调用顺序均不变 |
| 3 | `_stop_worker`（`:1899`，execute `:1939`） | `_live` kernel；无 live 时先 `allocate`（endpoint 与记录不一致则报错不杀），仍无 `kernel_id` 时 `create_session` 新建 | `build_kill_script` / 60s | kill cell 排在 wait cell 之后；60s 客户端超时可能在排队中耗尽，远端事后是否仍执行取决于外部库取消语义（A/B 记录）。异常记 `cleanup_error`，但状态收尾（STOPPED、停 keepalive、可选 unassign）不被阻断 | 不变 |
| 4 | `_kill_remote`（`:916`，execute `:929`） | 传入 kernel：`_bootstrap` 取消/CAS 失败两处（均在 wait 二阶段之前）用刚建 live kernel；`_recover` CAS 失败用其新建 kernel | `build_kill_script` / 60s，异常全吞 | 同 kernel 时排队 60s 后吞异常；`_bootstrap` 内两处不会排在自身 wait cell 之后，`_recover` 处不排旧 live kernel 的 wait（不同 kernel） | 不变 |
| 5 | `_probe_active → _probe_once`（`:2433` → `:2343`，execute `:2360`） | `_probe_active` 从 `_live` 取 proxy/kernel 后**直调** `_probe_once`，即 `_live` kernel | `build_probe_script` / `PROBE_TIMEOUT_S`（`config.probe_timeout_s()` 本机实测 30s） | probe cell 排在 wait cell 之后，30s 超时后 `_probe_once` 返回 `(False, err, False)` 走失败计数；单次 execute 至多占探活线程 30s，`_probing` 防重入 | 不变（间隔/阈值/计数语义不变） |
| 6 | `_recover`（`:2060`，execute `:2095`） | `allocate_existing` 只读复用现存 runtime 后 `create_session` **新建 kernel**（非 `_live` 旧 kernel），成功后替换 `_live.kernel_id` | `build_probe_script` / 30s | probe 在新 kernel 上执行，不直接排旧 kernel 上 wait cell 之后（同 runtime 不同 kernel 的并发/排队语义在外部库，本仓仅转发，A/B 须区分记录）；成功后后续维护改走新 `_live` kernel，旧 wait cell（若未死）仍在其旧 kernel 上，以 probe/monitor 对新 kernel 的观测为准 | 不变（仍只读查活、绝不 allocate 新建 runtime） |
| 7 | `sync_workspace`（`:1354`；init `:1404` / 分片 `:1420` / 解压 `:1455`） | `_live` kernel | 内联代码：init 60s、分片 120s/片、解压 120s | 由 `_bootstrap` ACTIVE 后年龄门 spawn 同步线程，或 monitor deferred 触发。spawn 与二阶段 wait 的调度存在线程竞态（同步线程可能先发 init、也可能排在 wait 之后），须以 A/B 实际记录的 cell 开始时刻为准，不按代码先后假定；一旦 wait 占 kernel，同步 cell 排其后 | 不变（role/年龄门控与顺序不变） |
| 8 | `_sync_git_credentials`（`:1488`，execute `:1524`） | `_live` kernel | 内联写远端 git 凭据 + `git config` / 60s；解压成功后顺序调用，失败仅 warning | 阻塞开时排在 wait 之后（同步链内亦在解压 cell 之后顺序执行） | 不变（best-effort，不影响同步返回值） |
| 9 | `_start_npm_ci`（`:1545`，execute `:1565`） | `_live` kernel | 内联 `Popen(start_new_session=True)` 拉起远端 `npm ci`（日志 `/tmp/npm-ci.log`）/ 启动 cell 60s；git 凭据同步后顺序调用 | 启动 cell 本身排在 wait 之后；detached 的 `npm ci` 一旦拉起不受 cell 结束影响（既有语义） | 不变（best-effort） |
| 10 | `bridge_executor.Mount.exec`（`bridge_executor.py:211`；`Mount.allocate:129` 自有 `allocate+create_session` kernel；调用方 `start_serve` 60s、`upload` 默认 120s、`_read_pid`/`serve_alive`/`serve_log_tail`/`stop` 30s） | `Mount` 自有 kernel，**非** lease 的 `_live` kernel | 自建内联 serve 代码（不用 `build_*` 模板、含无阻塞后缀） | 非 LeaseManager 路径，不排 lease 的 wait cell；与 lease 同账号时的 runtime 槽位冲突是既有独立问题，非阻塞实验引入，本路径不作 lease 存活证据 | 不受开关影响（本轮未改该文件） |
| 11 | `remote_runner.run_code`（`remote_runner.py:55`，execute `:71`；admin `_run_code` 调用） | 每次 `allocate_runtime+create_session` 新 session kernel，`finally` 停 keepalive 并 `unassign_runtime` 释放 | `wrap_source` 代码 / 调用方传入的 job timeout（`run_code` 默认 900s） | 非 lease-kernel 路径，不排 lease wait cell。admin 选候选账号时以 `leases.holding_slugs()`（`admin_app.py:660` `_holding_slugs` 及 `:2243/:2630` 候选循环排除持有账号）排除 holding 租约账号，故租约 holding 期间手工/`run_code` cell 不占用该 lease 账号与 kernel；脚本不含阻塞后缀 | 不受开关影响（本轮未改该文件） |

边界补充：admin 路由面无直达 lease `_live` kernel 的手工 `execute_code`（lease 相关只有 create/ensure/stop 走第 1/3 项线程，jobs 走第 11 项并避开持有账号）。env-only 阻塞边界（第 1 项注）：两阶段触发条件是控制面 `cfg.bootstrap_blocking=True`；若控制面为 False 而远端预置 `BRIDGE_BOOTSTRAP_BLOCKING=1`，单 cell 后缀仍会在 ACTIVE 前等待——此为 V1 已裁决接受的 env 覆盖语义，A/B 必须以显式控制面配置与远端 env 双双记录，不得混同。

默认 `queue` 保证旧路径可用：不 interrupt kernel、不偷偷改成 bridge exec/sync，也不改变 kill、probe、workspace sync 的调用顺序。实验记录必须同时记录维护请求时间、cell 实际开始时间、cell 完成时间和排队延迟；若维护 SLA 不可接受，再由主代理选择 `interrupt` 或独立 bridge 通道并单独评估语义。

## 实验边界

本 lane 只交付模板、配置、测试和设计报告，不切生产租约、不改变 main、不执行 Colab A/B。后端优先级为 remote；实际租约 hostname 由主代理排期时写入实验记录。

## 实验设计

由主代理在控制面排期执行，不在本 lane 切生产：同一账号 A/B 依次创建两台租约，一台旧模式、一台阻塞模式。两组均只做空闲观测，每组至少 60 分钟。记录 bootstrap 完成时间、每次心跳、维护请求及其排队延迟、kernel/serve 退出时间和 runtime 释放时间。

每次死亡按 `idle reclaim`、`12h cap`、`其他` 分类；若是其他，保留 Colab/API、serve 日志尾和控制面错误分类。阻塞组生存时间与既有 idle KM 基线（中位 6.1 分钟）比较，报告中位数、10 分钟死亡率、删失样本和死因分布。判据是阻塞组中位存活至少 30 分钟，且 kill、probe、workspace sync、凭据同步和 npm ci 维护路径无破坏；同时满足才建议启用。

实验期间默认维护策略是 `queue`。每次维护请求必须记录请求时刻、实际执行时刻和完成时刻，以量化阻塞造成的延迟。若 queue 造成不可接受延迟，主代理另行选择 interrupt 或 bridge 通道，并保留对应语义和对照数据。

## 验证记录

- 定向命令：`pytest -q tests/test_executor_lease.py`
- 结果：87 passed，rc=0；证据文件：`/tmp/colab-blocking-targeted.out`
- 覆盖：默认渲染保持 `BOOTSTRAP_BLOCKING_DEFAULT=False`、环境开关、阻塞超时、30 秒心跳格式、PID 死亡非零退出和日志尾输出。
全量测试采用两种方式验证：直接执行 `pytest -q tests/` 在 feat 和 `origin/main` 都达到 600 秒命令上限，均记录为未完成而不是通过。随后用相同的逐文件 runner 对 55 个测试文件逐一执行，每文件 pytest 超时阈值 45 秒；两侧均只有 `tests/test_snt2_hazard_estimator.py` 超时。feat 与 main 各有 25 个失败 nodeid，集合差异为 0；feat-only 和 main-only 均为空。feat 的 `test_admin_app.py` 初次文件运行超过 45 秒，重跑完成为 1 failed、49 passed，唯一失败与 main 相同，均为环境中未安装 `mcp_server_colab_exec` 的可选依赖状态检查。

证据文件：`reports/colab-blocking-bootstrap-20261205-test-evidence.txt`。完整输出另保存在本次执行环境的 `/tmp/colab-blocking-feat-full.out`、`/tmp/colab-blocking-main-full.out`；定向输出为 `/tmp/colab-blocking-targeted.out`。

## V3 修复记录（fresh 续推，2026-12-05）

背景：实现 lane 3360 DONE（`feat/colab-blocking-bootstrap-20261205 @85614ca`）；独立复验 lane 3399 总判定 FAIL（仅 V3：V1 字节不一致/行为等价、V2 PASS、V4 PASS）。上一轮修复 lane 3429 已完成 F1–F3 与定向 89 passed、F4 双侧对账（其自报双侧失败集各 25、对称差为空、超时集合同为 `{tests/test_snt2_hazard_estimator.py}`，仅作 sanity 对照），但在 F4 runner 完成、最终提交推送前会话终止，未推送工作树丢失，远端 feat 仍为骨架头 `442c758ffb4e193885e6fbd56ac30f93205b3484`。本节为 fresh 续推后的重新实现与本轮实测，不抄上一轮 F4 集合作证据。

### F1 清单补全

处置：本报告「Kernel 占用冲突与维护调用点（F1 全表，11 项）」已按复验报告的 11 项口径补齐——`_bootstrap`、`_restart_serve`、`_stop_worker`、`_kill_remote`、`_probe_active→_probe_once`（直调者）、`_recover`、`sync_workspace`、`_sync_git_credentials`、`_start_npm_ci`、`bridge_executor.Mount.exec`、`remote_runner.run_code`。逐项写明 kernel 身份、阻塞开超时与排队行为、默认关处置；特别区分 `_probe_once` 直调 `_live` kernel 与 `_recover` 的 `create_session` 新 kernel，并声明后两条非 lease-kernel 通道的边界（`Mount.exec` 自有 kernel 非 lease 路径；`run_code` 每次新 session kernel 且 admin 以 `leases.holding_slugs()` 排除租约账号）。

### F2 `_restart_serve` 超时

处置：`harness/executor_lease.py:_restart_serve` 阻塞开时超时由 `min(bootstrap_timeout_s, 300)` 改为 `max(int(bootstrap_timeout_s or BOOTSTRAP_TIMEOUT_S), int(bootstrap_blocking_timeout_s or 13h))`（默认 46800s=13h，与 `_bootstrap` 等待 cell 同式）；默认关仍为 `min(..., 300)` 不变。函数 docstring 中「阻塞 monitor 线程最多 300 秒」的旧表述同步改为分默认关/阻塞开两段；本报告实现段的过宽表述「启用配置时 bootstrap 请求超时至少为 13 小时」已修正为逐调用点口径（见实现段与 F1 第 1/2 项）。新增定向测试 `test_restart_serve_blocking_timeout_not_capped_at_300`：同一 fake runtime 上先证明默认关超时为 300，再切换至阻塞开并证明超时为 13*3600。

### F3 `_bootstrap` 状态迁移时序

处置（两阶段，仅阻塞配置 `cfg.bootstrap_blocking=True`）：

1. 首阶段：`build_bootstrap(..., include_blocking_wait=False)` 生成**不含等待段**的 cell（无 `wait_for_bridge(pid)` 调用、无 `__BRIDGE_HEARTBEAT__`），以 `bootstrap_timeout_s`（默认 900s）执行，只负责启动 serve 后返回。`build_bootstrap` 新增关键字参数 `include_blocking_wait: bool = True`，默认渲染行为不变（V1 裁决不改字节）。
2. 状态迁移：对首阶段结果做既有 cancel 检查、rc/`__BRIDGE_BOOTSTRAP__ ok` marker 检查，再做 `STARTING→ACTIVE` 的 `_update_if` CAS（CAS 失败走既有 `_kill_remote`+收尾分支，不发 wait cell）；ACTIVE 后写 survival 日志、按既有年龄门决定是否 spawn 工作区同步。
3. 二阶段：以**同一 live kernel**（`proxy_url/proxy_token/kernel_id` 与首阶段相同）执行 `build_blocking_wait_script(cfg, pid_marker)`，超时 `max(bootstrap_timeout_s, bootstrap_blocking_timeout_s)`（默认 13h）。该脚本由新模板 `_BLOCKING_WAIT_TEMPLATE`（`import os, time` + `LOG` + `pid`）加公共 `_BLOCKING_BOOTSTRAP_SUFFIX` 组成，仍尊重远端 env 覆盖：远端 `BRIDGE_BOOTSTRAP_BLOCKING` 显式关闭时立即返回。wait cell 返回的 rc 只记 `blocking_bootstrap_wait_done` 日志、抛异常只记 `blocking_bootstrap_wait_failed` warning，**不**把已 ACTIVE 租约拖回失败态；pid 真死亡后的 degraded/restart/lost 仍由 probe/monitor 既有路径判定。

新增定向测试 `test_bootstrap_blocking_two_stage_active_before_wait_same_kernel` 证明：首 cell 不含等待段、首 cell 超时为普通 bootstrap 超时、wait 调度时租约状态已是 ACTIVE、wait cell 使用同一 kernel 且超时 ≥13h、`SystemExit(2)` 语义的 wait rc=2 返回后租约仍为 ACTIVE。

观测点（A/B 须实测记录，不在本仓下结论）：`SystemExit(2)` cell 经外部 `mcp_server_colab_exec.execute_code` 返回的 rc 映射（0 / 2 / 其它）、stdout/stderr 原文与心跳是否完整送达，均**不在本仓**——本仓只有转发层与远端后缀脚本，看不到该映射。A/B 须逐项记录：首阶段返回耗时与 ACTIVE 时刻、wait cell 调度/实际开始时刻、心跳首现时刻、维护 cell（kill/probe/sync/gitcred/npm ci）的请求/实际开始/完成时刻与排队延迟、serve pid 死亡时刻、wait cell 返回原始 rc/stdout/stderr、客户端超时是否取消远端 cell、同 runtime 不同 kernel（`_recover` 新 kernel、`Mount`/`run_code` 通道）的实际并发与串行情况。以上任一项未实测前，不得宣称 queue 排队延迟或 `SystemExit(2)` rc 语义已被验证。

默认关路径行为不得变化：默认关仍走原单 cell（`include_blocking_wait=True`）、原 `bootstrap_timeout_s` 超时、ACTIVE 时序与调用顺序不变；`blocking_maintenance_policy` 三值同行为（仅校验、无分支）的诚实表述保持不变（见实现段）。

### F4 回归

- 定向：`pytest -q tests/test_executor_lease.py` 本轮实测 **89 passed, rc=0**（新增 F2/F3 两条测试覆盖；检查点与收尾各复跑均为 89 passed）。
- 双侧对账口径（沿复验）：55 个 `tests/test_*.py`、两侧同参 `python3 -m pytest -q <FILE> --tb=short`、单文件超时 180s/侧、同文件 feat/main 交错成对（先 feat 后 main 逐文件成对执行）。对照树为基线 `f5260efbd1903f04b270558c1686f1f46291bfc4`（feat 与 main 的 merge-base、复验基线；当前 main tip 已另有无关推进，两侧文件数为 57，不在其口径内）。
- 防丢失执行：检查点 `1f78e4d`（代码+F2/F3 测试+本报告草稿）先行 push 成功后才跑 F4；F4 分五块执行（`[0:12)`、`[12:24)`、`[24:36)`、`[36:48)`、`[48:55)`，每块 ≤12 文件、单次调用 <1800s），每块结果增量写入 `reports/colab-blocking-bootstrap-20261205-f4-evidence.jsonl`（逐行 JSON：`side`/`file`/`rc`/`timeout`/`failed`/`seconds`，共 110 行）并逐块 commit+push（证据提交依次 `dcd99c2`、`2ee7b92`、`f63092b`、`27f0684`、`6f787a7`）。失败 nodeid 由每文件输出的 `FAILED` 汇总行原文解析，原始输出留存于执行环境 `/tmp/f4-out/` 备查（未入库）。
- 本轮实测结果原文（由证据 JSONL 集合比较，非抄上一轮 sanity 集合）：

```text
rows=110 sides feat=55 main=55 files=55
failed: feat=25 main=25 intersection=25
feat-only=[]
main-only=[]
feat timeouts=['tests/test_snt2_hazard_estimator.py']
main timeouts=['tests/test_snt2_hazard_estimator.py'] timeout-diff=[]
per-file differences: none
seconds sum: feat=716.0 main=726.8
```

  双侧相同的失败 nodeid 全集（25 个，按文件：`test_admin_app.py` 1、`test_colab_auth.py` 7、`test_config.py` 1、`test_env_report.py` 2、`test_login_finish.py` 3、`test_login_start.py` 4、`test_remote_runner.py` 2、`test_run_remote.py` 5）：

```text
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
tests/test_login_start.py::PkceTest::test_charset_and_length
tests/test_login_start.py::PkceTest::test_pair_consistent
tests/test_login_start.py::PkceTest::test_random_each_time
tests/test_login_start.py::PkceTest::test_redirect_uri
tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
tests/test_remote_runner.py::RunCodeTest::test_success_releases
tests/test_run_remote.py::MainTest::test_main_artifact_written
tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
tests/test_run_remote.py::MainTest::test_no_args_returns_2
tests/test_run_remote.py::MainTest::test_template_executes_locally
```

- 判定：双侧失败集合差集为空且超时集合一致（同为 `{tests/test_snt2_hazard_estimator.py}`），F4 过。直接全量 `pytest -q tests/` 不作为通过依据、不宣称通过（沿复验口径）。
- 远端头与工作树：F4 末块推送后 `git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/feat/colab-blocking-bootstrap-20261205` 实测为 `6f787a76bd882815de66fe24aa0c1e0bfda2f5ed`；本报告回填提交为其子提交、推送后即最终头（提交内无法自引自身 hash，最终头以收尾时 ls-remote 回验原文为准）。回填前工作树干净（`git status --porcelain` 为空），回填提交推送后同样保持干净。上一轮（已丢失会话）自报的失败集计数仅作 sanity 对照，本节全部数值与集合为本轮分块实测并已逐块推送的证据。
