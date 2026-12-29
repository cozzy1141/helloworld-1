# tdd-rigor-3-skip-cover 红绿蓝 2026-12-28
定义(task-table): skip预算+diff覆盖率入组合门; 验收 skip新增无理由红/变更行无测红。
then_hash c59261aa (SCENARIOS S1-S7), test blob 5fa9c617 冻结未改。
红: validator缺失 7测 1F+6E。绿: skip_cover.py 7/7。蓝: 删冗余条件测不改 7/7。
冒烟: shadow RED rc0 / enforce RED rc1 (拦截实证)。
语义: skip无理由=RED; 理由缺owner/expiry=WARN; --skip-budget N 超预算RED(默认-1不限,shadow实测后定值enforce);
diff prod变更行不在coverage covered集=RED(test/docs不计); coverage缺省不判覆盖(UNKNOWN不冒充)。
successor: 组合门接线session shadow跑一窗定budget/coverage阈值后enforce, CAS推beta; 截止2027-01-02。
