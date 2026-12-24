# SPAWN-XREPO-AUDIT-DONE
跨仓审计 capability 只读 scope：CheckCrossRepoAudit 复用 capcheck CheckGrantBinding 判 home 绑定（过滤未断言 workdir/folder 原因），target 规范化判 cross-repo；read ops(fetch/clone/ls-remote/read/audit)跨仓允许须已有 read grant，write ops(push/merge/delete/force/write)跨仓拒绝 cross_repo_write_denied 显形，未知 op/空 target/通配 self fail-closed。同仓 op 走 capcheck probe 覆盖判定。
红 rc=1 undefined -> 绿 11 PASS rc=0（含 capcheck 9 例回归），vet rc=0。
依赖：grantbinding.go 来自 spawn-capcheck-20261225 包，须先/同批落地。合并≠部署≠启用。
