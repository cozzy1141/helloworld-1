# Kaggle nonce dataset ready 竞态修复（2026-12-06）

分支：`fix/kaggle-nonce-dataset-ready-20261206`（branch-only；未合 main、未推 main、未部署、未重启控制器/容器）
基线：`origin/main@5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（派发时 5f5372e，ls-remote 复核未漂移）
提交：骨架 `7af2b02`（Gate0 先推、远端可见后写代码）→ 代码 `4446ec2c9643ec654b458520ae3b064775c99a44` → 本报告提交
实际落点：租约执行端 executor，hostname `76ba248c8f1c`，`HOME=/tmp`，克隆目录 `/tmp/colab-lab-fix`，Python 3.13.18 / pytest 8.4.2；构建与测试只在本执行端跑，未在控制面跑

## Gate0

1. `mkdir -p ~/.config/git` 已执行；凭据路径 `~/.config/git/credentials` 存在（未读取/未打印内容，`~/.git-credentials` 不存在，双路径中前者可达）。
2. `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD refs/heads/main` rc=0，`HEAD/main=5f5372e…`，与派发基线一致；未从租约工作区推断远端（`/work/colab-lab` 无 `.git`，系预期），只用显式 URL 克隆。
3. 切分支后先推骨架提交 `7af2b02`，`git ls-remote … refs/heads/fix/kaggle-nonce-dataset-ready-20261206` 读回同哈希、远端分支可见，再写代码。

## 缺陷复述

- 2026-12-06 11:00:33 推送的 slot0 kernel `balsercamps/bridge-kaggle-balsercamps-1-20261206T030019` 在 11:02:18 以 `kernel_error` 退休，诊断日志显示 bootstrap 报 claim config missing（`/kaggle/input/*/bridge-claim.json` 不存在）；nonce datasets 在 11:03:58 才 ready，接班 kernel T030209 已于 11:02:33 推送。
- 机制是双处竞态：`harness/kaggle_lease.py` 的 `_start_lease` 在 `datasets_upsert` 后不等待 dataset ready 就立即推 kernel；`kaggle/bootstrap.py` 对 dataset 通道的 claim 配置只读一次不重试。秒准入 kernel 在 dataset 挂载就绪前启动即必挂；排队数小时的 kernel 因 dataset 早已 ready 而不受影响。

## Diff 摘要

代码提交 `4446ec2`：4 文件，`+437/-1`（`harness/kaggle_lease.py`，`kaggle/bootstrap.py`，`tests/test_kaggle_lease.py`，`tests/test_claim.py`）。

### 1. `harness/kaggle_lease.py`：推 kernel 前等 nonce dataset ready

- 新增配置 `DEFAULT_DATASET_READY_TIMEOUT_S=300`、`DEFAULT_DATASET_READY_POLL_S=10.0`（`KaggleLeaseConfig.dataset_ready_timeout_s/dataset_ready_poll_s`）。
- 新增 `parse_dataset_status()`：归一 Kaggle `datasets status` 输出（CLI 返回 `DatabundleVersionStatus` 小写名，如 `ready`、`blobs_received`、`reprocessing`、`failed`）为 `ready/failed/deleted/processing/unknown`；`CliKaggleApi.datasets_status(ref, env)` 以 `kaggle datasets status <ref>` 实现。
- 新增 `KaggleLeaseController._wait_for_nonce_dataset_ready()` 并在 `_start_lease` 的 `datasets_upsert` 后、builder/push 前调用：轮询状态直到 `ready`，有界 300s、间隔 10s；瞬时轮询异常按未就绪继续等到截止；终态 `failed/deleted` 立即失败；超时抛 `TimeoutError`，全部走既有 `push_failed` 清理路径（删 nonce dataset、不留租约、`_last_error=push_failed:<Type>`）。
- `budget.consume` 仍在 `_start_lease` 最前（build 之前），语义不变：等待失败同样已消耗当天 starts 配额，与既有 push 失败一致。
- 日志只记 ref、规范状态、轮次与时长：`dataset_ready_wait … dataset_ready_wait_s=<elapsed> polls=<n>`、成功 `dataset_ready … dataset_ready_wait_s=…`、超时 `dataset_ready_timeout … dataset_ready_wait_s=… timeout_s=300.0`，并把 `dataset_ready_wait_s`（整秒）写入租约记录。旧 fake API 无 `datasets_status/dataset_status` 时记 `dataset_ready_skip` 并放行（兼容既有注入面；真实 `CliKaggleApi` 恒有此方法）。
- 控制器新增可注入 `sleep/monotonic`（默认 `time.sleep/time.monotonic`），便于离线假 API 时序测试。

### 2. `kaggle/bootstrap.py`：dataset 通道重试读取 claim 配置

- 新增 `wait_for_claim_dataset()` + 常量 `CLAIM_DATASET_RETRY_TIMEOUT_S=600`、`CLAIM_DATASET_RETRY_POLL_S=15`（同名 env `BRIDGE_CLAIM_DATASET_RETRY_*` / `…_WAIT_*` 或 `acquire_relay` 参数可覆盖，便于测试缩短）。
- `acquire_relay` 保持顺序与单次语义：显式参数 → env（单读）→ Kaggle secrets（单读）→ dataset（仅此通道重试）。每次重试打印进度行 `claim dataset 未就绪，等待重试 elapsed_s=… timeout_s=… poll_s=… attempt=… pattern=/kaggle/input/*/bridge-claim.json`（仅时长/路径，可附异常类型）。
- 截止仍无完整四字段 claim 文档时，仍抛原 `ClaimConfigurationError`（同消息、只列来源与字段名）。参数可注入 `sleep/monotonic/dataset_reader`，离线可测；bootstrap 仍单文件、仅标准库。

### 3. 秘密纪律

两处新日志均不打印密钥/token/nonce 值及异常正文：控制器只记状态、时长、轮次、dataset ref 与异常类型；bootstrap 只记已耗/上限/间隔/轮次/glob 路径与异常类型。新测试断言捕获日志与租约记录中均无明文 nonce、无 fake Kaggle key。

## 测试证据

环境：执行端 `76ba248c8f1c`，同环境双跑（分支工作区 `/tmp/colab-lab-fix` vs `origin/main@5f5372e` 的 detached worktree `/tmp/colab-lab-base`），pytest 8.4.2。未装 ruff/black（执行端无此模块），以 `py_compile` 通过代替格式机检，本 lane 不在控制面装包。

### targeted

```
python3 -m pytest tests/test_kaggle_lease.py tests/test_claim.py -q
98 passed in 24.64s    # test_kaggle_lease.py 59 + test_claim.py 39（含新增 7）
```

新增 7 测单独复跑 `7 passed in 2.49s`：

- `test_dataset_ready_processing_then_ready_waits_before_push`：假 API 状态序列 `processing→blobs_received→ready`（poll 10s、假时钟），断言调用序严格为 `datasets_upsert→datasets_status×3→push`、睡 `[10,10]`、`dataset_ready_wait_s=20` 落记录/日志、budget 消耗 1、日志无 nonce/key。
- `test_dataset_ready_timeout_walks_push_failed_cleanup`：状态恒 `processing`、上限 30s，断言不 push、走清理删 dataset（`dataset_deleted=[ref]`）、无租约残留、budget 消耗 1、`_last_error=push_failed:TimeoutError`、日志含 `dataset_ready_timeout` 与 `dataset_ready_wait_s=30.0` 且无秘密。
- `test_dataset_ready_failed_status_walks_push_failed_cleanup`、`test_parse_dataset_status_tokens`：终态失败同样 `push_failed` 清理；状态词归一覆盖 `ready/blobs_received/reprocessing/not_yet_persisted/failed/deleted/unknown`。
- `test_acquire_relay_retries_dataset_until_config_appears`：dataset 读取前两轮空、第三轮出现（600s/15s 参数化、假睡眠/假时钟），断言成功领取、共读 3 次、睡 `[15,15]`、进度日志含 `elapsed_s=0/15` 且不含 nonce；同时断言 env/secrets 只读一轮（secrets 三键各一次），证明重试只作用于 dataset 通道。
- `test_acquire_relay_dataset_retry_deadline_raises_configuration_error`：恒空读取、30s 截止（0/15/30s 共 3 读）后抛 `ClaimConfigurationError`，消息仍含三来源清单。
- `test_claim_dataset_retry_defaults_are_600s_15s`：清 env 后重读模块，常量确为 600/15。
- 旧测适配（语义不变）：`test_missing_claim_config_lists_sources_without_values`、`test_relay_token_env_cannot_bypass_claim` 传 `dataset_retry_timeout_s=0` 保持单次即截止，避免新默认 600s 拖慢既有缺失配置断言。

### 全量与 main 基线对账

```
# 分支（含骨架+代码，报告提交前工作区）
python3 -m pytest tests -q --tb=no -p no:cacheprovider
25 failed, 1307 passed in 567.82s
# 基线 origin/main@5f5372e，同环境
python3 -m pytest tests -q --tb=no -p no:cacheprovider
25 failed, 1300 passed in 518.05s
```

失败节点集（以 `FAILED <nodeid>` 首词为准）双跑逐一比对：分支 25、基线 25，`branch-only=[]`、`base-only=[]`，**对称差为空（0）**；通过差 `1307-1300=+7` 恰为新增 7 测，无新增失败。25 个基线失败同集如下：

```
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

## 给监督的合入后步骤（本 lane 未执行）

1. **串行合入**：在本分支合入 `foldback conv3729` 之后再行串行合入 `main`（注意基线 `5f5372e`，合入前 `ls-remote` 复核 main 是否漂移；本分支仅改 `harness/kaggle_lease.py`、`kaggle/bootstrap.py` 与两测试文件，冲突面小）。
2. **GHCR**：按既有发布流程构建/推送新镜像（本 lane 未构建、未部署）。
3. **控制器重启冒烟**（重启后依次核对）：单实例运行；claim 端点对无/nonce 错请求仍返回 403（fail-closed 未被重试逻辑绕开）；`kaggle-lease-state` 持续 ticking（updated 时间推进）；任一新租约推 kernel 前日志出现 `dataset_ready_wait_s=…`（或 `dataset_ready` 成功行），且无秘密外泄。
4. **第 6 步看守**：盯守下一只秒准入 kernel——不应再因同一 claim-config-missing 竞态以 `kernel_error` 退休；若仍失败，先区分是 dataset 状态轮询 300s 超时（`dataset_ready_timeout`/`push_failed:TimeoutError`，属控制面侧）还是 bootstrap 600s 内仍无文件（`ClaimConfigurationError`，属挂载/通道侧），不要靠排队时长掩盖。

## 合入前漂移注记（推送后读回，2026-12-06T03:41Z 后补）

- 本分支切分时点 `origin/main` 复核为 `5f5372e…` 未漂移（Gate0 证据如上），双跑基线亦为该头。
- 代码+报告首次推送后读回发现 `origin/main` 已漂移至 `521a165684e962d375bc0dc4d2dc4127927e8464`（plug-provider 合入，13 文件：`executor_lease.py`/`providers.py`/`provider_*.py`/`prized_provider.py`/`ssh_provider.py` 及 plug-provider 报告/测试）。漂移发生在长时全量双跑期间，非本 lane 写入。
- 冲突面核查：漂移文件与本分支 5 文件零重叠（`harness/provider_bootstrap.py` 非 `kaggle/bootstrap.py`）；`git merge-tree --write-tree origin/main HEAD` rc=0、输出干净树 `d7aba79e9481f5d1ed254a4eca089a0c34a902dc`，无冲突标记。
- 本 lane 不在证据完成后变基（避免代码基线与上文 `5f5372e` 对账证据错位）；请监督按上节串行顺序合入时以当时 `main` 复跑 targeted/全量对账，foldback conv3729 顺序不变。

## 纪律确认

branch-only：未合 main、未推 main、未部署、未重启控制器或任何容器/进程；远端仅新增 `fix/kaggle-nonce-dataset-ready-20261206` 分支（骨架 `7af2b02` + 代码 `4446ec2` + 本报告提交，终稿 tip 以 `git ls-remote` 读回为准）。

KAGGLE-NONCE-READY-FIX-DONE
