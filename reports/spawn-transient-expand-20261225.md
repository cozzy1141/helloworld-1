# SPAWN-TRANSIENT-EXPAND-DONE

G3 transient 类扩池（2026-12-25，§1.1 poison 残余）。

缺口：deterministic/artifact 失败在候选表耗尽时从完整池重选（resolveSpawnAlternatives/resolveArtifactAlternatives），transient 失败末位只退避重试同一候选，健康替代在初始表外时烧退避预算（显式单 -backend 形态）。

修复：
- `handleTransientSpawnFailure` 末位先 `expandTransientTargets`：复用 resolveSpawnAlternatives 全池重选，过滤 seen + spawn/artifact 熔断开候选，有替代则 pendingTransientAlts + stepNext（decision reason=transient_expand，日志 TRANSIENT-EXPAND），无替代保持退避重试不终局。
- runTargets 循环头 drain pendingTransientAlts 追加 targets 后再判界，stepNext 落到扩池候选；spawnTargets 镜像当前表供扩池 tried 集。
- 非末位不扩池（表内 failover 不变）。

红→绿：红 rc=1（新字段 undefined，red.log）→ vet rc=0 + 定向 7 例 PASS（4 新 + poison 3 回归，green.log），go flock 双锁、缓存副本内。
S3 合 beta 回读 4 文件；S7 部署后 TRANSIENT-EXPAND 真行 + 20 零 cancelled 双口径。合并≠部署≠启用。
