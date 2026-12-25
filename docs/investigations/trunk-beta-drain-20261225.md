# E. beta FREEZE/DRAIN 清单（本地证据版）

> 2026-12-25 19:23 CST。只本地、不 SSH、不推仓。术语：session。
> 证据源：`keeper-state/task-table.json`、`keeper-state/push-queue.json`（均 updated 2026-12-25 19:19）、
> `heldred19-prep-20261225-1804.md`、`storage-20261225-1723.md`、
> `trunk-3-single-main-20261222.md`、`trunk-based-design-20261222.md` §6、`trunk-push-feasibility-20261224.md`。
> 状态机沿用定版：`DUAL → FREEZE → DRAIN → CUTOVER → OBSERVE → SINGLE（beta 已删）`，任一时刻只许一仓 FREEZE→CUTOVER，bridge 先行。

## 0. 判定：现在不能 FREEZE（NO-GO，三条硬因）

1. **head 三处不一致，ancestry UNKNOWN**（本地无真值，缺失≠0）：
   - task-table：`beta_head=1f241bc`、`deployed_sha=8ab88d2`；bottleneck-train-a7 句柄称 `PR#102 main7a2ebefc`、部署仍 `sha-8ab88d2`。
   - push-queue：`beta_head=1623a80f98c5134e28e5b41039902c86e3b525f5`、`main_head=0d53f7f962a342d28ebe40cd540b4a79f71c308e`。
   - push-queue「发车」字段陈旧：仍写 `beta 00207497 领先 main 0b25955`、CNB 余 1.75/160（11:37 口径）、截止 18:00 已过；`probe_2218` 亦为旧窗。
   - 三个 beta 头（1f241bc / 1623a80f / 00207497）、两个 main 头（7a2ebefc / 0d53f7f9）互不相等 → 谁是远端真头、beta 是否 main 后代、beta 独有提交数，本地一律 **UNKNOWN**。FREEZE 前必须单写者对账（§3 步骤 1–2），对账前冻结等于把未知载荷封进 beta。
2. **存量未排空**：push-queue 非终态 65 件 + task-table beta 锁队列至少 13 件未登记（§1），且 held_red 19 的 successor 多已在 queued 中，存在双计/双推风险。
3. **删 beta 12 门未齐**：trunk-push-feasibility（12-24）判组合门真行、三演练 FAIL，生产侧 3 门本地变不了 PASS；trunk-wire successor（985fd935，14/14 绿）尚在 beta 锁队列末未合入。12 门全绿才 FREEZE（定版），未齐冻结只会让新货无处落、旧货继续堆。

结论：本清单是 **FREEZE 前置排空表**，不是冻结令。执行序：§3 对账 → §1 逐件终态 → §4 十二门逐项真行 → 才进 FREEZE。

## 1. 存量队列件（2026-12-25 19:19 快照）

push-queue 共 **328** 件，状态分布：

| 状态 | 数 | DRAIN 处置 |
|---|---|---|
| merged_S3 | 152 | 已合 beta、未证已入 main → beta 独有载荷候选，靠 §3 ancestry 逐件销账，不逐件重推 |
| merged_S3_deployed | 1 | 同上 + 部署句柄核对 |
| merged_pr85_skip | 1 | 核 PR85 祖先关系后销账 |
| evidence_green | 93 | 证据绿、未合 beta → 逐件判：入最后一班 / successor 已覆盖归档 / 明确放弃（附指向），无指向不许丢 |
| queued | 10 | §1.1，最后一班候选 |
| queued_script | 35 | §1.3，脚本/探针类，不进 beta 载荷，但须逐件终态防误推 |
| held_red | 19 | §1.2，bisect/eject/successor 已分类 |
| held | 1 | cas-sweep/base-image，前置 session-git/image-prune 未满足 → 条件归档或随前置入队 |
| archived_superseded / held_red_superseded / evidence_green_superseded_by_fix1408 | 13+2+1 | 已终态，FREEZE 时只核 supersede 指向存在 |
| **合计** | **328** | 非终态 = 10+35+19+1 = **65** |

### 1.1 queued 10（最后一班 beta train 候选，顺序有依赖）

`u2-epoch-merged-20261225-1710`(5e797ce5) → `spawn-wire6-20261225`(6e39b851，epoch 合后才 apply，否则锚点缺 exit2)；
`u2-c5-successor-20261225-1540`(28d4fe0a)、`u2-c8-successor-20261225-1525`(fcd6c3c2)、
`u2-telemetry-successor-20261225-1410`(002c9530)、`u2-capguard-successor-20261225-1355`(28fdd369) 四件独立；
`spawn-ticketage-20261225`(ca1d971c)、`diskfix23-combined`(24b59b02，retention combined go PASS90)、
`loop-KY`(12e0c2ed)、`loop-register`(af792140)（后两件 19:19 loop 登记，内容/落点本地未核，入班前须补文件清单+回测句柄）。
注：diskfix23-combined 与 task-table retention-combined（c6aee8b3）疑同题两包，入班前二选一核 sha，勿双推。

### 1.2 held_red 19（分类已备，heldred19-prep 18:04，checker rc0）

- **successor 7**（successor 推合后原包销账）：spawn-epochwire / spawn-epochwire2（二选一，successor 同为 u2-epoch-merged）、
  spawn-wire5（successor spawn-wire6）、c5-supply、c8-mailbox-cli、diskfix23-r2-telemetry-history-prune、capguard-D2-nonliteral
  ——后四件 successor 已在 §1.1 queued 中，**原包与 successor 只许推一件**，销账以 successor 的 beta_merge 句柄为准。
- **eject 7**（勿同推/条件归档，勿提前销账埋增量）：cred12批三/delta（increment 推合后归档，与 increment 三文件全异勿同推）、
  spawn-fakewire / spawn-supplywire / spawn-wire3 / spawn-wire4（wire6 merged 后归档）、
  u2-cred12-merged2-20261225-0840、u2-cred12-green-20261225-0910（increment 推合后归档）。
- **bisect 5**（二值未决，FREEZE 前必须有结论）：u2-cred12-increment-20261225-1155(bab4377a，beta 逐文件断言+定向二值)、
  cred12b23-replay-20261225（与 increment 二选一）、u2-cas-successor-20261225-1240(50f607b4，全包二值禁盲盖)、
  payment-p1p2-20261225-0303（newapi 仓，folder30/workdir=newapi 派 session，不进 bridge beta 班）、
  cnb-fix-replay-20261225-0333（裁决待：distributor hunks 是否入 beta，owner 主会话；语义已在 beta，禁盲覆盖）。

### 1.3 queued_script 35（不进 beta，但 FREEZE 时须清零或转 trunk 队列）

dash21 四件（greenwindow/claim-all/manual-recreate + colabcred-truerow、transcripts-live-probe）为部署后验收脚本，
随部署真行执行后销账；其余约 29 件为 17:15 executor 分流 B 的 shadow/held/check 草稿
（u2-shadow-*、u2-epoch-successor/check、u2-archive2、u2-register-drafts、u2-held-now2/3、u2-c5c8、u2-wire6、
u2-funnel-delta3、u2-spawn-held、spawn-20count、u5-ws404-residual、u2-routing-final/1400、cutover-greenpack-v2、
u2-telemetry-capguard、u2-shadow-summary、u2-instabox-gap、u2-dash-gap）。
处置：逐件标 `evidence_only`（内容已被 queued/merged 件覆盖，附指向）或转入 trunk queue；**禁止以 queued_script 身份在 FREEZE 后被误当绿包推 beta**。

### 1.4 task-table beta 锁队列（未登记进 push-queue 的存量，FREEZE 前必须登记或明确放弃）

task-table 20 件：running 8 / ready 6 / done 4 / blocked 2；持 beta 锁 6 件
（bottleneck-train-a7 running、held-red-19 / queue13-register / storage-register-8 ready、
colab-image-deploy / build-api-deploy running——后两件 colab-lab 构建线，核是否真占 bridge beta 锁，误锁释放）。
ready 件载荷：
- retention-combined：combined 包 c6aee8b3（与 §1.1 diskfix23-combined 二选一核）。
- queue13-register：c5-split bfe2f837 / c8-split 0073acde / c7-lost 65f6691c / ttl-split 0f87fc0c 待登记
  （c10 972bd90a 已 evidence）；与 §1.1 c5/c8 successor 疑同题，登记前查重。
- storage-register-8：db-blocked 373e3269 / image-prune-min 21512487 / true-row-probe / metrics-gate /
  npm-claim 362923bb / cred-events f95e7a62（方案待裁决）/ blob-wiring 98bf0284 / sessiongit-cas a6de9f77。
- trunk-wire：successor u2-trunk-wire-20261225-1900.tgz 985fd935（14/14 绿，beta 锁队列末）；原包 FAIL 勿推。
- kaggle-window ready（U1 93ef310e + U2 fba93158 包绿待登记，非 beta 载荷，单独销账）。
blocked 2 件（cutover-single-writer、colab-build）不堵 DRAIN，但 CUTOVER 前须有 go/no-go 句柄，不得默认通过。

**存量总账（防双计）**：非终态 65（push-queue）+ 未登记约 13（task-table：retention1+queue13 四件+storage8+trunk1，扣与 queued 重叠待核）
+ evidence_green 93 待分档 + merged_S3 152 待 ancestry 销账。FREEZE 条件 = 上述四类全部有终态或最后一班席位，且双计件（successor/原包、combined 两包、c5/c8 两路）各只剩一件。

## 2. FREEZE 动作清单（前置全过后，单写者一次执行）

- [ ] broker 对 bridge beta 的 ref_allow 写入关闭：session/merge session 推 beta 一律 403+告警（403 频发自动关对应开关）。
- [ ] 新派 session 基线切 main；任务书模板、keeper 指令、executor 指南中的 beta 基线同批改掉（grep `beta` 基线字样清零，历史文件名除外）。
- [ ] 在飞且以 beta 为基线的 session 逐件登记：能 rebase 到 main 的 rebase；不能的进 DRAIN 窗口最后一班；窗口外未结算按僵尸规则判（>24h），不阻塞切换，但须留 manifest 行。
- [ ] push-queue/task-table 冻结快照存档（sha256 + 时间），此后新货只进 trunk queue，beta 队列只许销账不许新增。
- [ ] dash/keeper 指标口径同批摘 beta（防对已删支报假红）：删「beta 领先 main」，换 queue 深度+最老龄、main 未部署领先、已合 main 未删+最老龄、保护集条数（应=1）。
- [ ] CNB 触发集核清：只建 main，beta 触发配置逐项核删（删前记录原配置供回滚）。
- [ ] 冻结窗口选低派发时段，窗口内 bridge 只收 P0 session；任一时刻只许一仓 FREEZE→CUTOVER。

## 3. ancestry 对账步骤（单写者，守控制面禁令）

禁令先行：控制面禁 `fetch/clone/pull --no-filter`、`--unshallow`、`git log/rev-list --find-object`、批量逐文件 blob 比对；
只用 `ls-remote` + 本地已有对象；全量比对放有全量 clone 的租约上，单分支显式 refspec `tree:0` fetch。

1. **钉真头**：单路低频 `git ls-remote` 取 beta/main 两头，与 task-table（1f241bc）、push-queue（1623a80f / 0d53f7f9）、
   PR#102（7a2ebefc）逐一对账；不一致以 ls-remote 为准回写两表并注明来源时刻，陈旧「发车/probe」字段同批刷新或删除。
2. **祖先判定**：在全量 clone（租约侧）或 GitHub compare/PR 页核：`main` 是否 `beta` 祖先、`deployed_sha=8ab88d2` 是否 main 祖先。
   非祖先（分叉）→ 先查 main 独有提交来源（PR 合并/squash），manifest 单列，禁止强推抹平。
3. **beta 独有清单**：`rev-list beta ^main` 全量列表按来源归组（源 session 支/PR/train/无来源），逐组分档：
   A 已在 main（祖先/等价，无载荷）/ B 有效载荷（进最后一班）/ C 已 supersede 或明确放弃（附指向）/ D docs 叙事（直入 main 后删源）/ E 不明（**E 档清零才许 FREEZE**）。
4. **squash 等价核**：merged_S3 152 件的 `beta_merge` 提交逐件验是否为 main 祖先；squash 形态下祖先不成立时，
   以 DB 登记的 squash 映射 + tree diff / patch-id 等价为准，不靠祖先关系误判（已合未删 SLA ≤2h 的判定同口径）。
   无 beta_merge 句柄的 merged 件（如 dash21+win32+storage23、Loop K-L、tasks-shadow-fix）单列补句柄或降 E 档。
5. **evidence_green 93 分档**：逐件与 B 档/queued/successor 对照，标入班/归档（附指向）/放弃（附裁决人）；无指向不许归档。
6. **manifest 落账**：每组一行（组 id / 提交范围 / 档 / 处置 / owner / 截止 / 验收句柄），manifest 与两表快照同存；
   对账结论 PASS/FAIL/UNKNOWN 三值，UNKNOWN 不进 FREEZE、不勾 PLAN。
7. **DRAIN 最后一班**：以 main 为基组 `train-candidate/<id>`，只装 B 档 + §1.1 queued（依赖序 epoch→wire6）；
   整树 build/vet/关键 smoke + canary 两门（回归门红自动回滚指针、验收门红只重开 change、UNKNOWN 永不滚不推进）；
   绿 → broker CAS FF main（expected_main_head 不符即重组，禁强推）→ 部署指针钉 SHA+digest 推进 → 回测记录。
   红 → 二分踢组，踢出组回 PLAN 以 main 为基重派 session，不许为赶切换降门。C/E 档不进 train。
8. **CUTOVER 留痕**：broker 给 beta 头打 `archive/beta-<YYYYMMDD>` tag（broker 独占写、不可变、保留 ≥90 天），
   manifest+tag+head 写 branch_deletions 审计；beta 转只读，ref_allow 中 beta 彻底移除；此后 queue 目标 = main。

## 4. 删 beta 前置（全过才删，缺一停仓不抢跑）

**12 门（定版，逐项真行证据，非文档自述）**：
①组合门真行（含真红批被踢）②部署指针解耦+手工两班 ③canary 两门 ④flag 注册表+清理 session
⑤delete-merged 上线 ⑥broker 权限+直推被拒探针 ⑦声明式容器规格 ⑧7636 schema 防撞
⑨7645 owner 五表真行 ⑩基线祖先核清（§3 步骤 1–2 句柄）⑪三回滚演练（坏镜像/坏组合/revert，真路径+两段计时）
⑫背压度量入 DB。
现状（本地证据）：①⑪ FAIL（12-24 feasibility），trunk-wire successor 未合入部署、生产真行 UNKNOWN；
其余门本地无真行句柄者一律按未过计，不引用旧结论。

**DRAIN 专属前置**：
- [ ] §1 四类存量全终态：非终态 65 清零（或转 trunk queue 有句柄）、未登记件登记/放弃、evidence_green 93 分档完、merged_S3 152 ancestry 销账完；双计件只剩一件。
- [ ] manifest E 档 = 0，B 档全部进最后一班且 FF main + 部署钉推进 + 回测 PASS（FAIL 重开、UNKNOWN 不算过）。
- [ ] archive tag 已打且 tag 头 = beta 头（ls-remote 实测），branch_deletions 审计行存在。
- [ ] OBSERVE 满一个完整发车周期（lease 轮转+canary），无回滚需求、无 session 误推 beta 告警未清。
- [ ] 保护集 = main 一条（ruleset 禁强推/禁删、push 仅 broker 受信身份）；beta/crawl/backup 保护条目同批删除，dash 显示每仓恰一条。
- [ ] ref_allow 终局集生效：`beta/crawl/backup/investigate/report/audit/probe/merge` 新建即拒（探针实测 403+告警）。
- [ ] CNB 触发集只剩 main；keeper/PLAN/dash 中 beta 条文已摘或改 trunk 口径。
- [ ] 删除走 broker propose→execute 两阶段、head 锁定 archive tag 同头才删；restore 演练先行（按审计恢复 archive tag 指向）。
- [ ] 完成定义：状态=SINGLE、beta 支不存在（ls-remote 实测）、queue 直落 main 至少一班真实载荷 FF+close 删支+部署钉推进+回测 PASS。
      五仓全 SINGLE 前汇报口径「N/5 仓 SINGLE」，不报「已转 trunk」；第五仓 SINGLE 后删 broker DUAL 代码路径与 beta 配置。

## 5. 回滚（分层，预先写死）

| 阶段 | 触发 | 动作 | 禁止 |
|---|---|---|---|
| FREEZE 前对账 FAIL/UNKNOWN | head 对不上、E 档不清、12 门未齐 | 不冻结，manifest 作废重盘；存量继续走 beta 班次 | 带 UNKNOWN 冻结 |
| FREEZE/DRAIN 中最后一班红 | 组合门/canary 回归红 | 二分踢组回 PLAN（main 基线重派）；部署指针退 prev_live_sha+旧 digest，main 不动 | 降门赶切换、强推 main |
| OBSERVE 前失败 | 误推告警不清、canary 持续红 | 状态退回 DUAL、beta 解冻（ref_allow 恢复写入）、manifest 作废重盘 | 半冻结状态长期挂起 |
| CUTOVER 后失败 | 生产回归、真行 FAIL | 部署指针回退 archive tag 对应镜像；revert/fix-forward 短支过 queue 修 main（同一 queue 不免门、不改写历史） | **复活 beta 工作流** |
| SINGLE 后考古 | 需查 beta 载荷 | broker restore 按审计恢复 `archive/*` tag 指向 | 恢复 beta 名、重开 ref_allow beta |
| 坏镜像（任意阶段） | canary 硬信号红 / 软信号 ≥2 红+重试确认 | 自动退部署指针到最后 PASS SHA 先止血，冻结新部署，批成员二分定位；24h 内滚 ≥2 次冻结自动部署升人 | UNKNOWN 触发回滚或推进指针 |
| 验收门红 | 变更级真行 FAIL | 只 REOPENED 对应 change/任务 | 触发部署回滚（两门不串） |
| 不可逆面 | DB 迁移/外部副作用已执行 | expand-contract + flag 关停兜底；含不可逆迁移的批组合门须先验 down/前滚脚本 | 指望 revert 撤销副作用 |

回滚不依赖 CNB 重建：指针退回上一钉住镜像（本地保留或可拉取）；CNB 额度（本地旧口径余 1.75/160，须复核）不足时
最后一班与回滚镜像拉取优先于新班次，绑预算/降核 owner=用户，未决前 DRAIN 班次排期按 NO-GO 计。

## 6. owner 与下一步（唯一负责人）

- 对账+manifest（§3 步骤 1–6）：merge 侧聊 1de7a1ef（beta 锁持有者）单写者执行，keeper 监督；
  截止以 task-table bottleneck-train-a7 现行截止 2026-12-25 19:30 为准，逾期回 ready 换 owner，不静默顺延。
- held_red bisect 5 二值：increment/cas 归 U2 d847、payment 归 folder30 session、cnb-fix 裁决归主会话。
- 12 门真行：trunk-wire successor 合入部署后喂生产真行判读，未过不 FREEZE。
- 本文件只产清单，未改 push-queue/task-table，未 SSH、未推仓；所有 head/ancestry 结论待 §3 步骤 1 实测后回填。
