# oa-obs1-stopretry-20261205 — OBS-1 生成面 Stop/Retry 缺口修复

- 分支: fix/oa-obs1-stopretry-20261205（分支-only，禁写 main、禁部署）
- 基点: main @ 274d9e03d783e7af1ebec02695b831bc848ca75d
- 远端: https://github.com/stickland1101/one-agent.git
- 处置对象: 3432 OBS-1 生成面复测登记两缺口
  - (1) 生成错误无 Retry 按钮（靠重发）：生成失败态提供 Retry 入口，点按重发同一请求并清除错误态
  - (2) 无专用 Stop 按钮（中断靠新建任务、旧会话 aborted 且部分文本未进 transcript）：生成中提供 Stop 入口，点按中断当前生成且已生成部分文本写入 transcript 并可刷新读回
- 约束: 纯前端（WebContainer/Pyodide 浏览器内、无服务端沙箱）；UI 由真实功能驱动不加装饰填充；全局搜索保留（裁决③，不合并删除刀）；已删入口（PLAN.md 列明）必须仍不存在；vault 真生成完成面仍 gated 用户解锁（不冒充，mock/env 辅助轨验证 Stop/Retry 交互面并如实标注）

## seg0 — Gate0 + 骨架检查点
- Gate0: PASS（凭据文件落位 ~/.config/git/credentials 与 ~/.git-credentials，chmod 600，helper=store；timeout 60 git ls-remote refs/heads/main rc=0，头 274d9e03…）
- 取仓: tree:0 fetch + sparse/no-checkout 口径（git fetch --filter=tree:0 origin main），sparse-checkout cone = src tests reports scripts skills prompts worker
- 本检查点: 仅本报告骨架，push 后 ls-remote 回读自证

## seg1 — 代码定位与修复设计
- 定位（`src/app/wave3-app.tsx` live shell）：
  - `Composer` 被硬编码 `isRunning={false}`，其既有 Stop（`composer-abort`）永不渲染；`abortRef` 只被新建任务/切会话调用——中断靠新建任务、且旧会话 partial `streamText` 只在闭包/状态里、从未 `appendTranscript`。
  - 生成失败只 `appendTranscript` 错误行并置 `generation.phase="error"`，生成面板/主区无任何 Retry 入口，只能靠重发；且每次重发都会再 append 一条相同 user 消息。
  - `message_end(aborted)` 分支无条件写错误明细 + 外层 catch 再写「生成失败」，partial 文本丢失。
- 设计（纯前端、真实功能驱动、global search 与已删入口面零触碰）：
  - 新增 `stopped` 生成阶段；`lastFailedGeneration {text, sessionId, prior}` 在每次失败（凭据解析失败/未配置 key/busy/provider error/空内容）时由真实发送路径记录原始 prior 快照；turn 级 `stopRequested` 标志区分「用户点 Stop」与「切会话 abort」（后者保持原行为，不冒充 stopped）。
  - Stop：composer dock 生成操作条（主区常驻可见，不依赖右侧面板展开）在 `streaming` 时显示 `generation-stop`，调用 turn 级 requestStop → abort controller；turn 结束（resolve-aborted 或 throw 两路）由 `persistStoppedPartial()` 把已流式文本经 `appendTranscript` 落盘（无文本时落诚实「已停止（尚无已生成文本）」行），只落一次，阶段置 `stopped`。
  - Retry：`error` 时且 lastFailed 属当前会话才显示 `generation-retry`，点按清错误记录与错误态、按原 prior + 同一 prompt 重发（`appendUser:false`，不重复写 user 条目、不重复计 user tokens），成功清记录、再次失败重新记录。transcript 中先前失败行是追加式会话史的一部分，不改写删除。

## seg2 — 实施
- `986754f` feat: `src/app/wave3-app.tsx` 上述 Stop/Retry（含 dock 操作条、CSS、stopped 阶段、失败快照记忆、partial 落盘）。
- `2123dd5` test: `tests/oa_obs1_stopretry_20261205.test.tsx` + `tests/run_oa_obs1_stopretry_20261205.sh`——jsdom 驱动真实 Wave3App + mock `/api/proxy` fetch（env 源假 key，mock 辅助轨）：fail-first（首次 500→error→Retry→同 prompt 二次请求→RETRY_OK→done、Retry 消失、user 条目仅 1 条）；slow stream（→streaming 见 STOP_PARTIAL_1→Stop→stopped、transcript 与会话 JSONL 含 partial 且经真实 SessionManager 回读命中）。定向跑 rc=0（1/1 PASS）。
- 注：本 lane 中途会话迁移丢失旧租约未提交改动；seg0 已推远端未受损，代码以 `986754f` 在新租约重放并即时逐块推送（磁盘现状为准）。

## seg3 — 验证（双侧全量失败集对称差 + 双 tsc + agent-browser 真任务）
### 全量双侧对账
- 同命令仅 OUT 隔离、顺序跑：候选 `OUT=/tmp/oa-stopretry-out-cand2 bash tests/run_oa_wave3_full_suite.sh` → **607 tests / 606 pass / 0 fail / 1 skip, rc=0**；基线 main@274d9e0（fresh tree:0 clone + 同 cone sparse）`OUT=/tmp/oa-stopretry-out-base` → **606 / 605 / 0 / 1, rc=0**。
- 逐行抽 `not ok` 名集合：双侧失败集均 `{}`，**对称差 `{}`**；测试名差集候选独有恰新增回归测试 1 名、基线独有为空（607=606+1）。
- 类型门：候选与基线 `tsc -p tsconfig.json`、`tsc -p tsconfig.app.json` 均 **rc=0**；定向 `tests/run_oa_obs1_stopretry_20261205.sh` rc=0（1/1）。
- 首轮候选跑 sparse 漏 `eslint-rules/`、`public/` 致 fetch_lint/P5 两假阴性，已如实作废该轮、补齐稀疏集后双侧重跑（不沿用首轮结果）。证据 `oa-obs1-stopretry-20261205-evidence/full-suite-summary.txt`。

### agent-browser 真任务（session `oa-stopretry`，headless，mock/env 辅助轨 — 非 vault 真生成）
- 租约内 `npm i -g agent-browser`（首试 npm cache ENOENT 后以新 cache 重试 rc=0）+ `agent-browser install`（Chrome 158 已装），先 `skills get core` 再 `skills get dogfood`。构建 `OA_SECRET_SOURCE=env npm run build:wave3` rc=0（入口 `wave3-app-C6QI64FH.js`，临时切 index 后还原、构建产物已删）；本地 mock 服务供给 `public/` + 按 prompt 标记应答 `/api/proxy`（fail-first 500→SSE、slow SSE）+ 日志 sink，harness 注入 `process.env.OA_SECRET_SOURCE=env` shim（仅本地供给层、未入 shipped 代码）。vault 未解锁、未冒充真生成完成面，假 key 仅本地。
- ① 发 `OA_STOPRETRY_FAILFIRST` → `generation-panel data-state=error`、状态为 mock 500、`generation-retry` 在位（Stop 不在位），截图 `01-retry-error.png`；点 Retry → mock attempt2 同 prompt → `done`、`RETRY_OK_42`、Retry 消失，截图 `02-retry-success.png`。
- ② 发 `OA_STOPRETRY_SLOW` → `streaming` 且流出 `STOP_PARTIAL_1 STOP_PARTIAL_2`、`generation-stop` 在位，截图 `03-stop-streaming.png`；点 Stop → `stopped`、Stop 消失、partial 进入 message-list transcript。
- ③ 真实 reload → message-list 仍含 `STOP_PARTIAL_1` 与 `RETRY_OK_42`（刷新读回成立），截图 `04-after-stop-reload.png`。
- Console 面：flow 与 reload 两轮 `console`/`errors` 捕获均 **0 字节**。Network 面：除被测意图的 fail-first `POST /api/proxy` 500 外其余 200；初版 harness 未实现 `/api/logs/ingest` sink 致 pi-logger 3×404，已补 harness 路由后清日志 reload 复核 **5 请求全 200**、无意外失败。证据 `browser-result.json` + 4 截图，浏览器会话与 mock 服务已关闭。

### 不变量核验
- 全局搜索保留：未触碰 `GlobalSearch`（`global-search-open` 入口与 ⌘K 仍在，浏览器 snapshot 可见）。
- 已删入口仍不存在：`邀请/专家中心/技能/连接器/资料库/斐波那契/PLAN.md` 在 live shell 源（wave3-app/GlobalSearch）命中均为 0；本次只新增生成操作条按钮（真实状态驱动），无装饰填充入口。
- 部署面零写入：`public/index.html` 已还原至 `wave3-app-BZUnn3qe.js`，构建产物未跟踪入仓。

## 结论
- 3432 两缺口已在前端面闭合：生成失败态有 Retry（同请求重发、错误态清除、不重复 user 条目）；生成中主区有 Stop（中断当前 turn、部分文本落 transcript 并刷新读回）。双侧全量失败集对称差 ∅、双 tsc 双侧 rc=0、jsdom 定向与 agent-browser 真任务（mock/env 轨）全 PASS、console/errors 零。vault 真生成完成面仍 gated 用户解锁，未冒充。未写 main、未部署、未 force-push。

OA-OBS1-STOPRETRY-DONE
