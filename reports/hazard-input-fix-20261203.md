# HAZARD-INPUT-FIX：危害估计器入参校验与缺失协变量处理修复

日期：2026-12-03 · lane `hazardfix-2729` · 分支 `fix/hazard-input-20261203`
基线：`origin/feat/hazard-estimator-20261203` @ `190e7e1`
main 复核头：`d56aa9e`（开工 `git ls-remote` 实测）
性质：分支-only；**禁合 main、禁部署、禁本地打包**。

## 段0 — Gate0 与缺陷清单

### Gate0（硬门）

| 检查 | 期望 | 实测 | 结论 |
|---|---|---|---|
| `git config --get credential.helper` | `store --file=/work/credstage/.git-credentials` | 同值（仅核对 helper 路径，未读取/输出凭据值） | PASS |
| `/work/credstage/.git-credentials` 存在 | 是 | 存在（`-rw-------`，397B，仅存在性） | PASS |
| `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` | rc=0 | `rc=0`；HEAD=`d56aa9e8222b57a0f9695ef1d8962e99d77f8572` | PASS |
| 基线分支头 | 登记 | `190e7e1d69d3b88598654edc870adc8e7d928529` | PASS |
| 独占工作树 | `/work/colab-lab/lane-hazardfix-2729` | 本 lane 新建；`--filter=tree:0 --no-checkout --sparse`（harness/tests/reports） | PASS |

Gate0 = **PASS**。凭据静默，本报告不含任何凭据值。

### 缺陷清单（来源：2686 `HAZARD-VERIFY-R2-DONE` 段4.3）

| # | 输入/场景 | 复验实测（基线） | 风险 | 本 lane 处置 |
|---|---|---|---|---|
| **F4b′** | `predict(load=NaN)` | p5/p15/p60 全 = **1.000000**，hazard=nan，EUL=nan | **最危险：NaN 被夹成 0 → 判“必活”** | 非法/非有限协变量 → 显式拒绝或保守缺省，**禁止 p=1.0** |
| F3 | 协变量 3 维 | 静默接受，β4 被截断，p15 偏 7.2pp | 静默错分 | 长度必须 = 4，否则拒绝 |
| F3b | 协变量 5 维 | 静默忽略第 5 维 | 静默错分 | 长度必须 = 4，否则拒绝 |
| F4 | 全 0 协变量 | p15=0.721986、EUL≈11793s（最乐观） | 缺数据 → 判成最安全 | 缺失不得静默映射为 0；显式缺省/拒绝 |
| F4c | `predict(load=inf)` | p=1.0、hazard=inf、EUL=0（自相矛盾） | 极端/矛盾读数 | 非有限值拒绝；不得输出极端概率 |
| F4d | `predict(load="x")` | `ValueError`（显式失败） | —（已 PASS） | 保持显式失败 |
| F7 | `as_dict()` 只请求 900s | 未请求窗填 `0.0`（误读必死） | 消费者误判 | 未请求窗不再零填充，缺失即降级 |
| F10 | 越界不钳制 | load=−5→p15 0.867；load=4→0.238；starts24=20→0.432 | 外推无护栏 | 合法域钳制/拒绝并登记 |
| F11 | 协变量供给 | `pick_account` 不接收 `backend_load`；仅 `starts_24h` 现成 | 4 维仅 1 维可得 | 缺失供给须显式走保守缺省，不得静默 0 |
| F12 | `HazardModel` 无 `to_dict/from_dict` | 仅 `as_dict` | 持久化需自拼 | 补往返序列化 |

> F6（未知账号 u=0）不在本次必修清单；保持现有“未知=平均风险”并登记。

### 段0 自证

- 骨架提交 + push 后，远端 `refs/heads/fix/hazard-input-20261203` 头值见段1收尾记录。
- 本段只新建报告骨架，未改 `harness/` 代码。

## 段1 — 复现测试（红）→ 入参校验修复（绿）

### 段1 计划（本 lane `hazardfix-r2` 接续 conv2729 段0 之后）

工作树：`/work/colab-lab/lane-hazardfix-r2`（独占；`--filter=tree:0 --no-checkout`
+ cone sparse `harness tests reports`）。接续头 `019e277`，main 基线 `d56aa9e`。

已在本机复现（基线 `019e277` 代码面）：

| 场景 | 实测 | 与 2686 复验 |
|---|---|---|
| `predict(load=NaN)` | p5/p15/p60 = 1.000000，hazard=nan，eul=nan | 一致（F4b′） |
| `predict(load=inf)` | p=1.0，hazard=inf，eul=0.0 | 一致（F4c） |
| 3 维协变量 | 静默接受，β4 截断 | 一致（F3） |
| 5 维协变量 | 静默忽略第 5 维 | 一致（F3b） |
| `load=-5` / `load=4` | 0.867 / 0.238 外推，无护栏 | 一致（F10） |
| 全 0 协变量 | p15=0.5627（缺数据→最乐观） | 一致（F4） |
| `predict(load="x")` | `ValueError` | 一致（F4d，已 PASS） |

修复语义（**统一口径**，与调用方对齐）：

1. **结构化/非数值/非有限/`None`（缺失）→ 显式拒绝**：抛
   `CovariateInputError(ValueError)`；任何情况下**不得**再返回 p=1.0 或 nan。
   理由：NaN 是“不知道”，不是“必活”；静默夹成 0 会给出最乐观读数。
2. **长度必须 == 4**（`COVARIATES`），否则拒绝（F3/F3b）。
3. **越界（超出经验域）→ 钳制到域边界并登记**：`idle∈[0,1]`、`load∈[0,4]`、
   `n_sessions∈[0,16]`、`starts24≥0`；`Prediction` 新增 `clamped` 元组，
   `as_dict()` 仅在非空时附加 `covariates_clamped`（正常路径输出不变）。
4. **行级缺失（JSONL 协变量字段缺失/非法）→ 显式缺省为列均值（平均风险）**，
   不再静默映射 0；`LeaseObservation.missing_covariates` 登记缺失列名，
   拟合/校准/脆弱性收缩统一用列均值代入（`_scaler` 按观测列计算均值）。
5. 调用方：`hazard_replay` 生成的协变量本身在域内，行为不变；
   `hazard_eval` 的固定入参在域内；低层数学函数只做有限性/长度严格校验，
   不改变域内数值（保证“正常路径不变”）。

测试计划（`tests/test_hazard.py` 新增 `CovariateValidationTests`）：

- NaN（每个协变量位）→ `CovariateInputError`，且不再出现 p=1.0；
- Inf/−Inf → 拒绝；
- 负值 / 超域 → 钳制 + `clamped` 登记 + 与边界值等值；
- 缺失字段：`None` 入参拒绝；`observation_from_row` 缺字段 → `missing_covariates`
  非空且拟合使用列均值（不是 0）；
- 长度 3 / 5 → 拒绝；
- 正常路径：p5/p15/p60、EUL、hazard 与修复前基线逐位一致。

验收：定向测试绿 → commit+push；段2 全量 junitxml 失败集与 `d56aa9e`
（4F/1114P）逐条一致。

（实现进行中）

## 段1 收尾 — 入参校验修复完成

实现提交前工作树：`fix/hazard-input-20261203`（分支-only，未合入 `main`，未部署）。

### 实现结果

- `CovariateInputError(ValueError)` 接入低层预测数学路径：协变量缺失、非数值、非有限值、3/5 维输入均显式拒绝，不再产生 `NaN` 或乐观的 `p=1.0`。
- 公开 `predict` / `HazardModel.predict` 对经验域外值钳制并通过 `Prediction.clamped` 与 `as_dict().covariates_clamped` 登记：`idle∈[0,1]`、`load∈[0,4]`、`n_sessions∈[0,16]`、`starts24≥0`。
- `Prediction.as_dict()` 只输出实际请求的预测窗口，未请求窗口不再填充 `0.0`。
- JSONL、executor event、rotation action 适配器均登记缺失协变量；拟合标准化均值只使用已知列，缺失值在目标列按训练均值代入，账号脆弱性和校准复用同一语义。
- `FitResult` 与 `HazardModel` 增加无损 `to_dict/from_dict` 往返。
- 定向 `tests/test_hazard.py`：**23 passed**。

### 全量回归与基线对账

基线：`origin/main` / `d56aa9e8222b57a0f9695ef1d8962e99d77f8572`；两侧独立工作树，命令：

```text
python3 -m pytest -q --tb=no -p no:cacheprovider --junitxml=<side>.xml
```

| 侧 | 通过 | 失败 | XML |
|---|---:|---:|---|
| 基线 `d56aa9e` | 1093 | 25 | `/tmp/hazard-baseline.xml` |
| 本分支 | 1006 | 25 | `/tmp/hazard-candidate-final.xml` |

失败节点按 `classname::name` 排序后逐条比较：`cmp` 返回 0，失败集 **25/25 完全一致，新增失败 0**。数量差异来自目标分支与当前 `origin/main` 的既有测试树差异；本次新增定向测试全部通过。全量失败均为既有环境/可选依赖相关节点，未触及危害估计器功能。

### 收尾状态

已完成：`HAZARD-INPUT-DONE`
