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

OA-GAPQ5-PARTIAL（seg0 Gate0 骨架；rebase 与复现待续）
