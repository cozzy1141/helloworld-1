# U2 §0:13 流量 SLO 停派判定器 2026-12-25 03:40

纯判定逻辑，启用接线归主会话。口径（MEMORY 站立）：eth sustained（窗样本均值）
≥5MiB/min 或 broker 60m ≥1MB → stop_dispatch；月度预测（月累计/已过天数×整月）
超配额 → alert 不停派；stop 优先于 alert；缺样本/缺字段 = unknown rc3，禁填 0、
禁判 allow。rc：allow=0 / stop=1 / alert=2 / unknown=3。

用法：`echo '<json>' | python3 slo_gate.py`，输出一行 decision log JSON
（ts/inputs/thresholds/decision/reason/attribution，attribution 差分字段透传）。

fail-first：red.log import 红 rc1 → 实现后 green.log 10/10 rc0。覆盖超 eth 线、
超 broker 线、单尖峰窗均值不误停、双线内 allow、月预测 alert、stop 压 alert、
缺样本 unknown、归因透传、CLI rc。

未做：未接线 bridge 消费（停派执行/decision log 落表归主会话）；阈值对象切
temp 分发端 eth 后口径待主会话重定；样本采集（eth 窗/broker 60m/月累计）不在本包。
入仓建议 bridge scripts/ 或 keeper-state 同级，随整树门跑 test。
