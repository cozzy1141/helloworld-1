phase: blue
# kaggle-removal 解冲突段（PR#35 / PR#28，蓝后合并阻塞处置）
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind: ui（必需类 unit/snapshot/E2E/regression）
then_hash: 591692b9240c4a0d9497dfc707ad600493b58019db178f4d74845cc052f6adb1
then_hash 三值不一致注明：派发包复算 591692b9240c4a0d9497dfc707ad600493b58019db178f4d74845cc052f6adb1 为准；
envelope-1910 记 99a75cc59ef86b16a5e2dea089a988dbd53d40b68966d7b21f30e4d8a8897795；
split 记 4db31f7c1235bdbb744e8057c13b59497973d22937700fc51e69d6519823b72f。待 keeper/main re-anchor，禁改 Then。
true_row_keywords: kaggle=0, cold_standby, overview_source_state=ok
bdd-trace: S1->页面/API kaggle=0断言; S2->历史DB兼容读测; S3->残留配置拒绝/忽略日志测;
S4->全仓grep逐处处置; S5->其余池回归测; S6->概览截图可指认无kaggle卡片;
S7->移除四问三面无残留; S8->预期无数据中性呈现。未绑断言=UNKNOWN，改Then回红，禁改测。
红卡=0（example mapping 无 open_questions）。

scenarios S1-S8 全文：
S1 happy L2+L3 Given 生产dash已部署移除版 When 打开概览及全站页面并请求/api/state Then 页面文本与state JSON大小写不敏感grep kaggle=0,截图无kaggle字样
S2 boundary L1+L3 Given 历史DB含kaggle旧行 When 启动并读历史数据 Then 兼容读不崩,不产生新kaggle行,迁移说明写清
S3 error L1+L3 Given 配置/flag/env仍残留kaggle值 When 启动dash/broker Then 残留被拒或忽略并留日志,不静默复活kaggle池
S4 wiring L1+L3 Given 池定义/pool modes/枚举/snapshot字段全链 When 全仓grep -ri kaggle Then 仅剩历史迁移注释且逐条说明,生产caller无kaggle分支
S5 regression L2+L3 Given colab脚本运行cold_standby/device disabled/local ok池 When 部署后打开概览 Then 其余池标注与聚合不变,无Error/NoData残留
S6 behavior L2+L3 Given 用户打开生产dash概览 When 查看池卡片与registry/relay明细 Then 截图可指认:无kaggle卡片无kaggle 0明细,冷备/停用灰字
S7 lifecycle L2+L3 Given 运营决策移除Kaggle数据源 When 移除后观察页面/API/配置三面 Then 四问齐:谁移除/何时/移除后三面无残留/恢复须新决策建行不自动复活
S8 presentation L2+L3 Given 预期无kaggle数据 When 打开概览 Then 不显Error/NoData红字,中性呈现;真故障才红

现状句柄（2027-01-02 20:45 CST envelope-2045，gh 实读复核）：
- PR#35 OPEN -> feature-bridge，head ba2804e751eecfd2b3808288e959b18e463ff0df
  (feat/kaggle-removal-batch2-20270102)，mergeable=CONFLICTING / DIRTY，
  ahead32/behind62，base 现头 1a148d06…（以执行时 feature-bridge 现头为准复核）；
  green-gate run 53297931185 ci.ok=true mutation 91.11（旧 head 判词，解冲突后须重跑）。
- PR#28 OPEN -> feature-bridge，head 59161a2ed3a3340a03cb46e8af1283cf3b1f9411
  (feat/kaggle-removal-20270102)，同样 CONFLICTING/DIRTY，ahead4/behind83。
- rgb: red 53289205373 / green 53291465866 / blue 53297931185，verdict=蓝，真行 Δ0 未部署。

任务（解冲突，禁改测，禁 force）：
1. 解 PR#35 冲突：将 feature-bridge 现头合入 feat/kaggle-removal-batch2-20270102
   （merge 或 rebase 二选一，普通 push，永不 force；逐文件解冲突，禁整文件覆盖合并）。
   冲突处置原则：保留 base 新功能与本行 kaggle 移除语义，S1-S8 Then 不变；
   测试文件一字不改（冻结测 blob 前后对账，列出）。
2. 解完推回 PR#35 分支，确认 mergeable 非 CONFLICTING，触发/等待 green-gate slow，
   ci.ok=true（VERDICT/envelope ok，非 workflow conclusion）才算可合；mutation>=90。
3. PR#28：先比对 PR#35 是否已覆盖 PR#28 全部改动（逐文件/语义清单）；
   已覆盖则关 PR#28 并在关闭说明写覆盖证据（PR#35 文件清单对应）；
   未覆盖则同法解 PR#28 冲突（禁改测/禁force）并重跑 green-gate。
4. 回复 envelope 必带：change_kind=ui、test_types、then_hash（上锚）、
   PR#35/PR#28 新 head_sha、mergeable 状态、green-gate run_id + ci.ok、
   冻结测 blob 不变证据、delta、successor。
   successor 固定：keeper auto-merge -> GHCR 构建 -> 部署新端（dash 带 --env-file dash.env，
   先算流量/磁盘预算）-> 生产截图+snapshot kaggle=0 L2+L3 -> 独立验收（非实现者）。
   截止 2027-01-03 23:59 Asia/Shanghai。200/healthy 单独不算 PASS。
