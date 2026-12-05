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
