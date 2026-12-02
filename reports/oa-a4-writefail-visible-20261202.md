# A4 R-b option B — 写失败可见化（分支专用 lane）

- 分支：`oa-a4-writefail-visible-20261202` — 实现面 `8f06bfa`，交付头 `bffcb6a`（kickoff `60a3e83` → 实现 `8f06bfa` → 终报 `3726c66` → 三值补齐 `bffcb6a`；全部 rebase 到 `77a019e` 之后）
- 克隆：`/work/one-agent/lane-a4writefail-20261202T1450`（`--filter=tree:0 --no-checkout --sparse`，独占）
- 实际后端：pi-remote 执行 lane，provider `gptload` / model `deepseek-flash`
- 用户裁决：**A4 = R-b B（写失败必须可见）+ ③ A（保留 worker/src 128 上限）**
- 源档：1835 A4 决策包（`oa-a4-decisionpack-20261202.md` §3.2 option B）+ 1986 #203 审计残留登记（`oa-a4-registration-pack-20261202.md` §2 矩阵）
- **基线双头登记（主线在本刀期间被 57A 推进）**
  - 立项基线：`1048ba020f5e45a29de7d7efb8b4546ba9f6b914`（F0 首次实测，与派单一致，无漂移）
  - 实测新基线：`77a019ecc82952086cedd5945cd8b319c0f3f9ff`（57A 合并终报）→ 本刀**已 rebase 到新基线**并**全门禁重跑**（下表 F0′/F2′/F5′ 全部基于 `77a019e`）

## 0. 规格（不扩张、不缩小）

写失败必须**失败可见**（fail-open 但大声：code + 通用文案），禁止静默吞掉、禁止伪造成功、禁止回退明文。
**不改**：128 上限、`CREDENTIAL_SHAPES` 值域、`src/app/main.tsx`、`worker/src/mcp.ts`、`public/**`、既有测试文件。只改**失败语义**。

## 1. 处置表（file:line = 旧 @origin/main → 新 @HEAD；测试 = 新增文件内用例）

| # | 项 | 旧语义（file:line） | 新语义（file:line） | 新测试 |
|---|---|---|---|---|
| D1 | R-b MCP 持久化写失败 | `src/mcp/serverConfig.ts:277 persist()` → `:296 catch {}` 静默吞掉，内存已前进但零告知 | `:338/:351` 记录 `lastFailedWrite{code,message,at}`；`:311 getWriteState()`、`:321 retryWrite()`；成功即清零；每次变更 `notify()`。code = `STORAGE_WRITE_FAILED`，文案通用（不回声 URL/密钥/路径） | `R-b: 写失败 → 可见拒绝码`、`R-b: 无半写`、`R-b: 写路径 0 网络`、`R-b: retry 落盘并清除提示`、`R-b: 成功回归 byte 不变`、`UI: 渲染 data-code + retry 仅对可重试码` |
| D2 | R-b2 密钥闸门拒绝 | `src/mcp/serverConfig.ts:282-293` 拒绝但仍无声 | `:338` code = `SECRET_BLOCKED`（不可重试：retry 不出现） | `R-b2: 密钥阻塞可见且不可重试` |
| D3 | R-b UI 面 | `src/ui/McpServerConfig.tsx:232` 仅校验错误，无写失败面 | `:255` `<div data-testid="mcp-config-write-error" data-code role="alert" aria-live="assertive">` + `mcp-config-write-retry`；`src/app/mcp-registry.ts:253+` 暴露 `getWriteState()/retryWriteConfig()` | 同上 UI 用例（有/无 retry 两条） |
| D4 | R-a 设置迁移写失败 | `src/providers/settings.ts:172-183` 明确登记为「fail-open 且静默」的已知残留 | `:145 SettingsMigrationObserver`、`:200/:202/:210` 三码（`SECRET_BLOCKED`/`STORAGE_UNAVAILABLE`/`STORAGE_WRITE_FAILED`）+ `:206 ok`；**返回类型保持 `AppSettings`**（观测经 out-parameter，避免改签名触发锁死测试） | `R-a: 迁移失败 fail-open 但上报`、`R-a: 无半写`、`R-a: 成功报 ok` |
| D5 | R-d′ 会话镜像写失败 | `src/app/sessionStore.ts:138/204/231` 三处 `setItem` 无错误通道 | `:141 getWriteState()`、`:149 retryMirrorWrite()`；`scope ∈ save|active-id|read-scrub`（`:156/:195/:260` 记录，`:284` 成功清零） | `R-d′: save/active-id/read-scrub 三 scope 均可见`、`R-d′: retry 落盘并清零`、`R-d′: 成功不误报` |
| D6 | `session-history.ts:116` 复核点 | `setItem` 直接抛（原本就正确，不在 catch 内） | `:116` 加注释锁定结论：**不改代码**，抛出冒泡到 `save()` → `WRITE_FAILED`；若在此包 catch 就会复活静默 bug | `history:116 复核：save 返回 WRITE_FAILED 且零半写` |
| D7 | 应用层呈现 | `src/app/wave3-app.tsx` 仅有 `settings-save-error`（V12b） | `:850 settings-migration-error`、`:865 session-mirror-write-error`（含 `session-mirror-write-retry`）；`Wave3Services.settingsMigration` 由 `createWave3Services` 采集 | 与 D4/D5 用例共用 |

命名约束（重要）：既有锁死测试断言 `store.writeState`、`store.lastWriteError`、`loaded.migration` 均为 `undefined`。本刀**不修改这些测试**，改用 `lastFailedWrite` / `lastMirrorFailure` / 方法式 `getWriteState()` / out-parameter observer，语义达标且锁死面全绿。

## 2. F0–F5 表

| 项 | 内容 | 结果 |
|---|---|---|
| F0 网关 | `https://gptload.stickland.top/v1/models` 无 key | **401 / 0.311s** ✓（首检） |
| F0 基线（旧） | `tests/run_oa_wave3_full_suite.sh` @`1048ba0` | 433 / 432 pass / 0 fail / 1 skip, rc=0 |
| F0′ 基线（新 main） | 同上 @`77a019e`，移除本刀新测试后实测 | **443 / 442 pass / 0 fail / 1 skip, rc=0** |
| F0 类型 | `npm run typecheck:app` | rc=0，0 error（旧/新基线各一次） |
| F1 清单 | 7 个处置面 file:line + 当前语义 + B 规格变更点 | 见 §1（全部落表，无扩面） |
| F2 实现 | 6 文件 +285/−50（vs `origin/main`；`git diff --numstat` 见 §4） | 成功路径字节不变；失败路径只增 code+通用文案 |
| F2′ 全量 | 套件 @`8f06bfa`（rebase 后） | **454 / 453 pass / 0 fail / 1 skip, rc=0**（= 新基线 +11/+11，0 新增失败，skip 不变） |
| F2′ 类型 | `npm run typecheck:app` @`8f06bfa` | rc=0，**0 error** |
| F2′ 旁门 | `run_oa_a4_writefail_visible` 11/11、`run_oa_mcp_persist_visibility` 2/2、`run_oa_vault_write_contract` 15/15、`run_oa_vault_failfix2` 3/3、`run_oa_host_bridge_57a` 5/5、`run_oa_f1fix3` 10/10、`run_oa_idb_wiring` 12/12、`run_oa_mcp_auth_b_20261201` 10/10、`run_oa_a4_secret_seen_eviction` 1 pass/1 skip | 全 rc=0 |
| F3 测试 | `tests/oa_a4_writefail_visible.test.ts`（新文件，383 行）+ `tests/run_oa_a4_writefail_visible.sh` | **11/11 pass**；每项 ≥1 用例，覆盖「注入写失败 → 可见拒绝 + 正确 code + 0 网络 + 无半写 + 成功回归」 |
| F3 消融 | 把 `serverConfig.ts` 的 `STORAGE_WRITE_FAILED` 赋值回退为 `void 0` | 新测试 **2 条变红**（可见拒绝码 / 不误报），还原后 **11/11 绿** |
| F4 浏览器 | agent-browser headless（`skills get core` 先读）；`which chromium` = 未找到，但 agent-browser 自带 **Chrome 158.0.8127.91** 启动成功（非 BLOCKED-ENV）；本地 `python3 -m http.server` + 就绪轮询；注入 `Storage.prototype.setItem` 抛 `QuotaExceededError` | 三项场景全部可见：MCP 保存失败（`data-code=STORAGE_WRITE_FAILED`, `role=alert`, retry 在）、设置保存失败（`settings-save-error` 同码、`localStorage` 该键仍为 `null` = 无半写）、会话镜像失败（`data-scope=active-id`, retry 在）；**已删入口零命中**（`scan.example.test` 上游请求 0 次）、**console 未捕获错误 0 条**；失败清除后 retry 落盘成功（`oa.mcp.servers.v1` 写入且不含鉴权值）。截图见 `reports/oa-a4-writefail-visible-20261202/*.png`（3 张） |
| F5 守恒 | 禁面 numstat、128/CREDENTIAL_SHAPES blob、套件与类型 | 见 §4：禁面 **0 行变更**，两 blob **前后同 sha**，套件 +11 pass / 0 新失败，类型 0 新错 |

F4 说明（诚实边界）：浏览器场景由 **重新构建到 `/tmp` 的产物**驱动（见 §5 的 P1），不是仓库里 `public/` 的已提交产物。

## 3. 三值（`git ls-remote`）+ 分支

```
$ git ls-remote origin HEAD refs/heads/main refs/heads/oa-a4-writefail-visible-20261202
77a019ecc82952086cedd5945cd8b319c0f3f9ff  HEAD
77a019ecc82952086cedd5945cd8b319c0f3f9ff  refs/heads/main
bffcb6a2e046d72612c4cb40d774cb8d8588c73c  refs/heads/oa-a4-writefail-visible-20261202
```

- 立项基线 `1048ba0` → 实测新基线 `77a019e`（rebase 成功，2 个提交重放：kickoff `60a3e83` + 实现 `8f06bfa`）
- 未合并 main（分支-only）
- 注：上表为测量时刻（交付头 `bffcb6a`）的实测值；此后若追加纯文档提交，`refs/heads` 头会前移一提交，实现面 sha 恒为 `8f06bfa`，门禁结论不变。

## 4. F5 守恒明细

`git diff --numstat origin/main..HEAD`（禁面逐项核对）：

```
20   0   reports/oa-a4-writefail-visible-20261202.md
11   0   src/app/mcp-registry.ts
5    0   src/app/session-history.ts
67  19   src/app/sessionStore.ts
58   1   src/app/wave3-app.tsx
65  14   src/mcp/serverConfig.ts
36  16   src/providers/settings.ts
43   0   src/ui/McpServerConfig.tsx
383  0   tests/oa_a4_writefail_visible.test.ts        (新增)
25   0   tests/run_oa_a4_writefail_visible.sh        (新增)
```

- `src/app/main.tsx`、`worker/src/mcp.ts`、`public/**`：**0 行变更**（`git diff --numstat ... | wc -l` = 0）
- 既有测试文件：**0 行变更**（tests 下仅两个新文件）
- 128 上限：`src/execution/secret-sink.ts` blob `2544f423d035…`（main）= `2544f423d035…`（HEAD），`MAX_EVER_SEEN_VALUES = 128` 未动
- `CREDENTIAL_SHAPES`：`src/execution/secret-redaction.ts` blob `026d358e26fe…`（main）= `026d358e26fe…`（HEAD），值域未动
- 套件：新基线 443/442/0/1 → 本刀 454/453/0/1（+11 tests / +11 pass / **0 新失败** / skip 不变）
- 类型：`typecheck:app` rc=0 / 0 error（改前改后一致）

## 5. 未做边界 / 待裁决

- **P1（交付面，需裁决）**：仓库发布入口是**已提交的** `public/index.html` + `public/assets/wave3-app-*.js`。`public/**` 属本刀禁面，因此本刀的 UI 变化**尚未进入已提交产物**；F4 浏览器证据用的是 `vite build --outDir /tmp` 的自建产物（入口 hash 已核：新产物含 `mcp-config-write-error`）。上架需一次 `public/` 重建 lane（57A 已开此先例）。**本刀不声称线上入口已含此改动。**
- **P2**：既有锁死测试（`oa_mcp_persist_visibility`、`oa_vault_write_contract`）断言旧字段为 `undefined`；本刀以新命名绕开，未改测试。若后续要把 `writeState/lastWriteError/migration` 正名，需要这些测试的 owner 同轮改断言（冲突面：3 处断言 + 2 个 runner）。
- **P3**：R-a 迁移横幅的**浏览器**证据缺位：它要求「页面加载前」注入写失败，而 agent-browser 未提供 addInitScript 等价物；该路径证据停在单测（`onMigration` 三码 + `wave3-app.tsx:850` 渲染）。若要浏览器级证据，需给 agent-browser 加 init-script 或改在 `index.html` 注入（后者触碰禁面）。
- **P4**：本次 lane 期间曾误跑 `npm run build:wave3`（其 `vite.config.ts` 的 `build.outDir` 就是 `public`），产生了 14 个未跟踪产物；已 `git clean -fdx -- public/` 清除，`git status --public` 为空，**跟踪面 0 变更**。后续构建一律 `--outDir /tmp/...`。
- 边界外的未改：`worker/src/**`、`src/execution/**`、128/`CREDENTIAL_SHAPES`、会话历史/导出的加密格式、任何网络或网关行为。

## 6. 回滚

单分支两提交，回滚 = 不合并 / 删除远端分支：
```
git push origin --delete oa-a4-writefail-visible-20261202
```
源面语义回滚：`git revert 8f06bfa`（纯加法式通道，成功路径字节不变，revert 不留残余状态）。

OA-A4-WRITEFAIL-VISIBLE-DONE
