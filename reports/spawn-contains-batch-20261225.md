# contains 批量收口（2026-12-25）marker SPAWN-CONTAINS-BATCH-DONE

调查：branch inventory ancestry 逐分支×逐 base `merge-base --is-ancestor` 串行 fork，无缓存/去重/批量（300 分支×2 base 最坏 1503 次 git 调用，ancestry 占 600）。Runner 单命令无 stdin，cat-file --batch-check 接不进，rev-list 单命令多输出可复用。

实现（只换 ancestry 阶段，其余语义不动）：首个需判定 head 时懒构建，每可用 base 一次 `git rev-list <baseTip>` 建 reachable set，`tip ∈ set` 替代逐对 is-ancestor。fail-closed：rev-list 非 0、集合不含 baseTip 自身、baseTip 非 hex OID（ls-remote 字段未校验防 argv 选项注入）→ 该 base ancestry 错误；已 merged 进其他 base 仍 merged，无 merged → unknown/ancestry-check-error，绝不降级 orphan/unmerged。

红→绿：红 rc=1（rev-list=0 is-ancestor=8，want 2/0；错误注入判 unmerged）；绿 vet rc=0，branchinventory 全包 5 例 PASS（含真 git 冒烟 merged/unmerged/orphan 分类不变），go flock 双锁、缓存副本内。
差值：ancestry git 调用 N×B→B（夹具 8→2；300 分支例 600→2，总调用最坏 1503→905，剩余 cat-file+merge-base 逐分支留后续格）。rev-list 输出全量缓冲，历史极大分支极少时可能反劣，性能未实测不宣称。
合并≠部署≠启用：S3 合 beta 回读 3 文件；S7 部署后 branch inventory 真行分类+调用计数。
