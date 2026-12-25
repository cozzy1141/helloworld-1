# spawn-supply 供给恢复探针判定件
marker SPAWN-SUPPLY-DONE
JudgeSupplyRecovery: agents>0 且 frames>0 双快照持续尾窗>=300s(可调,>=2已知快照,尾内无零跌)才 PASS;单点 blip 回零=flapping FAIL;仍零=FAIL 无真行分母;年轻恢复=UNKNOWN pending;无已知样本=UNKNOWN 不填0。ApplySupplyEvidence 只降级。
红 rc=1 undefined -> 绿 vet+TestSupplyRecovery|TestGuard2|TestSpawnGuard ok。go 双锁缓存副本内。
S3 合 beta 回读 3 文件;S7 供给恢复后 sustained PASS 才起算 20 零 cancelled。合并≠部署≠启用。
