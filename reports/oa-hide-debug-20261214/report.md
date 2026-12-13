# one-agent · 调试标签默认隐藏（开发者模式）

分支：`fix/one-agent-hide-debug-20261214`
Marker：**OA-HIDE-DEBUG-20261214-DONE**
基线：`origin/beta` = `f87044b`（merge: CNB 补齐 v31/v33/v34/v35 stage）
隔离克隆：`/work/one-agent-hide-debug-20261214`（未触碰共享 `/work/one-agent`）
临时文件：`/tmp/lane-oa-hide-debug/`

---

## 0. Gate0（先确认落点，零写入前完成）

| 检查项 | 要求 | 实测 | 结论 |
|---|---|---|---|
| hostname | 不能是控制面 `hcss-ecs-47d5` | `756510241fd7` | PASS |
| `/work` | 必须存在 | 存在（`drwxr-xr-x 11 root root`） | PASS |
| 磁盘可用 | > 20G | `overlay 108G`，可用 **105G** | PASS |

三项全过才开始写。克隆用 staged 凭据
`-c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，
未使用匿名克隆；`origin/beta` 存在（与 `origin/main` 同 sha），基线取 beta。

---

## 1. 问题（2026-12-14 线上实测 `https://agent.stickland.top`）

线上 `index.html` 指向 `/assets/wave3-app-DnlQ1-1E.js`；本地按基线源码
`npm run build:wave3` 产出的同名 bundle（同 hash）证明**线上产物 = 基线源码**，
因此下述问题在源码层可复现、可在源码层修：

- header 常驻 `会话 <sessionId 前 8 位>`（内部 ID）。
- 侧栏「更多」里挂着整棵 session tree：`showIds` 输出 entry id 前缀（hash 观感）、
  `custom/…` 一类内部条目、每条目的 JSON 预览、navigate / fork 按钮。
- 右面板「详情」露出 provider 注册表、目录快照模型数、tokens 上限。
- 右面板「高级 / 调试」整块（生成流、usage、预算与审批门禁、任务账本、
  审批 demo、改动预览、定时任务、MCP 工具、快照与存储、终端）。
- 侧栏每行的「导出」JSONL 与「导入会话 JSONL」——内部格式，普通用户用不上。

这些都是开发/排查用的内部面，默认占屏且不简洁。

---

## 2. 改了什么

### 2.1 新增 `src/app/dev-mode.ts`（开发者模式状态）

- 独立 localStorage 键 `oa-dev-mode-v1`，值 `"on"` / `"off"`。
- 为什么**不**塞进 `providers/settings.ts` 的 `AppSettings`/`persistedSettings`：
  那份持久化投影被 vault 写侧契约锁定为「provider/modelId/baseUrl/thinkingLevel」
  四键（`tests/oa_gap_q5_thinking.test.ts` 断言 exact keys）；开发者模式既不是
  密钥也不是模型配置，塞进去会污染「设置」语义并触发形状断言。独立键更小、更可测。
- 失败语义：存储不可读 → **关闭**（默认安全，不抛错）；不可写 → 返回 `false`，
  由 UI 明确提示「刷新后会回到默认」，不静默假装已持久化。

### 2.2 `src/app/wave3-app.tsx`

| 位置 | 默认（开发者模式关） | 开启后 |
|---|---|---|
| header 副标题 | 不渲染（无 `active-session-id`） | `会话 <id8>` 回来 |
| 侧栏「更多 · 开发者」 | 不渲染（整棵 session tree 连 id/fork/JSON 预览都不挂载） | 原样回来 |
| 侧栏每行「导出」/「导入会话 JSONL」 | 不渲染 | 回来 |
| 右面板「详情」 | 不渲染（注册表/目录/预算上限都不挂载） | 回来（testid 改为 `settings-details`） |
| 右面板「高级 / 调试」 | **整块不渲染**（不是 CSS 隐藏） | 回来 |
| 设置里的开关 | 「开发者模式 / 已关闭」+ checkbox | 「已开启」 |

- `Wave3AppProps` 增加可选 `devMode?: boolean`：作为初始值，供无 DOM 的 SSR
  渲染与测试一个确定起点；生产入口 `mountWave3App` 不传 → 读 localStorage。
- 根节点新增 `data-dev-mode="true|false"`，供回测/外部探针判定。
- 切换开关即时生效 + toast 反馈（成功/未落盘两种文案）。
- 开关放在**设置里**（右面板顶部，`data-testid="dev-mode-section"`）；窄屏右面板
  默认收起，从 header 的「打开右侧面板」按钮进入即可看到开关。

### 2.3 测试

新增 `tests/oa_hide_debug_devmode_20261214.test.tsx`（2 条）：

1. `dev-mode.ts` 持久化语义：默认关、`save→load` 往返、脏值/不可读/不可写降级。
2. 真实 `Wave3App` + jsdom 点击路径：默认界面无 session ID / 树 / 详情 / 高级调试 /
   JSONL 导入导出，但开关可见；点一下全部找回且 `oa-dev-mode-v1=on`；
   重新挂载仍开启；关掉再挂载回到干净界面。

另在 `oa_wave3_app_backtest.test.tsx` 增 1 条默认/开启双向 SSR 断言（共 **3 条新用例**，
与 §3.3 的 747→750 对得上）。

既有用例按「新默认」显式开启开发者模式（只加 `devMode: true` / `devMode` 一行，
不改任何断言语义）：`oa_wave3_app_backtest`、`oa_gap_q6_session_actions_ui`、
`oa_history_live_paths_20261203`、`ui_beautify`、`oa_s3_vault_panel`、`oa_s3_wiring`、
`oa_gap_q4_wave3_live`、`oa_gapq4_f4_overflow`、`oa_obs1_stopretry_20261205`。

---

## 3. 回测

### 3.1 typecheck

```
$ npm run typecheck:app
> tsc -p tsconfig.app.json          # 0 error
```

### 3.2 build:wave3

```
$ npm run build:wave3
✓ built in 18.78s
public/assets/wave3-app-Cs_jW6vq.js   6,734 kB │ gzip: 2,822 kB
```

（`vite.config.ts` 的 `emptyOutDir:false` 保留历史 bundle；`public/index.html`
按仓库约定不在本分支改写——发布时由 `scripts/build-wave3-release.sh` 构建并切换入口。）

### 3.3 全量 TS 套件（`tests/run_oa_wave3_full_suite.sh`）

| | tests | pass | fail | skipped |
|---|---|---|---|---|
| 基线（origin/beta，改动前） | 747 | 745 | 1 | 1 |
| 改后 | **750** | **748** | 1 | 1 |

新增 3 条（本改动的锁），**没有新增失败**。
唯一失败 `P5 no asset/build-surface rollback rode along with the relink`
（`tests/oa_pyodide_lockin_57a.test.ts`）在**基线就失败**：它要求
`public/index.html` 的入口是 `wave3-app-*.js`，而基线 pin 的是
`index-5285dcbc10.js`。与本改动无关（本分支未动 `public/index.html`）。
原始日志：`suite-baseline.txt` / `suite-after.txt`。

### 3.4 真机浏览器验证（真实 Chromium，加载真实 release bundle）

方式：`npm run build:wave3` → 用 `scripts/wave3_entry.py switch` 把临时站点的
`index.html` 指向本次产物 `wave3-app-Cs_jW6vq.js` → `python3 -m http.server 8123`
→ Playwright（Chromium 1259）真机渲染 + 真实点击/勾选/刷新。
脚本：`probe-browser.mjs`；完整输出：`browser-checks.log`；
截图：`desktop-1-default.png`、`desktop-3-devmode-on-expanded.png`、
`desktop-4-devmode-off-again.png`、`mobile-540-1-default.png`、
`mobile-540-3-devmode-on.png`、`mobile-540-4-devmode-on-tree.png`。

**结果：28/28 PASS**（桌面 1440×900 + 窄屏 540×900）。

桌面 1440×900：

| 断言 | 结果 |
|---|---|
| 干净起点无 `oa-dev-mode-v1` | PASS |
| 默认无 session ID（header 文本 `one-agent 深色`，无「会话 xxxxxxxx」） | PASS |
| 默认无 session tree / 侧栏「更多」 | PASS |
| 默认无「高级 / 调试」、无生成调试面板 | PASS |
| 默认无「详情」（注册表 / budget-store） | PASS |
| 默认无 JSONL 导入 / 每行导出 | PASS |
| 根节点 `data-dev-mode=false` | PASS |
| 设置里开关存在且 `data-on=false`、checkbox 未勾选 | PASS |
| 开启后 session ID 回来（`会话 ec463742`） | PASS |
| 开启后「详情」回来 | PASS |
| 开启后「高级 / 调试」+ 生成面板回来 | PASS |
| 开启后侧栏「更多 · 开发者」回来 | PASS |
| 开启后会话树 + `tree-node` + JSONL 导入/导出回来 | PASS |
| 状态落盘 `oa-dev-mode-v1=on` | PASS |
| **刷新后仍开启**（持久化） | PASS |
| 关掉后回到干净界面，开关仍可见 | PASS |
| 关闭落盘 `oa-dev-mode-v1=off` | PASS |
| 无 pageerror / console error | PASS |

窄屏 540×900：

| 断言 | 结果 |
|---|---|
| 默认无 session ID、无树、无高级调试、无详情 | PASS |
| `data-dev-mode=false` | PASS |
| 右面板默认收起（开关需从 header 进设置） | PASS |
| 进设置后开关可见（`data-on=false`） | PASS |
| 勾选后 session ID + 高级调试 + 详情一起回来 | PASS |
| 侧栏抽屉里能找回「更多 · 开发者」与会话树（`tree-node=1`） | PASS |
| 状态落盘 `on` | PASS |
| 无 pageerror / console error | PASS |

唯一被过滤的 console 噪声：本地 `python3 -m http.server` 不支持 `POST /api/logs`
（日志上报），返回 501；线上 Worker 侧该端点存在，与本改动无关，两个视口都过滤并记录。

---

## 4. 边界与未做

- **未合入** `beta` / `main`，未删任何分支；只推 `fix/one-agent-hide-debug-20261214`。
- **未部署**，未触发 CI/CNB，未改 `public/index.html`、未提交 `public/assets/` 产物
  （仓库约定：发布流水线 `scripts/build-wave3-release.sh` 构建并切换入口）。
- 默认界面仍保留普通用户需要的元素：新建任务、最近会话、会话切换/删除、
  模型与网关设置、思考级别、主题、全局搜索、composer、审批内联卡片、空状态引导。
- 「本机密钥（可选）」vault 面板仍在侧栏底部（用户自己的 key 管理，非调试信息）。
- 开发者模式状态是**本机偏好**（localStorage），不随会话/账号同步——与既有的
  `oa-theme`、`oa-wave3-settings-v1` 一致。

---

## 5. 分支 head

- 分支：`fix/one-agent-hide-debug-20261214`
- **功能提交（代码 + 测试 + 本报告正文，同一个提交）：
  `b3c5dabc3a500a956682c8380403398fef830955`**
  —— 已推送并实测读到（下表），`git ls-remote` 可直接核实：

```bash
# 推送后立即读到（原文）：
$ git ls-remote --heads https://github.com/stickland1101/one-agent.git fix/one-agent-hide-debug-20261214
b3c5dabc3a500a956682c8380403398fef830955	refs/heads/fix/one-agent-hide-debug-20261214
```

- 该提交之后仅在报告里追加「head 记录」这一小节（不改代码/测试），因此
  **分支 head 以 `git ls-remote` 输出为准**：其 sha 对应的提交信息为
  `fix(ui): 调试标签默认隐藏，收进设置里的开发者模式（OA-HIDE-DEBUG-20261214）`；
  再往前的 `b3c5dab…` 就是上面这一笔功能提交。
- `beta` / `main` 未被触碰：`f87044bbccb9bde56f3504462d207fbc78b6c3e2`
  （与基线一致，未合入、未强推、未删任何分支）。

---

OA-HIDE-DEBUG-20261214-DONE
