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

已完成：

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
- 合并运行两组：**77 passed, 0 failed**，JUnit `artifacts/claim-max-ttl-20261204/target-claim-kaggle.xml`。
- 新增断言已通过：请求 5400 有效 TTL 为 5400；请求 99999 有效 TTL 为 7200；默认 TTL 保持 600；有效 TTL 严格大于队列超时 3600。

venv 创建时系统 Python 的 `ensurepip` 不可用，因此使用 `venv --without-pip` 并启用该 venv 的系统 site packages；之后仓库运行依赖安装到该 venv 的 Python 3.13 site-packages。分支与基线将复用完全相同的 venv 和 pytest 命令。

### 分支全量（当前分支 `943700c`）

命令：`.venv/bin/python -m pytest -q --junitxml=.../branch-full.xml`。

- 总测试：**1199**
- passed：**1174**
- failures：**25**
- errors：0，skipped：0
- JUnit：`artifacts/claim-max-ttl-20261204/branch-full.xml`
- 日志：`artifacts/claim-max-ttl-20261204/branch-full.log`

这 25 项失败发生在基线比较前，主要是当前隔离环境的既有依赖/主机环境问题；待基线用同一 venv、同一命令完成后，按完整 nodeid 逐项比较并归因。

### 基线全量与对称失败集

待补：固定基线 `dfedcd985d6a050c93fc23e12160209b9496398c` 的同命令结果、失败 nodeid 清单、双向集合差及差异归因。

## 后续任务书

独立复验 V3 增量 + V5 重跑 → 合 main → 推远端 → GHCR 统一车 → 冒烟：镜像内 `kaggle --version`、`kaggle-lease status`、claim 坏 nonce 返回 403、issue 产生 43 字符 nonce、有效 TTL 探针 5400、控制器 tick 的 PATH 含 `~/.local/bin`。本 lane 不执行合入与部署。
