# Kaggle successor 覆盖 + slot>4 后端注册（2026-12-14）

分支：`fix/kaggle-successor-link-20261214`（只推分支，不合并、不部署、不动控制面/在线配置）
标记：`KAGGLE-SUCCESSOR-LINK-DONE`

## 0. Gate0（全部通过）

| 项 | 证据 |
| --- | --- |
| 不是控制面主机 | `hostname` = `0bc417d8a2aa`（控制面为 `hcss-ecs-47d5`） |
| `/work` 可写 | `ls -ld /work` → `drwxr-xr-x root root`，clonetree 可写 |
| 独立 TMPDIR | `TMPDIR=/tmp/lane-kaggle-successor-link-74ef6eef32fc` |
| 磁盘 | `df -h /work` → 108G / 94G avail（≥5G） |
| 凭据 | 只用 staging helper `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，`ls-remote` 成功；未读取/打印凭据内容 |
| 隔离 clone | `git clone --filter=tree:0 --single-branch --branch beta` → `/work/colab-lab-kaggle-successor-link-74ef6eef32fc`；兄弟分支用显式 refspec 单分支取（未 `--no-filter`/`--unshallow`） |

## 1. 基线与协调分支头

本 lane 开始时（`ls-remote`）：

```
f2c9a496ae7f7ff617a57c082adc0cf38c59b614   beta
25c974093caf62612e6c246fe748ade1780b6c32   fix/kaggle-slot-stagger-20261214
e096331168705297e15d9310b9510f8f0308d386   fix/kaggle-successor-lead-20261214
（fix/kaggle-stagger-successor-integration-20261214 远端不存在）
```

lane 进行中 beta 前进到 `3f121b7`（`fix/console-kaggle-leases-key-20261214` 合入，只动
`harness/admin_app.py`、`harness/admin_pools.py`、`harness/admin_ui.html`、console 测试与文档，
不碰 `harness/kaggle_lease.py`），本分支已 rebase 到 `3f121b7`。

**基线缺口（必须由合并方承担）**：`25c9740`（相位错峰）与 `e096331`（successor lead）都**不在**
beta 里；本分支按 beta 行为实现，并用第 7 节的三方合并实测保证与两者兼容。

## 2. 根因（2026-12-14 22:54 现场）

1. **接班覆盖按链接/同槽判定，按不住异槽存量 successor。** `max_concurrent` 临时 5→10 时
   `_ensure_pool` 补了 slot5-9（`backend=kaggle-balsercamps-6..10`，**无 `predecessor`**）。
   改回 5 后这批仍 queued；旧的 `_live_successor` 只认同槽或有链接的后继 → 05:00-06:30
   旧批 slot0-4 同步退休时认不出，`_retire` 又标 `successor_needed`，`_start_successors`
   也没有 live 总数门 → 5 active + 5 queued 常驻流水线（≈10 starts/日）。
2. **slot>4 没有注册面。** `harness/relay-backends/` 只有 slot0-4 五份模板
   （`kaggle-balsercamps` 19018、`-2..-5` 19020-19023），`kaggle-balsercamps-6..10`
   没有端口也没有策略文件；bridge relay group 的后端白名单来自策略目录
   （`cmd/bridge/relaygroups.go:89-128` 的 `names`；缺名字注册直接
   `REGISTER reject name=%q not in backend list`，`internal/relay/relay.go:1224`）。

## 3. 改动文件

```
 harness/kaggle_lease.py             | 172 +++++++++++-
 harness/kaggle_slot_backends.py     | 350 +++++++++++++++++++++++   (新增)
 tests/test_kaggle_lease.py          |  21 +-      （1 条既有用例按新语义更新）
 tests/test_kaggle_successor_link.py | 539 ++++++++++++++++++++++++++ (新增，15 用例)
 4 files changed, 1075 insertions(+), 7 deletions(-)
```

`harness/kaggle_lease.py`：

* 新增 `_COVERAGE_EVIDENCE_LIMIT`、`_account_live_cap`、`_account_coverage`、
  `_live_successor_for_retire`；
* `_retire` 改用「链接式后继 ∪ 账号级覆盖」判定，写审计字段
  `successor_covered_by`（`live_successor` / `account_live` / 空）、
  `successor_covering`（覆盖者 id/slot/status，最多 12 条）、
  `successor_coverage`（`live_before/live_after/cap`），账号级覆盖打
  `successor_covered ... reused_slot=` 日志；
* `_start_successors` 增加账号级 live 总数门：`live >= max_concurrent` → 不推、记
  `successor_gate="at_max_concurrent"`（`successor_gate_at/live/cap`），**不计 attempts、
  不烧退避**；通过后目标账号（`_pick_account` 可跨账号）也必须还有票，只补到上限；
* `default_health_backend_ports` 前置 `kaggle_slot_backends.dynamic_ports()`，模板同名项
  覆盖动态项（模板永远最高优先级）。

`harness/kaggle_slot_backends.py`（新模块，纯本地文件操作，不触网）：`slot_ports` 确定性
派生每槽 `{name, port, source}`、`dynamic_ports`、`merged_health_ports`、`policy_doc`、
`ensure_policies(policy_dir, …)`（落盘/更新/释放 + 冲突检测 + `dry_run`）、CLI
（`--slug --max-slots --src-dir --policy-dir --live-slot --apply`）。

## 4. 设计取舍

### 4.1 覆盖判定为什么按「账号 live 总数」而不是链接/槽号

* 现场存量的 `_ensure_pool` successor **没有** `predecessor`，链接式修法只能挡住“以后新推的”，
  挡不住眼前的 5 台 → 必须能认无链接形态。
* 槽号相等不可用：`max_concurrent` 5→10→5 时槽号会漂移（旧批 slot0-4，successor slot5-9）。
* 口径与既有 `_live_count`/`LIVE_STATUSES` 逐字一致（live = starting + active，含 Kaggle 侧
  仍 QUEUED 的 starting），因此“被排队中的 successor 覆盖”= 覆盖，与 `max_concurrent`
  语义（含 QUEUED）不冲突。
* 不足：账号级判定不看“接班人是否真的能跑”。若 successor 永久卡在 queued，靠既有
  `queue_timeout`→`successor_next_at` 自愈路径兜底（用例 2 覆盖）。

### 4.2 slot>4 注册面：选「动态模板展开」，不选「复用端口映射」

| | 动态展开（采用） | 复用已有端口/名字（未采用） |
| --- | --- | --- |
| `max_concurrent` 可配 | 任意 `max_slots` 都能派生 | 只有模板里那几档能覆盖 |
| 端口确定性 | 按槽号确定性派生（重启不变） | 依赖“当前谁占了”的顺序/首适配 → 重启后可能换端口 |
| relay 身份 | 一槽一名一端口（与现有 `_register_name_for` 每槽唯一命名一致） | 两个槽共用名字/端口 → relay `REGISTER-REPLACED`，同一时刻只留一个 agent，另一槽永远起不来 |

规则：slot0-4 **只**用 `relay-backends` 模板端口（19018、19020-19023，模板为唯一真相源）；
slot≥5 从模板最大端口之后顺延（19024 起），跳过已被 `relay-status`/保留集合占用的端口；
`MAX_SLOTS=32` 上限。`ensure_policies` 只由显式调用（CLI/测试/运维动作）落盘，**不会**被
tick/守护进程自动调用——本 lane 不改在线策略目录。

## 5. 验收（命令 + 结果）

工作树 `/work/colab-lab-kaggle-successor-link-74ef6eef32fc`（HEAD 见第 9 节），相关测试：

```
$ python3 -m pytest tests/test_kaggle_lease.py tests/test_kaggle_successor_link.py \
      tests/test_kaggle_bootstrap_register_wiring.py tests/test_kaggle_claim_doc_register_name.py \
      tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_l2fix3.py \
      tests/test_rotation_l2fix4.py tests/test_rotation_reachability.py tests/test_rotation_rescue.py \
      tests/test_admin_leased_pools.py -q -p no:cacheprovider --timeout=300
614 passed, 8 subtests passed in 92.69s

$ python3 -m pytest tests/test_kaggle_lease.py tests/test_kaggle_successor_link.py -q
116 passed in 61.65s        # 既有 101 + 新增 15
```

`tests/test_kaggle_successor_link.py` 逐条对验收项：

| 验收 | 用例 |
| --- | --- |
| 同批退休 + 已有异槽无链接 queued successor → 不再推、队列总数不增 | `test_sync_batch_retire_recognizes_unlinked_queued_successors`（断言 `api.pushed` 不变、`len(queued)` 不变、`successor_covered_by=="account_live"`、`successor_coverage=={live_before:10, live_after:9, cap:5}`、`successor_covering` 槽集合 = {5..9}） |
| 该 successor 永久 queued 时自愈（queue_timeout 后重推） | `test_unlinked_successor_stock_self_heals_to_max_concurrent` |
| 无 successor 时退休仍正常推 5 台（带 predecessor 链接） | `test_sync_batch_retire_without_successor_still_pushes` |
| `_start_successors` live 总数门：满 → 不推；不满 → 只补到上限 | `test_start_successors_gate_at_max_concurrent`、`test_start_successors_gate_fills_only_to_cap` |
| 单台死亡且 live < 上限 → 只推 1 台 | `test_single_death_below_cap_pushes_exactly_one` |
| `max_concurrent` 10→5 回落后不重复计数、不烧预算 | `test_max_concurrent_revert_does_not_recount_or_burn_budget` |
| 全天同步批仿真：每日 starts ≤ 预算、始终 5 live | `test_full_day_synchronized_batch_stays_within_budget`（26h、step=900s；每 UTC 日 starts ≤ `slots*ceil(24/11)=15` 且 ≤20） |
| 存量事故现场仿真：不会 2 倍流水线、收敛回 5 | `test_full_day_incident_stock_does_not_double_pipeline`（任意 tick ≤ 2*slots，queue_timeout 8h 内不重推，最终回到 5） |
| slot5-9 注册：派生端口确定性、保留端口不冲突 | `test_slot_ports_deterministic_and_respects_reserved`（slot0-4 与模板逐字节一致；slot5-9 → 19024..19028；`reserved` 冲突跳过） |
| 注册名 = 租约 `backend_name` | `test_slot_backend_name_matches_lease_backend_name` |
| `ensure_policies`：创建/白名单/relay 端口/token_file/mode | `test_ensure_policies_creates_slot5_policies`（文件 `<name>.json` 落 `policy_dir`；`listen.relay==18882`；`token_file=~/.config/bridge/kaggle.token`；mode 0600；group 同名/同 relay 端口/同 lease_file） |
| claim → 调度可见（名字在 group 白名单、端口唯一） | `test_slot5_9_claim_visible_in_group_and_ports_unique` |
| 退休后释放（策略文件删除、端口可复用） | `test_ensure_policies_releases_on_retire_and_rebuilds` |
| `dry_run` 不落盘 + `default_health_backend_ports` 能解析 slot>4 | `test_dry_run_writes_nothing_and_health_ports_resolve` |
| CLI 可跑 | `test_cli_main_ok`（`ksb.main(["--max-slots","6"])==0`） |

## 6. 既有失败（新失败之外，全部在未改动 beta 上复现）

本分支（rebase 到 `3f121b7`）全量：

```
$ python3 -m pytest tests/ -q -p no:cacheprovider --timeout=600
25 failed, 2067 passed, 8 skipped, 2 warnings, 68 subtests passed in 766.70s
```

baseline（未改动 beta，`f2c9a49` 全量）失败集与上面的差集只有一个被本 lane 有意更新的
旧用例（污染点：该轮 baseline 运行跨过了本次编辑，`test_kaggle_lease.py` 在 15:12 后才被导入，
固件见下），其余 25 条逐条相同：

```
$ cd $TMPDIR/pristine   # git worktree --detach f2c9a49
$ python3 -m pytest tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
      tests/test_login_finish.py tests/test_login_start.py tests/test_remote_runner.py \
      tests/test_run_remote.py -q -p no:cacheprovider --timeout=300
24 failed, 41 passed in 32.24s

$ python3 -m pytest tests/test_admin_app.py tests/test_admin_drive.py tests/test_admin_extended.py \
      tests/test_admin_lease_routes.py tests/test_admin_leased_pools.py \
      tests/test_admin_ensure_rotation_gate.py -q
1 failed, 153 passed in 185.01s

$ python3 -m pytest tests/test_kaggle_lease.py -q      # 基线 101 passed in 22.63s
```

失败原因均为环境/依赖类，与本 lane 的 diff 面无关：`ModuleNotFoundError: No module named
'mcp_server_colab_exec'`（`harness/login_finish.py:24` → `test_run_remote`/`test_login_*`/
`test_remote_runner`/`test_admin_app::test_check_optional_deps_reports_status`）、
colab 凭据/环境变量类（`test_colab_auth`、`test_config::test_defaults_with_clean_env`、
`test_env_report`）。已单独在 pristine `3f121b7` 复核
`test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status` → 仍 1 failed。
按红线属既有失败，不做修复。

## 7. 与兄弟分支兼容（实测）

```
# 只读三方合并（临时 worktree，不动任何远端/他人分支）
$ git worktree add -f --detach $TMPDIR/mergecheck 3f121b7
$ git merge --no-ff 25c9740 && git merge --no-ff e096331 && git merge --no-ff <本分支>
→ 无文本冲突（git diff --name-only --diff-filter=U 为空）

$ python3 -m pytest tests/test_kaggle_lease.py tests/test_kaggle_successor_link.py \
      tests/test_kaggle_stagger.py tests/test_kaggle_stagger_sim.py tests/test_rotation.py \
      tests/test_rotation_l2fix3.py tests/test_rotation_reachability.py -q
10 failed, 271 passed, 8 subtests passed

# 唯一与覆盖相关的红项定位
$ pytest tests/test_kaggle_lease.py::test_lead_time_keeps_a_worker_active_through_48h
  beta+e096331 单独          → 1 passed
  beta+25c9740+e096331 组合  → 1 failed（"任何 tick 都必须至少有一个 active"）
  ==> 该失败是本 lane 之前就存在的 stagger×lead 跨分支问题，不属于本分支引入（复现命令同上）
# 其余 9 项：相位错峰把「同 tick 整批补槽」拆开，与本文件“整批口径”用例冲突，
#   因此本文件在 stagger 开关存在时显式 `stagger_enabled=False` 做用例隔离
#   （`_stagger_off`，beta 上无该字段 → no-op）；关闭后合并树 15 passed in 57.06s。
```

`max_concurrent` 语义未被绕过：`_start_successors` 的新门用同一个 `_live_count`
（starting+active）与同一个 `max_concurrent`，只在“已满”时不动，且不写 attempt/退避；
`_ensure_pool` 的分配语义未改。

## 8. 跨仓 / 未验证缺口（不跨仓改码）

* **bridge 侧无需改动（已核对代码）**：relay group 的后端与白名单完全来自策略目录，
  且每 `-policy-refresh`（默认 2s）重扫一次（`cmd/bridge/relaygroups.go:216/259/278`、
  `internal/relay/relay.go:372 SyncBackends`，注册时也会即时 `SyncBackends`，
  `internal/relay/relay.go:1220`）。组内约束：`listen.relay` 必须相同、组内名字即白名单、
  `lease_file` 按名绑定、`RequireLease/GroupKind` 取组首策略 → 派生策略用 18882 + 与模板
  同 `lease_file`/`token_file`/`kind` 即可加入，注册名 `kaggle-balsercamps-6` 立即进白名单。
* **colab-lab 侧剩余缺口（本 lane 不接线，需运维/后续 lane 决定）**：`ensure_policies`
  目前只有模块 API + CLI，**没有**任何守护进程/tick 自动调用它——即“新槽的策略文件由谁在
  claim 前后落盘/退休后删除”这一步尚未接入（`harness/keepalive.sh`/keeper 或
  `relay_policy` 的 reconcile 循环是候选调用点）。红线要求本 lane 不改在线策略目录，
  因此这里只提供可审计的 `--apply`/`dry_run` 接口。
* **未验证**：没有对真实 relay 做 `kaggle-balsercamps-6` 的注册握手（需要先落盘策略 + 部署）；
  因此“claim→调度可见”只在单测/派生口径上证明，线上握手属部署后验证项。
* 端口 19024.. 在仓库与现存策略目录中均未被占用（已 grep 全仓），但与线上实际占用仍需
  部署时以 `ensure_policies` 的 `conflicts` 输出为准。

## 9. 红线

只推分支 `fix/kaggle-successor-link-20261214`；未合并、未部署、未改在线配置/控制面文件、
未打印任何凭据、未删除他人分支或排队 successor。分支头以
`git ls-remote origin fix/kaggle-successor-link-20261214` 复核（结果见 lane 回复/lane_notify，
与本地 HEAD 一致）。
