# Claim MAX_TTL 修复报告（2026-12-04）

## Gate0

- 显式远端：`https://github.com/stickland1101/colab-lab.git`
- 基线分支：`fix/kaggle-cli-image-20261204` @ `c0824815f1a7c91825d7df20be56a91b5fa0bc78`
- `main`：`dfedcd985d6a050c93fc23e12160209b9496398c`
- Gate0 ref 校验：已使用 staging 凭据路径 `/work/credstage/.git-credentials` 执行 `git ls-remote`，rc=0；两 ref 均与指定 SHA 一致。凭据内容未读取、打印或写入。
- 隔离工作树：`/work/colab-lab-ttl`，`blob:none` 克隆，分支 `fix/claim-max-ttl-20261204` 从指定基线切出。
- Gate0.2：本报告骨架已写入，待首次提交并推送后闭合。

## 根因

待补：`harness/claim.py` 的 `MAX_TTL_S=3600` 将 Kaggle 请求 TTL 5400 钳制为 3600，与 `DEFAULT_QUEUE_TIMEOUT_S=3600` 同刻到期，队列满时 bootstrap/register 没有余量。

## 改动清单

待补。

## 调用方审计表

待补：逐一记录所有 `NonceStore.issue` 调用点的请求 TTL、修复后有效 TTL，以及是否依赖旧的 3600 钳制语义。

## 定向与双侧全量结果

待补：定向测试、同一隔离 venv 下的双侧全量 pytest/JUnit 结果、失败集和差异归因。

## 后续任务书

独立复验 V3 增量 + V5 重跑 → 合 main → 推远端 → GHCR 统一车 → 冒烟。本 lane 不执行合入与部署。
