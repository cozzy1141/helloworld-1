# HAZARD-INPUT 合入 main 收尾报告

日期：2026-12-03 · lane `hazard-merge-20261203`（接续 2868 取消后的重派）
远端：`https://github.com/stickland1101/colab-lab.git`（显式远端，未从租约/残留推断）
性质：**仅合 main + 推远端**；不部署（统一 GHCR 车）、禁止本地打包。

## 0. Gate0

| 检查 | 实测 | 结论 |
|---|---|---|
| `/work/credstage` 文件名核对 | `.git-credentials`（`-rw-------`，未读取、未输出任何值） | PASS |
| `credential.helper` | `store --file=/work/credstage/.git-credentials` | PASS |
| `GIT_TERMINAL_PROMPT` | `0`（全程静默） | PASS |
| 克隆 | 干净目录 `/work/hazard-merge-20261203/repo` ← 显式远端 | PASS |
| 检查点自证 | `git checkout -B hazard-merge-20261203 a46abaa` → HEAD=`a46abaa3e17dd779e36e8de3b1aa9f8cbd4f20d1`，工作树干净 | PASS |
| main 基准 | 远端 `refs/heads/main` = `d56aa9e8222b57a0f9695ef1d8962e99d77f8572`（合前、合后各测一次） | PASS |

本报告不含任何 token/nonce/凭据明文。

## 1. 脱离全量产物（前任目录不存在 → 双侧重跑）

`/work/hazard-merge-20261203/artifacts/` 前任产物**不存在**（工作目录为新克隆），
按预案双侧 `nohup … setsid` 脱离重跑，junitxml + `.exit` 落盘，短轮询（单次 ≤90s）等齐。

命令：`python3 -m pytest -q -p no:cacheprovider --junitxml=artifacts/<label>.xml`

| 侧 | 工作树 | commit | exit | collected | failed | passed |
|---|---|---|---|---|---|---|
| baseline（F0） | `wt-base` | `d56aa9e` | 1 | 1118 | **25** | 1093 |
| merged-tree（F1） | `wt-merged` | `a46abaa` | 1 | 1141 | **25** | **1116** |

- 通过数增量 **+23**（1093→1116），收集增量 **+23**（1118→1141）—— 与独立复验 2827 的定向结论一致。
- 复验 2827 记录的“87 项收集差为测试树漂移”属另一侧口径；本刀两侧同环境实测差为 +23，无漂移。

## 2. 失败集 diff（逐条裁决）

排序后 `diff base.failset merged.failset` → **空**。

- **新增失败 = 0**；**被解决项 = 0**；两侧 25 条逐条一致。
- 失败构成（全部为既存环境相关，与本次合入无关）：
  - 21 条 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`
    （本机未装该依赖栈；旧 lane 的 `/work/deps-*` 在本环境已不存在）；
  - 4 条既有环境默认值类：`test_admin_app::test_check_optional_deps_reports_status`、
    `test_config::test_defaults_with_clean_env`、`test_env_report::CollectHostTest::test_keys_present`、
    `test_env_report::CollectHostTest::test_runtime_quirks_keys`。

裁决：**PASS** —— F0 = F1，合入未引入任何新失败。

### 定向复跑（合并树，逐个 passed）

`tests/test_hazard.py + test_executor_lease.py + test_kaggle_lease.py + test_modelscope_lease.py`
→ **194 passed**（7.42s）。

## 3. 合并入 main

- 合前 main 实测仍为 `d56aa9e` ✓（未前进，无需 rebase）。
- 合并基：`d0c110d`。
- 预演 `git merge-tree --write-tree main 62bdac5` → RC=0，结果树 `12c354164f1e786e7c7a9249779c5f77604cebe8`。
- 实际 `git merge --no-ff 62bdac5` → **无冲突**，合并提交 `c363a0f`，合并树 `12c3541…` 与预演**逐字节一致**。
- 合并只新增 11 个 hazard 相关文件（+11795），**未回退** main 既有工作：

```
 harness/hazard.py                                      | 1184 ++++
 harness/hazard_eval.py                                 |  196 +
 harness/hazard_replay.py                               |  604 ++++
 harness/hazard_synth.py                                |  354 ++
 reports/hazard-estimator-20261203.md                   |  187 +
 reports/hazard-input-fix-20261203.md                   |  124 +
 reports/hazard-input-merge-20261203.md                 |   57 +
 tests/fixtures/hazard-eval-20261203.json               | 7427 ++++
 tests/fixtures/hazard_synthetic_20261203.jsonl         | 1210 ++++
 tests/fixtures/hazard_synthetic_20261203.manifest.json |   84 +
 tests/test_hazard.py                                   |  368 +
```

> 注：`fix/hazard-input-20261203`(`823d3ab`) 基于旧 main `d0c110d`，直接 `diff d56aa9e..823d3ab`
> 会把 S3/lease 等后续 main 工作误显示为删除；正确增量是 rebase 检查点 `a46abaa`。
> 已用 `patch-id` 逐条证明 rebase 为**纯重放**：`42afe51/9217a25/823d3ab` 与
> `d64e56e/e0e4b5e/a46abaa` 三对 patch-id 完全相同。

### 祖先关系（追溯）

`823d3ab` 为 rebase 前的原始头，rebase 后不再天然是 main 祖先。为让 main 真正含其祖先关系，
追加一次 `git merge -s ours 823d3ab` → `26478af`（**不改树**，tree 仍 `12c3541…`）。

| commit | 合后是否 main 祖先 |
|---|---|
| `d56aa9e`（合前 main） | YES |
| `62bdac5`（hazard 合并检查点） | YES |
| `a46abaa`（rebase 检查点） | YES |
| `823d3ab`（原始 fix 头） | **YES** |
| `9217a25` / `42afe51` | YES |

## 4. 结论

| 项 | 结果 |
|---|---|
| 双侧全量 | 25F/1093P（基线）vs 25F/1116P（合并树），+23 |
| 失败集 diff | 空；新增失败 0 |
| 定向复跑 | 194 passed |
| 合入 main | `c363a0f` + `26478af`，树 `12c3541` |
| 部署/打包 | **未执行**（统一 GHCR 车，禁本地打包） |

HAZARD-INPUT-MERGE-DONE