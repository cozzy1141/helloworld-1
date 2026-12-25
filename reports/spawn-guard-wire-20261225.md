# SPAWN-GUARD-WIRE-DONE §1.1 真行守卫 Go 化接线

spawn-true-row-guard.py 判定逻辑 Go 化：`ComputeSpawnGuard` 双口径连续20零cancelled（canary streak+终局 zero_streak）+successor 票→新 external 真行+cancelled 率（known mature 分母），缺数据 UNKNOWN 不填0（rate/streak nil 省略维度）。live 双快照段仍在 python judge（需两快照），tick verdict 覆盖 canary20+successor 与脚本无快照口径一致。
接线：`MaterializeSpawnGuard` opt-in 默认关，reconciler-owner `-materialize-spawn-guard` 默认开（env BRIDGE_OWNER_SPAWN_GUARD=0 逃生），CLI 不写不竞写；kill switch BRIDGE_SPAWN_GUARD=off。写 metrics_samples source=spawn-guard 有界当前态行集（verdict/streak/terminal_streak/rate/successor 计数，labels verdict+reasons），LatestSpawnGuard 回读。
红 rc=1（undefined）→绿 vet lanelledger rc=0，TestSpawnGuard|TestSpawnCanary 13 PASS。cmd/bridge vet 因缓存缺 yaml/compress 模块未跑（gofmt 解析过），合并前补。
S3 合 beta 回读 5 文件；S7 部署后 spawn-guard 真行 verdict 双口径≥20+successor external。合并≠部署≠启用。
