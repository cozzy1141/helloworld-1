# CNB 预算门判定器
输入 used/limit/per_train_estimate/pending → allow/alert(<2班或待发超可发)/stop(<1班)/unknown，rc 0/2/1/3。
当前态 150.8/160 余 9.2 核时、单班估 2 核时 → 可发约 4 班 allow；alert/stop 触发 lease-side build 替代建议。
估算标 estimate 不冒充实测；绑预算决策待用户。未做：CNB 真用量自动采集、发车门接线 owner 主会话。
