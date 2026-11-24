# Lint / 格式化 / 类型检查 / 覆盖率

## 工具（只装在用户环境，不污染系统 Python）

```bash
python3 -m pip install --user --break-system-packages ruff black mypy coverage pytest
# 可执行文件在 ~/.local/bin/（不在默认 PATH 上）
~/.local/bin/ruff --version   # 0.17.6
~/.local/bin/black --version  # 26.10.1
~/.local/bin/mypy --version   # 2.4.1
~/.local/bin/coverage --version
```

> 注意：本机没有 `python3-venv`（`ensurepip` 缺失），venv 建不出来；
> 直接用 `--user` 安装是当前唯一可行的方式。

## 配置

`pyproject.toml`（仓库根目录）：

- **ruff**：规则 `E/F/W/B/UP/I`（pycodestyle、pyflakes、bugbear、pyupgrade、
  isort），target py311。跑 `ruff check --fix` 清存量。
- **black**：行宽 100（与 ruff 一致）。
- **mypy**：渐进模式（`check_untyped_defs = true`），`warn_return_any = false`
  （代码里大量从 JSON/dict 取出的 `Any`，否则误报太多）。
- **coverage**：`requirements-dev.txt` 里有 `ruff black mypy coverage pytest`。

## 常用命令（仓库根目录）

```bash
~/.local/bin/ruff check harness tests   # lint
~/.local/bin/ruff check --fix harness tests
~/.local/bin/black --check harness tests  # 格式化检查（CI 门禁之一）
~/.local/bin/black harness tests          # 落盘格式化
~/.local/bin/mypy harness               # 类型检查（只查 harness，不查 tests）
python3 -m py_compile harness/*.py      # 语法
cd tests && python3 -m unittest discover  # 全量测试（463 项，约 65 秒）
```

## 覆盖率

```bash
cd tests && ~/.local/bin/coverage run --source=../harness -m unittest discover
~/.local/bin/coverage report --show-missing
```

基线（2026-11-24，`tests/coverage-baseline-20261124.txt`）：**总计 76%**。
11 个此前无测试的模块已有直接测试（`test_bridge_executor` 等），剩余缺口
主要是必须连真实 Colab/网络才能跑的路径（`bridge_executor` 的挂载循环、
`deploy_cf` 的 apply、`login_finish` 的换 token 等），离线测不到是预期的。

## 已知约定

- 新测试文件按模块一对一命名（`harness/foo.py` → `tests/test_foo.py`）。
- 全量测试必须在 `tests/` 目录里跑 `python3 -m unittest discover`（不带 `-s`）；
  带 `-s tests` 会因缺少 `__init__.py` 报错 "Start directory is not importable"。
- `test_admin_extended.test_cpu_job_never_touches_accounts_or_tokens` 与
  `test_admin_app.test_check_optional_deps_reports_status` 断言的是
  “调用前后没有新 import 账号模块”（快照差分），不是“从来没 import 过”——
  全量 discover 会先 import 所有测试模块，绝对断言在全量下不成立。
- `test_executor_lease.LeaseManagerTest.test_concurrent_stop_only_one_worker`
  是已知偶发 flaky（2026-11-24 全量里失败过两次，单独跑 3/3 通过，疑似
  负载抖动）；全量失败时先单独重跑确认。
