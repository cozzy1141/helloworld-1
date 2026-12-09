# MS 租约挂载探针修复（2026-12-10，branch-only）

## 落点与 Gate0（原样）
- hostname=`001f05d4615e`；pwd=`/work/colab-lab`（executor/租约面，非控制面）。
- 实际落点后端：本会话 executor 容器（`001f05d4615e`，/work/colab-lab），
  代码克隆、构建与测试均只在此面执行；控制面仅见于 workspace 元数据，
  未在其上构建/测试。控制面 hostname=`hcss-ecs-47d5`（仅元数据对照）。
- Gate0 原命令：mkdir+cp /work/credstage/.git-credentials+chmod 600+
  git config --global credential.helper store 后 ls-remote 验 rc。
- 结果：`git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0，
  HEAD/main=`beba86471a811c7d4e9c63a2e9ef31defa68fb17`；未从租约文件推断远端。
- 分支：`fix/ms-mount-probe-20261210`（自 main beba864 切出，branch-only；
  禁合入 main、禁部署、禁改任何 agent spec，全程遵守）。

## 背景（用户实测证据，2026-12-10）
- MS 租约 g40（01:14）与 g41（02:06）两次同型：平台 running、控制器
  lease active、`probe_failures=0`，但 relay 后端 `modelscope-cn-stickland`
  空载无执行端挂载、19019=503；人工 stop 冷启动新代 ~60s REGISTER 恢复。
- 复发间隔约 47 分钟；根因方向：探针只查平台状态，不查 relay 挂载/服务面。

## 探针盲区（main beba864 行证据，harness/modelscope_lease.py）
- L1992 仅 `api.status(space)` 取平台状态；本站内 grep
  `mount_probe|read_relay_target_evidence|read_backend_health` rc=1（无命中）。
- L1993-2002：仅平台轮询抛异常才 `probe_failures+=1`，达上限才判死。
- L2005-2006：轮询成功即 `probe_failures=0, degraded=False` 无条件清零。
- L2027-2044：platform=running 直接晋升 active / 记 EVENT_ACTIVE|ALIVE，
  不验证 app 7860 服务面、不验证 relay 挂载、不验证 serve 心跳。
- L2050-2060：register_timeout 只管 starting/unknown，running 后永不触发。
- L2200：provider_status `health_ok` 只看 degraded/probe_failures，
  故盲区内恒报 health_ok=true，与 19019=503 并存（与实测吻合）。

## 修复设计（提交 43db17c，harness/modelscope_lease.py + survival_log.py）

### 探针信号：relay-status 三态证据 + /v1/health 兜底（relay_mount_probe）
- 首选 rotation_controller.read_relay_target_evidence（180s 新鲜度窗）：
  connected=True 已挂载 / False 明确未挂载（含全局无此 backend）/ None 仅 listen。
- connected=None 时兜底拨本机 relay 端口 /v1/health（read_backend_health）：
  200=True，503/拒连/空响应=False；端口优先 relay-status 条目，其次配置映射
  mount_backend_ports（如 modelscope-cn-stickland→19019）。
- 两路皆无（文件缺失/过期且无端口）=None 未知：不起计时、不触发（fail-safe）。
- 弃选：app.py 7860 /health 的 phase——serve 存活但隧道掉线时仍是 serving，
  测不出 relay 无挂载；claim nonce 只在启动消费一次（claim.py 无后续心跳），
  测不出运行中掉线。两者只作背景不入探针（报告内仅此结论，无任何密钥信息）。

### 触发与回收（_tick_mount_probe，仅 platform=running 分支内）
- 冷启宽限 DEFAULT_MOUNT_GRACE_S=180s：now<max(deployed_at,ready_at,started)
  +180 时未挂载不起计时（实测冷启 REGISTER ~60s，180s 为 3 倍余量）。
- 宽限后连续明确 False 达 DEFAULT_MOUNT_UNMOUNTED_TIMEOUT_S=300s 才回收；
  True 清零计时，None 清零在途计时（连续性须连续证据构成）。
- serve 原地重启不可行：MS 控制器只有平台 API 无进空间 exec 通道；
  executor_lease 式隧道 restart 依赖挂载本身，挂载丢失时循环不可达。
  故回退 retire（cause=mount_unmounted, lost=False）→ 接班冷启（既有路径）。
- 有界：DEFAULT_MAX_MOUNT_RECOVERIES=3，按「前任 cause=mount_unmounted
  才继承」计接班链次数；达界 degraded+last_error 留痕、give_up 事件只写
  一次，不再 stop/deploy。wake 清 episode 与耗尽标记（不跨冷启窗口）。

### 生存日志语义（不污染自然死亡样本）
- 新事件 survival_log.EVENT_MOUNT_RECOVERED="mount_recovered"，data 含
  action=retire_successor|give_up_exhausted、cause、unmounted_for_s、recoveries。
- death_cause 独立为 mount_unmounted，并加入 PLANNED_CAUSES：
  fold regime=planned（控制器计划性介入），与自然 lost 样本严格分口径；
  death 行 lost=False。哨兵结算沿既有 _settle_lost_sentinel（不双计）。

## 确定性测试（tests/test_modelscope_lease.py 新增 10 例，无 sleep/重试/Skip）
- MountProbeTest（fake 注入探针 + FakeClock 推进）：已挂载不回收；
  未挂载超阈回收一次且接班 g2 继承计数（mount_recovered 事件、独立
  death_cause、fold regime=planned）；179s 冷启宽限内不误杀、恰满 180s
  才起计时；未知 None 不触发且打断连续性须重新攒满阈值；接班链回收
  达界（max=2 演练）后停手 give_up 只记一次、stop 总数封顶；探针抛
  异常收敛为 unknown 不拖垮 tick。
- RelayMountProbeDefaultTest（纯本地 fake relay-status 文件，不触网）：
  connected=True→True；仅他后端 agent→False；listen=False→False；
  状态过期且无端口配置→None。
- 首跑 1 红为自写断言错误（successor_needed 在同 tick 接班启动后按
  既有语义清零并回填 successor_id），非代码缺陷；断言改为核
  successor_id=g2（更强），未放宽。分类：test-failure（测试自身）。

## 双边对账（premise main beba864 vs 分支 43db17c，全量 pytest）
```
premise: 25 failed, 1538 passed, 8 skipped, 66 subtests passed in 962.93s  rc=1
branch:  25 failed, 1548 passed, 8 skipped, 66 subtests passed in 927.45s  rc=1
branch failures: 25 premise failures: 25
--- symmetric difference (comm -3) ---
symdiff lines: 0
```
- 双边 rc 均为 1（基线红项导致）；失败集逐字一致（seg4 附原文）。
- 红项分类（script-error vs test-failure）：25 项全为环境基线
  script-error 非本分支 test-failure：21×ModuleNotFoundError
  'mcp_server_colab_exec'，1×其缺失衍生断言，1×HOME=/tmp 与 /root
  路径差，1×python 版本断言(3.11)，1×/content 存在断言。
- 定向复跑：branch tests/test_modelscope_lease.py+test_survival_log.py
  96 passed rc=0；premise 同文件 86 passed rc=0（差 +10 为新增用例）。

## 双边失败集原文（premise 与 branch 逐字相同，25 项）
```
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent
FAILED tests/test_login_start.py::PkceTest::test_random_each_time
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally
```

## 残留风险与未执行项（本刀 branch-only，均未做）
- 未合入 main、未部署、未重启任何控制器、未改任何 agent spec（遵守禁令）。
- 探针依赖控制面本机 relay-status.json 可读且新鲜（180s 窗）；若 relay
  刷盘停滞且未配 mount_backend_ports，探针恒 None=fail-safe 不回收——
  宁可漏检（回到人工介入）不误杀；部署时建议在 build_controller 注入
  mount_backend_ports（modelscope-cn-stickland→19019 等控制面实测端口）。
- /v1/health 兜底端口若被他进程占用会误判已挂载；relay-status 有条目
  时以其 addr 为准，已降低该风险；全局无此 backend 时直接判 False。
- 回收后接班冷启若 relay 仍故障，接班链 3 次后停手并 degraded 留痕，
  不无限 churn；停手后仍需人工处理 relay 侧根因。
- 真实控制面 relay-status / 19019 连通性未在本刀验收（仅 fake 本地
  文件 + 注入探针离线确定性测试）；上线前建议值班观察首轮 ingest：
  任一代 mount_recovered 事件后 ~60-180s 内应见 REGISTER 恢复。
- 全量 25 红为环境基线（缺 mcp_server_colab_exec 等），需在装齐依赖
  的环境另行确认；双边 symdiff=0 已证明非本分支引入。
- 回滚：分支逐条 revert 43db17c；新字段均有默认值，旧记录缺字段
  按 0/未知容错（_as_int/_as_float 路径），无需数据迁移。

MS-MOUNT-PROBE-DONE
