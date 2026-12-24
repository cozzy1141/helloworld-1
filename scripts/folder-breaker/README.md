# folder 熔断判定器（PLAN §0:9）
输入各 folder 近窗计数 JSON（folder/success/noext/cancelled/canary_success/canary_total），
输出逐 folder verdict+理由。closed 可派 / open 熔断 / half_open canary 进行中 /
recoverable canary 双证齐建议关熔断 / UNKNOWN 样本不足不判 closed。
默认失败率≥0.5 且样本≥4 熔断，canary 须 2 路全成功。rc 全 closed=0/有 open=1/有 UNKNOWN=3。
未做：真计数采集（转录/DB 双快照）+91/30 canary 实跑 owner 主会话，截止 spawn 20 零证后 24h。
