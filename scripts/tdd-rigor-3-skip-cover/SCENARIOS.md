# tdd-rigor-3-skip-cover 场景表冻结 2026-12-28
定义(task-table): skip预算+diff覆盖率入组合门。验收: skip新增无理由红; 变更行无测红。
S1 新增 t.Skip("")/t.Skip() 无理由 -> RED skip_no_reason
S2 新增 t.Skip("reason: flaky #123 owner=x expiry=2027-01-10") -> OK
S3 新增 skip 数 > budget(默认0, --skip-budget N) -> RED skip_budget_exceeded
S4 变更 prod 行不在 coverage covered 集且无对应 test 文件变更 -> RED diff_uncovered
S5 变更 prod 行 covered -> OK; 变更 test/docs 行不计覆盖
S6 shadow 默认: 只报 verdict 不拦(rc0); --enforce: RED rc1。阈值 shadow 实测后 enforce
S7 skip 理由缺 owner/expiry -> WARN(不红,登记)
