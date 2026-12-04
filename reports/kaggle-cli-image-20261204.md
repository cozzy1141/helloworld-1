# Kaggle CLI 镜像依赖恢复报告

日期：2026-12-04
分支：`fix/kaggle-cli-image-20261204`
基线：`dfedcd985d6a050c93fc23e12160209b9496398c`（`main`）
远端：`https://github.com/stickland1101/colab-lab.git`

## 变更

- 在 `requirements.txt` 和 `pyproject.toml` 中一致声明 `kaggle==2.2.5`，并保留运行时兼容所需的 `six==1.17.0` 声明。
- 在 `Dockerfile` 的 requirements 安装步骤后执行 `kaggle --version`，用于构建时确认 CLI 可执行；没有把凭据复制进镜像。
- `_push_env` 从账号的 `token_file` 通过既有 `load_kaggle_credentials` 读取凭据，仅把读取结果放入 Kaggle 子进程环境，同时保留 `KAGGLE_USERNAME`、`KAGGLE_KEY` 并增加同值 `KAGGLE_API_TOKEN`。测试只检查环境键和 token 文件路径来源，不输出 token 值。
- 对齐超时默认值：`DEFAULT_QUEUE_TIMEOUT_S=3600`、`DEFAULT_REGISTER_TIMEOUT_S=5400`、`DEFAULT_CLAIM_TTL_S=5400`。测试断言 claim TTL 和 register timeout 都不小于 queue timeout。
- 按 Kaggle CLI 2.x 离线帮助修复 dataset 删除命令：使用 `kaggle datasets delete <owner>/<dataset> -y` 的位置参数形式。删除异常日志现在包含异常类型和截断诊断信息，并对已知用户名、Kaggle key/API token 做脱敏；内部状态仍只保存 `dataset_delete_failed:<ExceptionType>`。

## 定向验证

- `pytest -q tests/test_kaggle_lease.py`：42 passed。
- 覆盖依赖声明、默认 `kaggle` 可执行文件 PATH 解析、`KAGGLE_API_TOKEN` 键映射和 token 文件路径来源、默认超时关系、Kaggle CLI 2.x dataset 删除参数，以及删除失败诊断日志脱敏。
- `kaggle datasets delete --help` 离线核对显示 dataset ref 是位置参数；没有执行真实删除。

## 依赖与 CLI smoke

使用隔离 venv 安装 `requirements.txt`，未执行 Docker build：

- `kaggle=2.2.5`
- `mcp-server-colab-exec=0.1.0`
- `six=1.17.0`
- CLI 输出：`Kaggle CLI 2.2.5`

## 双侧完整测试

两侧使用同一隔离 venv、同一 pytest 命令和 JUnit 输出：

| 侧别 | 提交 | pytest collected | JUnit testcase | passed | failed | errors | subtests |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| feature | `41625faf4e34ad6479f6cf9fad20326639e8f09a`（验证检查点随后为 `f8e6c019f3b0ccd54fc2ed674c323a2e61f81481`） | 1197 | 1250 | 1188 | 9 | 0 | 53 |
| baseline | `dfedcd985d6a050c93fc23e12160209b9496398c` | 1197 | 1246 | 1184 | 9 | 0 | 53 |

JUnit 失败集合对比：

- feature 独有失败：0
- baseline 独有失败：0
- 新增失败集：0
- 两侧相同的 9 个失败为既有环境/主机断言和 MCP SDK 兼容问题，集中在 `test_admin_app.py`、`test_config.py`、`test_env_report.py`、`test_run_remote.py`；本分支没有引入新的失败。

`tests/test_cpu_runner.py` 双侧复跑：feature 19 passed，baseline 19 passed。该复跑未观察到 cpu_runner flake。

## 安全与范围

Gate0 已通过：凭据 staging 文件存在，大小 397 bytes，权限 600；显式远端 HEAD 查询返回 rc=0，HEAD 为 `dfedcd985d6a050c93fc23e12160209b9496398c`。凭据内容未被读取、打印、写入测试输出、报告或 commit。

本次只推送 `fix/kaggle-cli-image-20261204`，没有合并 `main`、部署、修改启用门、执行 Docker build、打包本地镜像或真实 push Kaggle kernel。宿主 `/tmp/kaggle-s3` 的 queue timeout 热修已由监督侧完成，本仓库同步为 3600 秒以避免 GHCR 回退。

提交顺序包括恢复检查点 `5e826ed835019af690d6572516fc39e1d049dc4a`、实现提交 `daf74b7c6fd8d4f8dd7a1f29e88986a9023091fb`、依赖兼容提交 `41625faf4e34ad6479f6cf9fad20326639e8f09a` 和验证恢复检查点 `f8e6c019f3b0ccd54fc2ed674c323a2e61f81481`。

KAGGLE-CLI-IMAGE-DONE
