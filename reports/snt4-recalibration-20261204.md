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

## 后续步骤

1. 分支与 `main` 同环境全量对账（对称差）。
2. 补完方法/推导链、τ 矩阵、参数适配、标红口径、影子先行说明。
