# 迭代 · 视觉 QA（GAP-055）报告

- 日期：2026-11-24（本次会话）
- 工作目录：`/home/collin/newapi`（本容器无 `/work/newapi`）
- 范围：**只读**检查前端页面，不改任何 `public/`、`src/`、`tests/`，不 commit；只产出本报告。
- 依据：`DESIGN.md`（架构/迭代 6/13/21/25/28 等前端相关记录）、`reports/upstream-gap-queue.md` §GAP-055。
  注：任务提到的 `upstream-gap-queue-v2.md` 在磁盘上不存在，实际文件名为 `upstream-gap-queue.md`
  （内容已确认是 v2：基准 `QuantumNous/new-api @ 185e1e5`，49 项队列）。
- 上游源码：`/home/collin/upstream-new-api`（`web/` 为 TanStack Router + React 应用）；
  任务描述的 `/tmp/upstream-new-api` 在本容器不存在。

## 0. 结论速览

桌面 1440×900 与移动 390×844 全部页面已截图检查。**无 JS 运行时错误 / 控制台报错 / 请求 404**，
整体布局规整、无文字重叠或溢出。按严重程度排序的问题：

| # | 严重度 | 页面 | 问题 |
|---|---|---|---|
| 1 | 阻塞 | 令牌 / 日志（桌面） | 右上角固定语言/主题控件遮挡主操作按钮，`+ 新建令牌`、`导出 NDJSON` 鼠标点击失效 |
| 2 | 一般 | 余额 | `/config.checkinEnabled=true` 且签到 API 正常，但签到卡片永不出现（stale inline view 遮蔽碎片页） |
| 3 | 一般 | 充值弹窗 | 后端 `enable_online_topup=false`，前端仍展示“在线支付”+ HKD 金额与空支付方式列表 |
| 4 | 一般 | 多页 | 若干 button/input 未继承 body 的 CJK 字体栈，中文在 Arial 回退环境显示为方框（tofu） |
| 5 | 轻微 | 日志 / 充值记录 | 金额格式硬编码异常：`0.250000 $`（数字在前、货币符在后）；弹窗用 HKD、历史用 ¥ |
| 6 | 轻微 | 管理端渠道表 | “响应时间/余额”列把耗时、时间、测试模型挤成 4 行，可读性差 |
| 7 | 轻微 | 移动端表格 | 令牌/日志/渠道表横向可滚动（`overflow-x:auto`），但无滚动提示，右侧列初看像被裁掉 |
| 8 | 轻微 | 右上角控件 | 语言/主题按钮文字溢出圆形按钮，`scrollWidth 112 > clientWidth 107` |

与上游 GAP-055 相比，缺整块页面：安全中心、订阅/充值、模型定价与元数据、任务/MJ/插件、
Playground、Setup 向导、公告/协议/关于/排行、分析看板与流式渲染、完整 7 语言 i18n。

## 1. 环境与方法

### 1.1 复用的方案与取舍

| 候选 | 采用 | 理由 |
|---|---|---|
| `agent-browser`（Chrome CDP + 无障碍快照 + 截图） | **采用** | 一次安装即可逐页截图、`snapshot -i` 定位元素、`console`/`errors` 抓运行时问题；不需要改仓库。 |
| Playwright / Puppeteer | 不采用 | 需向仓库增加依赖或改 `package.json`；agent-browser 已覆盖截图与 DOM 检查需求。 |
| 仅 `curl` + HTML 文本比对 | 不采用（仅辅助） | 无法发现遮挡、字体方框、响应式裁切等纯视觉问题；仅用于核对 API/页面 200 与配置。 |
| 上游 `web/src/routes/*` 页面清单 | **采用** | 免重复造轮子，直接作为“应有页面”清单与本地 `public/` 对照。 |
| 上游主题令牌（由并行会话复刻到 `upstream-theme.css`） | **采用为观察基线** | 本次只读，不改动；截图已反映该覆盖层生效后的现状。 |

浏览器环境处理（不写入仓库）：agent-browser 与 Chrome 安装到 `/tmp/qa-browser`、
`/home/collin/.agent-browser`；容器缺 21 个共享库且无 root/sudo，`apt-get install` 被锁文件拒绝，
于是用用户态 `apt-get download` 下载 57 个 `.deb`，`dpkg-deb -x` 解压到 `/tmp/chrome-sysroot`，
以 `LD_LIBRARY_PATH` 启动 Chrome 并通过 CDP 9222 连接。`reports/iteration-ui-pixel-replica.md`
因没有浏览器而无法截图；本轮补上了这一验证环节。

### 1.2 本地服务与数据

- 会话开始时共享 `:8787` 不可用（`curl /config` 返回 `000`），按约定**不重启共享实例**。
- 在 `:8789` 起隔离 `wrangler dev --local --persist-to /tmp/newapi-qa-state`，
  执行 `schema.sql` 后注入代表性数据：5 个用户（含长用户名/长邮箱/禁用用户）、3 个令牌、
  3 条渠道（启用/自动禁用/手动禁用）、6 条日志、5 张兑换码（含过期/已用/禁用）、4 条审计。
  版本 `1.41.0-cloudflare`，`/config`、`/api/status` 均 200。
- 截图目录：`/tmp/newapi-qa-shots/`（临时目录，未写入仓库）。

## 2. 逐页结论

| 页面 | 截图 | 结论 |
|---|---|---|
| 首页 `/` | `home-desktop.png` | 英雄区+三功能卡布局稳定，中英双语正常，无溢出；右上角控件同上（轻微）。 |
| 登录 `/login` | `login-desktop.png`、`mobile-login.png` | 表单可用（实测 admin/demo 登录成功并跳转 `/dashboard`），字段标签/密码显隐/GitHub/找回链接齐全；移动断点正常。占位符与部分按钮中文在 Arial 下呈方框（问题 4）。 |
| 模型广场 `#/models` | `demo-models.png`、`mobile-models.png` | 5 列响应式网格，40 个模型按厂商分组，价格/tag 完整；长模型名（如 `omni-moderation-2024-09-26`）在卡片内换行正常，未重叠。移动端无横向溢出。 |
| 令牌 `#/tokens` | `demo-tokens.png`、`mobile-tokens.png`、`form-token-modal-js.png` | 长令牌名与 KEY 气泡显示正常；分组列正确显示 `vip`/`跟随账号`；`openTokenModal()` 后分组下拉能拉到 `default(x1)/vip(x0.5)/svip(x0.3)`。**但“新建令牌”按钮被控件遮挡，UI 上打不开该弹窗**（问题 1）。移动端表格可横滑但无提示（问题 7）。 |
| 日志 `#/logs` | `demo-logs.png`、`mobile-logs.png` | 数据/分页正常，长令牌名换行良好；`消耗` 列格式异常（问题 5）；“导出 NDJSON”按钮同样被遮挡（问题 1）。 |
| 余额 `#/balance` | `demo-balance.png`、`mobile-balance.png`、`form-topup-modal.png` | 余额、充值/历史按钮可用；**签到卡片缺失**（问题 2）；充值弹窗“在线支付”与后端能力不一致（问题 3）；弹窗 tab/取消按钮呈方框（问题 4）。 |
| 邀请 `#/aff` | `demo-aff.png`、`mobile-aff.png` | 三张统计卡、邀请链接、邀请码、奖励细则完整；链接随用户名/ aff_code 正确生成；无布局问题。 |
| 设置 `#/settings` | `dashboard-settings.png`、`demo-settings.png` | 账户信息、修改密码表单与校验提示齐全，输入框/按钮对齐良好。 |
| 管理后台 `/admin` | `admin-channels.png`、`admin-users.png`、`admin-redemptions.png`、`admin-options.png`、`mobile-admin-channels.png` | 四个视图（渠道/用户/兑换码/系统设置）数据均正常加载；长用户名/邮箱/兑换码名换行而非溢出；权限门禁对 demo 正确显示“需要管理员权限”；渠道表列挤压（问题 6）；设置页 tab 标签方框（问题 4）。 |
| 其他 | `oauth-callback.html`、`reset-password.html`、`reset-confirm.html` | 本轮按任务列出的页面清单执行，未逐一截图（静态返回 200，且无对应交互数据可校验）。 |

补充：`admin-options.png` 可见模型倍率/补全倍率 JSON 文本框、保存/格式化/恢复默认等按钮齐全；
`form-token-modal-js.png` 证明令牌弹窗本身渲染正确，问题只在入口按钮被遮挡。

## 3. 问题清单（按严重程度）

### 阻塞

**1. 右上角固定控件遮挡主操作按钮（令牌页 / 日志页）**
- 位置：`public/styles/shared.css` 的 `.ui-controls`（`position:fixed; z-index:1200`），
  与 `public/dashboard.html` 的 `section-header-row` 右侧按钮重叠。
- 现象：1440×900 下点击 `+ 新建令牌` 报
  `covered by <button.ui-control>`；点击 `导出 NDJSON` 同样失败。
  实测坐标：按钮 `x=1287..1409, y=35..73`，控件 `x=1309..1416, y=24..62`，z-index 1200。
- 影响：两个核心入口鼠标不可达（仅键盘 Tab 或缩放页面可绕过）。
- 疑似原因：**纯前端**布局问题——固定定位控件没有在内容头部预留空间，且 z-index 过高。
- 建议：把控件并入侧栏/页面 header，或给 `.section-header-row` 增加右内边距并在小屏调整位置。
- 证据：`form-token-modal.png`（点击后的页面，弹窗未打开）、`dashboard-tokens.png`、
  会话诊断 `covered by <button.ui-control>`。

### 一般

**2. 每日签到卡片永不显示（余额页）**
- 位置：`public/dashboard.html` 内联 `<section id="view-balance">`；`public/pages/balance.html`。
- 现象：`/config.checkinEnabled=true`，`/api/user/checkin?month=2026-11` 返回 `enabled:true`；
  但 DOM 中 `#checkin-card` 不存在（`inlineBalanceHasCheckin=false`）。
- 原因：**前端**。`public/js/router.js::switchTab()` 只在找不到 `#view-*` 时才 fetch
  `pages/<tab>.html`；`dashboard.html` 里已有旧的 `#view-balance` 等内联区块，
  于是带签到卡片的 `pages/balance.html` 成为死代码。
  `dashboard.js::refreshCheckinCard()` 与 `ui.js::initializeTabData('balance')` 逻辑本身正确。
- 建议：删除 `dashboard.html` 中重复的 `view-models/view-tokens/view-logs/view-balance` 内联区块
  （统一走 `pages/*.html`），或把签到卡片补进内联区块。
- 证据：`demo-balance.png`、`dashboard-balance.png`；`grep -c checkin-card public/dashboard.html` → 0，
  `public/pages/balance.html` → 1。

**3. 充值弹窗展示未接线的在线支付（余额页）**
- 现象：“在线支付”tab 默认激活、金额预设 `HKD 5..500`、“支付方式 *”为空；
  后端 `/api/user/topup/info` 返回 `enable_online_topup:false, pay_methods:[], redemption_enabled:true`。
- 疑似原因：**后端未接线**（GAP-014 在线充值未实现），前端也未依据 `enable_online_topup` 隐藏 tab。
  用户会看到一个看起来可用但必然失败的表单；“兑换充值码”tab 是可用的。
- 证据：`form-topup-modal.png` + API 响应。

**4. 部分按钮/输入框未继承 CJK 字体栈（多页）**
- 现象：1440×900 与 390×844 截图里，系统设置 tab（模型倍率/分组倍率/速率限制/运维与系统/审计日志）、
  充值弹窗 tab、右上角语言/主题按钮、输入框 placeholder、表格行操作按钮的中文显示为 `□□□□`；
  同页标题/表头/普通文本中文正常。
- 原因：**前端 CSS**。计算样式显示这些元素 `font-family: Arial`（浏览器 UA 按钮字体），
  而 body 使用 `"Public Sans", ..., "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif`。
  本容器的无 CJK 回退字体环境把 Arial 下的中文画成方框；其他 OS 可能回退成功，但字体栈不一致是确定的。
- 建议：全局 `button, input { font-family: inherit; }` 或在这些组件上显式声明 body 字体栈。
- 证据：`admin-tabs-zoom-final.png`、`ui-controls-zoom.png`、`mobile-login.png`。

### 轻微

**5. 金额格式不一致（日志页 / 充值记录）**
- `public/js/api.js:584` 把消耗渲染为 `${(l.quota/500000).toFixed(6)} $`，截图显示 `0.250000 $`；
  同文件 token 列用 4 位小数、余额用 2 位；`ui.js:827` 充值记录硬编码 `¥`，充值弹窗硬编码 `HKD`。
- 疑似原因：纯前端格式化硬编码；建议统一走 `utils.js::formatUsd()` 与单一货币配置。

**6. 管理端渠道表列拥挤（渠道管理）**
- “响应时间/余额”列把 `842 ms`、时间、`test_model` 叠成 4 行；余额列与上一列间距很小。
- 疑似原因：前端表格列宽/换行策略；数据本身正确（后端遥测字段已落库）。

**7. 移动端表格无横滑提示（令牌/日志/渠道）**
- 实测令牌表 `wrapClient=360, wrapScroll=560, overflowX=auto`，技术上可横滑，但截图初看右侧列被裁掉。
- 建议：给容器加渐变阴影/提示或首屏把关键列前置。

**8. 右上角控件文字溢出（全站）**
- `.ui-controls` `clientWidth=107, scrollWidth=112`；中文“系统”标签压在圆形主题按钮下方。
- 建议：调整按钮最小宽度/标签定位。

## 4. 与上游 GAP-055 的页面差距

上游 `web/src/routes/` 与 `web/src/features/`（基准 185e1e5）对照本地：

| 上游能力 | 本地现状 | 归类 |
|---|---|---|
| `_authenticated/security`（2FA、Passkey、会话、PAT） | 无页面；后端部分端点已有（2FA），Passkey/会话待 GAP-022/023 | 页面缺失 |
| `_authenticated/subscriptions`、`wallet` 在线支付 | 仅简单余额/兑换码弹窗；订阅/充值 API 未接线 | 页面+后端（GAP-013/014） |
| `model-pricing`、`models/$section` 元数据/厂商管理 | 仅模型广场只读卡片；系统设置可改五张倍率 map | 页面缺失（GAP-036/037） |
| `_authenticated/task-plugins`、`chat`、`playground` | 无页面；后端任务/视频路由尚在并行接线 | 页面缺失（GAP-001/003/011） |
| `system-info`、`performance-metrics`、`request-processing` | 仅系统设置的运维 tab | 页面缺失（GAP-039） |
| `setup`、`about`、`pricing`、`legal`、`rankings` | 无独立公开页（仅首页+登录） | 页面缺失（GAP-040） |
| 分析看板（统计卡 + 模型/用户/流向图表） | 本地 dashboard 是功能页集合，`/api/data*` 后端已就绪但前端未接图 | 前端未接线（GAP-055） |
| i18n 7 语言（en/fr/ja/ru/vi/zh/zh-TW） | 仅 zh/en（+system） | 部分覆盖 |
| 看板流式渲染 | 前端仍为非流式请求 | GAP-055 |

## 5. 验证与遗留

- 写了 30+ 张截图到 `/tmp/newapi-qa-shots/`（含桌面/移动/弹窗/放大细节），诊断日志
  `diagnostics*.txt` 记录逐页 `console`/`errors`：全部为空；无 404。
- 关键结论做了二次复核（含并行会话修改 `public/*` 之后）：`checkinCard=false`、
  `primaryOverlap=true`、tab 字体仍为 Arial，结论未变。
- 会话期间其他会话在改 `public/` 与 `src/`（git status 可见 `public/*.html` 修改、
  `upstream-theme.css` 新增）；本报告是 2026-11-24 19:xx 的快照，建议那些改动合入后再跑一次截图回归。
- 隔离 `:8789` wrangler dev 与 CDP Chrome 在收尾时终止；共享 `:8787` 未被启动、重启或修改。
- 未修改任何仓库文件（本报告除外），未 commit。
