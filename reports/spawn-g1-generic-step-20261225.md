# SPAWN-G1-GENERIC-STEP-DONE
G1 通用步（config/cred/capability/env）熔断+扩池，global/local 分类。
global（manifest/config 无效、repo-not-allowed、grant scope、cred ref 未解析）命名终局不烧池不探全池；local/unknown（权限/磁盘/只读/陈旧执行端/lease token stale）短 spawn 熔断+扩池+退避，单候选不终局。transient 走既有路径。
接线 5 处：agent_config_invalid/pi_cred_ref_failed/cred_refresh/capability_unavailable/env_upload_failed。
红 rc=1 undefined → 绿 4 例+poison 3 例 PASS，vet rc=0。回归子集 2 FAIL 基线同红。
S7 部署后 GENERIC-STEP-FAIL scope=local 真行+SPAWN-BREAKER-OPEN code=generic 类+20 零 cancelled。
