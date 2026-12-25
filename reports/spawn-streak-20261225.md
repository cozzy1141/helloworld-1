# spawn streak 起算/重置判定件
marker SPAWN-STREAK-DONE
JudgeZeroCancelledStreak(samples, epochMS, target): epoch=部署/启用起算点，epoch 前 session 排除（不充数不重置，部署切换窗隔离）；spawn-cancelled 重置 streak 并记 reset lane/time 句柄；pending 为 barrier 不跨越 PASS；无 epoch/无 post-epoch 成熟分母/无 start 样本 UNKNOWN 且 streak=nil 不填0；streak>=target PASS，成熟>=target 但重置后 streak<target FAIL，否则起算中 UNKNOWN。ApplyStreakVerdict 只降级不升级，空判定忽略。
红 rc=1 undefined 两符号；绿 vet rc=0，TestStreak/TestApplyStreak 4 例+guard/canary 回归 PASS。go flock 双锁、缓存副本内。
S3 合 beta 回读 3 文件；S7 部署 epoch 后 streak 真行与 20 双口径同窗。未接线 owner tick（epoch 来源待部署认领注入），合并≠部署≠启用。
