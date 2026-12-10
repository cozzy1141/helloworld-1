# gitcred presync 加固：源头缺失即明确失败（2026-12-10）

- 分支：`fix/gitcred-presync-harden-20261210`（基于 `origin/main` @ `3d070ea`，只推分支，不合入 main）
- 范围：仅 `colab-lab`（`harness/executor_lease.py` + 测试）。不碰 bridge / 租约调度；未部署、未重启。
- 背景：2026-12-10 租约 bootstrap 秒死循环——凭据源头
  `<workspace_src_root>/newapi/.secrets/git-credentials` 不存在时，bootstrap 前的
  presync 只记一条 `gitcred_sync_skip … reason=no-local-cred` warning 就放行，租约建出来
  才死在 bootstrap 的 `ensure_git_credentials` 硬关卡上，100% 失败，白烧 creates 与预算。

## 改了什么（`harness/executor_lease.py`）

1. **建租约前源头预检（硬阻断）**
   - 新增 `git_credentials_source_path(root)` / `ensure_git_credentials_source(root)`：
     缺失、非普通文件、空文件一律抛 `GitCredentialsMissing`（`LeaseError` 子类，
     `error_code = "git_credentials_source_missing"` → HTTP 400）。
   - `LeaseManager.create()` 在 **写任何租约状态 / allocate runtime 之前** 调用预检。
     源头缺失时 `create()` 直接明确失败：不落库、不分配 runtime、不留半成品租约。
2. **bootstrap 复核（第二道门，失败不再放行）**
   - `_bootstrap()` 第一件事（**早于 `allocate_runtime`**）再复核一次源头，防止
     “create 预检通过 → 真正 bootstrap 前文件被删” 仍去白 allocate 一个 runtime。
   - 预同步调用改为 `_sync_git_credentials(..., strict=True)`：缺失时抛
     `GitCredentialsMissing`，租约转 `failed` 并记录原因（只含路径），**不再** 只记
     warning 就进 cell 由硬关卡裁决。cell 内 `ensure_git_credentials` 硬关卡保留，未降级。
3. **`_sync_git_credentials` 语义收紧**
   - 新增 `strict` 关键字（默认 `False`）：active 租约的周期同步仍只记日志返回
     `False`（此时租约已存在，不能因源头掉线把健康租约打挂）；创建/bootstrap 路径传
     `strict=True` 明确抛错阻断。
   - 缺失日志由 `warning` 升为 `error`，并补上 `path=` 字段便于定位。
   - 日志/异常信息**只含路径**（及 `OSError` 的类型/消息），绝不含凭据值或文件内容。

## 测试（确定性、离线、不触网、不碰真实凭据）

新增 `tests/test_executor_lease.py::GitCredPresyncHardenTest`（假 runtime + 真状态存储 +
临时 `workspace_src_root`，假凭据哨兵值 `sentinel-user:sentinel-pass` 仅用于断言“值不外泄”）：

1. `test_create_blocked_when_source_missing` — 源头缺失：`create()` 抛
   `GitCredentialsMissing`（`error_code=git_credentials_source_missing`），错误信息含缺失
   路径、含“拒绝创建租约”、不含凭据值；`allocate_calls == []`、无 kernel session、
   状态库无租约且文件未创建（真正阻断，而非事后 failed）。
2. `test_create_blocked_when_source_is_empty` — 空源头文件同样阻断（空 staged 凭据只会
   让 git 401）。
3. `test_create_stages_source_when_present` — 源头存在：预同步 cell 恰好一次、在
   bootstrap cell 之前、目标是 `/work/gitcred-stage/.git-credentials`；租约记录与 state
   文件序列化后不含凭据值。
4. `test_sync_strict_raises_after_source_removed` — 建租约后删掉源头：非严格同步记
   `ERROR`（日志含 `no-local-cred` 与路径、不含凭据值）并返回 `False`；严格同步抛
   `GitCredentialsMissing`，信息只含路径。
5. `test_bootstrap_rechecks_source_before_allocate` — 直接跑 `_bootstrap()`（源头已删）：
   租约 `failed`、`error` 含源头路径、`allocate_calls == []`、无 kernel session。

既有用例适配：`create()` 现在预检源头，凡是走真实 `LeaseManager.create()` 的测试夹具
（`tests/test_executor_lease.py`、`tests/test_admin_lease_routes.py`、
`tests/test_rotation_controller.py`、`tests/test_rotation_executor_events.py`、
`tests/test_survival_log.py`）统一把 `workspace_src_root` 指到临时目录并写入假凭据
（`newapi/.secrets/git-credentials`），确保套件不读真实凭据；另有一处 bootstrap 两阶段
用例的执行分类排除 `__GITCRED__` 预同步 cell（它本来就不是 bootstrap cell）。

## 测试结果（干净 git worktree，基于 `origin/main` @ `3d070ea` + 本刀）

```
$ python -m pytest tests/test_executor_lease.py tests/test_admin_lease_routes.py \
    tests/test_rotation_controller.py tests/test_rotation_executor_events.py \
    tests/test_survival_log.py -q
317 passed, 23 subtests passed
```

全量套件（`python -m pytest tests/ -q`）：

```
25 failed, 1632 passed, 8 skipped, 66 subtests passed in 672.12s
```

失败集合与未改代码的 `origin/main` 基线失败集合 **逐条完全一致**（`diff` 为空）。
基线这 25 项是环境性失败（缺 `google_auth_oauthlib` 等依赖的 ModuleNotFound、
`/work` 磁盘探针等），与本刀无关。

一次（全量跑第二遍时）额外出现 `test_maybe_rotate_switches_before_expiry` 的
tearDown `OSError Errno 39 Directory not empty`——仓库既知 flake（历史报告
`reports/kaggle-register-name-merge-20261210.md` / `reports/ms-tunnel-selfheal-merge-20261210.md`
均有记录，同 blob 双侧隔离复跑即绿）。本刀未用 sleep/retry/放宽断言掩盖：
该用例单跑 + 整文件复跑十余轮全绿，全量重跑回到基线失败集合。

## 安全与边界

- 凭据值：从未出现在日志、异常、报告、测试固件返回值中（测试只用假哨兵值反向断言）。
- 不新增任何 `fetch/clone/pull --no-filter`、`--unshallow`、`git log/rev-list
  --find-object` 或逐文件 blob 比对；本刀只改租约代码路径，本地仓库操作仍走
  `tree:0` 显式 refspec / 已 stage 的 `credential.helper`。
- 未改 bridge、未改租约调度策略、未部署、未重启任何服务。
