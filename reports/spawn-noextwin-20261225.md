# spawn-noextwin-20261225
marker SPAWN-NOEXTWIN-DONE
NOEXT 落点窗判定件 JudgeNoExtLanding：派发→external 落点时间戳形（guard2 年龄形的时间戳补面）。
<180s 无 external=UNKNOWN pending 不误杀；≥180s 无 external=FAIL 带 session 句柄；external ≥180s 才落=late FAIL 非 PASS；落点时间缺失/派发时间缺失/时钟偏移/无时钟/空分母=UNKNOWN 不填 0；确凿 FAIL 不被 unknown 遮蔽；Judge() 转 guard 证据形只降级。
fail-first 红 rc=1 undefined → vet rc=0 + TestNoExtLandingWindow|TestGuard2|TestSpawnGuard ok，go flock 双锁缓存副本内。
S7：真 session 派发后喂派发/落点时间戳判读，连续窗内落点才 PASS。
