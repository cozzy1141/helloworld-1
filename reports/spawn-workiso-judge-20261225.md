# SPAWN-WORKISO-JUDGE-DONE

§1.1 会话迁移保留 /work 隔离区判定件（基线 tmp-spawn11-int3b，副本 tmp-spawn11-workiso）。

先核已做：隔离目录收获/恢复已完整（发现 /tmp/lane-*、/work/*-*、显式 BRIDGE_PRESERVE_DIRS、整包 tar 同名恢复、超限 patch 降级、源不可达 warn+note、worktree 恢复包）。真缺口：结果只有 warnings/note 文本无机器可判结论；cap=4 截断丢候选目录静默（selectIsolationDirs 直接切尾）；dirty 目录既未恢复也未 patch 与 preserved 日志不可区分。

交付：
- `judgeWorkIsolation(h,res)` 纯判定：unknown（无记录 Known=false 计数 nil 不填 0）/none/preserved/degraded（patch 导出、警告、cap 丢弃、非仓库未收获内容未知、干净未恢复）/lost_risk（dirty 未恢复未 patch、源不可达计数 nil）。
- `isolationHarvest.Dropped` 记录 cap 截断候选，`selectIsolationDirsDropped` 供收获显形，原 `selectIsolationDirs` 签名不变（快照路径零影响）。
- migrate.go 接线：恢复后写 `MIGRATE-PRESERVE-ISO-VERDICT verdict= reasons=` 日志，lost_risk 另发 `preserve-isolation-lost-risk` 事件。

红→绿：红 rc=1（judgeWorkIsolation/Dropped undefined）→ vet rc=0，定向 14 例 PASS（新判定 10 形态+cap 丢弃记录+既有收获/恢复/发现回归），go flock 双锁、缓存副本内。

S3 合 beta 回读 5 文件；S7 部署后迁移日志 VERDICT 真行（preserved/degraded/lost_risk 与 successor/20 零 cancelled 同窗判读）。合并≠部署≠启用，未改 push-queue。
