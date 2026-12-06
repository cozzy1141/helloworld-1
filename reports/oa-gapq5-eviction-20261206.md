# OA-GAP-Q5-EVICTION-20261206 — Q5×vault 重载 eviction 交叉面修复（seg0 Gate0 骨架）

- **修复分支（唯一可写面）**：`fix/oa-gapq5-eviction-20261206`
- **显式远端**：`https://github.com/stickland1101/one-agent.git`（未从租约文件推断远端；`git remote -v` 与 `ls-remote` 回读一致）
- **后端回读**：`PI_PROVIDER=gptload`、`PI_MODEL=stealth/tinsel-alpha`（环境回读，与被修复代码无关）；主机名 `bfc9cc765b0e`
- **Gate0 回读（实测）**：
  - `origin/main = cc15983664ff16bc881718d12402bb057d8e3e81`（Q1 合入点；含 vault merge `36fbfbf` 与 Q1 `getTools/prepareNextTurn` 面）
  - `origin/feat/oa-gap-q5-20261206 = 2af23f2db9e1205065c77d1e0fe5c69d1d5e7d47`（Q5 实施终头，基于 `5508d80`）
  - `origin/verify/oa-gap-q5-20261206 = 69bac4a8c800a031f2b2b392ed96d5122508fa64`（3804 `OA-GAPQ5-PARTIAL` 复验终稿：唯 vault 重载 eviction 交叉面未修）
  - `fix/oa-gapq5-eviction-20261206` 远端尚不存在（`ls-remote` 无此 ref，本 lane 首建）；`merge/oa-gapq1-20261206 = 16a4e0f…`（Q1 已在 main 内，合流面以 main 为准）
  - 取仓：独占克隆 `/work/oa-gapq5-eviction-20261206`（`/work/one-agent` 的 `verify/oa-gapq6` 工作区未触碰）

## 缺陷（69bac4a 复验实测交叉面，本 lane 复现+修复）

vault 模式下整页 reload 后：`loadSettings()` 按内存-only 契约返回 `apiKey=""`（真实 key 只在 vault 条目中，生成时由 resolver 解析），`vaultPersistedKeyRef.current=null`。此时**不改设置直接生成成功**；但首次触发任一设置补丁（如 Q5 thinking select → `updateSettings({thinkingLevel})` → 通用 `applySettings`），因 `next.apiKey("") !== vaultPersistedKeyRef.current(null)`，空值经 `persistSettingsKeyToVault` 覆写 vault 条目，随后发送得 `credential resolution failed: UNKNOWN_KEY`、未达 proxy；面板重填 key 才恢复。根因在既有通用 `applySettings` 的意图混淆：非密钥补丁携带的 `""`（重载态）被当作操作员显式清空。

## 修复计划

1. **Gate0 后 rebase**：本骨架落盘后将 `feat/oa-gap-q5 @2af23f2` 链 rebase 到 `origin/main @cc15983`，冲突面预期 `src/agent/turn.ts`+`src/app/wave3-app.tsx`（Q1 工具装配段 + Q5 解析/转发段同文件不同段：保留三方语义、解析行取 Q5 语义，见 69bac4a seg1/终稿登记）。
2. **复现**：新增定向用例以真实 Wave3App（jsdom）+ vault resolver 注入复现——重载态（settings 无 key）改 thinking 后 vault 条目被空值覆写 / 发送 `UNKNOWN_KEY` 未达 proxy（红）。
3. **最小修复**：`applySettings` 区分意图——仅显式 `apiKey` 补丁（面板输入，含显式清空 `""`，K4 覆写语义不变）或非空新 key 才落 vault 写；非密钥补丁携带的空值不再覆写。`persistSettingsKeyToVault` helper 契约、env 模式、生成侧 heal 路径均不动。
4. **三方合流复跑**：定向（新 eviction 例 + Q5 10 例 + vault providerkey/write-contract + Q1 generation-tools + composer 形状面）+ typecheck；条件允许时全套件候选 vs main 基线双侧对称差。四项全过才记 `OA-GAPQ5-FIX-DONE`，不冒领未跑面。

## (1) Rebase 到 cc15983（Gate0 后实测）

- Gate0 骨架先行推送（`9f16d88`，基于 `2af23f2` 链）后 `git rebase origin/main(cc15983)`，7 提交重放、2 处冲突按 69bac4a 登记语义解：
  - `src/agent/turn.ts`（seg1a `d77171f`）：接口面同段冲突——保留 Q1 的 `getTools`（live tool source + `prepareNextTurn`）与 Q5 的 `thinkingLevel?`/`onThinkingLevelResolved?` 并列入 `GenerationTurnInput`；`thinkingLevel: thinkingResolution.resolved` 取 Q5 语义，`config.reasoning` 转发与 Q1 `adaptAll/getTools/prepareNextTurn` 共存（无入参 ≡ `off` 不变）。
  - `src/app/wave3-app.tsx`（seg1b `5c22e57`）：生成调用段冲突——保留 Q1 的 `tools: turnTools` + `getTools: () => services.getGenerationTools(activeSessionId)`（动态装配面，取代 Q5 原 `tools: services.generationTools` 静态行）、guided system prompt 与 subagent usage 接线；新增 Q5 的 `thinkingLevel: active.thinkingLevel` + `onThinkingLevelResolved` 结构化回落提示。thinking select UI 段自动合流。
  - 其余提交（settings/manager/test 形状同步/docs）无冲突应用；`git diff origin/main..HEAD` = 10 文件，src 四面（turn/wave3/settings/manager）即 Q5 五落点对新 main 的三方合流树。

## (2) 复现（红，修复前实测）

新增 `tests/oa_gapq5_vault_eviction.test.tsx`（E1–E3，真实 Wave3App + vault resolver 注入 + 真生成回合对 mock `/api/proxy`）：修复前运行 **1 pass / 2 fail**——E1 在 thinking 补丁后 `resolver.resolve` 得 `credential resolution failed: UNKNOWN_KEY`（控制回合先于补丁成功到达 proxy，与 69bac4a 浏览器实测同序）；E2（gateway-base 补丁）同样 UNKNOWN_KEY；E3（显式改/清 key 字段）绿。三例共同证明：触发面不是 thinking 本身，而是任一非密钥补丁携带重载态空 `apiKey` 覆写 vault 条目。

## (3) 最小修复（seg1，`a099b61`）

- `src/app/wave3-app.tsx` 的 `applySettings(next, options?: {apiKeyExplicit})`：vault 写条件新增 `(options?.apiKeyExplicit || next.apiKey)`——仅显式 `apiKey` 补丁（面板 key 输入，含显式清空 `""`）或非空新 key 落 vault 写；非密钥补丁携带的空值不再覆写条目。`updateSettings` 以 `hasOwnProperty(patch,"apiKey")` 传递意图；composer preset 直调 `applySettings(next)` 无意图标记时仅非空 key 写入（承载空值跳过，同一守卫覆盖）。
- 不动面：`persistSettingsKeyToVault` helper 契约（含 K4 显式 `put("")` 覆写语义）、env 模式、生成侧非空 heal 路径、`saveSettings` sink/localStorage 投影均未改。显式清空仍落 `put("")` 并置 `vaultPersistedKeyRef=""`，后续非密钥补丁因等值去重不再重复写。

## (4) 三方合流复跑（Q5×vault×Q1，实测）

- **定向合流 71/71**（全 src + 11 文件同树编译，`node --test`）：Q5 thinking 10/10、eviction E1–E3 3/3、vault providerkey K1–K9 9/9、vault write-contract 15/15、composer 模型菜单 2/2、A4 写失败可见 11/11、persistence secret sinks 2/2、session manager 7/7、session tree meta 渲染 3/3、Q1 generation-tools 7/7、Q1 tool wiring 2/2；0 fail、0 skip。
- **全套件双侧**（`tests/run_oa_wave3_full_suite.sh`）：候选树 **665 tests / 664 pass / 0 fail / 1 skip**；main `cc15983` 基线（独立 worktree、同 node_modules）**652 / 650 / 1 / 1**。计数闭合 652 + Q5 新增 10 + eviction 新增 3 = 665；逐名差集：候选独有 ok 恰 13 例（Q5 10 + E1–E3），main 独有 ok 0 例。基线唯一失败 `T2: one unlock through the 14C2 UI…`（`oa_s3_wiring`，`'loading' !== 'ready'` settle 超时）为并行负载下 timing flake——候选全量跑该例通过（ok），基线单跑该文件复测 **7/7 全绿**；如实登记为基线跑 flake，不冒领为候选修复功劳，失败集结论以单跑复测为准（双侧真实失败 = 0）。
- **typecheck**：`npm run typecheck:app` rc=0（rebase 后与修复后各一次）。

## 终稿

- **判定**：69bac4a 登记的最后一个集成前置项（vault 重载 eviction 交叉面）已复现并最小修复；Q5 对新 main `cc15983` 的三方合流（Q1 工具面 + vault 面 + Q5 thinking 面同树共存）与双侧全套件复跑在本 lane 闭合（基线 T2 flake 已单跑证伪）。
- **未冒领**：未做部署、未合入 main（本 lane 仅 `fix/oa-gapq5-eviction-20261206` 分支，合流与上线为后续集成步骤）；未重跑真实浏览器（上一 verify 已有四档 envelope 浏览器证据，本 lane 以同一形状的 jsdom 活路径 + 真 vault resolver 复现/验证 eviction 面）；Q4 编排面不在本单范围，其「无入参 ≡ off」口径由 Q5 turn 级用例与全套件覆盖、未单独三方合流。
- **并行面**：终稿回读 `origin/main` 仍 `cc15983`（无漂移）；`/work/one-agent` 的 GAPQ6-verify 工作区未触碰。

OA-GAPQ5-FIX-DONE（Q5 rebase 至 cc15983 三方合流 + vault eviction 复现/最小修复，定向 71/71 + 全套件双侧 665/652 复跑闭合）

## 续跑补完（seg-final-addendum，主机迁移后核验）

- **核验时点与回读（实测）**：续跑主机名 `5608afaded70`（前段 `bfc9cc765b0e`，会话迁移，各段以远端检查点衔接）；实际后端 `PI_PROVIDER=gptload`、`PI_MODEL=stealth/tinsel-alpha`（本机 env 回读，与代码无关）。`git ls-remote https://github.com/stickland1101/one-agent.git` 回读：`fix/oa-gapq5-eviction-20261206 = d41faa87e961f47f3176daba39eaacb320d1000b`、`main = cc15983664ff16bc881718d12402bb057d8e3e81`、`feat/oa-gap-q5-20261206 = 2af23f2db9e1205065c77d1e0fe5c69d1d5e7d47`、`verify/oa-gap-q5-20261206 = 69bac4a8c800a031f2b2b392ed96d5122508fa64`。报告文件已随 `d41faa8` push（远端回读全文至上一终稿行 `OA-GAPQ5-FIX-DONE`，无截断丢失；上回合聊天面终稿标记未发出，本节补完并以末行 `OA-GAPQ5-EVICTION-DONE` 为最终标记）。`git diff origin/main..d41faa8` = 11 文件、953+/7-，与本报告登记一致。
- **修复内容（逐项）**：① rebase 至 `cc15983` 共 2 处冲突——`turn.ts` 接口面并列 Q1 `getTools` 与 Q5 `thinkingLevel/onThinkingLevelResolved`、解析行取 Q5 `thinkingResolution.resolved`；`wave3-app.tsx` 生成调用保留 Q1 `turnTools/getTools` 动态装配 + Q5 thinking 透传/回落。② eviction 最小修复（`a099b61`，仅 `wave3-app.tsx`）：`applySettings(next,{apiKeyExplicit})` vault 写条件新增 `(options?.apiKeyExplicit || next.apiKey)`，`updateSettings` 以 `hasOwnProperty(patch,"apiKey")` 传意图；非密钥补丁携带的重载空 key 不再覆写 vault 条目，显式改/清 key 字段（含 K4 的 `put("")` 覆写）与非空新 key 行为不变，composer preset 直调由同一非空守卫覆盖。不动面：`persistSettingsKeyToVault` 契约、env 模式、生成侧 heal、`saveSettings` 投影。③ 新增 `tests/oa_gapq5_vault_eviction.test.tsx` E1–E3（修复前红 1/2、修复后绿，见 (2)(3) 节）。
- **双侧证据与对称差**：前段主机（`bfc9cc765b0e`）同树 `d41faa8` 全套件双侧已登记于 (4) 节——候选 **665/664/0/1-skip** vs main 基线 **652/650/1/1**，计数闭合 652+10(Q5)+3(E1–E3)=665，逐名差集候选独有恰 13 例（Q5 10 + E1–E3）、main 独有 0 例；基线唯一失败 `T2`（`oa_s3_wiring` settle `'loading'!=='ready'`）为并行负载 flake，其单跑复测 7/7 全绿，真实失败双侧均 0。续跑主机对同树复核：定向三方合流 11 文件重跑 **71/71 pass、0 fail、0 skip**，`npm run typecheck:app` rc=0。本机全套件复跑一次尝试因共享主机并发另一 lane 全量跑（load average ~15–18）超时未跑完：部分输出 520 ok / 1 例 `OBS-1 retry banner ≤1.8s` 计时失败（2146ms），该例单跑 2/2 复测全绿，登记为负载 flake、**不计入双侧结论**（双侧结论以同树前段证据为准，不以本次未完成跑冒领）。
- **未冒领面**：未部署（无生产面动作）；未合入 main（`main` 仍 `cc15983`，ls-remote 回读在案，本 lane 分支-only）；未重跑真实浏览器（属实——本 lane 证据为 jsdom 活路径 + 真 vault resolver，真浏览器四档 envelope 为 69bac4a 复验段在案证据，本 lane 未重演）；Q4 编排面未单独三方合流（不在本单范围，见终稿未冒领）。

OA-GAPQ5-EVICTION-DONE
