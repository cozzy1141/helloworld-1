# SPAWN-G2-SESSION-BREAKER-DONE
G2：session 阶段 exit 非零/coldstart 无进展终局记短 spawn 熔断（2min），下次 spawn 与 poisonCandidateSkip 跳过毒候选。
判定 sessionTerminalBreakerCode：coldstart 超时未 init=coldstart_no_progress；Exited 非零且 Fallback（无输出）=session_exit_no_progress；NeverConnected/Fallback 未 exit=session_no_progress。
不记：有输出 exit 非零（任务失败非后端毒）、exit 0、migratable（迁移健康记账）、cred_spawn_rejected（自有路径）、operator cancel（ctx done）。
接线：handleSessionResult 入口 + runTargets coldstart 终局两处 mark，日志 SPAWN-BREAKER-OPEN code=。
红 rc=1 undefined 两符号 → 绿 vet rc=0，定向 5 例 PASS（含 poison 三例回归）。
S3 合 beta 回读 5 文件；S7 部署后无进展终局后下一 spawn POISON-CANDIDATE-SKIP/SPAWN-BREAKER-SKIP 真行 + 20 零 cancelled 双口径。合并≠部署≠启用。
