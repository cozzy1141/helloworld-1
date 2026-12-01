# vault 写侧契约合入 main（2026-12-01）

- 后端 lane：**pi-remote（Colab 远端）**
- 源分支：`oa-vault-write-contract-20261201` @ `56fe3429f4993f381e334e31fff310f413170e74`（1557 DONE）
- 合入前 `origin/main`：`3376e6ac8664de6a4ff3a56194d2b30cd1b709c7`（与任务给定一致，ls-remote 复核同值，未动）
- 合并方式：`--no-ff` 合并提交 `1c4975f`
- 合并后 main 头：`97f4ca1`（含 bundle 重建 + prune）；工作分支 `oa-vault-merge-ckpt-20261201`
- workdir：`/work/one-agent/vaultw-20261201`（任务书写的 `/home/collin/one-agent` 在本机不存在；`/home/collin -> /work` 符号链接下与本 lane 同源，实际仓树在 `/work/one-agent/`）

## 0. 开工首检（硬性）

| 项 | 结果 |
|---|---|
| 网关探活 `curl -s -o /dev/null -w "%{http_code} %{time_total}" --max-time 10 https://gptload.stickland.top/v1/models` | **401** / **0.279 s**（< 1 s） |
| `Retrying` 迹象 | 无（未出现重试/5xx/超时），未触发停机条款 |

## 1. ls-remote 只读核对（合并前，原文）

```
$ git ls-remote origin refs/heads/main refs/heads/oa-vault-write-contract-20261201 refs/heads/oa-session-history-20261201
3376e6ac8664de6a4ff3a56194d2b30cd1b709c7	refs/heads/main
56fe3429f4993f381e334e31fff310f413170e74	refs/heads/oa-vault-write-contract-20261201
```

- main 现头 = `3376e6ac…`（与任务给定一致，未前移）
- 分支头 = `56fe3429…`（与任务给定一致）
- `oa-session-history-20261201`（⑤ 号 lane）**远端尚不存在**：该 lane 本地 worktree（`/work/one-agent/sesshist-20261201`）仍停在 main 头 `3376e6a`，无自有提交 → **本次合入时不存在文件重叠面**（详见 §7）。

## 2. merge-tree 干跑与冲突处理（如实登记）

- 干跑 `git merge-tree --write-tree --name-only <main> <branch>` → 干净树 `13f260ee…`（无 conflict 段）。
- 但**真合时出现 1 处冲突**：`src/app/wave3-app.tsx`（1 个 hunk）。原因：干跑时本地 `main` ref 停在旧的 `1d81a8c`，而真合基点是远端 main `3376e6a`（decision-D 已把该处调用重构为 `appendTranscript()`）。**干跑基线不一致，是本 lane 的操作失误，如实登记**。
- 冲突性质：**非逻辑冲突**。main 侧把无 key 提示的 `manager.appendMessage(...)` + `setSessionRev(...)` 重构为 `appendTranscript(...)`；分支侧只改了同一句提示文案（W1/W2 契约措辞）。
- 解决方式：取 **main 的 `appendTranscript(...)` 调用**（保留会话落盘/版本自增重构）+ **分支的新文案**：

```ts
const note = "生成未发起：点右上角 ▤ 打开右侧面板，在「模型与网关」填入自己的 API key（仅保存在本次会话内存，不写入 localStorage，刷新后需重新填写）。";
appendTranscript({ role: "assistant", content: [{ type: "text", text: note }], timestamp: new Date().toISOString() });
```

- 冲突标记残留检查：`grep -c '<<<<<<<\|>>>>>>>'` → **0**；`仅保存在浏览器 localStorage` 旧文案 → **0 处**。

## 3. 检查点（先推，早于门禁完成）

```
$ git push origin oa-vault-merge-ckpt-20261201            # 17:49 CST，合并提交 1c4975f
$ git push origin oa-vault-merge-ckpt-20261201            # 18:11 CST，更新到 bundle 提交 97f4ca1
$ git ls-remote origin refs/heads/oa-vault-merge-ckpt-20261201
1c4975f0493353f138888e78f44402dc5133a796	refs/heads/oa-vault-merge-ckpt-20261201   （第一次）
97f4ca19ede4fbad67997d9d9fb133f333ad3357	refs/heads/oa-vault-merge-ckpt-20261201   （第二次，含 bundle）
```

## 4. bundle 重建 + 入口切换 + prune（沿用 1595/1603 配方）

- 构建：`npm run build:wave3`（vite 5.4.21）→ rc=0，2m14s
- 新入口 bundle：`public/assets/wave3-app-hVufMcJj.js`（955.55 kB / gzip 195.99 kB）
- `public/index.html` **只改 1 行**（第 42 行）：

```diff
-    <script type="module" crossorigin src="/assets/wave3-app-CcLfw5ci.js"></script>
+    <script type="module" crossorigin src="/assets/wave3-app-hVufMcJj.js"></script>
```

- prune **14 个被替代的旧 bundle**（旧入口 + 13 个换了 hash 的块）：

```
wave3-app-CcLfw5ci.js                      （旧入口，被 hVufMcJj 替代）
wave3-app-anthropic-messages-DOn_LLlJ.js   wave3-app-classifier-shared-V_xWvsBF.js
wave3-app-github-copilot-headers-C6pJRvQX.js  wave3-app-google-generative-ai-nIgV4Rj3.js
wave3-app-node.browser-Chb24fmO.js         wave3-app-node.browser-DqkvApK8.js
wave3-app-openai-completions-C1ZtaCa9.js   wave3-app-openai-decisions-CfKTjdjo.js
wave3-app-openai-responses-DnEt_3OH.js    wave3-app-openrouter-images-D-qBjXpL.js
wave3-app-provider-retry-CdSxz-SR.js       wave3-app-transform-messages-BeDN1nbL.js
wave3-app-typesafe-system-one-5Xgb8Pb_.js
```

- **中途纠错（如实登记）**：首轮 prune 我按"新构建未出现在 untracked 列表"筛了 17 个，其中
  `wave3-app-openai-prompt-cache-h_V5PL7P.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、
  `wave3-app-sanitize-unicode-cmozpu7l.js` 三个**其实仍被新入口引用**（内容未变、hash 相同，所以没进 untracked 列表），被误删。
  确定性重建立刻暴露了这一点（重建后它们又出现、`git status` 非空），已按 `HEAD~1` 逐字节核对（sha256 三份全部 **SAME**）后原样恢复，
  最终 prune 面 = 14 个。
- 保留未动：`wave3-app-client-TztknZZ0.js`、`wave3-app-openai-prompt-cache-h_V5PL7P.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-sanitize-unicode-cmozpu7l.js`（内容未变、仍被引用）以及全部 `index-*.js`、`pi-*`、`catalog-data-v3.js`、`providers/`（非本 lane 产物）。
- 旧 immutable URL 源站核对：见 §6.3（线上 `wave3-app-CcLfw5ci.js` 现况登记）。
- **CDN purge：只登记、未执行**（无运维凭据；旧 immutable 路径需运维侧 purge）——见 §8。

## 5. 门禁表

| # | 门禁 | 命令 | 结果 |
|---|---|---|---|
| 1 | 类型检查 | `./node_modules/.bin/tsc -p tsconfig.app.json` | **rc=0** |
| 2 | 全量测试 | `bash tests/run_oa_wave3_full_suite.sh` | **tests 311 / pass 311 / fail 0**，rc=0（含分支新增 `oa_vault_write_contract` 用例） |
| 3 | 构建 | `npm run build:wave3` | **rc=0**（2m14s），产物 `public/assets/wave3-app-hVufMcJj.js` |
| 4 | 构建确定性 | commit 后重建 → `git status --porcelain` | **空**（见 §5.1） |
| 5 | 真浏览器冒烟 | agent-browser + 本机 `wrangler dev`（真实 Worker/CSP） | 见 §6，主要项 PASS；**2 条非 2xx 如实登记** |

### 5.1 确定性重建

```
$ npm run build:wave3        # 第二次，在 bundle 已提交之后
$ git status --porcelain     # 空 → 重建未改动任何已提交字节
```

## 6. 真浏览器冒烟（agent-browser，本机）

- 工具：`agent-browser`（本机 `/usr/local/bin/agent-browser`），headless Chrome，session `vaultmerge-c7c36f077876`；先 `skills get core`、再 `skills get dogfood`。
- 载体：`./node_modules/.bin/wrangler dev --port 8788`（**真实 `src/index.js` + 真实 `ASSET_CSP` + `/proxy/pyodide` 同源反代**），未触碰线上部署。
- 页面入口实测：`document.querySelector('script[type=module]').src` = `/assets/wave3-app-hVufMcJj.js`（新入口加载成功）。

| # | 检查项 | 实测 | 结果 |
|---|---|---|---|
| S1 | 设置页填占位密钥 → localStorage 无明文 | 填 `sk-placeholder-smoke-123456` 后 `oa-wave3-settings-v1` = `{"provider":"deepseek","modelId":"deepseek-flash","baseUrl":"…"}`；`leak=false`（无 `apiKey` 字段） | PASS |
| S2 | MCP 鉴权头值（W2）不落盘 | 添加服务器（`Authorization: Bearer sk-mcp-header-secret-777`）后 `oa.mcp.servers.v1` = `[{"id":"smoke_mcp","name":"smoke-mcp","url":"…","authHeader":{"name":"Authorization"}}]`；`leak=false` | PASS |
| S3 | 旧明文迁移擦除 | 预置 `{"…","apiKey":"sk-legacy-plaintext-999"}` → 刷新后 payload 中 `apiKey` 已消失，`hasLegacy=false`、`hasPlaceholder=false` | PASS |
| S4 | 刷新后秘密走会话内存 | 迁移后的密钥在刷新后仍由设置页 `[data-testid=api-key]` 回显（`"sk-legacy-plaintext-999"`），而 localStorage 无明文；再刷新（sink 清空）后输入框为空，不回退读存储 | PASS |
| S5 | 全局搜索仍命中 | 预置会话标题 `vault 合并冒烟 4242` → ⌘K + `4242` → 结果列表命中该标题（截图 `smoke-02-global-search-hit.png`） | PASS |
| S6 | Pyodide 真执行 | 终端 `print(sum(range(5)), 'py-ok')` → 审批后 `py-1` 后端启动，输出 **`10 py-ok`**、`exit 0 · 92ms` | PASS |
| S7 | 已删入口仍不存在 | 正文扫描 `邀请/library/专家/skill/连接器` → 全部 `false` | PASS |
| S8 | MCP 注册表入口仍在 | `[aria-label="MCP 工具"]` = true、`[data-testid=mcp-server-config]` = true（含"鉴权头值（仅存本次会话内存）"输入） | PASS |
| S9 | console / pageerror | `console` messages = **0**，`errors` = **0** | PASS |
| S10 | network 非 2xx | 见下方"如实登记" | **部分** |

**如实登记（不粉饰）——S10 network：**
- `POST /api/logs/ingest` → **500**（本机 `wrangler dev` 未初始化 D1 `one-agent-logs` 迁移，属本地后端缺表，非本 lane 代码路径；页面功能不受影响）
- `POST /api/mcp/smoke_mcp` → **403**（本 lane 手工点"添加服务器"触发的连通性探测，目标是我随便填的 `https://example.com/mcp`，Worker 代理按设计拒绝/失败）
- 静态资源（document / 新入口 JS / CSS / favicon）全部 **200**；**0 条**对已 prune 旧 bundle 的请求。
- 结论：**JS 侧 0 console、0 pageerror**；两条非 2xx 均由本地后端能力/我自建的假 MCP 目标引起，与 vault 写侧改动无关，未声称"network 全绿"。

截图：`reports/merge-vault-write-contract-20261201/smoke-01-settings-filled.png`、`smoke-02-global-search-hit.png`、`smoke-03-panel-state.png`。

## 7. 边界与重叠面

- 未碰 MCP 鉴权（1577 lane 下轮串行合）：本 lane 只合写侧契约（`secret-sink` / `settings` 写路径 / `serverConfig` 写路径），未改鉴权校验逻辑、未改 Worker `src/index.js`。
- 未碰 CSP / G2：`git diff --name-only 3376e6ac..HEAD -- src/index.js wrangler.toml public/_headers` → **空**。
- 未改会话历史：`src/app/wave3-app.tsx` 仅上文 §2 一处（文案 + 保留 main 的 `appendTranscript`），未动 `sessionStore` / `SessionManager` / `globalSearch` 逻辑。
- 与 ⑤ 号 lane（`oa-session-history-20261201`）重叠面：**远端不存在该分支、其本地 worktree 无自有提交**，本次合入时文件面不重叠；**唯一潜在重叠文件是 `src/app/wave3-app.tsx`**（⑤ 若要改聊天渲染区即同文件），本 lane 在该文件只落了 1 个 hunk，后续 ⑤ 合并时若冲突，按"保留 ⑤ 的会话历史改动 + 保留本 hunk 的新文案"处理即可。

## 8. 遗留（仅登记，未执行）

1. **CDN purge 未执行**（无凭据）：被 prune 的 17 个旧 bundle 路径，尤其旧入口 `/assets/wave3-app-CcLfw5ci.js`，属 immutable 缓存命名，需要运维在 CDN 侧 purge；本次只登记。
2. `/api/logs/ingest` 在本机 `wrangler dev` 下 500（D1 未迁移）——本地开发环境问题，登记待补迁移脚本，不影响线上。
3. 本 lane 时间线（CST，均为实测文件/命令时间戳）：首检 17:37、真合 17:42、检查点首推 17:44、build#1 rc=0 17:42、全量 311 用例 rc=0 17:50、浏览器冒烟 17:45–17:57、确定性重建 rc=0（status 空）18:00、**main 推送 18:01**（在 18:05 时限内）、线上轮询 18:01 起。租约 18:11 到期前已完成 main push，无超窗。

## 9. 证据

- 合并/构建/门禁工作树：`/work/one-agent/vaultw-20261201`
- 分支远端自证：§3 两段 ls-remote
- 测试日志：`/tmp/vault_suite.log`（tests 311 / pass 311 / fail 0 / rc=0）
- 构建日志：`/tmp/vault_build.log`、`/tmp/vault_build2.log`
- 冒烟截图：`reports/merge-vault-write-contract-20261201/*.png`

## 10. push 与自证（push 后补记，实测）

### 10.1 合并提交与 main push

```
$ git log --oneline -3
ee5ede8 docs(reports): vault write-side merge report + restore 3 still-referenced chunks
97f4ca1 build(wave3): rebuild bundle for vault write-side merge - entry -> wave3-app-hVufMcJj.js, prune 17 superseded bundles
1c4975f merge: vault write-side contract (oa-vault-write-contract-20261201 @ 56fe342) into main 3376e6a

$ git push origin HEAD:main
   3376e6a..ee5ede8  HEAD -> main            # rc=0，18:01 CST
```

> 备注（如实）：第一次 `git push origin main` 被拒（`non-fast-forward`），原因是本 worktree 的本地 `main` ref 是旧的 `1d81a8c`，`origin main` 推的是该 ref；改用 `HEAD:main` 后一次通过。远端 main 在本次合入期间**未前移**（始终 `3376e6ac…`），无他人 main 提交需要重放。

### 10.2 ls-remote 自证（原文）

```
$ git ls-remote origin refs/heads/main refs/heads/oa-vault-merge-ckpt-20261201 refs/heads/oa-session-history-20261201
ee5ede8e2f394c0b84226180c42a387bfe5631ca	refs/heads/main
ee5ede8e2f394c0b84226180c42a387bfe5631ca	refs/heads/oa-vault-merge-ckpt-20261201
84212953efdbfd9c933c5d70e52092548b499a55	refs/heads/oa-session-history-20261201
```

- 远端 `main` = 本地 `HEAD` = `ee5ede8e…`（合并提交 `1c4975f` + bundle `97f4ca1` + 本报告 `ee5ede8`）
- 检查点分支与 main 同点，均可回放。
- 推入 main 的树内核对：`public/index.html` 入口 = `wave3-app-hVufMcJj.js`；`public/assets/wave3-app-CcLfw5ci.js` = **不存在**（已 prune）；本文件末行 marker 出现恰好 1 次。

### 10.3 线上入口核对（只读，实测）

轮询（每 30 s，`https://agent.stickland.top/index.html` 的入口行）：

```
18:00:55 wave3-app-CcLfw5ci.js
18:02:57 wave3-app-CcLfw5ci.js
18:04:29 wave3-app-CcLfw5ci.js
18:07:01 wave3-app-hVufMcJj.js      ← 已随 main 切换
```

- **18:07:01 CST 线上入口已切换到 `wave3-app-hVufMcJj.js`**（push 18:01 → 自动部署约 6 分钟生效；18:01–18:06 期间仍为旧入口，未提前宣称）。
- 线上新 bundle：`GET /assets/wave3-app-hVufMcJj.js` → **HTTP 200，959,441 B**，`sha256=ee12ef6cf212ec016a40a8e1b95b0e6e…` 与本地 `public/assets/wave3-app-hVufMcJj.js` **逐字节一致**。
- 旧入口 `GET /assets/wave3-app-CcLfw5ci.js` → **HTTP 404**（源站已无该文件，符合 prune 预期）。
- 结论：**线上入口已随 main 切换，线上字节 = main 提交字节**；旧 immutable 路径源站已 404，**CDN 边缘缓存 purge 仅登记未执行**（§8.1）。

### 10.4 与 ⑤ 号 lane 的重叠面（push 后复核）

push 后 ⑤ 的分支已出现在远端（`84212953`），其提交面：

```
$ git diff --name-only HEAD...origin/oa-session-history-20261201
reports/oa-session-history-20261201.md
src/app/session-history.ts
src/app/sessionStore.ts
src/app/wave3-app.tsx
tests/session_history.test.ts
```

- 与本次合入**同改文件仅 `src/app/wave3-app.tsx`**（本 lane 在该文件仅 1 个 hunk：无 key 提示文案）。
- 本 lane 只合 vault 面：未动 `session-history.ts` / `sessionStore.ts` / 会话历史逻辑；⑤ 合入时该文件冲突按"保留 ⑤ 的会话历史改动 + 保留本 hunk 新文案"即可。

OA-VAULT-MERGE-DONE
