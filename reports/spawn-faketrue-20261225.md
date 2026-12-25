# SPAWN-FAKETRUE-DONE
agents=0 时 guard PASS/rate 0% 判假真行 FAIL；诚实 UNKNOWN nil rate 保持 UNKNOWN；agents 未知 PASS 降 UNKNOWN；无 known 分母 PASS 假真行。ApplyFakeTrueRowGuard 只降级不升级。
红 rc=1 undefined JudgeFakeTrueRow → 绿 vet+TestFakeTrueRow|TestSpawnGuard|TestGuard2 ok。合并≠部署≠启用，S7 部署后 agents=0 窗 verdict 必须 UNKNOWN。
