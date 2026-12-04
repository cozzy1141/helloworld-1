# Kaggle 控制器接班选号缺陷与 TTL 折回 — 合入报告（2026-12-05）

> 串行 main-writer 第 1 位。本报告记录 `fix/kaggle-pick-ttl-foldback-20261205` 合入 main 的全过程。
> 完成 marker：见文末 `KAGGLE-PICK-TTL-MERGE-DONE`。

## 0. 元信息
- 仓库：`colab-lab`
- 显式远端：`https://github.com/stickland1101/colab-lab.git`（不从租约文件推断）
- 后端落点：**remote（本机控制面）**。本回合在控制面本地 git 执行 clone/fetch/merge/push，未使用委派代理；远端为上述 GitHub 显式 URL。
- 合入检查点分支：`merge/kaggle-pick-ttl-20261205`
- 合入对象（实现）：`fix/kaggle-pick-ttl-foldback-20261205` @ `364a37e468cb45f8721c90587dc1a9c9e864ce0d`
- 复验：`verify/kaggle-pick-ttl-20261205` @ `834a6262ec568d0fbc115bdb8e80194236ef7b28`（报告 `reports/kaggle-pick-ttl-verify-20261205.md`，判定 V1/V2/V4/V5 PASS，V3 宿主侧由监督补证）

## 1. Gate0（全部通过，任一失败即停步）
- `mkdir -p ~/.config/git` 后复制凭据到 `~/.config/git/credentials` 与 `~/.git-credentials`，权限 `0600`（内容未打印）。结果：PASS。
- 显式 URL `git ls-remote https://github.com/stickland1101/colab-lab.git` 返回 `rc=0`。结果：PASS。
- 头核对：
  - `refs/heads/main` = `1e662f9d23cd56a156bec9cab3e6bb265d5f4b92`（= 基线，符合）。
  - `refs/heads/fix/kaggle-pick-ttl-foldback-20261205` = `364a37e468cb45f8721c90587dc1a9c9e864ce0d`（= 实现头，符合）。
  - `refs/heads/verify/kaggle-pick-ttl-20261205` = `834a626...`（复验头，符合）。

## 2. 前提守卫（未触发停步）
- 实现分支与 main 的 merge-base 为 `e298551`；main 已前移至 `1e662f9`。
- 核对 `git diff --name-status e298551 1e662f9`：main 仅改动 `reports/snt3-sentinel-merge-20261205.md`，**未触及**受保护 4 文件（`harness/kaggle_lease.py`、`harness/claim.py`、`tests/test_kaggle_lease.py`、`tests/test_claim.py`）。
- 断言：`git diff --stat e298551 1e662f9 -- <上述4文件>` 为空 → 零漂移。前提守卫通过，允许合入，无需强合。

## 3. 合入方式与冲突处理
- 从 `main`（`1e662f9`）创建检查点分支 `merge/kaggle-pick-ttl-20261205`，先推骨架提交 `7aaa485`（报告骨架）到远端。
- 以 `git merge --no-ff 364a37e` **非快进合并**实现提交。
- 结果：**无冲突**（ort 策略自动合并）。无需任何机械冲突解决；未发生非机械手工干预。
- 合入提交：`fae6a3d`，父提交 = `7aaa485`（检查点）+ `364a37e`（实现头）。
- 合入引入文件：
  - `harness/kaggle_lease.py`（14 行改动）
  - `tests/test_kaggle_lease.py`（+82/-…）
  - `tests/test_claim.py`（+13）
  - `reports/kaggle-pick-ttl-foldback-20261205.md`（+88，实现方报告随分支带入）
  - 说明：`harness/claim.py` 未被本分支改动（`MAX_TTL_S=7200` 在 main 已为 7200，保持不动，仅默认值折回）。

## 4. 合入内容复核（合入树）
- `_pick_account`：`any(...)` → `all(...)`（第 986 行），全槽占用才跳过账号；任一槽空闲即可接班/补位。
- TTL 默认值折回宿主 7200：`DEFAULT_REGISTER_TIMEOUT_S=7200`、`DEFAULT_QUEUE_TIMEOUT_S=7200`、`DEFAULT_CLAIM_TTL_S=7200`。
- `harness/claim.py`：`MAX_TTL_S=7200`（上限不变）。

## 5. 定向测试
- 命令：`python3 -m pytest tests/test_kaggle_lease.py tests/test_claim.py -q`
- 结果：**81 passed**（14.67s）。预期 81 passed，符合。

## 6. 双侧全量对账（同环境、本回合实跑）
| 侧 | 提交 | 结果 | 耗时 |
|---|---|---|---|
| 合入树 | `fae6a3d`（merge/kaggle-pick-ttl-20261205，父含 main 1e662f9） | **25 failed / 1197 passed** | 173.00s |
| 基线 main | `1e662f9` | **25 failed / 1193 passed** | 175.90s |

- 定向：81 passed。
- 失败集对账：
  - 合入树 25 条 FAILED、基线 25 条 FAILED。
  - 合入树独有失败：**0**；基线独有失败：**0**；**失败集对称差 = 0**（逐行 `diff` 完全一致，均为同环境既有依赖/宿主条件失败，如 `mcp_server_colab_exec` 缺失）。
- 通过数：+4 = 本修复新增的 4 个回归单测（`tests/test_kaggle_lease.py` 新增 3：`test_pick_account_with_free_slot_succeeds_and_successor_same_tick`、`test_pick_account_none_and_backoff_when_all_slots_live`、`test_pick_account_none_when_budget_exhausted`；`tests/test_claim.py` 新增 1：`test_claim_ttl_probe_5400_passthrough_7201_capped`；另 `test_timeout_defaults_*` 为 1:1 改名不计净增）。无既有测试被改坏，无新增回归。

## 7. 宿主 hunk 删除清单与时点
- V3 宿主对账：本回合所在环境 `/tmp/kaggle-s3` 不可达（`NO_HOST_DIR`）；宿主侧由监督在控制面补证——`/tmp/kaggle-s3` 的 queue/register/claim 均为 `7200`、`MAX_TTL_S=7200`、`_pick_account` 使用 `all(...)`。据此认定宿主热修与仓库实现一致。
- 待删除的宿主热修 hunk 清单（均在 `/tmp/kaggle-s3` 宿主侧热补丁，非仓库）：
  1. queue timeout 覆盖 / 热补丁（7200）。
  2. register timeout 覆盖 / 热补丁（7200）。
  3. claim TTL 默认 / 覆盖（7200）。
  4. `_pick_account` 的 `any→all` 进程内热补丁。
- 删除时点：仓库代码已合入 main 并经**以仓库代码构建部署 + GHCR 车冒烟全部 PASS** 之后。本合入任务处于 main-writer 阶段，**不部署、不重启控制器、不启动 kernel、不删除任何 host hunk**；删除动作留给后续 deploy 车。

## 8. 纪律与禁止项遵守
- 未部署、未重启控制器、未启动 kernel、本地未打包。
- 未合入 SNT-3 接线（其 rebase 在本合入落地后另行处理，主线另开）。
- 分块提交推送：先推检查点骨架 `7aaa485` → 合入 `fae6a3d` → 报告提交，均先推检查点分支再继续。
- 密钥/token/nonce 明文未进入代码、报告、提交或日志。

## 9. 判定
- Gate0 PASS；前提守卫 PASS（受保护文件零漂移）；合入无冲突机械完成；定向 81 passed；双侧全量失败集对称差 0；新增通过数与新增回归测试相符。
- 结论：**合入通过**，可推送 main。

KAGGLE-PICK-TTL-MERGE-DONE
