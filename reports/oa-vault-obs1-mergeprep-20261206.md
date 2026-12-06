# one-agent vault+OBS-1 收口合入准备（OA-VAULT-OBS1-MERGEPREP）
# 状态：终稿（分段推送：骨架→seg1→seg2→seg3→seg4，终稿标记见文末）

- 任务分支：prep/oa-vault-obs1-mergeprep-20261206（分支-only，禁写 main、禁部署、禁本地打包）
- 显式远端：https://github.com/stickland1101/one-agent
- 基线（Gate0 ls-remote rc=0）：main=cbf8b43d4d89d7f351197ee6c44913e4a10483d5；prep/oa-vault-obs1-closeout-20261206=684f367cfc96e8810985e467a9073fb34302557b
- 背景引用：生产面复验 3709 OA-VAULT-OBS1-PROD-PASS；收口准备 3741 OA-VAULT-OBS1-CLOSEOUT-DONE（branch prep/oa-vault-obs1-closeout-20261206 @684f367c，main 全程 cbf8b43d）
- 实际后端/主机：hostname=76ba248c8f1c；PI_MODEL=stealth/tinsel-alpha；PI_PROVIDER=gptload；harness=pi
- Gate0：mkdir -p ~/.config/git 后从 /work/credstage/.git-credentials 复制至 ~/.config/git/credentials；git ls-remote 显式远端 rc=0；独占克隆 /work/oa-mergeprep-20261206，tree porcelain=0

## seg1 现 main 回读、主头漂移与在飞文件面交叉（实测 2026-12-06T03:11Z ls-remote/fetch）

| 面 | 实测值 | 判定 |
|---|---|---|
| 现 main | `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`，树 `e23278c73938dd8240b94e4479e7c1062867a1fc` | 与 3741 时点逐值同，**主头漂移=0** |
| closeout | `prep/oa-vault-obs1-closeout-20261206=684f367cfc96e8810985e467a9073fb34302557b`，树 `c5fa391e7e3926366b4202b2cb8b47d5b27e4dfd`；`merge-base(main,closeout)=main` 本身（closeout 为 main 后代，`--is-ancestor` rc=0） | 合入形态=后代四路，预期干净（seg4 演练证） |
| Q1 合入准备 3743 | `mergeprep/oa-gapq1-20261206=c9f04247775ab99bf5a6f3d3f2b6aa2c0ccabd6b`（基点即 `cbf8b43`）；源 `feat/oa-gap-q1@5e406bf`（基 `c0b5e22`）、复验 `verify/oa-gap-q1@bcbc5f2` PASS | 在飞，文件面见下；merge-tree(main×候选) rc=0 树 `db2f4de5…` |
| P1 后复验 3751 | `verify/oa-p1-postmerge-20261206=8813223690ab246551426ce45a5b1f9d6d582ff4`（基 `cbf8b43`）；lane 内由 seg0 `4f8b5e0` 推进至 seg1 `8813223`（D2 定向 18/18、双侧全量 5508d80 640/639/0/1 vs cbf8b43 645/644/0/1、失败/skip 对称差 ∅，seg2–4 待填） | 在飞（reports-only 面）；其计数为双侧口径现行基线锚（645 面） |
| lane 内在飞头漂移 | Q5 `f618255→d77171f`（seg1a 代码面落地）、P1 verify `4f8b5e0→8813223` 于本 lane 03:05–03:11Z 间推进；main/closeout/Q1候选/Q4/Q6 头未动 | 登记「在飞头持续漂移」：合入刀须以动手时刻 ls-remote 为准重跑 merge-tree，本报告为 03:11Z 快照 |

文件面交叉总表（`git diff --name-status merge-base...branch` 与 `merge-tree --write-tree` 本 lane 实测）：

| 分支（tip） | 对现 main 文件面 | 与 closeout 交集 | merge-tree 要案 |
|---|---|---|---|
| closeout `684f367` | 仅 A `reports/oa-vault-obs1-closeout-20261206.md` + A evidence 15 文件（seg2） | — | main×closeout rc=0 树 `c5fa391e…` |
| Q1 候选 `c9f0424` | A `src/agent/generationTools.ts`、A 报告 2、M `src/agent/turn.ts`、M `src/app/wave3-app.tsx`、测试 A/M/A 共 3 | ∅ | closeout×候选 rc=0 树 `c643edab…` |
| P1 verify `8813223` | 仅 A `reports/oa-p1-postmerge-20261206.md` + A evidence 9 文件 | ∅ | main×verify rc=0 树 `68674408…`；closeout×verify rc=0 |
| Q4 `d6abab6`（基 `c0b5e22`） | M `src/agent/turn.ts`、M `src/app/wave3-app.tsx`、A 测试 3、A 报告 | ∅ 文件交集 | main×Q4 **rc=1 仅 `wave3-app.tsx`**（135/496 两组，对 P1R 面）；候选×Q4 rc=1 `turn.ts`+`wave3-app.tsx` |
| Q5 `d77171f`（基 `5508d80`，seg1a） | M `turn.ts`、M `src/providers/settings.ts`、M `src/session/manager.ts`、A 报告（wave3 接线尚未落地） | ∅ | main×Q5 rc=0；候选×Q5 **rc=1 仅 `turn.ts`**（66–84 单 hunk）；Q4×Q5 rc=1 仅 `turn.ts`（143–277 单 hunk） |
| Q6 `d05e326`（基 `5508d80`，seg3） | M `wave3-app.tsx`、`session-history-wiring.ts`、`compaction/entries.ts`、`session/manager.ts`、`ui/SessionTree.tsx`、A `session/sessionActions.ts`、测试 3 | ∅ | main×Q6、候选×Q6、Q4×Q6、Q5×Q6 两两 rc=0（旧基口径）；对 Q1 合入后新 main 的 wave3 面须在 Q6 合入刀重跑，本轮 rc=0 不预支 |

### turn.ts 同行协调面逐项登记（对现 main `turn.ts` blob `69b9f8c`，98 行）

现 main 形状：`GenerationTurnInput` 尾为 `tools?`（:40），`runGenerationTurn` 中 `const tools`（:46）、`thinkingLevel:"off"`（:67）、config 字面量无 `prepareNextTurn`（:75–85）。

| # | 协调点 | Q1 候选 | Q4 | Q5（seg1a 实测） | Q6 | 处置口径（合入刀） |
|---|---|---|---|---|---|---|
| T1 | `GenerationTurnInput` 尾插入同一点（`tools?` 后加可选字段） | 加 `getTools?` | 加 `queues?/compaction?/onCompaction?` | 加 `thinkingLevel?/onThinkingLevelResolved?` | 不碰 `turn.ts`（零改动） | 文本冲突必现、语义可并存：**字段并集**，禁整文件取舍；任一单合后其余在飞分支先 rebase 再合 |
| T2 | `prepareNextTurn` 单槽位语义冲突（真冲突） | `getTools` 在时 `config.prepareNextTurn=` 做工具签名刷新并更新 `agent.state.tools` | `compaction` 在时 config 字面量内 `prepareNextTurn` 做 compaction 检查（after-tool/before-assistant） | 不设 | 不碰 | 朴素自动合并（merge-tree 树实测）：Q4 字面量值先在、Q1 随后赋值覆盖，**Q4 在环 compaction 被静默丢弃**。合入刀必须写**单一复合 `prepareNextTurn`**：同次调用先按签名刷新 tools（变则更新 `toolSignature`/`agent.state.tools`），再对刷新后 context 做 compaction 检查，返回 `{messages:压缩后, tools:刷新后}` 并触发 `onCompaction`；时序留定向用例钉住（seg3） |
| T3 | `tools` 变量形状 | `const tools`→`let tools=adaptAll(getTools??tools)`+`signatureOf` | 消费外层 `tools` 于其 prepareNextTurn 返回与 overflow-retry 的 `agentLoopContinue({tools})` | 不改 | 不碰 | T2 复合时 overflow-retry 须用刷新后 `tools` 变量；合入后回读确认仍为 `let` 单一声明，禁双声明各行其是 |
| T4 | `thinkingLevel:"off"` 同行 | 保持字面（移至 :81） | 保持字面（移至 :269） | 替换为 `thinkingResolution.resolved`（无入参恒 `off`，与 Q4 无入参口径兼容） | 不碰 | 自动合并该行已为 Q5 形（候选×Q5 树实测）；Q5 在 Q1/Q4 后合时仅核该行未被回退 |
| T5 | import 面 | 不加新 import | 加 `agentLoopContinue`、`AgentQueues`、compaction 库 4 组 | 加 `clamp/getSupportedThinkingLevels`、`ModelThinkingLevel` | 不碰 turn.ts；其 `compaction/entries.ts` 仅加 `SESSION_ENTRY_TYPES` 导出（与 Q4 消费面无同行） | import 区自动合并可并存（Q4×Q5 树无冲突标记）；合入刀清重复/未用并跑 typecheck |
| T6 | `messages` const→let（slice） | 不改 | pre-turn compaction 需 `let`+`.slice()` | 不改 | 不碰 | 归 Q4 单方面，与 T2 复合无耦合 |
| T7 | `wave3-app.tsx` 发送点连带面（turn.ts 之外） | 装配 `getGenerationTools` 传 `getTools` | 传 `queues/compaction/onCompaction` + busy/steer 改线 | wave3 选择面未落地（现仅 settings 字段+turn 入参） | 会话行导出/树动作+转录按叶投影 | wave3 为最高碰撞文件：候选×Q4 共 6 组标记、main×Q4 2 组（对 P1R）。合入序见 seg3，逐组人工并集，禁整文件 ours/theirs |


## seg2 closeout 逐文件 diff、合入文件面与禁区、生产面只读核对（本 lane 实测 2026-12-06T03:07Z）

`git diff --stat/--name-status origin/main...origin/prep/oa-vault-obs1-closeout-20261206` 实测：16 文件、+274 行（文本 260+14）、`src/tests/worker/public/scripts` 变更文件数 **0**；closeout 6 提交（`8a627de` seg0…`684f367` seg3）全为 docs/evidence，无一代码提交。merge-base 即现 main，故三点/两点 diff 逐值相同。

### 逐文件面（合入时须逐一对齐，blob 以 ls-tree 回读）

| # | 路径 | B | blob 前缀 | 合入校验 |
|---|---|---|---|---|
| 1 | `reports/oa-vault-obs1-closeout-20261206.md` | 26,927 | `69e6868d` | 终判 `OA-VAULT-OBS1-CLOSEOUT-DONE` 在文末；合入树中该文件须与此 blob 逐字节同（除合入刀追加漂移注记外） |
| 2 | `reports/evidence-oa-vault-obs1-closeout-20261206/screenshots.sha256` | 1,249 | `692f5032` | 14 行 sha256 清单，相对路径以 screenshots 目录为基 |
| 3–16 | `…/screenshots/01-initial.png` … `14-cleaned-initial-again.png` | 41,375–70,886 | 见 closeout seg2b 表 | `03` 与 `06` 同 blob `0db81dfa`（同图同 sha `ba30e43a…`，解锁态两面）；其余 12 图 blob 互异。合入后在合入树跑 `sha256sum -c ../screenshots.sha256` 须 14/14 OK（本 lane seg4 已在演练树实跑） |

文件面归类：文本报告 1 + sha 清单 1 + PNG 14 = 16。无源码面、无测试面、无 bundle 面、无 worker 面——合入 diff 的任何 `src/`/`tests/` 行即判越界（见禁区）。

### 合入文件面（可合）vs 禁区（禁合/禁碰）

可合（串行单 main 写者，序见 seg3）：closeout 上述 16 文件；其后两份 verify 报告单文件（`verify/oa-vault-prod-rerun2-20261206@919c0af:reports/oa-vault-prod-rerun2-20261206.md` 13,703 B、`verify/oa-vault-obs1-prod-rerun2-20261206@7b3651e:reports/oa-vault-obs1-prod-rerun2-20261206.md` 13,312 B，均对 `cbf8b43` merge-tree rc=0、树 `f4536b0…`/`da4eb07…`）；P1 verify 3751 终稿（其 seg2–4 完成后，reports-only 10 文件面，当前 tip `8813223` 仅 seg1）。

禁区（本合入任务书内一律禁）：`merge/oa-p1-merge-20261206@bceb063`（seg0-only，已被 relay 取代，closeout R5c）；部署前旧尝试 `verify/oa-vault-obs1-prod-rerun-20261206` seg0 支；任何 `src/**`/`tests/**`/`worker/**`/`public/assets/**` 顺带变更（尤其 `wave3-app.tsx`、`turn.ts`、`settings.ts`——vault 写路径与 OBS-1 代码已在 main `cbf8b43` 祖先链内，见 closeout E5，本次合入只带证据不带代码）；同名路径双加（合入前 `git ls-tree main -- reports/oa-vault-obs1-closeout-20261206.md reports/oa-vault-prod-rerun2-20261206.md reports/oa-vault-obs1-prod-rerun2-20261206.md` 须皆空）。

### 生产面只读核对清单（本 lane GET-only 实测，https://agent.stickland.top，2026-12-06T03:07:46–54Z，curl）

| # | 核对面 | 请求 | 实测 | 与 closeout seg2b（02:35Z）对位 |
|---|---|---|---|---|
| P1 | 入口 | `GET /` | 200，3,263 B，标题 `one agent · 浏览器里的个人智能体`，etag `e41b9a5c…`（与 closeout bundle etag 同源）、入口 `assets/wave3-app-Dijh9RIt.js`+`assets/pi-logger-c5fd8d090d.js` | 同名同面 |
| P2 | 线上 bundle 身份 | `GET /assets/wave3-app-Dijh9RIt.js` | 200，1,053,776 B，sha256 `8160499f6319dd769b1d5eb3ce7a1d70270d523ace70de177be69b1643c3f6bd` | 逐值同（`8160499f…3f6bd`） |
| P3 | vault 标记组（bundle 内计数） | 本地 grep -o（上行下载件） | `VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1、`credential resolution failed`=1、`UNKNOWN_KEY`=5、`VAULT_LOCKED`=2 | 与 closeout seg2b 逐值同 |
| P4 | P1 标记组 | 同上 | `__piSubUsageSinkAttached`=1、`legacy-sub-`=2、`__piSubRuntime`=1、`generation-stop`=4 | P1 三标记逐值同（`generation-stop` 为本 lane 补计，closeout 未列此项） |
| P5 | 旧 bundle exit | `GET /assets/wave3-app-wVuegqX5.js` | **404** | 同（入口已切换、非双活） |
| P6 | 深色面在线 | `GET /container` `/lab` | 均 200（19,103 B / 31,068 B）；均含 `localStorage.getItem('oa-theme')` boot×1；`--oa-` 引用 74 / 107；`PLAN.md` 计数 0 | 与 closeout/3705 值逐一同 |

### NOT-TESTED 边界（本 lane 如实标注，不以引用充实测）

| 面 | 本 lane | 依据/归属 |
|---|---|---|
| `POST /api/proxy` 哨兵 401、`POST /api/logs/ingest` probe 200 | **NOT-TESTED**（GET-only 纪律，含 ingest 写面） | closeout seg2b curl 等价实测（02:35Z 401 `new_api_error` / ingest `written=1`）+ 3709 浏览器面引证；合入后第 6 步由复验刀重跑（seg3 清单 B 面） |
| 浏览器 vault 真任务（创建/锁定/错口令/解锁）、Stop/Retry、IDB 双条目、console/network、PLAN DOM 九词条 | **NOT-TESTED**（本租约无 agent-browser，未装） | closeout seg2a（02:29–02:34Z，session `oa-vault-closeout`，14 图）+ 3709 五面 PASS 引证；合入后第 6 步清单 A 面（seg3）要求新部署上重跑 |
| 真实密钥生成成功、真实长流中途 Stop 部分文本 | **NOT-TESTED**（禁写生产密钥） | closeout R2/R3 保留项，仅真实凭据 lane 可验，哨兵面不替代 |
| 本地构建与线上 bundle 逐字节 cmp | **NOT-TESTED**（本任务禁本地打包） | closeout seg2b 已证 `main@cbf8b43`+reports 树构建同名同 sha；reports-only 合入不改变构建面，合入刀在部署后以线上 sha 对位（seg3） |
| 全套件双侧 | **NOT-TESTED**（本 lane 只跑定向，见 seg4） | 3751 seg1 已给出 5508 vs cbf 双侧数（645 面）；本合入的双侧口径写 seg3，执行归合入刀 |


## seg3 合入任务书（合入序 / 双侧回测口径 / 合入后第6步 / 串行序与 turn.ts 协调）

执行者：后续合入刀（单一 main 写者串行执行）。本 lane 只成书、不合 main、不部署。合入对象终稿 HEAD 以各分支动手时刻 `ls-remote` 为准（seg1 快照：closeout `684f367`、Q1 候选 `c9f0424`、Q4 `d6abab6`、Q5 `d77171f`、Q6 `d05e326`、P1 verify `8813223`，main `cbf8b43`）。

### 合入序（串行唯一 main 写者）

| 步 | 对象 | 前置/形态 | 冲突预期（本 lane 实测） |
|---|---|---|---|
| S1 | closeout `684f367` 16 文件 | `--no-ff` 合入；合入 diff 须恰 seg2 的 16 文件、`src/tests` 零行 | main 为其祖先，rc=0（seg4 演练：合并树=c5fa391e） |
| S2 | verify 报告 3697 `919c0af`、3709 `7b3651e` | 各单文件 `reports/oa-vault-prod-rerun2-20261206.md`、`reports/oa-vault-obs1-prod-rerun2-20261206.md`（先 3697 后 3709 或任意序） | 对 cbf 均 rc=0；合入前 ls-tree 验同名路径未被占用 |
| S3 | P1 后复验 3751 终稿（`verify/oa-p1-postmerge-20261206`） | **须先于任何代码合入触发的新部署完成其 seg2–4**（其 verdict 锚 = cbf/Dijh9RIt；现 seg1 已完、seg2–4 待填）；若主头先行推进代码面，3751 写者须改判为对新主头复验并重跑 seg1 双侧，不得沿用 cbf 结论冒充新面。终稿 reports-only 合入 | 当前文件面与 S1/S2 零交集，rc=0 |
| S4 | Q1 代码合入（候选 `mergeprep/oa-gapq1-20261206`，§其 mergeprep seg2 双侧对账须先落终稿） | 候选已在 cbf 基上重放（预测树 `db2f4de5…`）；合入前对当时 main 重跑 merge-tree + 等价性（树差仅其 mergeprep 报告） | 当前口径 rc=0；唯一交叠 wave3 与 main P1 面 hunk 不交（其 seg1 已证） |
| S5 | Q6 代码合入（`feat/oa-gap-q6`，须先有其 DONE 终判+合入准备） | 先 rebase 到含 Q1 的新 main；重跑 wave3 名单与 `session/manager.ts`×Q5 在飞面 | 旧基两两 rc=0 不预支；以 rebase 后 merge-tree 为准 |
| S6 | Q5 代码合入（`feat/oa-gap-q5`，须先 DONE+定向 runner 定名） | rebase 到当时 main；T1 字段并集、T4 行核、settings 面与 vault-keyfix 既有字段共存核 | 已知冲突仅 T1 两处单 hunk（对 Q1/Q4 各一） |
| S7 | Q4 代码合入（`feat/oa-gap-q4`，须先有合入准备） | **最后合**（turn 最重）；T1 三方并集、**T2 单一复合 prepareNextTurn 必写**、T7 wave3 逐组并集；overflow-retry 用刷新后 tools | 已知：main×Q4 wave3 2 组、Q1×Q4 turn 1 组+wave3 6 组（markers 实测），逐组登记处置，禁静默 ours/theirs |
| — | Q2/Q3 等其余差距队列 | 不在本序内逐一裁定；登记 Q1 mergeprep §1.4 已证 Q3 与 Q1 在 wave3 有真实语义交叠（静态 fileTools vs 动态装配），**Q3 必须在 Q1 之后 rebase**，其合入刀另立任务书引用本节 T 表 | — |

每步通用门（缺一停）：动手前 ls-remote.main 与预测基一致（不一致先对候选 merge-tree 复核并更新预测树）；候选 rebase/重放逐提交登记、冲突逐 hunk 人工处置；双侧回测（下节）全绿才许推 main；推后 ls-remote 回读 main 头 + 生产 bundle 对位（新旧名/sha/标记组归属到该主头）；回滚点冻结 = 合入前 main 头 + 候选 tip + merge-tree 结果树，代码合入回滚用 `git revert -m 1 <merge>` 后重新部署对位，reports-only 回滚同法。

### 双侧回测口径（每代码步必跑；S1/S2/S3 reports-only 步从简但不得免定向）

- 同跑器 `tests/run_oa_wave3_full_suite.sh`、同 Node v22.23.4、隔离 OUT（两侧独立构建目录）；`package.json`/`package-lock.json` blob 三侧不一致则禁止共用 node_modules，逐侧 `npm ci --ignore-scripts`。
- 对账对象：基线侧 = 合入前 main（S4 起逐级滚动基线），候选侧 = 合入树（演练工作树，先合后测序：merge-tree/本地合入→双侧→推 main）。
- 三判据（逐名解析 TAP）：**失败集对称差=0**、**skip 集对称差=0**、only_base=∅；only_cand 须逐名归属为该刀新增测试且计数吻合，无未登记新增。现行锚：cbf8b43 = 645/644/0/1（3751 seg1 实测，基线轮日志完整性注记从其报告）；S1–S3 后计数应不变（零新测试）。
- 两侧 `npm run typecheck:app` 均 rc=0。
- 定向面清单（vault+OBS-1 本序必跑，合入树上）：`run_oa_vault_providerkey_write.sh`（K1–K9，9）、`run_oa_vault_write_contract.sh`（15）、`run_oa_secret_vault_wiring.sh`（10）、`run_oa_secret_vault_14c2.sh`、`run_oa_vault_init.sh`、`run_oa_obs1_stopretry_20261205.sh`（1，含 SR Stop/Retry）；S1 另加 `sha256sum -c` 14/14 与 `git diff main...HEAD --stat -- src tests worker public` 为空的机械自证。逐代码步追加本刀 runner：Q1 `run_oa_gap_q1_generation_tools.sh`(9)+i1 wiring；Q4 `run_oa_gap_q4_20261206.sh`(10，含 SR 回归)+queues/replay/masking/compaction/composer 相关集；Q5 以其 DONE 报告定名 runner（现无，不得冒领）；Q6 `run_oa_gap_q6_session_actions.sh`(25)。

### 合入后第6步清单（每代码步部署后执行；reports-only 步执行 B 面+C 面快照）

**A. 前端 agent-browser 真任务**（先 `skills get core` 再 `skills get dogfood`，新 session/profile，headless；哨兵值仅临时 600 文件、截图必须 password 掩码面）：vault 创建→`已解锁·空闲 15 分钟自动锁定`→立即锁定→错口令保持 locked（`口令错误`）→正确解锁→锁定态发送 `VAULT_LOCKED` 且无新增 proxy 条目；纯 UI 填哨兵 provider key→IDB `one-agent-idb/kv` entry hex 解码核 `OA_PROVIDER_API_KEY`+`OA_VAULT_VERIFIER` 且 `localStorage` 哨兵检 false；发送轮 streaming 内同回反复点 Stop（空转窗注记 closeout R3）落`已停止生成`；401 终态核 `UNKNOWN_KEY=false` 后点 Retry→新 request id 再 401；收尾 console/errors 0 字节、network 无 ERR（4xx 仅哨兵 proxy 401 且 request id 对位，R1 分栏表述）、PLAN 已删词条（含 `技能`/`search-overlay` DOM）全 false、清 IDB/localStorage 后 reload `首次设置` 重现；截图逐张登记 sha256。
**B. 后端 API 面**：`GET /` 200 入口名/sha 与合入树本地构建预期对位（禁本地打包的合入刀改为：以部署构建产物 sha 回读 + 标记组计数归属，不在本机全量构建）；`POST /api/proxy`（哨兵 Bearer，形态依 closeout seg2b）预期 401 `Invalid token (new_api_error)` 而非 400/404/502；`POST /api/logs/ingest` 标注 probe 预期 200 `written>=1` 或以本轮浏览器 ingest 全 200 替代；`GET /container`、`/lab` 200 + theme boot + `--oa-` 计数复核；旧 bundle 名预期 404（名变更时）。工具面无 API Testing MCP 时以 curl 等价请求并在报告明示实际工具（closeout seg2b 口径）。
**C. 切换窗归属**：测窗内入口名一旦切换，记录起止双值并按标记组（vault 组/P1 组/Q1 `assembleGenerationTools`/Q4 `prepareNextTurn`·`overflow-recovery`）逐组计数归属到具体主头，禁混判单一份结论。
**D. NOT-TESTED 保留**：真实密钥生成成功、真实长流中途 Stop 部分文本仅真实凭据 lane 验（判据：非 401 完成文本/流中部分文本），任何一步不得以哨兵面替代宣称。

### 串行序与 turn.ts 协调处置（汇总 seg1 T1–T7 到执行序）

唯一 main 写者、逐刀「rebase→merge-tree→本地合入演练→双侧+定向→推 main→ls-remote 回读→部署对位→第6步」闭环后才开下一刀；T1 字段并集在 S4（Q1 落 `getTools?`）→S6（Q5 并 `thinkingLevel?` 两字段）→S7（Q4 并 `queues?/compaction?/onCompaction?`）逐级长大，每级回读 `GenerationTurnInput` 尾段全集；T2 复合只在 S7 写就复合合并代码并以「工具签名变+compaction 命中同回合」新定向用例钉住后方许合入（无此用例 Q4 不合）；Q6（S5）全程不碰 turn.ts，其与 turn 的唯一连带是 wave3 转录投影面，须在 S5 的 wave3 处置中与 Q1 装配面并集。任一在飞分支头在等待期漂移（seg1 已见 Q5/P1 lane 内推进），其合入刀以新头重跑本节全门，不得沿用本报告 03:11Z 快照的 rc 结论。


## seg4 本地 merge 演练、定向校验、冲突总登记与终判

### 4.1 演练方法与结果（本 lane 实测，演练提交不推远端、不合 main）

独立 worktree `/work/oa-mergeprep-rehearse`（自 `origin/main@cbf8b43` detached）：`git merge --no-ff --no-commit origin/prep/oa-vault-obs1-closeout-20261206` → **rc=0，Automatic merge went well，零冲突**；暂存面恰 16 文件（seg2 表）、`git diff --cached -- src tests worker public scripts` 为空；本地演练合并提交 `3b4051c`（仅存本地 reflog 面，**未推任何远端refs**），其树 `c5fa391e7e3926366b4202b2cb8b47d5b27e4dfd` **与 closeout 树逐值同**（后代合入的必然结果，恰证无第二来源改动混入）。演练后该 worktree 已 `git worktree remove --force` 拆除，本报告分支工作树 porcelain=0。

### 4.2 定向校验（演练合入树上实跑；`npm ci --ignore-scripts` 273 包 rc=0，未跑构建/打包脚本）

| 校验 | 结果 |
|---|---|
| `sha256sum -c …/screenshots.sha256`（screenshots 目录下） | **14/14 OK，rc=0**（03/06 同 sha 同面，并存登记） |
| `npm run typecheck:app` | **rc=0**，无诊断输出 |
| `bash tests/run_oa_vault_providerkey_write.sh` | **9/9 pass，fail 0**（K1–K9 含错口令拒、空 vault `NO_VERIFIER`、损坏 index 拒解锁） |
| `bash tests/run_oa_vault_write_contract.sh` | **15/15 pass，fail 0** |
| `bash tests/run_oa_secret_vault_wiring.sh` | **10/10 pass，fail 0，rc=0**（pipefail 直截） |
| `bash tests/run_oa_obs1_stopretry_20261205.sh` | **1/1 pass，fail 0，rc=0**（Stop 落部分文本 + Retry 同快照重发） |

逻辑注记：演练树 `src/tests` blob 与 main 逐值同（reports-only），故上述定向结果同为现 main 基线面；合入刀仍须按 seg3 在合入树上重跑全套件双侧（对称差=0），本 lane 未跑全量（NOT-TESTED，seg2 表）。

### 4.3 冲突逐项总登记（本 lane merge-tree 全量实测面）

| 对 | rc | 冲突文件/hunk | 本任务书处置 |
|---|---|---|---|
| main × closeout | 0 | ∅ | S1 直接合入（演练已证） |
| closeout × Q1 候选 / × P1 verify / × Q6 / × Q5(seg1a) | 0 | ∅ | 文件面不交，序任意 |
| main × Q6 / main × Q5(03:16 头) / × P1 verify | 0 | ∅ | 各自合入刀仍须 rebase 后重跑 |
| main × Q4 | 1 | `wave3-app.tsx` 2 组（对 P1R 面） | S7 由 Q4 合入刀逐组并集 |
| Q1 候选 × Q4 | 1 | `turn.ts` 1 组（T1+T2 同区）+ `wave3-app.tsx` 6 组 | S7：T1 并集 + T2 复合 prepareNextTurn（禁用朴素自动合并结果）+ T7 逐组并集 |
| Q1 候选 × Q5(03:16 头 `5c22e57`) | 1 | `turn.ts` 1 组（T1）+ `wave3-app.tsx` 1 组（runGenerationTurn 传参面） | S6：T1 并集 + wave3 传参字段并集（`getTools`/`thinkingLevel` 两组可选字段同调用共存） |
| Q4 × Q5(03:16 头) | 1 | `turn.ts` 1 组（T1）；wave3 自动合并无标记 | S7 在 S6 已落新 main 上重跑，T1 三方并集后自洽 |
| Q5 × Q6 | 0 | ∅（`manager.ts` 两侧 hunk 不交之旧基实测） | S5/S6 序下以 rebase 后复核为准 |

### 4.4 lane 内漂移补记（seg1 03:11Z 快照之后，终稿前重读 2026-12-06T03:16Z）

- Q5 `d77171f→5c22e57`（seg1b）：新增 `wave3-app.tsx` +44 行（thinking-level `<select data-testid="thinking-level-select">` 选择面 + 生成调用传 `thinkingLevel`/`onThinkingLevelResolved`）。据此更新：Q5 文件面增 M `wave3-app.tsx`；候选×Q5 新增 wave3 1 组冲突（见 4.3）；seg3 S6 的「wave3 选择面未落地」一句以本补记为准（选择面已落地、其定向 runner 仍待 DONE 定名）。
- P1 verify `8813223→4d6d5cd`（seg2 完成）：生产 bundle `Dijh9RIt` 与 `cbf8b43` 构建 `cmp` 逐字节同、worker 端点清单探活 PASS（其证据面 15 文件）；与本 lane seg2 的 GET 只读对位（同名同 sha 同标记计数）三方互证。3751 余 seg3–4 待填，S3 前置不变。
- main `cbf8b43`、closeout `684f367`、Q1 候选 `c9f0424`、Q4 `d6abab6`、Q6 `d05e326` 于 03:16Z 重读未动。**在飞头持续漂移为常态结论**：本报告所有 rc/树值均为快照，合入刀必须以动手时刻 ls-remote 重跑 merge-tree 与双侧，不得引用本报告数值代替实测。

### 4.5 终判表（本 lane 实测面）

| 面 | 实测 | 判定 |
|---|---|---|
| Gate0 | 凭据复制（397 B）+ ls-remote 显式远端 rc=0 + 独占克隆 porcelain=0 + 骨架 `764138e` 先推回读 | PASS |
| seg1 main 回读/漂移/交叉/turn.ts | main 漂移=0（03:11Z 与 03:16Z 两读同）；Q1 3743 / P1 3751 在飞面登记；T1–T7 逐项（T2 复合为唯一真语义冲突） | PASS |
| seg2 closeout 文件面/禁区/生产只读 | 16 文件逐一对齐（src/tests 0）；禁区 4 类明列；prod GET P1–P6 与 closeout seg2b 逐值同；NOT-TESTED 5 面如实分栏 | PASS |
| seg3 合入任务书 | 合入序 S1–S7（含 3751 先于代码部署的前置）、双侧对称差=0 口径+定向清单、合入后第6步 A 后端 B 面/C 切换窗/D 保留、串行序+回滚点 | PASS（成书；执行归合入刀） |
| seg4 merge 演练+定向 | 本地 --no-ff 合入 rc=0 树 `c5fa391e…`、未推 main；sha 14/14、typecheck rc=0、定向 9+15+10+1 全 pass fail 0；冲突 9 对逐项登记 | PASS |
| 纪律 | 分支-only（本分支分段推送：骨架 `764138e`→seg1 `ef963ac`→seg2 `d2583f3`→seg3 `aaf5147`→本终稿）；main 全程 `cbf8b43` 未写（各段 ls-remote 回读）；未部署、未本地打包（无 build-wave3-release/Docker；仅 `npm ci --ignore-scripts` 装依赖于演练树，已拆除）；未写生产密钥（本 lane 无 POST 面） | PASS |

实际落点：后端 pi harness（`PI_MODEL=stealth/tinsel-alpha`、`PI_PROVIDER=gptload`），主机名 `76ba248c8f1c`；独占克隆 `/work/oa-mergeprep-20261206`。终稿 ls-remote 回读值以推送后收尾回读为准：`prep/oa-vault-obs1-mergeprep-20261206` 头须与本提交一致、`main` 须仍为 `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`。

缺口（NOT-TESTED，不计入冒称）：全套件双侧本 lane 未跑（合入刀按 seg3 跑）；prod POST `/api/proxy`·`/api/logs/ingest` 与浏览器真任务本 lane 未测（closeout seg2 引证）；真实密钥生成/真实长流 Stop 未测（R2/R3，仅真实凭据 lane）；Q5 定向 runner 待其 DONE 定名。以上缺口均已在 seg2/seg3 转化为合入刀门禁，不构成任务书本身的未完成项。

OA-VAULT-OBS1-MERGEPREP-DONE
