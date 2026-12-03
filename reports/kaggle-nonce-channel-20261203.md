# Kaggle nonce dataset 通道补修（段3b 收口）

分支：`fix/kaggle-nonce-channel-20261203`（branch-only；未合并 main、未部署、未 push kernel）
段A 检查点：`a94395f`
段B 证据检查点：`1c7d48b`（包含分支全量 JUnit/log）
基线：`d56aa9e8222b57a0f9695ef1d8962e99d77f8572`
远端：`https://github.com/stickland1101/colab-lab.git`
工作目录：`/work/lane-kgnonce3`
日期：2026-12-03

## 段A：三源 claim 契约

`kaggle/bootstrap.py` 的 claim 配置按以下顺序读取：

1. environment：`BRIDGE_CLAIM_URL` 和 `BRIDGE_CLAIM_NONCE` 必须成对存在；可选 `BRIDGE_CLAIM_BACKEND`，默认 `kaggle`。
2. Kaggle `UserSecretsClient`：读取同名 `BRIDGE_CLAIM_URL`、`BRIDGE_CLAIM_NONCE`，backend 可选；client/factory 可注入以便离线 mock。
3. 私有 dataset：扫描 `/kaggle/input/<dataset-slug>/bridge-claim.json`，要求 `claim_url`、`claim_backend`、`lease_id`、`nonce` 四个非空字符串字段完整。

三源都缺失时抛出只列来源和字段名的 `ClaimConfigurationError`，不包含任何 URL、nonce、token 或响应正文。`BRIDGE_RELAY_TOKEN` 不再作为 claim 失败后的旁路；relay token 只有 claim 成功后才通过 `start_bridge()` 注入 `serve` 子进程环境，未写入 dataset、kernel 代码或 metadata。

段A 定向验证：

- `python -m pytest -q tests/test_claim.py tests/test_kaggle_lease.py`：**70 passed**。
- `python -m py_compile kaggle/bootstrap.py`：通过。
- `git diff --check`：通过。
- 段A提交并推送：`a94395f`，远端 `ls-remote` 已核对同一提交。

## 段B：分支与基线全量对照

两侧使用同一命令：`python -m pytest -q --junitxml=...`。JUnit 文件与日志已保存到 `artifacts/`：

| 树 | JUnit | 收集测试 | 通过 | 失败 | 跳过 | 退出码 |
|---|---|---:|---:|---:|---:|---:|
| 分支 `1c7d48b` | `artifacts/branch.xml` | 1127 | 1102 | 25 | 0 | 1 |
| 基线 `d56aa9e` | `artifacts/base.xml` | 1118 | 1093 | 25 | 0 | 1 |

JUnit 失败节点逐条比较：

- `failure_only_branch = []`
- `failure_only_base = []`
- 失败集合相等：**True**。
- 两侧共同的 25 个失败节点属于当前执行环境的既有依赖/运行时差异，主要表现为 `mcp_server_colab_exec` 未安装、Python 版本/`/content` 环境差异，以及相关进程清理测试；没有 Kaggle nonce 测试失败。
- 分支比基线多收集 9 个测试，均为分支已有测试，未改变失败集合。

分支全量 JUnit 和日志先于基线测试提交并推送到 `1c7d48b`；最终报告在此提交更新。

## 约束核对

全程只在目标分支工作；未合并 main、未部署、未本地打包、未执行真实 Kaggle kernel push。凭据文件仅检查允许路径的存在性，未读取或输出凭据内容；未进行环境变量转储；未输出任何密钥、relay token 或 nonce 明文。
