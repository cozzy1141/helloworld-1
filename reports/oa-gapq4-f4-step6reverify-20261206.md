# OA-GAP-Q4 F4 修复后第6步独立复验报告（3807 OA-GAPQ4-F4FIX-DONE @467e8a2，只测不修）

- **复验分支（唯一可写面）**：`verify/oa-gapq4-f4-20261206`（自被验头 `fix/oa-gapq4-f4-20261206@467e8a2c5004cf14f65c79ce50549796b944998e` 切出；只测不修，未改被验代码一行；禁写 main、禁部署）。
- **显式远端**：`https://github.com/stickland1101/one-agent.git`（任务书显式给出，未从租约文件推断；全程定向 `ls-remote`/`push` 该显式远端）。
- **Gate0（先行，2026-12-06T06:37:52Z 回读）**：显式远端 `ls-remote rc=0`：`main=cc15983664ff16bc881718d12402bb057d8e3e81`、`feat/oa-gap-q4-20261206=d6abab6b0b9b51065af34550074d1bb0c1016e38`、`verify/oa-gap-q4-20261206=f604c9565608f2bac2841e0811f62169c1f81dab`、`fix/oa-gapq4-f4-20261206=467e8a2c5004cf14f65c79ce50549796b944998e`（与任务书 `@467e8a2` 全长一致）、`verify/oa-gapq4-f4-20261206` 不存在（干净新建）。祖先链机读：`d6abab6`、`f604c95` 均为 `467e8a2` 祖先；`467e8a2` 非 `main` 祖先（merge-base `467e8a2`×`main` = `c0b5e223f5fa41a1e32bd139f5027963d6808572`，与 Q4 栈基线一致）；栈序 `f604c95 → feeda9e（F4 shell 复现门） → ff28d93（wave3 最小修复） → 467e8a2（终稿+浏览器证据）`。共享工作区 `/work/one-agent` 非 git 仓（仅 `.pi/mcp.json` 占位），本 lane 用独占目录 `/work/oa-gapq4-f4-verify-20261206/{cand,base,red}` 干净克隆复验，凭据面在位（值未输出、未入报告）。
- **复验面**：F4 overflow 场景真任务（浏览器，seg2）｜ 定向测试复跑（候选 + 修复前红门对照，seg1）｜ 类型门（seg1）｜ 双侧全量对账（候选 `467e8a2` vs 修复前 `f604c95`，同脚本同依赖，见终稿）｜ worker 零 diff 负断言 ｜ 本分支 diff 仅报告/证据面断言。

## seg1 定向复跑（候选绿 / 修复前红，独立重跑）

- 候选侧：`OUT=/tmp/oa-gapq4-f4-reverify-cand-dir bash tests/run_oa_gap_q4_20261206.sh` → **11/11 pass rc=0**（含 F4 shell 门 ok10「overflow-once … settles done …; overflow-twice terminates structured」与 SR 回归 test11）。
- 红门对照（修复前树 `feeda9e2f9f74c32fdc06f6a513134b5c8ff4bc1`，仅测试门提交、代码未修）：同 runner → **10 pass / 1 fail rc=1**，唯一失败即 F4 shell 门，机读原样：`state=error, calls=2`、转录尾两行失败（`模型请求失败（error）：400: …maximum context…` + `生成失败：400: …`）——与修复报告 §1 复现逐项同构，证门对缺陷敏感、且缺陷在 turn 层成功（calls=2）后被 shell 误终结。证据 `reports/oa-gapq4-f4-step6reverify-20261206-evidence/directional-red-failure.txt`、`directional-summary.json`。
- 类型门（候选）：`npm run typecheck:app` → rc=0，`error TS` 0 行。
- 依赖面：候选 `npm ci` 273 包 rc=0；base/red 以同一 `node_modules` 符号链接共用（双侧同依赖树）。

## seg2 F4 overflow 浏览器真任务（独立 harness，候选预览 bundle）

- 路径：`OA_SECRET_SOURCE=env` 注入面（`window.__OA_SECRET_SOURCE__="env"` + `window.process.env` shim，vault 解锁 UI 流未重走——F4 逻辑在凭据解析下游同一 `onSend/handleEvent`，与修复 lane §7 残留同口径）+ Chrome for Testing 158.0.8127.107 headless-shell CDP 驱动（harness 脚本入仓 `browser-mock-server.mjs`/`browser-cdp-driver.mjs`）+ 本地 mock `/api/proxy`（OpenAI-compatible SSE、一性假 key、按末条 user 消息分类）。预览 bundle `npm run build:wave3` rc=0（entry `wave3-app-KA38QiPf.js`，与修复 lane 构建哈希一致；产物未入库、验后清理）；bundle 机读标记与修复 lane 一致：`overflow-recovery`×2、`上下文已压缩`×2、`生成失败`×2、`模型请求失败`×0、`未排队`×0。会话经 localStorage 镜像预种子真实形状条目（ISO 时间戳、assistant 带 `stopReason/usage` 的 provider 形状、5 对 toolCall/toolResult × `"log "×2000`，默认 mask 保留最近 3 条）后经真实 Composer 发送，独立标记 `F4REVERIFY_OVERFLOW_RECOVERED_OK`（非修复 lane 标记）：
  - **once**：mock 序 seq1 主请求 400 overflow（42733B）→ seq2 重试 200（27204B，掩码后变小）恰一次 compact-and-retry；`state=done`、无 Retry、status 空；恢复文本为持久化转录末条 assistant；持久化镜像 `模型请求失败/生成失败/maximum context` 计数均为 **0**；终端现 `overflow-recovery`。
  - **twice**：seq3/seq4 两次 400（42904B→27376B，无 seq5）；`state=error`、status=`400: {"message":"400: maximum context length exceeded (mock gateway)"}`、Retry 在场；持久化恰 **1** 次 `生成失败`、恰 **1** 次 `maximum context`。
  - console error 0；Log error 仅 3 条为 mock 三次故意 400 的资源日志。16 项机读断言全 true（`browser-result.json`，含截图 `browser-overflow-once.png`/`browser-overflow-twice.png`、`browser-requests.log`）。
- 首试披露（该次已作废）：迁移前实例首跑浏览器时 harness 种子误用数字时间戳，pi-ai `estimate.js` 的 `calculateContextTokens(undefined)` 在无 usage 的助手条目上抛 `totalTokens` 读取错误（mock 零命中）——经源码定位为种子形状伪影（真实 app 会话为 ISO 时间戳且该路径恒走 NaN 分支），非候选缺陷；改用真实形状种子后上数全过。本段数值均为本租约重跑值。

## 终稿：双侧全量对账与判定

- **双侧全量（同步重跑，候选 `467e8a2` vs 基线 `f604c95`，同脚本 `tests/run_oa_wave3_full_suite.sh`、同依赖树、唯一 OUT）**：候选 **644 tests / 643 pass / 0 fail / 1 skipped rc=0**；基线 **643 / 642 / 0 / 1 rc=0**。命名集机算对账（`dual-reconciliation.json` + 双侧 names 文件，本目录）：**失败集对称差 = ∅**；skip 集逐名相同（唯一 skip 为既有 `A4 R-c … [BLOCKED-CODEKNIFE]`）；候选仅多通过名恰为 **F4 shell 门 1 项**（`F4 shell: overflow-once compact-and-retry settles done with recovered transcript entry; overflow-twice terminates structured`），基线仅有通过名 = ∅。与修复 lane 自述计数（候选 644/643/0/1）及迁移前实例首跑候选计数（同 644/643/0/1，本地日志随租约迁移丢失、计数转录自迁移前工具输出）逐字一致；本续行在新租约重跑候选全量并重新生成命名集（duration 505079ms），与基线新跑（1419981ms）对账。**双侧对账 PASS**。
- **负断言（机读）**：`git diff f604c95..467e8a2 -- worker wrangler.toml src/index.js` = **0 行**（后端零改动）；修复提交 `ff28d93` 仅 `src/app/wave3-app.tsx` +10/-6；本复验分支相对 `467e8a2` 的 diff 仅 `reports/oa-gapq4-f4-step6reverify-20261206{,.md,-evidence/}`，`-- src tests worker wrangler.toml package.json` = **0 行**（只测不修，未改被验代码）。
- **F4 功能判定：PASS**。once：turn 层单次 compact-and-retry 后 shell 以 `done` 落恢复文本（jsdom 门 + 浏览器真任务双面同证，转录/持久化无失败行、无 Retry）；twice：恰两次主调用后结构化错误终止、Retry 在场、持久化恰一条失败条目（双面同证）。修复前红门（seg1）证明该门对原缺陷敏感（`state=error, calls=2`、两行失败转录），排除假绿。
- **残留（不阻塞本判定）**：① 浏览器走查走 env secret-source 注入面，未重走 vault 解锁 UI 流（step6 已在 Q4 候选上验 vault 面；F4 逻辑位于其下游同一路径，修复 lane §7 同口径）；② 真 Worker/生产面未触（禁部署），线上 bundle 仍为基线态，待 Q4 栈合入 main + 部署后另验；③ 合入路径仍为修复报告 §6 口径（先合 Q4 栈、再合 `feeda9e+ff28d93` 或 cherry-pick 至 Q4 结果，勿裸合本修复分支所携文档栈），合并面须重跑定向 + 全量对账；④ 执行期会话迁移一次（seg1 后），浏览器/双侧数值均为新租约重跑值，迁移前候选全量计数仅作转录旁证。
- **段记录与回读**：seg0 `0c46622` Gate0 骨架 → seg1 `7190550` 定向（候选 11/11、红门 10/11）+ typecheck →〔会话迁移，远端 seg0/seg1 经显式远端回读恢复〕→ seg2 `bb8127e` 浏览器真任务 → 本段终稿（双侧全量对账 + 负断言）。终稿提交后回读：`verify/oa-gapq4-f4-20261206` = 本报告提交头、`fix/oa-gapq4-f4-20261206` 仍 `467e8a2c…`；`main` 于复验期间由并行 Q2 合入前进至 `5610f10`（其与 `467e8a2` 的 merge-base 仍为 `c0b5e223…`，与本判定无交叠）。

OA-GAPQ4-PASS
