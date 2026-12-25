# successor 票消费时延判定 SPAWN-SUCCDELAY-DONE
JudgeSuccessorDelay：入队→claim→新 external 窗默认30min，超时/慢 FAIL，窗内 pending UNKNOWN，无票/非法时间 UNKNOWN 不填0，MaxLatencyMS 记录。
红 rc=1 undefined → 绿 vet+TestSuccDelay|TestGuard2|TestSpawnGuard PASS rc=0，go flock 双锁缓存副本内。
合并≠部署≠启用；S7 successor 票时延真行。
