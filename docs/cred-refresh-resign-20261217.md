# CRED-REFRESH-RESIGN-20261217 (P0)

Marker: `COLAB-CRED-REFRESH-RESIGN-20261217-DONE`

## 会话迁移与磁盘现状（2026-12-17）

- 本轮任务因网关错误发生两次会话迁移，旧租约迁移时不可达：
  - 第一次迁移前的主机 `6fc7f56d1285`、隔离目录
    `/tmp/lane-resign-20261217-7c1a` 在当前节点不存在；该轮尚未改 repo、未 push，
    无分支成果可恢复，旧探针/临时克隆可能已丢失。
  - 第二次迁移前的主机 `31a65de11ae2`、隔离目录
    `/tmp/lane-resign-20261217-31a6` 在当前节点亦不存在；该轮成果已通过
    远端 checkpoint `4eca044` 保存，本节点重新 clone 后恢复，未重做已完成部分。
- 当前节点 Gate0 核对并通过：hostname=`8773ab82da31`（≠
  `hcss-ecs-47d5`）、`/work` 存在、磁盘可用约 104G（≥20G）。
- 当前会话专属目录：`/tmp/lane-resign-20261217-9c4d/`；仅 clone
  `stickland1101/colab-lab`（经 broker rewrite），工作分支
  `fix/cred-refresh-resign-20261217`，基线
  `main=aefb18c92075615792c9fb42404866169f743711`（`ls-remote` 核对）。
- 保留原有 HOME credential.helper（`!cred-git-helper`）与 insteadOf
  rewrite；未读取/回显任何真实 token，测试/文档只用 fake `cbt_*` 值。

## 验收先行：现网形态夹具复现（已捕获原文）

夹具：过期七值（`BRIDGE_CRED_EXPIRES=2026-12-17T00:00:00Z`、
`MAX_EXPIRES=2026-12-17T06:00:00Z`、fake token `cbt_expired-fixture-0001`）+
正确 gitconfig（helper + insteadOf 到 broker 公开前缀），运行 bridge 4c29f40
`cred doctor -capability-only -no-broker`：

```
rc=1
bridge 4c29f40 credential plane mode=full (ready=false)
  features: dispatch-env,git-helper,lease
  [FAIL] env        7/7 keys expiry=expired (required)
  [ok  ] helpers    helper+lease present (required)
  [ok  ] gitconfig  credential.helper = capability helper (required)
  [ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> https://github.com/ present (required)
  [ok  ] staged-pat no staged PAT on disk
  [ok  ] static-token-env no static token variables
  [ok  ] version    4c29f40
  [ok  ] broker     skipped
```

同一夹具仅把 EXPIRES/MAX_EXPIRES 换成未来时间，doctor rc=0
（`ready=true`、`[ok  ] env        7/7 keys (required)`），证明失败点精确在
capability expiry 而非 helper/gitconfig/rewrite。原文与夹具测试在
`tests/test_cred_refresh_resign_20261217.py`（`EXPIRED_DOCTOR_EXCERPT` 与
`test_real_bridge_doctor_expired_fixture_rc1_then_fresh_rc0`）；修复前
`hasattr(gc, "ensure_fresh")` 断言失败（pytest rc=1），修复后通过。

## 根因与调用方表

### 根因

1. **colab 侧没有 expiry 门禁**：修复前 `gitcred_capability.collect()` 只检查
   七值存在与形态，不比较 `BRIDGE_CRED_EXPIRES`；refresh/bootstrap 前也不调用
   任何 renew/resign 通路，直接安装 shim 后跑 doctor，doctor 因
   `expiry=expired` 硬失败，随后租约被标成 degraded/draining。
2. **静态 dispatch env 遮蔽控制面续期**：修复前 `collect()` 在进程 env 七值
   齐全时完全不读 lane.env（`BRIDGE_CRED_LEASE_ENV_FILE`）；控制面
   `cred-lease watch` 即便把续期后的七值写入 lane.env，已分发进程 env 仍保留
   旧过期快照，导致 refresh/bootstrap 一直拿旧 capability。
3. **bridge 只有 renew 过期时间，不返回完整凭据**：现网 `bridge cred lease
   renew` 输出只有 `expires_at/id(空)/max_expires_at/renew_count`，不返回新
   capability token/完整七值；需要控制面更新 lane.env 或 bridge 侧补全输出。

### 调用方表（修复后）

| 调用点（文件:行） | 用途 | 修复后行为 |
| --- | --- | --- |
| `harness/executor_lease.py:3346` `create()` | 新租约预检 | `3377` 改走 `ensure_fresh`，过期/临期先续期/重签，再 allocate |
| `harness/executor_lease.py:4392` `_inject_gitcred_capability` | 向 kernel 注入七值 | `4419` 默认 `ensure_fresh`；`4417` 复用传入 pairs 时 `validate`；`4442` 仅保留显式降级 `collect` |
| `harness/executor_lease.py:4727` `refresh_lease_credentials` / `4780 _refresh_lease_credentials_locked` | active 租约 refresh 入口 | `4839` refresh 前 `ensure_fresh`；`4948` 续期后先注入新七值再跑 install+doctor；`5061` refresh 后复用 pairs 再注入 |
| `harness/executor_lease.py:5259` `refresh_active_leases` | 后台刷新池 | `5318` 调 `refresh_lease_credentials`；新租约/未过期不受影响 |
| `harness/executor_lease.py:5338` `prepare_lane_dispatch` | lane 分发门禁 | `5410` 触发 refresh；`5450` 注入走 `ensure_fresh` |
| `harness/executor_lease.py:5543` `ensure_lease_staging` | 分阶段前自检/注入 | `5593` 走 `prepare_lane_dispatch`；`5604` 注入走 `ensure_fresh` |
| `harness/executor_lease.py:6372` `_bootstrap()` | 新租约 bootstrap 前复核 | `collect` 改 `ensure_fresh`，失败仍 `_capability_error` fail-closed |
| `harness/executor_lease.py:7920` `_prime_gitcred_capability_for_refresh` | bridge 版本/健康漂移重建前注入 | `7932` `ensure_fresh`；`8149` 退出码前缀区分 `capability_renew_failed:`/`capability_missing:` |
| `harness/executor_lease.py:8018` `_cred_diagnostic_secrets` | 失败诊断脱敏 | 仅用于收集已知秘密值，不是凭据门禁 |
| `harness/gitcred_capability.py:352` `collect()` | 七值读取/校验 | 每次 fresh 读 lane.env；`329 _newer_capability_file` 仅在文件七值完整且 EXPIRES 更晚时覆盖进程 env |
| `harness/gitcred_capability.py:925` `ensure_fresh()` | 新鲜度门 | `626 freshness` 分 fresh/near_expiry/expired；`763 _renew_via_cli` 先 renew；`860 _bootstrap_via_cli` 回退 bootstrap；失败进 30s 单飞退避 |

### 续期为何没跑（实证结论）

- colab 侧没有调用方：`refresh_code`（`harness/gitcred_capability.py:448`）只生成
  `cred install` + `cred doctor` 脚本；`cred doctor` 遇过期只报
  `[FAIL] env 7/7 keys expiry=expired` 并提示 `run: bridge cred refresh-lane`，
  不会自动 renew。
- 旧 `collect()` 的 lane.env 读取只在进程 env 缺键时发生（修复前 diff 可见），
  所以控制面写盘续期无法覆盖静态 dispatch env；同时 bridge 4c29f40 的
  `cred lease renew/bootstrap` 在 `BRIDGE_CRED_LEASE_BOOTSTRAP` 未开启时输出
  `cred-lease: disabled (BRIDGE_CRED_LEASE_BOOTSTRAP is off)`，而 colab 侧也
  没有 broker admin unix socket（需 0600），无法直接完成控制面续期。
- 现网“租约活着但 capability 先过期”：租约由控制面/keepalive 维活，capability
  的 expires 独立；滑动续期本应由控制面 `cred-lease watch` 负责写 lane.env，
  但 colab 侧旧快照遮蔽了 lane.env，且 refresh/bootstrap 前无 expiry 门禁，
  最终在 doctor 才暴露。

## 修复内容

- 新增 `CapabilityRenewFailed` / 错误码
  `git_credentials_capability_renew_failed` / 审计事件
  `gitcred_capability_renew_failed`、`lease_cred_capability_renewed`、
  `lease_cred_capability_lane_env`，并打
  `gitcred_capability_rotation_required` 错误日志（脱敏）。
- `ensure_fresh`：`RENEW_MARGIN_S=300s`（临期即续期）、
  `RENEW_FAILURE_BACKOFF_S=30s`（按 capability id 单飞退避，避免全池风暴）、
  `RENEW_SUBPROCESS_TIMEOUT_S=45s`。
  - fresh：不调用 CLI；若 lane.env 更新则 `action="lane_env"`、`updated=True`，
    更新 `os.environ` 并注入新七值。
  - near_expiry/expired：先复用既有 `bridge cred lease renew -lease ... -lane ...`；
    失败则若存在 `BRIDGE_CRED_DECLARATION_FILE`/`BRIDGE_CRED_LEASE_SPEC` 回退
    `bridge cred lease bootstrap -spec ... -broker-url ... -print-env`；成功返回
    新七值；失败抛 `CapabilityRenewFailed`，reason 脱敏（`[REDACTED]`）并含
    renew/bootstrap rc 原因，退避期内明确返回 `续期/重签退避中 retry_in=Ns`。
  - 失败仍走既有 fail-closed/scrub，不回退 PAT、不写 staged 凭据；未过期租约
    不触发 renew、不受失败退避影响。
- 续期成功后 refresh 先 `_inject_gitcred_capability(..., pairs=pairs,
  ensure_fresh_capability=False)` 注入新七值，再跑 install+doctor；双 HOME
  （`/root`、`/tmp`）均通过同一脚本安装/doctor 校验，避免一份新一份旧。
- token 只经子进程 env 传递，不进 argv/日志/异常；异常与诊断经
  `_redact_text`/既有 `_redact` 二次脱敏。不新增凭据通路，不削弱 doctor。

## 测试范围与结果

新增/扩展：

- `tests/test_cred_refresh_resign_20261217.py`（13 用例）：
  - 现网过期夹具 doctor rc=1 `expiry=expired` 原文、改未来 rc=0；
  - refresh 原样脚本对过期夹具复现 `cred_doctor_failed`（`expiry=expired`）；
  - 过期 renew 后 refresh 脚本 doctor rc=0、双 HOME 均更新 helper/rewrite；
  - 未过期不 renew；临期续期；renew 响应更新 token/id；
  - renew 失败明确 reason/脱敏/30s 退避；renew 失败回退 bootstrap 新七值；
    bootstrap 失败明确脱敏 reason；lane.env 更新优先且不 renew；token 不入日志。
- `tests/test_cred_existing_lease_refresh_20261215.py`（新增 6 用例）：
  - 过期 refresh 先 renew、先注入再 refresh（顺序断言）、新 expires 进 kernel；
  - `create()` 预检续期；续期失败 fail-closed/action=renew/脱敏/退避/日志含
    `gitcred_capability_rotation_required` 且无 token；
  - 失败后切回 fresh 租约 noop、不影响未过期租约；缺七值仍 fail-closed 且不 renew；
  - 控制面 lane.env 更新触发 `capability_lane_env` refresh 且不调用 renew。
- 既有夹具日期由 `2026-12-1x` 升级为 `2099-01-01`（新增 expiry 判定后避免把
  历史夹具误判 expired）：`test_gitcred_capability.py`、
  `test_cred_existing_lease_refresh_20261215.py`、
  `test_lease_bridge_refresh_20261215.py`、
  `test_colab_cred_helper_install_20261215.py`。

回归命令：

```
python3 -m pytest -q tests/test_gitcred_capability.py \
  tests/test_cred_existing_lease_refresh_20261215.py \
  tests/test_lease_bridge_refresh_20261215.py \
  tests/test_cred_refresh_broker_url_20261217.py \
  tests/test_acp_env.py \
  tests/test_colab_cred_helper_install_20261215.py \
  tests/test_cred_refresh_resign_20261217.py
# 110 passed
```

## bridge 缺口与建议（exact-repo 不可改 bridge）

当前节点 `/work/bridge` 无源码（仅 `.pi/mcp.json`），无法引用 bridge 源行号；
以下为实测 CLI/契约缺口及 colab 侧对应行：

1. `bridge cred lease renew` 输出不含新 token/id（实测
   `expires_at/id(空)/max_expires_at/renew_count`），colab
   `harness/gitcred_capability.py:763` 只能保留旧 token/id；实际换钥必须依赖
   控制面写 lane.env。建议 renew 响应/输出返回完整七值或直接原子更新
   `BRIDGE_CRED_LEASE_ENV_FILE`，并让 `id` 非空可追踪。
2. renew/bootstrap 依赖 broker admin unix socket（0600）且需要
   `BRIDGE_CRED_LEASE_BOOTSTRAP=on`（实测关闭时全部输出
   `cred-lease: disabled`）；colab 侧无控制面 socket，`harness/gitcred_capability.py:828`
   `_declaration_spec` 在无 `BRIDGE_CRED_DECLARATION_FILE/LEASE_SPEC` 时也只能
   报 `declaration_file_missing`。建议提供租约 capability 自持的 HTTP renew
   端点，或确保 `cred-lease watch` 在 colab 租约内运行并在到期前原子更新
   lane.env（当前修复已能消费该更新）。
3. doctor 遇过期只提示 `run: bridge cred refresh-lane`（colab 无此通路）；
   colab 已改为 refresh/bootstrap 前 `ensure_fresh` 并给出明确
   reason+退避，但最终轮换仍需控制面/bridge 补上状态回传或续期接口。
4. bootstrap spec 的 `ref_allow` 必须是 `refs/heads/...` 前缀，且 `kind` 必须
   显式 `git`，否则 bridge 报 `branch pattern ... must start with refs/heads/`
   或含糊的 `capability kind does not match the declaration`；建议 bridge 启动期
   预校验/给出更明确错误。

## 部署顺序（只推分支，不部署）

1. 仅合并/推送 `fix/cred-refresh-resign-20261217`，先合入 `main` 前保持
   bridge 4c29f40 与既有 doctor 不变。
2. 在 colab 部署包含本修复的 commit（由发布者执行，本任务未部署）。
3. 确认控制面 `cred-lease watch` 已写/可写 lane.env；热更新后观察一次 refresh：
   - lane.env 已续期：日志出现 `lease_cred_capability_lane_env`，doctor rc=0；
   - lane.env 仍过期且有 admin socket：先 `cred lease renew`，必要时 bootstrap；
   - 无通路：日志出现 `gitcred_capability_rotation_required` 与脱敏 reason，
     30s 退避，仅过期租约 fail-closed，未过期租约保持 noop。
4. 回滚：仅回退本分支 commit（桥与 doctor 未改）。

## 新问题 / 未决

- 真实续期链路（admin socket + 控制面 watch 并发写 lane.env）仅能用 fake
  bridge/socket 验证，当前节点无 `/tmp/.local/state/bridge/cred-broker`
  admin socket，无法做真实 broker renew 实测。
- 既有 `gitcred_capability.py:8018` `_cred_diagnostic_secrets` 仍调用
  `collect()` 做脱敏密钥收集，不参与门禁；若 lane.env 不可读会安静降级为空，
  不影响失败报告。
- 全量 pytest（2361 用例）未跑完，本次跑完相关 7 个测试文件 110 passed 与
  `py_compile`；合并前可按 CI 全量补跑。
