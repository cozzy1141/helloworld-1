# OA-GAP-Q4 F4 修复后第6步独立复验报告（3807 OA-GAPQ4-F4FIX-DONE @467e8a2，只测不修）

- **复验分支（唯一可写面）**：`verify/oa-gapq4-f4-20261206`（自被验头 `fix/oa-gapq4-f4-20261206@467e8a2c5004cf14f65c79ce50549796b944998e` 切出；只测不修，未改被验代码一行；禁写 main、禁部署）。
- **显式远端**：`https://github.com/stickland1101/one-agent.git`（任务书显式给出，未从租约文件推断；全程定向 `ls-remote`/`push` 该显式远端）。
- **Gate0（先行，2026-12-06T06:37:52Z 回读）**：显式远端 `ls-remote rc=0`：`main=cc15983664ff16bc881718d12402bb057d8e3e81`、`feat/oa-gap-q4-20261206=d6abab6b0b9b51065af34550074d1bb0c1016e38`、`verify/oa-gap-q4-20261206=f604c9565608f2bac2841e0811f62169c1f81dab`、`fix/oa-gapq4-f4-20261206=467e8a2c5004cf14f65c79ce50549796b944998e`（与任务书 `@467e8a2` 全长一致）、`verify/oa-gapq4-f4-20261206` 不存在（干净新建）。祖先链机读：`d6abab6`、`f604c95` 均为 `467e8a2` 祖先；`467e8a2` 非 `main` 祖先（merge-base `467e8a2`×`main` = `c0b5e223f5fa41a1e32bd139f5027963d6808572`，与 Q4 栈基线一致）；栈序 `f604c95 → feeda9e（F4 shell 复现门） → ff28d93（wave3 最小修复） → 467e8a2（终稿+浏览器证据）`。共享工作区 `/work/one-agent` 非 git 仓（仅 `.pi/mcp.json` 占位），本 lane 用独占目录 `/work/oa-gapq4-f4-verify-20261206/{cand,base,red}` 干净克隆复验，凭据面在位（值未输出、未入报告）。
- **复验面（待填）**：F4 overflow 场景真任务（浏览器）｜ 定向测试复跑（候选 + 修复前红门对照）｜ 类型门 ｜ 双侧全量对账（候选 `467e8a2` vs 修复前 `f604c95`，同脚本同依赖）｜ worker 零 diff 负断言 ｜ 本分支 diff 仅报告/证据面断言。

## seg1 定向复跑（候选绿 / 修复前红，独立重跑）

- 候选侧：`OUT=/tmp/oa-gapq4-f4-reverify-cand-dir bash tests/run_oa_gap_q4_20261206.sh` → **11/11 pass rc=0**（含 F4 shell 门 ok10「overflow-once … settles done …; overflow-twice terminates structured」与 SR 回归 test11）。
- 红门对照（修复前树 `feeda9e2f9f74c32fdc06f6a513134b5c8ff4bc1`，仅测试门提交、代码未修）：同 runner → **10 pass / 1 fail rc=1**，唯一失败即 F4 shell 门，机读原样：`state=error, calls=2`、转录尾两行失败（`模型请求失败（error）：400: …maximum context…` + `生成失败：400: …`）——与修复报告 §1 复现逐项同构，证门对缺陷敏感、且缺陷在 turn 层成功（calls=2）后被 shell 误终结。证据 `reports/oa-gapq4-f4-step6reverify-20261206-evidence/directional-red-failure.txt`、`directional-summary.json`。
- 类型门（候选）：`npm run typecheck:app` → rc=0，`error TS` 0 行。
- 依赖面：候选 `npm ci` 273 包 rc=0；base/red 以同一 `node_modules` 符号链接共用（双侧同依赖树）。

（浏览器真任务、双侧全量对账待终稿回填。）

OA-GAPQ4-PARTIAL
