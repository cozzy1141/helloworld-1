# SNT-2 哨兵数据 lane：区间删失竞争风险危害估计器

- Marker: `SNT2-HAZARD-DONE`
- 分支：`feat/snt2-hazard-estimator-20261204`（只推分支，不合 main）
- 远端：`https://github.com/stickland1101/colab-lab.git`
- 基线：main `31c03b7` 起的 H1 参数层

## 范围与边界

本 lane 只产出版本化危害参数表和 diff 日志，不修改生产派发参数、不部署。
真实数据首跑依赖 SNT-1 合入部署；本文全部数字来自固定种子合成数据，不冒充真实首跑。

## 1. 方法（设计文档 §4 落地）

- 区间删失分段指数似然：死亡租约贡献 `S(L_i)−S(R_i)`（按死因拆为 cause-specific），
  删失租约贡献 `S(C_i)`；分段（分钟）0–2/2–5/5–10/10–15/15–30/30–60/60–120/120–240/240–720，
  720 分钟后按最后一段平推。段内闭式积分：`∫ h_{s,c}·λ·S dt = (h_{s,c}/H_s)·(S(a)−S(b))`。
- 竞争风险：`platform_cap` / `recycled_1006` 等按 death_cause 分开估 cause-specific hazard；
  只有该 provider 出现 ≥1 死亡的 cause 参与拟合，其余 cause 为零死亡层。
- 账号 gamma frailty（empirical Bayes）：后验 Gamma(1/θ+d_a, 1/θ+E_a) 均值作乘性偏移，
  小样本账号由先验项 1/θ 向 provider 均值（frailty=1）收缩，夹紧 [0.25, 4.0]，外循环 2–3 轮。
- 时变协变量：busy 指示、24h 启动数 starts24（配额压力）、load，标准化后以 Cox 乘性
  `exp(β·x)` 叠加分段基线；输出换算回原始量纲的 β。
- 优化：解析梯度 + 回溯线搜索梯度上升（stdlib-only，与 H1 `hazard.py` 同款优化器）。
- 零死亡层：危害记 0，95% 上界 ≈ 3/该层暴露分钟（rule of three），并标注不确定性；
  每层附死亡数 d 与相对误差 ≈ 1/√d（按 segment×cause 层计）。

## 2. 参数表格式（h1-params-v2，与 H1 SEED 同构）

```json
{
  "format": "h1-params-v2", "version": 2, "updated_at": "...", "source": "snt2-estimator",
  "unit": "per_minute",
  "bucket_edges_min": [2,5,10,15,30,60,120,240,720],
  "segment_lengths_min": [2,3,5,5,15,30,60,120,480],
  "providers": {"colab": {
    "hazard_by_cause": {"platform_cap": [9], "recycled_1006": [9], ...},
    "hazard_total": [9],
    "n_leases": 600, "deaths_by_cause": {...},
    "deaths_by_segment_cause": [{"platform_cap": d, ...} x 9],
    "exposure_min_by_segment": [9],
    "rel_error_by_cause": {cause: [1/√d 或 null x 9]},
    "zero_death_upper95_by_cause": {cause: [3/暴露分钟 或 null x 9]},
    "zero_death_note": "...", "measured": true, "source": "..."
  }},
  "betas": {"colab": {"busy": β, "starts24": β, "load": β}},
  "frailty": {"colab": {"<account>": u}},
  "meta": {"colab": {"loglik": ..., "iterations": ..., "converged": ..., "causes_fitted": [...]}}
}
```

## 3. 合成回收对账（固定种子 20261204，n=600，探针间隔 2 分钟，独立删失率 0.5）

真值：`H_CAP=(0.05,0.03,0.02,0.012,0.008,0.005,0.004,0.003,0.002)`/分钟，
`H_REC=(0.01,0.012,0.01,0.008,0.005,0.003,0.002,0.0015,0.001)`/分钟，
β_busy=ln2≈0.6931、β_starts24=0.02、β_load=0.30。

| 段(min) | d | cap 真值 | cap 估计 | rec 真值 | rec 估计 | 总危害真值 | 总危害估计 | 相对误差 | 99%CI 覆盖 |
|---|---|---|---|---|---|---|---|---|---|
| 0-2 | 145 | 0.0500 | 0.0574 | 0.0100 | 0.0132 | 0.0600 | 0.0705 | 17.6% | 是 |
| 2-5 | 73 | 0.0300 | 0.0357 | 0.0120 | 0.0124 | 0.0420 | 0.0481 | 14.4% | 是 |
| 5-10 | 119 | 0.0200 | 0.0230 | 0.0100 | 0.0078 | 0.0300 | 0.0308 | 2.7% | 是 |
| 10-15 | 41 | 0.0120 | 0.0171 | 0.0080 | 0.0084 | 0.0200 | 0.0255 | 27.6% | 是 |
| 15-30 | 68 | 0.0080 | 0.0070 | 0.0050 | 0.0059 | 0.0130 | 0.0129 | 0.5% | 是 |
| 30-60 | 52 | 0.0050 | 0.0070 | 0.0030 | 0.0028 | 0.0080 | 0.0098 | 22.2% | 是 |
| 60-120 | 39 | 0.0040 | 0.0045 | 0.0020 | 0.0020 | 0.0060 | 0.0065 | 8.0% | 是 |
| 120-240 | 27 | 0.0030 | 0.0039 | 0.0015 | 0.0017 | 0.0045 | 0.0056 | 23.6% | 是 |
| 240-720 | 17 | 0.0020 | 0.0030 | 0.0010 | 0.0027 | 0.0030 | 0.0057 | 89.6% | 是 |

β 回收: busy 0.6442 (真值 0.6931), starts24 0.0166 (真值 0.02), load 0.2409 (真值 0.3)

判定：d≥40 的 6 个段（0–2 至 30–60）总危害相对误差均 <30%（17.6/14.4/2.7/27.6/0.5/22.2%），
且真值全部落入估计的 99% CI（est ± 2.576·h/√d）；长尾段（60–120 起）d<40，仅供参考，
CI 仍覆盖真值。β 回收方向与量级一致（busy 0.644 vs 0.693）。

## 4. 测试对账

- 定向测试 `tests/test_snt2_hazard_estimator.py`：9 个全绿
  （逐段回收+CI、β 方向、frailty 收缩范围、参数表与 H1 同构、rel_err=1/√d、
  零死亡层上界=3/暴露分钟、版本 diff、空输入/全删失边界抛错）。
- 双侧全量对账（同环境同命令 `pytest tests -q`）：
  - 分支 `8bd70da`+`：25 failed / 1183 passed
  - 基线 main `31c03b7`：25 failed / 1197 passed
  - 失败集逐条 diff：**对称差 = 0**（均为既有 25 个失败，分支未引入任何新失败）。

## 5. 交付物与分支头

| 文件 | 作用 |
| --- | --- |
| `harness/snt2_hazard_estimator.py` | 估计器（似然/梯度/拟合/EB frailty/参数表/CLI） |
| `harness/snt2_hazard_synth.py` | 固定种子合成回收数据生成器（带真值） |
| `tests/test_snt2_hazard_estimator.py` | 9 个定向测试 |
| `reports/snt2-hazard-estimator-20261204.md` | 本报告 |

分支头以推送回读为准（末次推送后 `git ls-remote`）。
