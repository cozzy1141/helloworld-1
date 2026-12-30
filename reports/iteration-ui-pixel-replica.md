# 迭代 UI 像素级复刻 · GAP-055（核心页）— 报告

日期：2026-11-24
范围：仅 `public/` 前端文件；未触碰 `src/`、`tests/`、`package.json`、`DESIGN.md`、`wrangler.toml`，未 commit。

## 0. 结论速览

- 新增 `public/styles/upstream-theme.css`：把本地上游设计令牌（颜色 / 圆角 / 字体 / 侧栏宽度 / 组件尺寸）逐项对齐上游 QuantumNous/new-api 的 `web/src/styles/theme.css` + shadcn/base-ui primitives。
- 在 7 个完整页面（login / dashboard / admin / index / reset-password / reset-confirm / oauth-callback）最后加载该主题；`public/pages/*.html` 是注入 dashboard 的局部片段，自动继承。
- 登录页按上游 `AuthLayout` + `UserAuthForm` 结构补了字段标签（用户名或邮箱 / 密码 / 邮箱 / 确认密码），保留全部 id 与 JS 接线。
- `node tests/test_admin_frontend.mjs` → **33 passed, 0 failed**（基线不降）。
- 共享 :8787 在本会话开始时不可用（连接失败），按约定自起隔离实例 `:8801` 验证，验证后已杀。

**验证限制（重要）**：本容器无法运行浏览器，因此未能产出“当前页 vs 上游页”的逐像素截图对照。原因见 §5。以下结论基于上游源码/DOM/CSS 的逐项比对 + 可机器断言的令牌一致性，而非截图 diff。请在有浏览器的环境按 §5 复验。

---

## 1. 上游基准

- 仓库：`https://github.com/QuantumNous/new-api`，`web/` 为 TanStack Router + React + Tailwind v4 + shadcn/base-ui SPA。
- 说明：任务所述“执行端 /tmp/upstream-new-api 有 clone”在本实例不存在；已现场 `git clone --depth 1 --sparse` 到 `/tmp/upstream-new-api` 并 `sparse-checkout web/src web/public`。指定的 `185e1e5` 无法从远端直接 fetch（`couldn't find remote ref`），故以当前 main 的 `web/` 为对照基准；核心令牌（`styles/theme.css`）与布局（`components/layout`、`ui/sidebar.tsx`）稳定。
- 关键源码：
  - `web/src/styles/theme.css`（设计令牌，light/dark 两套）
  - `web/src/components/ui/{button,input,card,sidebar}.tsx`（组件尺寸）
  - `web/src/components/layout/components/{app-sidebar,nav-group}.tsx`（侧栏 13rem、菜单项）
  - `web/src/features/auth/auth-layout.tsx`、`sign-in/*`（登录页布局）
  - `web/src/features/dashboard/index.tsx`（看板信息架构）

### 上游令牌 → 本地映射

| 令牌 | 上游 light | 本地实现（`upstream-theme.css`） |
|---|---|---|
| background | `oklch(1 0 0)` | `--ui-bg: #ffffff` |
| foreground | `oklch(0.145 0 0)` | `--ui-text: oklch(0.145 0 0)` |
| primary | `oklch(0.692 0.141 243.716)` | `--ui-accent` 同值 |
| border | `oklch(0.93 0 0)` | `--ui-border` 同值 |
| radius | `1rem` | `--up-radius: 1rem` |
| sidebar 宽 | `13rem`（`SIDEBAR_WIDTH`） | `--up-sidebar-width: 13rem` |
| header 高 | `3rem` | `--up-header-height: 3rem` |
| 侧栏底色 | `color-mix(foreground 0.5%, background)` | `--up-sidebar-bg` 同义 |
| 表格头 | `color-mix(foreground 1.5%, background)` | `--up-table-header` 同义 |
| 字体 | Public Sans / system sans | `--font-body`/`--font-display` 同名栈 |
| dark bg/card | `oklch(0.235 0 0)` / `oklch(0.285 0 0)` | 同值覆盖 |

机器断言（脚本从上游 `theme.css` 抽取后比对本地文件，全部 True）：
`background / foreground / primary / border / radius / sidebar-primary-foreground` 均复刻；`SIDEBAR_WIDTH='13rem'`、`--app-header-height: 3rem` 均存在。

---

## 2. 逐页完成度与对照

> 说明：本地页面为无构建的原生 HTML/CSS/JS；“复刻”指把上游的视觉语言（配色、圆角、排版、组件尺寸、扁平化）映射到既有 DOM，而不改变业务接线与后端契约。

### 登录（`login.html`）— 结构 + 视觉对齐（约 80%）
- 对照上游 `auth-layout.tsx`：顶端 logo、居中窄栏（480px）、左对齐标题。
- 本地改动：卡片改为白底细边框、去玻璃拟态/径向渐变；标题左对齐、`1.5rem/600`；输入框扁平化（圆角 0.5rem、focus 3px 蓝色 ring）；主按钮蓝色实心、`min-height 2.25rem`；新增字段标签（`用户名或邮箱`、`密码`、`邮箱（可选）`、`确认密码`），与上游 `FormLabel` 一致。
- 保留：登录/注册切换、邮箱验证码、GitHub OAuth、找回密码链接、所有输入 id。
- 差距（未做）：上游的 Passkey 登录、Turnstile 人机校验、企业微信扫码、法律条款勾选、独立 sign-up/OTP 路由；这些依赖后端能力或新增页面，未纳入本轮。

### Dashboard / 控制台（`dashboard.html` + `pages/*`）— 外壳与组件对齐（约 60%）
- 对照上游：侧栏 13rem、菜单项 `h-8` 圆角、active 态为 12% 主色底 + 蓝字；主区 `1.5rem 2rem`；卡片白底细边框圆角；表格头浅灰、表体紧凑。
- 本地：模型广场 / 令牌 / 日志 / 余额 / 邀请 / 设置外壳全部继承新令牌与组件样式。
- 差距：上游 dashboard 是**分析看板**（统计卡 + 模型/用户/流向图表）；本地仍是功能页集合。后端 `/api/data*` 已就绪（迭代 25），但本轮不改后端、也不新增 JS，故未接线图表；「看板流式」亦未做。

### 渠道（`admin.html` #view-channels）— 视觉对齐（约 70%）
- 已覆盖：表格容器圆角+细边框、表头浅灰、按钮主/次色、表单控件扁平化、模态圆角。
- 功能面本就完整（多密钥池、连通性测试、余额刷新、批量启停）。上游差异主要是类型图标、分组徽章、更细的运维列样式；本轮只做视觉，不动业务列与 JS。

### 用户（`admin.html` #view-users）— 视觉对齐（约 70%）
- 表格/工具栏/额度模态随主题统一；权限矩阵与操作逻辑不变。
- 差距：上游用户页有分组徽章、额度明细气泡（quota-details-popover）等富交互；本轮未引入。

### 令牌（`dashboard.html` #view-tokens）— 视觉对齐（约 75%）
- 令牌表格、创建模态、KEY 气泡、状态徽章随主题统一；分组列沿用既有实现。
- 差距：上游 keys 页的“模型限制 / IP 限制”表单默认折叠、复制/编辑交互更丰富；本地这些输入仍注释隐藏（功能性差异，非本轮范围）。

### 日志（`dashboard.html` #view-logs`）— 视觉对齐（约 70%）
- 表格与分页控件统一为上游紧凑表格风格。
- 差距：上游 usage-logs 支持多维过滤（模型/令牌/分组/渠道/时间）、图表与导出面板；本地为最近 100 条 + NDJSON 导出 + 分页，过滤面较窄。

---

## 3. 候选可复用方案与取舍

| 方案 | 是否采用 | 理由 |
|---|---|---|
| 直接复用上游 `theme.css` 的 OKLCH 令牌（手写进 vanilla CSS） | **采用** | 零依赖、可精确对齐，且不引入构建步骤；本仓库是 Workers Assets 静态页，无打包器。 |
| Tailwind Play CDN | 不采用 | 运行时 JIT 体积大、需内联脚本（与既有 CSP 友好约束冲突）、离线/首屏不可控。上游用的是**构建期** Tailwind。 |
| shadcn/ui / React 组件库 | 不采用 | 需要 React + 构建链，与现有原生前端（`public/js/*`）架构冲突；令牌层面复用其设计即可。 |
| Semi Design CSS（上游历史版本所用） | 不采用 | 与当前上游 shadcn 视觉不一致，且样式包重，性价比低。 |
| Lucide 图标（上游使用） | 暂不采用 | 现有页面用内联 SVG，效果等价；引入图标包对“核心页”收益低。 |
| 复制上游 HTML 组件树 | 不采用 | 会破坏既有 id/`data-action` 接线与 `test_admin_frontend` 门禁，且需 React 运行时。 |

---

## 4. 改动清单

- 新增 `public/styles/upstream-theme.css`（令牌 + 外壳/侧栏/表格/表单/按钮/卡片/登录/模态/toast 的 vanilla 覆盖）。
- `public/login.html`：新增 6 个字段标签；加载主题。
- `public/{dashboard,admin,index,oauth-callback,reset-password,reset-confirm}.html`：在 `</head>` 前加载主题。
- 未改任何 `src/`、`tests/`、JS 逻辑、后端契约。

## 5. 测试与验证

- `node tests/test_admin_frontend.mjs` → **33 passed, 0 failed**（含 id 唯一、data-action 接线、静态文件存在、CSP 友好、API 路由白名单）。
  - 加 `ADMIN_BASE=...` 可跑 live 静态资源检查；本轮在隔离 :8801 上手工验证了 `/login.html`、`/dashboard.html`、`/admin.html`、`/styles/upstream-theme.css` 均 200。
- 令牌一致性：脚本抽取上游 `theme.css` 的 background/foreground/primary/border/radius 等与本地比对，全部命中；CSS 花括号平衡（56/56）。
- `public/login.html` id 唯一（19/19），新标签不影响 `login.js`。

**为什么没有截图**：本容器无可用浏览器。尝试 `agent-browser` → 未预装；`npm i -g` 被系统权限拒绝；本地安装成功但 Chrome 启动失败：缺失 `libglib-2.0.so.0` 等 **21 个**系统库，且无 root/`sudo`、`apt` 无包索引，无法安装 `--with-deps`。故无法产出真实截图 diff。已在报告中如实标注，未声称像素级通过。

**有浏览器环境的复验步骤**：
1. `npm run dev`（或共享 :8787），`curl /config` 应 200。
2. 登录 `admin / AdminPass123!`（seed 默认）。
3. 逐页截图：`/#/models`、`/#/tokens`、`/#/logs`、`/#/balance`、`/admin.html#/channels`、`#/users`、`login.html`。
4. 与上游 `web/`（`npm i && npm run dev`，需其后端）同分辨率（1440×900）对照；重点校：主色 `oklch(0.692 0.141 243.716)`、边框 `#ededed`、侧栏 208px、输入/按钮 32px 高、表格头浅灰、卡片圆角 12px。

## 6. 遗留问题

- **未完成截图验证**（环境限制，见 §5）。
- 上游缺失页仍未建：订阅/充值独立页、安全中心（Passkey/会话/PAT）、模型定价/元数据/厂商页、任务/视频/MJ/插件、Setup 向导、公告/协议/关于、Playground（GAP-011）、完整 i18n（上游 7 种语言）、看板流式与分析图表。
- 本地已有页面多为功能优先，与上游的**信息架构**差异（如 dashboard 分析视图、日志多维筛选、keys 富交互）需后续迭代补齐，且部分依赖后端字段/端点（多数已具备）。
- 主题以“覆盖层”方式加载；如后续迁移到构建期 Tailwind，可直接替换为上游原始令牌，减少维护成本。
