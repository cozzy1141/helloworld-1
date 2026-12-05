# SNT-4 模型回填/再标定收尾报告

## 盘点检查点

- 分支：`feat/snt4-recalibration-20261204`，起点 `32bb2aa`。
- 基线：`main` `1e662f9`；工作树为独立 `tree:0` 克隆。
- 模块：`harness/recalibrate.py` 已完成，包含影子编排、校准曲线、Φ/RUL/接班、newsvendor、τ 矩阵、`params_v3` 适配器及 CLI。
- 测试：`tests/test_recalibrate.py` 现有 8 个定向测试（手算对照 + 标红触发 + 边界退化 + `params_v3` 结构），已全绿。
- 报告：本文件为收尾报告初稿，方法、参数、测试数字和最终 marker 待补。
- 约束：只读输入、只写报告与影子产物，不修改生产调度参数，不部署，不合并 `main`。

## 定向测试结果（第 2 步，实测）

- 命令：`python3 -m pytest tests/test_recalibrate.py -q`
- 环境：Python 3.13.18 / pytest 8.4.2（`/usr/bin/python3`），离线临时目录、无网络。
- 结果：**8 passed in 0.06s**（exit 0）。

| 测试 | 类 | 核对内容 |
|---|---|---|
| test_young_daly_tau_handcalc | HandCalcTest | τ=√(2·C·M)=√(2·10·8)=√160 |
| test_tau_matrix_queue_quantiles_handcalc | HandCalcTest | 线性插值 q50=315s、q90=543s；M=5.25min → τ=√(2·14.5·5.25)；现行 tau=240s |
| test_newsvendor_handcalc | HandCalcTest | F*=3/(3+1)=0.75；插值基荷=14.5+0.625·(35.8−14.5)；×100 折算/天 |
| test_handcalc_ratio_and_clamp | PhiRecalibrationTest | ratio=0.3/0.2=1.5→Φ=1.5 未钳；ratio=10→钳到 2.0（clamped） |
| test_red_flag_requires_bias_and_minimum_n | CalibrationRedFlagTest | n=5 单箱 bias>0.20 → red；Φ 红箱=[0] 且含「建议 Φ 再标定」 |
| test_empty_and_missing_inputs_are_stale | BoundaryCaseTest | 空/缺输入 → RUL/接班/newsvendor 均 stale 且保留现值；空曲线=[] |
| test_rul_and_takeover_clamp_at_boundaries | BoundaryCaseTest | long_survived=0/10 → RUL=0.3；超长存活 → 接班钳到 0.5 |
| test_shadow_adapter_has_required_sections | ParamsV3StructureTest | schema=params_v3/version=3/shadow_only；dispatch/newsvendor/providers/frailty/tau_matrix_s 键集；基线 16456.0 |

> 报告正文此前「3 个定向手算测试」为旧数，现更正为 8 个（实测全绿）。
## 双侧全量对账（第 3 步，实测）

- 环境：Python 3.13.18 / pytest 8.4.2，同一 `/usr/bin/python3`；分支 `/work/colab-lab-snt4`，main 基线 `1e662f9` 独立工作树 `/work/colab-lab-snt4-main`（`git worktree --detach`）。
- 命令（两侧同）：`python3 -m pytest -q -rf --tb=line -p no:cacheprovider`。

| 侧 | 提交 | 结果 | 总测试 |
|---|---|---|---|
| 分支 | `feat/snt4-recalibration-20261204` @`3d86ff0` | 25 failed, 1182 passed（183.8s） | 1207 |
| main 基线 | `1e662f9` | 25 failed, 1193 passed（182.5s） | 1218 |

- **失败集对称差 = 空**：分支独有失败 0 项，main 独有失败 0 项；两侧 25F 逐项一致（已知基线 25F）。
- 无单侧独有失败 → 无需隔离重跑判 flake。25F 在两侧均确定性复现：
  - 21 项 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（镜像缺可选依赖，属环境缺陷）。
  - 4 项 `AssertionError`（宿主环境相关断言）：`test_admin_app::test_check_optional_deps_reports_status`、`test_config::test_defaults_with_clean_env`、`test_env_report::test_keys_present`、`test_env_report::test_runtime_quirks_keys`。
- 分支多 8 项 `test_recalibrate.py`（全绿）；main 比分支多 11 项其他用例（分叉后 main 新增）。
- 结论：**分支未引入回归**，25F 全为既有环境/宿主基线失败，与 SNT-4 改动无关。

## 现 main `31c03b7` 复核对账（补对账回合）

- 背景：07:34 监督收割裁定上轮对账基线为旧 main `1e662f9`，现 main 已前移至 `31c03b7`（Kaggle pick+TTL foldback 合入）。以现 main 重跑复核。
- 环境/命令同前：Python 3.13.18 / pytest 8.4.2，`python3 -m pytest -q -rf --tb=line -p no:cacheprovider`。
- main 侧：独立 worktree `/work/colab-lab-snt4-main` 先 `git fetch <url> main` 再 detach 到 `31c03b7`。

| 侧 | 提交 | 结果 | 总测试 |
|---|---|---|---|
| 分支 | `feat/snt4-recalibration-20261204` @`b7ca842` | 25 failed, 1182 passed | 1207 |
| 现 main（复核） | `31c03b7` | 25 failed, 1197 passed（200.4s） | 1222 |

- **失败集对称差 = 空**：分支独有 0 项、现 main 独有 0 项；25F 与上轮逐项一致（21× `ModuleNotFoundError: mcp_server_colab_exec` + 4× 宿主 `AssertionError`）。无单侧独有失败 → 无需隔离重跑。
- delta `1e662f9→31c03b7` 触及：`harness/kaggle_lease.py`、`tests/test_claim.py`、`tests/test_kaggle_lease.py`，及 `reports/kaggle-pick-ttl-{foldback,merge}-20261205.md`；**未触及 `harness/recalibrate.py` 与 `tests/test_recalibrate.py`**（recalibrate 文件面零改动）。故总测试 1218→1222（+4 来自 delta 新增用例），失败集不变。
- 结论：以现 main `31c03b7` 复核，分支仍**未引入回归**，对称差为空。


## 方法总览与推导链

- 模块：`harness/recalibrate.py`（仅标准库，纯函数可回放）。三路可注入输入：SNT-2 版本化参数表 `h1-params-v{N}.json`（与 `lease_params.SEED` 同构）、survival JSONL 租约观测、sessions 汇总 JSON（会话有效运行口径）。
- 编排 `run_recalibration`：`calibration_curve`（影子校准）→ `recalibrate_phi` → `recalibrate_rul_guard` → `recalibrate_takeover` → `newsvendor_target` → `tau_matrix` → `adapt_params_v3`。所有输出 `shadow_only=True`，只写报告（md+json），**不改任何生产派发/供给参数**。
- 预测口径：单条租约预测中断率 = `1 - S(duration)`，`S` 复用 `lease_params.survival_at`（含账号 frailty）。

### Φ（H2 广义成本派发危害惩罚）再标定口径

- 校准比 `ratio = Σ(n·actual_rate) / Σ(n·pred_mean)`（事件加权，比逐箱均值更稳）。
- `Φ_raw = Φ_current × ratio`，`Φ_current` 默认 1.0；钳制到 `[0.5·Φc, 2.0·Φc]`（`PHI_SCALE_CLAMP`），超界记 `clamped=True`。
- 语义：ratio>1 即实际中断多于预测 → 模型低估风险 → 提 Φ（更厌恶风险派发）；反之降。红箱存在时给再标定建议，但**只写报告，绝不自动改参**。

### RUL 护栏门槛再标定口径

- 现行 `S(H)>=0.5`（长会话护栏）；新值取 `long_survived / long_sessions`，钳制到 `[0.3, 0.9]`（`RUL_GUARD_CLAMP`）保留两位小数；`long_sessions<=0` 时保留现值并标 `stale`。

### H3 接班分位数再标定口径

- 现行 `S(H)<0.8` 触发接班（H=各 provider τ，取自参数表 `tau_s`）。校准因子 `k = 实际存活率 / 模型预测 S 均值`；要保持「真实存活 < 目标」触发→ 等价模型阈值 `q_new = current / k`，钳制到 `[0.5, 0.95]`（`TAKEOVER_CLAMP`）。无观测时保留现值并标 `stale`。

## 校准曲线与标红触发条件

- 分箱：按预测中断率升序等频分箱，默认 `n_bins=10`（`CALIBRATION_BINS`），箱数自动限到样本数 `n`。每箱输出 `{bin, n, pred_min, pred_max, pred_mean, actual_rate, bias, red}`。
- `bias = (actual_rate - pred_mean) / pred_mean`（`pred_mean>0`），用于衡量模型系统性高/低估。
- **标红触发条件**：`|bias| > 0.20`（`CALIBRATION_RED_BIAS`）**且** 箱内 `n >= 5`（`MIN_BIN_N`）→ `red=True`。最小样本门槛防止小样本飞出。
- 红箱进入 `phi.red_bins` 并在 Φ 建议里点名最大偏差箱（`bias` 百分比），但建议仅是“影子观察 ≥24h 后 canary 单账号灰度”的文案，不自动生效。

## τ 矩阵（Young–Daly 近似）

- 公式：`τ_p ≈ √(2·C·M_p)`，`C` = 单次中断损失有效分钟（可注入 `--interrupt-cost-min`，默认 14.5），`M_p` = 该 provider `queue_s` 经验均值（分钟）。
- Kaggle 等排队分布由 `queue_s` 经验分位数（q50/q90，线性插值）进入 τ 矩阵；每 provider 同时给出 `queue_n、queue_q50_s、queue_q90_s、mean_queue_min、young_daly_tau_s、current_tau_s、diff_s` 供与现值对账。
- 无 `queue_s` 观测的 provider 只保留参数表现值（`queue_n=0`，`diff_s=None`）。

## newsvendor 基荷目标

- 临界分位数 `F* = Cu/(Cu+Co)`（成本比可注入：缺货成本 Cu、过剩成本 Co，默认 3.0/1.0 → F*=0.75）。
- 基荷目标 = 会话有效时长分布的 F* 分位（线性插值）→ `base_load_min_per_session`；× `total_sessions/window_days` 得 `base_load_min_per_day`。
- 无分位数据或无会话时标 `stale` 且基荷为 `None`。

## params_v3 适配器

- `adapt_params_v3` 将再标定结果汇总为仿真器兼容结构（`schema="params_v3"`, `version=3`, `shadow_only=True`）。
- 分区：`dispatch{phi, rul_guard_survival, takeover_quantile}`、`newsvendor{critical_quantile, base_load_min_per_session, base_load_min_per_day}`、`tau_matrix_s`、`providers{hazard_idle, hazard_busy, measured}`、`frailty{provider:{account: frailty}}`、`baseline{p3_effective_min_per_day=16456.0}`。
- 结构键集与 `lease_params.SEED` 的 `providers/accounts/tau_s` 一致（由 `ParamsV3StructureTest` 断言锁定）。`source_params_version` 记录来源参数表版本，保证可追溯。

## 影子先行约束（纪律写死在模块 docstring）

- **只读输入**：params / survival / sessions 三路路径全部可注入，不写回任何输入。
- **只写影子产物**：输出仅 Markdown + JSON 报告（`--out-dir`），不改生产派发/供给代码路径，不改生产调度参数。
- **上线路径**：影子观察满 24h 后才允许进 canary，且 canary 只开**单账号**；评估指标始终是**会话有效运行**（effective session runtime），不是租约存活本身。
- 红线：本模块绝不自动改参，标红仅进报告供人工决策。

## 测试数字汇总

| 类别 | 数字 |
|---|---|
| 定向单测 `tests/test_recalibrate.py` | 8 passed（0.06s） |
| 分支全量 | 25F / 1182P / 共 1207 |
| main `1e662f9`（旧基线） | 25F / 1193P / 共 1218 |
| **现 main `31c03b7`（复核）** | **25F / 1197P / 共 1222** |
| 失败集对称差（vs 31c03b7） | **0（完全一致，无回归）** |
| 25F 构成 | 21 × `ModuleNotFoundError: mcp_server_colab_exec`（环境）+ 4 × `AssertionError`（宿主断言） |

## 结论

定向测试全绿（8/8）；分支与现 main `31c03b7`（及旧基线 `1e662f9`）失败集对称差均为空，无回归；报告各节（方法/Φ-RUL-接班口径/校准标红/τ 矩阵/newsvendor/params_v3/影子约束/测试数字）已补齐。只推 `feat/snt4-recalibration-20261204`，未合 main、未部署、未改生产参数。

SNT4-RECAL-DONE




