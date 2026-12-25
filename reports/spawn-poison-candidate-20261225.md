# spawn poison-candidate 切换（2026-12-25）
marker SPAWN-POISON-CANDIDATE-DONE

已做核查：artifact/deterministic(checkout/probe/MCP)/transient 三类已有短熔断+换候选+扩池（artifact/deterministic）+单候选退避不 fatal；连毒两候选第三成功机械覆盖但无三候选测试。
真缺口（本包）：runTargets 入口熔断过滤只跑一次，stepNext/stepRetry 重启（i=-1）可重选本轮已开熔断的毒候选；resolveArtifactAlternatives 只查 artifact 熔断、可能把 spawn 毒候选扩回。
修复：poisonCandidateSkip 判定件（spawn/artifact 双熔断、末位候选永不跳过走既有退避不终局）+ runTargets 循环内复查 POISON-CANDIDATE-SKIP + artifact 扩池补 spawn 熔断过滤。
红 rc=1（undefined poisonCandidateSkip）→ 绿 TestPoisonCandidateSkip 三例 PASS（连毒两候选跳过第三选中/全毒不终局/过期半开），vet rc=0，go flock 双锁缓存副本内。
未闭环（调查登记）：G1 通用步（config/cred/capability/env）无熔断无扩池需 global/local 分类；G2 session 阶段 exit 非零/coldstart 无进展终局不记熔断；G3 transient 不扩池。合并≠部署≠启用，S7 部署后毒候选跳过真行+20 零 cancelled 双口径。
