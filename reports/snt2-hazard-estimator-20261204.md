# SNT-2 哨兵数据 lane：危害估计器

- Marker: `SNT2-ESTIMATOR-DONE`
- 分支：`feat/snt2-hazard-estimator-20261204`
- 基线：main `7d6a5cb` 起的 H1 参数层
- 远端：`https://github.com/stickland1101/colab-lab.git`

## 范围与边界

本 lane 只产出版本化危害参数表和 diff 日志，不修改生产派发参数。真实数据首跑依赖 SNT-1 合入并部署，当前阶段使用固定种子的合成 SNT-1 schema 数据验证。

## 实现记录

- [ ] 区间删失分段指数 + provider × idle/busy
- [ ] 竞争风险、账号 gamma frailty、时变协变量
- [ ] 24h 主窗、7d 先验、变点重置
- [ ] 参数 JSON、diff 日志、重估 CLI
- [ ] 合成数据定向测试与全量测试对账

## 证据

首版参数表、diff 样例、测试输出将在实现 checkpoint 后写入。

真实数据边界：SNT-1 合入部署前没有生产三源 survival JSONL，因此不会把合成结果冒充真实首跑。
