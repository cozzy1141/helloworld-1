# Claim MAX_TTL 修复报告（2026-12-04）

## Gate0

- 显式远端：`https://github.com/stickland1101/colab-lab.git`
- 基线分支：`fix/kaggle-cli-image-20261204` @ `c0824815f1a7c91825d7df20be56a91b5fa0bc78`
- `main`：`dfedcd985d6a050c93fc23e12160209b9496398c`
- Gate0 ref 校验：已使用 staging 凭据路径 `/work/credstage/.git-credentials` 对显式远端执行 `git ls-remote`，rc=0；`fix/kaggle-cli-image-20261204`、`main`、本分支三 ref 分别与指定 SHA 一致。凭据内容未读取、打印或写入。
- 隔离工作树：`/work/colab-lab-ttl`，`blob:none` 克隆，分支 `fix/claim-max-ttl-20261204` 从骨架提交 `03f7e5140e92c0466d495c26f5925603bfd18248` 检出。
- Gate0.2：报告骨架提交 `03f7e5140e92c0466d495c26f5925603bfd18248` 已成功推送；本分支只推目标修复分支。

## 根因

`harness/claim.py` 的 `MAX_TTL_S=3600` 将 Kaggle 请求 TTL 5400 钳制为有效 TTL 3600，与 `harness/kaggle_lease.py` 的 `DEFAULT_QUEUE_TIMEOUT_S=3600` 同刻到期。队列满时 kernel 启动后，bootstrap/register 没有剩余 nonce 有效期，REGISTER 会与过期竞速。目标有效 TTL 为 5400，较队列超时多 1800 秒。

## 改动清单

- `harness/claim.py` 将 `MAX_TTL_S` 从 3600 提高到 7200，并更新上限注释和 CLI 帮助。签发限幅与 CLI 元数据共用该常量。
- `tests/test_claim.py` 更新上限测试，并新增 Kaggle 5400 秒和默认 600 秒两项测试。

## 调用方审计表

| 文件/调用点 | 请求 TTL | 修复后有效 TTL | 处理与旧语义依赖 |
|---|---:|---:|---|
| `harness/claim.py:issue` 默认与 CLI `--ttl` 默认 | 600 | 600 | 默认行为保持不变；CLI 上限文案由 `1..3600` 改为 `1..7200`。|
| `harness/kaggle_lease.py:LocalClaimIssuer.issue` 默认；`KaggleLeaseController._start_lease` 传入 `cfg.claim_ttl_s` | 5400（`DEFAULT_CLAIM_TTL_S`） | 5400 | 不依赖旧 3600 钳制；现满足 5400 > `DEFAULT_QUEUE_TIMEOUT_S=3600`。|
| `harness/modelscope_lease.py:LocalClaimIssuer.issue` 默认；控制器传入 `cfg.claim_ttl_s` | 600（`DEFAULT_CLAIM_TTL_S`） | 600 | 不依赖旧 3600 钳制。|
| `harness/claim.py:main` 的 `store.issue(args.backend, args.ttl)` | CLI 显式值，经 `[1, 7200]` | 同上限幅规则 | 没有调用方依赖旧 3600；上限同步到 7200。|
| 测试中的 `NonceStore.issue`/issuer 调用 | 600、5400、99999、10（按测试） | 分别 600、5400、7200、10 | 覆盖默认、Kaggle、上限及过期语义；无生产行为依赖。|

审计范围内的全部生产 `NonceStore.issue` 转发点为 Kaggle 和 ModelScope 两个 `LocalClaimIssuer`，以及 claim CLI；`harness/__main__.py` 只是工具路由，没有独立 issue 默认值。`harness/admin_auth.py:issue` 是会话 cookie 签发，不是 `NonceStore`，不属于本次 TTL 上限。没有发现依赖旧 3600 钳制语义的调用方，因此无需改请求值或保留兼容钳制说明。

## 定向与双侧全量结果

### TTL 离线探针

在同一隔离 venv 内使用固定 `now` 写入临时 store，只读取 hash 对应记录的数值有效期，不输出 nonce 明文：

| 请求 TTL | 有效 TTL | 结果 |
|---:|---:|---|
| 5400 | 5400 | 通过；严格大于 `DEFAULT_QUEUE_TIMEOUT_S=3600`，余量 1800 秒 |
| 7200 | 7200 | 通过；达到新上限 |
| 7201 | 7200 | 通过；按实现钳制到 `MAX_TTL_S=7200` |

### 定向测试

使用 `/work/colab-lab-ttl/.venv`，pytest 命令和 JUnit 文件如下：

- `tests/test_claim.py`：**35 passed**，JUnit `artifacts/claim-max-ttl-20261204/target-test-claim.xml`。
- `tests/test_kaggle_lease.py`：**42 passed**，JUnit `artifacts/claim-max-ttl-20261204/target-test-kaggle-lease.xml`。
- `tests/test_modelscope_lease.py`：**52 passed**，JUnit `artifacts/claim-max-ttl-20261204/target-test-modelscope-lease.xml`。
- 合并运行 claim + Kaggle 两组：**77 passed, 0 failed**，JUnit `artifacts/claim-max-ttl-20261204/target-claim-kaggle.xml`。
- 三组定向合计：**129 passed**。
- 新增断言已通过：请求 5400 有效 TTL 为 5400；请求 99999 有效 TTL 为 7200；默认 TTL 保持 600；有效 TTL 严格大于队列超时 3600。

venv 创建时系统 Python 的 `ensurepip` 不可用，因此使用 `venv --without-pip` 并启用该 venv 的系统 site packages；之后仓库运行依赖安装到该 venv 的 Python 3.13 site-packages。分支与基线将复用完全相同的 venv 和 pytest 命令。

### 双侧全量（同一隔离 venv）

命令：`.venv/bin/python -m pytest --junitxml=...`；基线固定为 `c0824815f1a7c91825d7df20be56a91b5fa0bc78`（`fix/kaggle-cli-image-20261204`），与分支复用同一 `/work/colab-lab-ttl/.venv`、同一 pytest 参数。

| 侧 | 总测试 | passed | failures | errors/skipped | JUnit 耗时（秒） | JUnit/日志 |
|---|---:|---:|---:|---:|---:|---|
| 基线 `fix/kaggle-cli-image-20261204` @ `c0824815` | 1197 | 1172 | 25 | 0/0 | 174.129 | `artifacts/claim-max-ttl-20261204/baseline-full.xml`、`baseline-full.log` |
| 当前分支 `fix/claim-max-ttl-20261204` @ `bf43d7f`（26 项失败的复跑） | 1199 | 1173 | 26 | 0/0 | 173.338 | `artifacts/claim-max-ttl-20261204/branch-full.xml`、`branch-full.log` |

基线失败集合的 25 个 nodeid 全部在分支复现：

```text
tests.test_admin_app.AdminHTTPTest::test_check_optional_deps_reports_status
tests.test_colab_auth.GetCredentialsTest::test_expired_creds_refresh_and_store
tests.test_colab_auth.GetCredentialsTest::test_expired_without_refresh_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_no_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_refreshes
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_valid
tests.test_colab_auth.GetCredentialsTest::test_install_patches_both_modules
tests.test_colab_auth.GetCredentialsTest::test_valid_creds_no_refresh
tests.test_config.NamedAccessorsTest::test_defaults_with_clean_env
tests.test_env_report.CollectHostTest::test_keys_present
tests.test_env_report.CollectHostTest::test_runtime_quirks_keys
tests.test_login_finish.MainArgsTest::test_empty_arg_returns_2
tests.test_login_finish.MainArgsTest::test_no_args_returns_2
tests.test_login_finish.MainArgsTest::test_url_without_code_returns_2
tests.test_login_start.PkceTest::test_charset_and_length
tests.test_login_start.PkceTest::test_pair_consistent
tests.test_login_start.PkceTest::test_random_each_time
tests.test_login_start.PkceTest::test_redirect_uri
tests.test_remote_runner.RunCodeTest::test_execute_failure_still_releases
tests.test_remote_runner.RunCodeTest::test_success_releases
tests.test_run_remote.MainTest::test_main_artifact_written
tests.test_run_remote.MainTest::test_main_remote_failure_rc
tests.test_run_remote.MainTest::test_main_returns_remote_rc
tests.test_run_remote.MainTest::test_no_args_returns_2
tests.test_run_remote.MainTest::test_template_executes_locally
```

对称差为 1。唯一仅在分支全量运行中失败的测试是 `tests/test_kaggle_lease.py::test_dependency_declarations_and_default_cli_are_path_resolvable`，在固定基线中已存在且通过。分支复跑中 `shutil.which("kaggle")` 返回 `None`，单独重跑为 **1 passed**，合并定向运行也通过。现有记录确认了失败时的 CLI 查找结果，PATH 差异的具体来源尚未确定。

双方共同失败的 25 项涉及缺少 `mcp_server_colab_exec`、Python 3.13.18 与测试预期的 3.11 不符、容器中存在 `/content`，以及 HOME 路径断言。分支更新了一项 TTL 上限测试，新增 Kaggle 5400 秒及默认 600 秒两项测试，总数从 1197 增至 1199，三个 TTL 测试均通过。JUnit 文件中的失败文本只含测试假值和环境错误，未读取或打印 staging 凭据。

### 会话迁移后的 PATH 复验

远端复核确认目标分支为 `c7c18fb50f19b0ddbadbc46a7388f75091468591`，直接基线为 `c0824815f1a7c91825d7df20be56a91b5fa0bc78`，固定 `main` 基线为 `dfedcd985d6a050c93fc23e12160209b9496398c`。迁移前确认 Kaggle 2.2.5 的入口位于旧环境的 `.venv/local/bin/kaggle`。用当时继承的 PATH 查找失败，加入该目录后查找成功。

迁移后复验使用独立 venv、Python 3.13.18、pytest 8.4.2 和仓库锁定的运行时依赖。三侧将该 venv 的 `bin` 放在 PATH 首位，同样解析到 Kaggle 2.2.5，且均查找不到 `rclone`。三侧使用同一临时 HOME、禁用 pytest 插件自动加载，并运行同一条 `python -m pytest -q --tb=short --junitxml=<输出文件>`。直接基线用于衡量本修复新增的两项测试，固定 `main` 基线用于核对此前指定的比较口径。

## 后续任务书

后续独立复验先执行 V3 增量验证，再执行 V5 双侧全量复跑。满足合入条件后，合入 `main`、推送并触发 GHCR 统一镜像构建。镜像冒烟覆盖 `kaggle --version`、`kaggle-lease status`、无效 claim nonce 返回 HTTP 403、签发 nonce 长度为 43 字符、有效 TTL 为 5400 秒，以及控制器 tick 的 PATH 包含 `~/.local/bin`。nonce 探针仅记录长度。
