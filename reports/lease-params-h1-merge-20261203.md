# H1 租约参数层：合入 main 收尾报告（P3-H1）

- 日期：2026-12-03
- 仓库：`stickland1101/colab-lab`
- 检查点分支：`h1-merge-20261203`
- 特性分支：`feat/lease-params-h1-20261203` @ `1006cf9`
- 合入基线：`main` @ `388e5f3`（churn P0-1 已合入）
- 结论：**失败集 diff 为空 → 可合入 main**；本次**只合不部署**。

## 1. 合并关系

```
f0a568c  feat(lease-params): H1 参数层（hazard 种子表 + 生存/RUL 纯函数 + 滚动估计器）
1006cf9  docs(reports): H1 回归口径改用隔离干净克隆的前后对照
   │
   ├─ 388e5f3 (main, churn P0-1 合入)
   ▼
1ef897c  Merge feat/lease-params-h1-20261203 (1006cf9) into main  ← 合并提交（--no-ff）
1d20257  checkpoint(h1): baseline 388e5f3 full-suite failset 证据
   ▼
main（快进到本报告提交）
```

- `388e5f3` 是 `1ef897c` 的祖先 → **main 可纯快进**，无需 rebase、无冲突（单写者，本回合无冲突登记项）。
- 合并前后差异为**纯新增 3 个文件**，未改动任何既有模块：

| 文件 | 变更 |
| --- | --- |
| `harness/lease_params.py` | +1119（新增） |
| `tests/test_lease_params.py` | +445（新增） |
| `reports/lease-params-h1-20261203.md` | +238（新增） |

```
$ git diff --stat 388e5f3 1ef897c
 harness/lease_params.py             | 1119 +++++++++++++++++
 reports/lease-params-h1-20261203.md |  238 +++++
 tests/test_lease_params.py          |  445 +++++++++
 3 files changed, 1802 insertions(+)
```

## 2. 硬约束 #2：种子字段清单

来自 `harness/lease_params.py::_build_seed()`，`providers.kaggle` 段（H1 复验 V5-2）：

| 字段 | 种子值 | 说明 |
| --- | --- | --- |
| `cap_h` | `12` | Kaggle 供给上限（小时） |
| `concurrency` | `3` | 并发内核数 |
| `deaths` | `0` | 死亡计数（S3 实测后回填） |
| `measured` | `false` | 该 provider 危害为占位，未实测 |
| `sensitivity.factor` | `5.0`（`PLACEHOLDER_SENSITIVITY_FACTOR`） | 占位段危害 ×5 敏感性复核 |
| `n_idle` / `n_busy` | `0` / `0` | 无实测样本 |
| `hazard_idle` / `hazard_busy` | 9 段占位向量（`KAGGLE_HAZARD_PLACEHOLDER = 0.0002`） | 占位，S3 回填 |

同构字段在 `estimate_params()` 输出中保持不变（`out_seed_providers[...]` 透传 `sensitivity` 等），
保证「回填接口即参数表本身」。`modelscope` 为占位（`MS_HAZARD_PLACEHOLDER = 0.001`），
`colab` 为实测（`n_idle=114` / `n_busy=66`，`measured=true`，无 sensitivity）。

## 3. 定向测试

| 命令 | 结果 |
| --- | --- |
| `pytest tests/test_lease_params.py -q` | **35 passed**（0.15s） |
| `pytest tests/test_lease_params.py test_executor_lease.py test_kaggle_lease.py test_modelscope_lease.py test_admin_lease_routes.py test_rotation_dual_lease.py -q` | **222 passed, 31 subtests passed**（16.89s） |

> 口径说明：`tests/test_lease_params.py` 实收 **35** 个用例（模块文档里写的「32 个离线单测」
> 是 f0a568c 时的数字，1006cf9 后补到 35）。以实收 35 为准，两处数字差异为文档滞后，非计数错误。

## 4. 双侧全量对比（同命令、同环境、同机）

命令（两侧完全一致）：

```
PYTHONPATH=/work/deps-a23ba5:/work/deps python3 -m pytest tests -q \
    -p no:cacheprovider --junitxml=<side>.xml
```

| 侧 | 提交 | 结果 |
| --- | --- | --- |
| baseline | `388e5f3` | **4 failed, 1056 passed, 31 subtests passed**（179.91s） |
| merged | `1ef897c`（检查点 `1d20257` 树同） | **4 failed, 1091 passed, 31 subtests passed**（179.12s） |

- passed 增量 **+35**，恰好等于新增的 `test_lease_params.py` 用例数（无既有用例被破坏）。
- 失败集完全相同（4 条）：

```
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
```

```
$ diff base_fails merged_fails ; echo $?
0        # 失败集 diff 为空
```

- `cpu_runner`：**两侧均未红**（不在任一失败集中），无需单跑 3 次证伪。

### 4.1 失败集 diff 结论

**diff 为空 → 新增失败 = 0 → 满足合入门槛。** 4 条失败均**双侧同现**，属宿主环境差异
（非回归）：`test_config::test_defaults_with_clean_env` 为 `HOME=/tmp` vs `/root` 的取值差异；
`test_env_report` 两条为本机存在 `/content` 目录导致探针断言反转；
`test_admin_app::test_check_optional_deps_reports_status` 为宿主可选依赖存在性差异。

### 4.2 口径说明（如实登记，不掩盖、不凑数）

本回合实测基线为 **4F/1056P**，与历史记录中的「25F」「9F/999P→10F/1030P」口径**不一致**，
原因逐条说明：

1. **稀疏取仓副作用（已修正）**：首次跑全量时稀疏集只含 `harness/tests/reports`，
   `kaggle/bootstrap.py` 未落盘，导致 `test_claim.py` 8 条 + `test_kaggle_lease.py` 17 条
   报 `FileNotFoundError`（共 29F）。补入 `kaggle/`（该目录仅 1 个文件）后这些全部转绿。
2. **MCP SDK 大版本不匹配（已修正）**：`/work/deps` 内为 `mcp 2.3.0`，而本仓代码用 v1 的
   `mcp.server.fastmcp`，直接运行会 15 条 `ModuleNotFoundError`（34F 口径的来源）。
   本回合在 `/work/deps-a23ba5` 装 `mcp<2` overlay 并置于 `PYTHONPATH` 首位，
   两侧**共用同一 overlay**，保证对照公平。
3. **依赖缺失（已修正）**：`/work/deps` 需显式挂 `PYTHONPATH`，否则 21 条 `mcp_server_colab_exec`
   导入失败（50F 口径的来源）。
4. 历史「25F」可能对应另一套 deps 组合/宿主状态；本回合未复现该数字，
   但**双侧同环境同命令**，diff 空这一验收条件不受影响。

## 5. 未部署声明

- 本次**只合不部署**：不构建镜像、不推镜像、不改 `sched` 配置、**禁止本地打包**。
- 部署等 **S5 统一车**：由 S5 流水线从 GHCR 拉取镜像统一下发。
- 本次未触碰 bridge 仓库。

## 6. 复现命令

```bash
git clone --filter=tree:0 --no-checkout --sparse https://github.com/stickland1101/colab-lab <dir>
git -C <dir> sparse-checkout set --cone harness tests reports
git -C <dir> sparse-checkout add kaggle
cd <dir> && python3 -m pip install --target /work/deps-a23ba5 'mcp<2'
PYTHONPATH=/work/deps-a23ba5:/work/deps python3 -m pytest tests -q -p no:cacheprovider
```
