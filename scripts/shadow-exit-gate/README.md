# U2 §0 shadow退出机器门绿包 2026-12-25 03:03轮
- 切片: PLAN §0「shadow退出日定版」六项机器门(此前只有判定表文档,无可执行门;12-24三项已过截止仍UNKNOWN会静默沉底)
- 文件: shadow_exit_gate.py / test_shadow_exit_gate.py(7测) / evidence-current.json(03:05当前态种子,句柄源 shadow-exit-1800-20261224.md)
- fail-first: 红=ModuleNotFound rc1 -> 实现后 7 passed rc0; 当前态跑门 rc1 OVERALL FAIL(trunk二值FAIL有successor; branch-delete/channel-health过截止UNKNOWN升P0; instabox/routing/dash-db今日18:00到期UNKNOWN)
- 规则: PASS须二值+句柄; FAIL须句柄+owner+next_deadline; 过截止无二值=FAIL升P0; 未到期无证据=UNKNOWN; overall PASS rc0/FAIL rc1/UNKNOWN rc2
- keeper用法: 每轮把真行句柄填 evidence.json 跑门,rc非0逐项点名owner+截止; 18:00三项(InstaBox U3/routing侧聊2/dash U1)到期自动转FAIL,不再靠人记
- 未做: 未SSH核现网env/真行(句柄为本地已有判定表),未改push-queue/PLAN/账,shadow本身未退出——本包只落机器门
- 入仓建议: bridge仓 scripts/ 或 keeper-state 同级,随整树门跑 test; 归属 U2-section0-cross funnel green+1(待keeper记账)
