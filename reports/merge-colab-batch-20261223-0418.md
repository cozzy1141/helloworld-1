# merge 批 0418 · colab-lab · 8071 + 8097 + 8103 + 8104 合 beta

- 任务 / 本支：`fix/merge-colab-batch-20261223-0418`
- marker：`MERGE-COLAB-BATCH-0418-DONE`
- 性质：单写者 merge 批，只合 `beta`；不合 `main`，不部署。
- `beta` before：`b4ada1ce338b2054dfee1d347d7aa0e9130a6ed3`
- 候选与处理：
  - 8071：`fix/relay-supply-thinning-r2-20261223@9f076a6d3c3e82c7a0d878007c09ec9db76c76e3` → **已祖先跳过**（此前 0303 批已合入 `beta`；`HEAD..source` 空，无新提交）
  - 8097：`fix/cred-traffic-s2-mirror-gate-20261223@2ffee6069d727db0c0deb430c7b7ae61e38cbf16` → 合入（fail-first 四门 + 接线规格 + 报告；无生产代码修改）
  - 8103：`fix/lease-supply-refill-closure-20261223@23cfe2a95369cc51c4a533b573800a54367bd5a5` → 合入（rotation 水位/失败退避修复 + 报告 + 冒烟 + 回归夹具）
  - 8104：`fix/instabox-provider-verify-successor-20261223@ecdad539824588d0f8b8c036e36494c4001103b0` → 合入（纯报告）

## 0. Gate0 正面核验

| 项 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 / 环境 | hostname `da625bbbfe5f`（12-hex 不单独作为沙箱证明）；会话存在 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` 与 `BRIDGE_CRED_*` 租约环境（值不落报告） | PASS |
| `/work` 与目标仓 | `/work` 存在；`/work/colab-lab` 为 git 仓（`git rev-parse --is-inside-work-tree` = `true`） | PASS |
| remote 经 `insteadOf`→broker | `git config --get-regexp insteadOf`：GitHub HTTPS/SSH、CNB HTTPS/SSH → `https://code.stickland.top/v1/cred/v1/git/git/...`；`clone`/`ls-remote`/`fetch`/`push` 均走 broker；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘 | `df -BG /work`：overlay 108G，可用 106G（≥ 20G 门限） | PASS |
| 凭据 | 全程走 capability broker；日志、报告、提交不含 token/口令/租约值 | PASS |
| 隔离 | 独立 clone `/work/colab-merge0418`（任务指定唯一后缀 0418，未用共享 checkout）；会话临时目录 `/tmp/colab-merge0418-8aaebcda`；未使用 `--no-filter`/`--unshallow`/`--find-object` 全量比对 | PASS |

## 1. 合前源支核验（`ls-remote` + 隔离 clone）

合前 `ls-remote`：

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/relay-supply-thinning-r2-20261223 \
    refs/heads/fix/cred-traffic-s2-mirror-gate-20261223 \
    refs/heads/fix/lease-supply-refill-closure-20261223 \
    refs/heads/fix/instabox-provider-verify-successor-20261223
b4ada1ce338b2054dfee1d347d7aa0e9130a6ed3	refs/heads/beta
2ffee6069d727db0c0deb430c7b7ae61e38cbf16	refs/heads/fix/cred-traffic-s2-mirror-gate-20261223
ecdad539824588d0f8b8c036e36494c4001103b0	refs/heads/fix/instabox-provider-verify-successor-20261223
23cfe2a95369cc51c4a533b573800a54367bd5a5	refs/heads/fix/lease-supply-refill-closure-20261223
9f076a6d3c3e82c7a0d878007c09ec9db76c76e3	refs/heads/fix/relay-supply-thinning-r2-20261223
```

| 项 | 8071 | 8097 | 8103 | 8104 |
|---|---|---|---|---|
| 源支 head | `9f076a6d3c3e82c7a0d878007c09ec9db76c76e3`（匹配 `9f076a6`） | `2ffee6069d727db0c0deb430c7b7ae61e38cbf16`（匹配 `2ffee60`） | `23cfe2a95369cc51c4a533b573800a54367bd5a5`（匹配 `23cfe2a`） | `ecdad539824588d0f8b8c036e36494c4001103b0`（匹配 `ecdad53`） |
| ancestry | 源支是 `beta` 祖先（`merge-base --is-ancestor` rc=0）；无独有提交 | 非祖先；独有 1 提交 `2ffee60` | 非祖先；独有 1 提交 `23cfe2a` | 非祖先；独有 1 提交 `ecdad53` |
| 内容足迹 | 已在 `beta`（0303 合入） | 3 files +671：`docs/cred-traffic-s2-mirror-gate-20261223.md`、`reports/cred-traffic-s2-mirror-gate-20261223.md`、`tests/test_cred_traffic_s2_mirror_gate_20261223.py` | 4 files +671/-3：`harness/rotation_controller.py` +53/-3、报告、冒烟 `tests/smoke_lease_supply_refill_closure_20261223.py`、回归夹具 | 1 file +190：`reports/instabox-provider-verify-successor-20261223.md`（纯报告） |
| marker | 已存在（前批） | `CRED-TRAFFIC-S2-MIRROR-GATE-DONE` | `LEASE-SUPPLY-REFILL-CLOSURE-DONE` | `INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE` |
| 源支自带冒烟/说明 | 前批已验 | 纯门/规格 checkpoint：四门当前预期红（`harness/cred_mirror.py` 未接线），无生产模块；已有相关回归 59 passed、`workspace_provision.py --help` rc=0、真 git `clone --reference` rc=0 | 修改模块 `harness/rotation_controller.py` 真 `RotationController.tick()` 冒烟 `SMOKE_OK` rc=0 | 纯报告：无 instabox 实现/端点/key，相关 provider 面 PASS、instabox 真 canary 为 UNKNOWN |
| 结论 | 已祖先跳过（报告登记） | 可合（预期红门随支合入，见 §3.3） | 可合 | 可合（纯报告） |

## 2. 合并（不强合、无冲突）

- 合前 `git merge-tree --write-tree HEAD <src>` 均 `rc=0`：
  - 8097 tree `30e3527e1fc465d05fe0623040b4b4528cfa4aad`
  - 8103 tree `2df149000fc3725b7d3698c3d911d49038d737b6`
  - 8104 tree `835386555afd53fc52f7b57918ced88df0fe696b`
- 依任务顺序 `--no-ff` 合入（`ort`，无冲突/无强解/无扣押）：
  - `98ec8fe` Merge `fix/cred-traffic-s2-mirror-gate-20261223`（8097）
  - `b90b6eb` Merge `fix/lease-supply-refill-closure-20261223`（8103）
  - `d9e66f0` Merge `fix/instabox-provider-verify-successor-20261223`（8104）
- 合后整合树相对 `beta` before：8 files，+1532/-3；冲突跳过清单为空（8071 为已祖先跳过，非冲突）。
- checkpoint：合后已在 30 分钟内推送 `origin/fix/merge-colab-batch-20261223-0418@d9e66f0393e4fd553fccc8187e69c076ec5f6e3e`（20:25:14Z），`ls-remote` 自核一致。

## 3. 合后测试与真实冒烟

### 3.1 定向回归（8103/8071 rotation 面 + 8103 新夹具）

```text
$ TMPDIR=/tmp/colab-merge0418-8aaebcda/target PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_lease_supply_refill_closure_20261223.py tests/test_rotation.py \
    tests/test_rotation_proxy_target.py tests/test_pool_scaleout_optimizations.py \
    tests/test_colab_supply_thin2_20261221.py tests/test_bringup_backoff_counted_20261220.py \
    tests/test_rotation_dual_lease.py tests/test_rotation_controller.py \
    tests/test_relay_supply_thinning_r2_20261223.py
396 passed, 8 subtests passed in 14.11s
TARGET_RC=0
```

### 3.2 定向回归（8097 cred 面 + 8104 provider/报告相关面）

```text
$ TMPDIR=/tmp/colab-merge0418-8aaebcda/cred PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_cred_traffic_s2_mirror_gate_20261223.py \
    tests/test_workspace_provision_4repo_20261217.py \
    tests/test_workspace_provision_okx_20261219.py \
    tests/test_workspace_provision_per_repo_env_20261218.py \
    tests/test_workspace_provision_stage_repo_env_20261218.py \
    tests/test_colab_broker403_audit_20261222.py \
    tests/test_gitcred_capability.py tests/test_okx_disk_hygiene.py \
    tests/test_provider_lifecycle.py tests/test_provider_status_tracking.py
4 failed, 85 passed in 12.85s
CRED_PROVIDER_RC=1
```

- 4 failed 全为 8097 支自带 fail-first 门（预期红）：`tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_{mirror_freshness,single_repo_isolation,revocation_unreadable,traffic_comparison}`，失败原文 `Failed: S2 contract missing: harness/cred_mirror.py is not wired yet (ModuleNotFoundError: No module named 'cred_mirror')`；8097 报告 §2 已明确这是未接线前的预期红灯。
- 其余 85 passed 覆盖既有 workspace_provision/broker403/gitcred/disk_hygiene/provider_lifecycle/provider_status 面。

### 3.3 整树 pytest（合后全量）

```text
$ TMPDIR=/tmp/colab-merge0418-8aaebcda/full PYTHONPATH=.:harness \
    timeout 2400 python3 -m pytest tests/ -q -p no:cacheprovider
31 failed, 2477 passed, 9 skipped, 4 warnings, 68 subtests passed in 1536.38s (0:25:36)
FULLTEST_RC=1
```

失败集合分类（31 项；原文见会话日志）：

1. **既有环境基线 25 项（与 `beta@b4ada1c` 完全一致）**：在纯解包基线（非嵌套 worktree）复跑相同 9 个既有失败文件：

```text
$ cd /tmp/colab-merge0418-8aaebcda/base-plain && \
    TMPDIR=/tmp/colab-merge0418-8aaebcda/base-plain-tmp PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
    tests/test_executor_lease.py tests/test_login_finish.py tests/test_login_start.py \
    tests/test_okx_sweep_lifecycle_20261211.py tests/test_remote_runner.py tests/test_run_remote.py
25 failed, 250 passed, 23 subtests passed in 185.80s (0:03:05)
BASELINE_RC=1
$ diff -u <(baseline FAILED) <(merged FAILED 排除新测试与 executor_lease 偶发)
（空）COMMON_FAILED_SET_DIFF_EMPTY
```

- 25 项基线失败为既有环境/测试债务（`mcp_server_colab_exec` 缺失、配置/环境断言、旧文档路径断言等），合并没有新增这些失败。

2. **8097 支自带 fail-first 预期红 4 项**：`test_gate_*` 四项，原因均为 `harness/cred_mirror.py` 尚未接线（8097 报告 §2 明确记录）；不是本批合并引入的未解释回归，但使 `beta` 全量多出 4 条预期红测试。

3. **既有 `test_executor_lease.py` 偶发 2 项**：全量运行中 `LeaseManagerTest::test_maybe_rotate_switches_before_expiry`、`LeaseManagerTest::test_start_does_not_block_on_restore` 在 `tearDown` 清理临时目录时报 `OSError: [Errno 39] Directory not empty`（后台工作区同步/清理时序抖动）。在合后树单独复跑该文件 3 次：`202 passed`（102.35s）、`1 failed / 201 passed`（偶发 `test_bootstrap_spawns_workspace_sync`，68.24s）、`202 passed`（125.97s）；基线纯解包同文件亦通过。判定为既有偶发（宿主当时 load average 约 20–30），非 8097/8103/8104 改动文件导致。

- 整树判定：**FAIL(rc=1，未写成全绿)**；分类核对后无未解释的合并新增失败；确定性新增仅 8097 已登记的 4 条 fail-first 预期红门（待 S2 接线转绿），另有既有 25 项基线失败与 executor_lease 偶发。已按任务要求 `lane_notify` milestone（seq=1）登记现象/证据/影响/建议。

### 3.4 受影响模块真实冒烟（非仅 unit/build）

#### 8103 修改模块 `harness/rotation_controller.py`：真启动 `RotationController.tick()`

```text
$ TMPDIR=/tmp/colab-merge0418-8aaebcda/smoke PYTHONPATH=.:harness \
    python3 tests/smoke_lease_supply_refill_closure_20261223.py
SMOKE_OK
{"failure_backoff": {"bringup_backoff": {"a": {"failures": 1, "until": 4000060.0}}, "create_calls": 1}, "water_level_refill": {"create": [["c", "colab-g", "pool"]], "pool_state": {"gap": 1, "min_serving": 2, "serviceable": 1, "top_up": "pool", "unreachable": 1}}}
LEASE_SMOKE_RC=0
```

断言：relay agents 缺失使水位降为 `serviceable=1/gap=1/unreachable=1` 并真发 pool `CreateLease`；`manager.create` 抛错当场写 `bringup_backoff`，下一 tick `create_calls` 不增（退避挡住重撞）。输出已脱敏，无凭据。

#### 8071 既有 rotation 面回归（已祖先跳过，仅回归冒烟）

```text
$ TMPDIR=/tmp/colab-merge0418-8aaebcda/smoke PYTHONPATH=.:harness \
    python3 tests/smoke_relay_supply_thinning_r2_20261223.py
SMOKE_OK
{"actions": ["Alert"], "alerts": ["create_rate_limited"], "creates": [], "creates_last_hour": 8, "max_creates_per_hour": 8, "plan_reason": "healthy, remaining=21600s + min_serving unmet 1/2（缺口 1）, 未补位原因: rate limited（近 1h 已创建 8/8）", "pool_state": {"accounts": 3, "backoff_accounts": 0, "gap": 1, "max_serving": 2, "min_serving": 2, "serviceable": 1, "starting": 0, "starting_stalled": 0, "top_up": "warm", "top_up_blocked": "rate_limited", "top_up_blocked_detail": "近 1h 已创建 8/8", "unreachable": 0, "warm_present": false, "warm_valid": false}}
RELAY_SMOKE_RC=0
```

#### 8097 纯门/规格支：无生产修改模块 → 无模块冒烟；真跑相关 CLI + 真 git `clone --reference`

```text
$ PYTHONPATH=.:harness python3 harness/workspace_provision.py --help | head -5
usage: workspace_provision.py [-h] [--work-root WORK_ROOT]
                              [--state-path STATE_PATH] [--depth DEPTH]
                              [--timeout TIMEOUT] [--repo REPO]

provision workspace repos into a work root
WSP_HELP_RC=0
```

```text
# 会话临时目录内本地小仓：bare mirror + clone --reference（无网络）
refclone_pack_bytes= 0
alternates= /tmp/colab-merge0418-8aaebcda/refsmoke/mirror.git/objects
REFCLONE_RC=0
```

- 纯门/规格支没有生产模块可冒烟（4 条 fail-first 预期红已在 §3.2/§3.3 记录），已真跑相关 CLI 与真实 git 关键路径。

#### 8104 纯报告支：无 instabox 模块 → 无模块冒烟；真调用 provider 注册表 + 8075 探针

```text
$ PYTHONPATH=harness python3 - <<'PY'
import providers
print('register_builtins:', providers.register_builtins())
print('list_providers:', providers.list_providers())
try:
    providers.get_provider('instabox')
except Exception as e:
    print('get_provider(instabox) ->', type(e).__name__, str(e))
PY
register_builtins: ['prized', 'ssh']
list_providers: ['prized', 'ssh']
get_provider(instabox) -> ProviderError unknown provider 'instabox'; registered: ['prized', 'ssh']
PROVIDER_PROBE_RC=0
```

```text
$ ss -ltn | rg ':8075'
no_listen_8075
$ curl -sS -m 3 -o /dev/null -w 'curl_http=%{http_code}\n' http://127.0.0.1:8075/
curl: (7) Failed to connect to 127.0.0.1 port 8075 after 2 ms: Couldn't connect to server
curl_http=000
CURL_8075_RC=7
```

- instabox provider 真启动/真调用/真 lane canary 本执行端仍 **UNKNOWN**（无实现、无端点、无 key），不以本地替代品冒充 PASS。

冒烟汇总：8103 rotation 真启动 **PASS**（`SMOKE_OK` / `LEASE_SMOKE_RC=0`）；8071 既有面回归 **PASS**（`SMOKE_OK` / `RELAY_SMOKE_RC=0`）；8097 无修改生产模块，相关 CLI/git 路径 **PASS**（rc=0，预期红门另记）；8104 纯报告，相关 provider 探针 rc=0、8075 不可达 **UNKNOWN**。生产镜像重建/部署/线上台数/30min canary 均 **UNKNOWN**。

## 4. `beta` 推送与源支删除尝试

- `beta` before：`b4ada1ce338b2054dfee1d347d7aa0e9130a6ed3`
- 合并提交：`98ec8fe`（8097）、`b90b6eb`（8103）、`d9e66f0`（8104）；本报告提交后一次性推送 `HEAD:beta` 并同步更新本 fix 支到最终头，最终 `beta` 头由 `git ls-remote origin refs/heads/beta` 自核（不推 `main`，不部署）。
- 8071 已祖先跳过，无合并提交；其源支删除尝试成功（见下）。

源支删除尝试（如实记录，未绕过 403）：

```text
$ git push origin --delete fix/relay-supply-thinning-r2-20261223
 - [deleted]         fix/relay-supply-thinning-r2-20261223
DELETE_RC=0

$ git push origin --delete fix/cred-traffic-s2-mirror-gate-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1

$ git push origin --delete fix/lease-supply-refill-closure-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1

$ git push origin --delete fix/instabox-provider-verify-successor-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1
```

- 已删除：`fix/relay-supply-thinning-r2-20261223`（8071，已祖先/此前已合入远端 `beta`，本次删除 rc=0）。
- 403 清单（未删，`ls-remote` 复核头保持原值）：`fix/cred-traffic-s2-mirror-gate-20261223@2ffee606...`、`fix/lease-supply-refill-closure-20261223@23cfe2a9...`、`fix/instabox-provider-verify-successor-20261223@ecdad539...`。

## 5. 登记面清单

| 登记面 | 逐项结果 | 判定 |
|---|---|---|
| registry | 无新增服务/入口/注册键；8103 复用既有 `RotationController`；8097 仅在文档定义未来 `harness/cred_mirror.py` 契约、尚未接线；8104 不改 `harness/providers.py`（仍未注册 instabox）；8071 已在前批 | 无新增；未来 S2 接线需单独登记 |
| env | 无新增/修改环境变量；8103 未读新 env；8097 仅复用既有 `BRIDGE_CRED_*` 设计文档；8104 未使用 `INSTABOX_*`/key | 无缺口 |
| 双写面 | 单写者 merge 批；仅一次推 `beta`，本 fix 支仅用于整合/checkpoint；8103 复用既有 `rotation.json.bringup_backoff` 持久化路径（无新文件/字段）；8097/8104 无状态写入（仅报告/测试临时目录） | 无双写 |
| 冲突面 | 8097 仅新增 `docs/`+`reports/`+`tests/`；8103 改 `harness/rotation_controller.py` 并新增 report/smoke/test；8104 仅新增 report；路径交集为空；`merge-tree` 三支均 rc=0，无冲突/强解/扣押 | 无冲突 |
| schema | 无 DB/SQLite/表迁移；8103 未增删 `rotation.json` / `last_plan.pool_state` 字段（仅语义扩为含 relay 未注册，复用 `bringup_backoff` 结构）；8097 的 marker JSON schema 仅文档未来契约、未落生产；8104 无 | 无 schema 变更 |
| 源支核验/删除 | 8071 已祖先跳过；8097/8103/8104 头与 marker 均核过；删除尝试 8071 rc=0 成功、其余 3 支 HTTP 403 保留登记 | 已登记 |
| 生产部署面 | 镜像 revision、compose 重启、线上台数与 30min canary 本执行端不可见 | **UNKNOWN**（不把合 beta 当部署） |

## 6. 新问题与观察

- 新问题（代码/产品）：**无**（本轮未发现并修复新的产品缺陷；以下为观察/债务）。
- 观察 1（已在 `lane_notify` milestone seq=1 登记）：8097 合入后把 4 条 fail-first 预期红门带入 `beta` 全量测试（`harness/cred_mirror.py` 未接线，`ModuleNotFoundError`）。这是源支报告 §2 明确的设计状态，不是未解释回归，但在 S2 接线前 `beta` 全量会持续保留这 4 条红测试；建议按 8097 规格尽快接 `harness/cred_mirror.py` 并让四门转绿。
- 观察 2：`tests/test_executor_lease.py` 在重负载下存在既有偶发临时目录清理失败（本轮全量 2 项、单独复跑第 2 次 1 项，另两次 202 passed；基线同文件通过）。非本批 8097/8103/8104 改动文件所致；建议后续加固后台同步/临时目录清理时序。
- 观察 3：8071 源支删除本次 rc=0 成功（因已合入远端 `beta`）；其余 3 支因尚未合入远端 `beta` 受保护返回 403，已如实登记，未绕过。
- 观察 4：整树既有 25 项环境基线失败与合前 `beta@b4ada1c` 失败集合一致，未新增；生产部署仍 **UNKNOWN**。

## 7. 资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0） | 缺失先查/补 GitHub→broker `insteadOf` 再隔离 clone；仍不通 blocked 零写停；本次正常 |
| `/work/colab-merge0418` | 隔离 clone（唯一后缀 0418） | 本次成功；未共享 checkout |
| `/tmp/colab-merge0418-8aaebcda` | 会话专属临时目录（pytest/冒烟/基线纯解包/日志） | 每次重建；不是真相源 |
| broker remote + `insteadOf` | fetch/push/删除 | 缺失先补 rewrite；仍不通 blocked 零写停；本次正常，三支删除 403 |
| `fix/relay-supply-thinning-r2-20261223@9f076a6d` | 8071 源支（已祖先，此前已合） | 本次删除 rc=0，已清理 |
| `fix/cred-traffic-s2-mirror-gate-20261223@2ffee606` | 8097 源支（已合） | 403 未删，保留登记 |
| `fix/lease-supply-refill-closure-20261223@23cfe2a9` | 8103 源支（已合） | 403 未删，保留登记 |
| `fix/instabox-provider-verify-successor-20261223@ecdad539` | 8104 纯报告源支（已合） | 403 未删，保留登记 |
| `fix/merge-colab-batch-20261223-0418` | 本批整合/checkpoint/final 支 | checkpoint `d9e66f0` 已推；最终报告头随本报告 commit 推送并 `ls-remote` 自核 |
| `beta` | 合入目标 | before `b4ada1c`；合后整树/冒烟核验后一次性推送并 `ls-remote` 自核 |

PLAN 欠账：

1. 本批只合 `beta`，未合 `main`、未部署；生产台数/背压/30min canary 仍 UNKNOWN，待授权部署后跑现网验收。
2. 8097 的 `harness/cred_mirror.py` 尚未接线，4 条 fail-first 门在 `beta` 全量中保持预期红；需后续实现 S2 接线并登记 registry/env/schema。
3. `tests/test_executor_lease.py` 既有偶发清理失败与本批既有 25 项环境基线失败需后续环境对齐/加固，非本合并引入。
4. 源支 `fix/cred-traffic-s2-mirror-gate-20261223`、`fix/lease-supply-refill-closure-20261223`、`fix/instabox-provider-verify-successor-20261223` 删除遇 403，保留待后续清理窗口重试。
5. 8104 报告的 instabox 前置头/marker/provider/端点/凭据/真 lane canary 仍 UNKNOWN，需按该报告缺口清单补齐后再入后续验证。

`MERGE-COLAB-BATCH-0418-DONE`
