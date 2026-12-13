# 右侧面板简化 + 空态收敛（OA-PANEL-SIMPLIFY-20261214）

> 目标形态：**已经配置好的人，右栏不要天天占着；还在配置的人，一眼就知道下一步。**
> 分支 `fix/one-agent-panel-simplify-20261214`（stacked on `origin/beta` `f87044b`，未合入 beta/main）。

## 1. 现场问题（live 站点 agent.stickland.top，2026-12-14 量测）

| 现象 | 代码位置（改前） | 代价 |
|---|---|---|
| 宽屏一律 `rightOpen = innerWidth >= 1024`，配置完仍常驻 380px 三栏 | `wave3-app.tsx` `useState(() => window.innerWidth >= 1024)` | 配置完成后主对话区永久被压窄，无"我不用了"的表达方式 |
| 右栏两段长说明（网关、vault 与 key 的区别）常驻正文 | `.oa-panel-note` ×2 | 每次打开都要重读一遍已知信息 |
| 导入会话 JSONL 是侧栏底部整行按钮，导出口令在每一行常显 | `.oa-session-import` / `.oa-recent-export` | 低频维护动作占着主界面 |
| 空态三张步骤卡「1 新建任务 / 2 填网关与 key / 3 发送消息」 | `.oa-onboarding` | 三个入口侧栏/右栏/输入框本来就有，空态只是重复了一遍 |
| 保存失败提示出现两次 | `settingsSaveError` 两处渲染 | 噪声 |

## 2. 改法（每个点都对应一句用户可感知的话）

### 2.1 右栏默认关闭，且记住用户的开/合偏好
新文件 `src/app/ui-prefs.ts`（纯函数 + 浏览器本地存储，无密钥）：

```
stored choice ("open"/"closed")  →  用户点击过就永远听用户的
否则 setup complete               →  收起（不再占位）
否则 未配置                       →  打开（它是唯一填网关 + key 的入口）
```

- 所有用户主动开/合（右栏 `收起`、顶栏 <kbd>设置</kbd> 图标、空态/发送提示里的「去配置」）都走
  `setRightPanelOpen()`，写 `oa-ui-right-panel-v1 = open|closed`。
- 新增 `oa-ui-setup-done-v1 = "1"`（布尔，**不含任何 key 材料**）：key 只在本机内存 / vault，
  刷新后 `composerReady` 会变回 false，只有这个标记才能让"已配置刷新"仍是收起。
  标记在 `composerReady` 首次为真时写入。
- 存储不可用 / 值损坏 → 退回推导默认，绝不因此白屏或抛错。

### 2.2 长段落 → 短句 + tooltip
- 网关说明、vault/API key 区别：删掉 `<p>`，同一句话挂到对应 `<label title="…">`。
- 面板 `模型与网关` 标题区只留一行状态：`已就绪` / `未配置网关地址和 API key`。
- `保存失败` 只渲染一次（并入 key 字段下方），成功闪烁 `已保存` 时不再叠加状态行。
- 右栏标题 `模型与网关` → `设置`，`aria-label` 同步为「设置面板」。

### 2.3 导入 / 导出进溢出菜单
- 侧栏品牌行新增 `⋯`（`sidebar-overflow`）：菜单内含 `导入会话 JSONL`、`导出当前会话`
  （无会话时 `disabled`）。原底部整行导入按钮删除。
- 会话行新增行内 `⋯`（`recent-more-N`）：菜单内含 `导出 JSONL`、`删除会话`；原"导出"文字
  按钮与 `×` 删除按钮删除。hover/focus 才显现，`@media (hover: none)` 常显（触屏无 hover）。
- 菜单默认 `display:none`（`data-open=false`）：不占布局、不进 tab 序；点外部 / Esc 关闭。
- 行内菜单位置会**按空间自动上翻**（`data-dir="up"`）：侧栏列表是 `overflow:auto` 容器，
  原先最后几行的菜单会被裁掉——真浏览器量到 `menuBottom 717 > panelBottom 684`、
  删除项中心 hit-test 落回容器 `DIV`，属不可点；修完三个视口 hit-test 均命中删除项本身。

### 2.4 空态收敛成「一句提示 + 一个示例」
```
从一个想法开始
描述你要做的事，one-agent 会自己规划并执行。
[ 示例 · 读一下这个仓库的构建脚本，告诉我它是怎么打包的。 ]     ← 点击即填入输入框
还差一步：填上网关与 API key                                  ← 仅未配置时出现
```
- 示例点击 = `Composer` 新增可选 `seed={{text,nonce}}`：只填值 + 光标到末尾，**发送仍需用户**。
- 空态高度 161px（1440 宽量测），无三张步骤卡；已在配置态时连「还差一步」都不出现。

## 3. 门禁

| 项 | 结果 |
|---|---|
| `tsc -p tsconfig.app.json` | rc=0 |
| `npm run build:wave3` | ✓ built（入口 `wave3-app-*.js` 6.6 MB / gzip 2.8 MB） |
| 全量套件 `tests/run_oa_wave3_full_suite.sh` | **753 tests / 751 pass / 1 fail / 1 skip** |
| ↳ 唯一失败 `P5 no asset/build-surface rollback rode along with the relink` | **既有失败**：baseline `origin/beta` 同样失败（`public/index.html` 指向 `index-*.js`，非 `wave3-app-*`）。两支全量对跑：baseline 747 tests / 745 pass / 同一失败 / 1 skip → 本轮 +6 tests，无新增失败 |
| 本轮新增 `tests/oa_panel_simplify_20261214.test.tsx` | 6/6（偏好推导/存储容错/空态/溢出菜单/tooltip 契约） |
| 相关 DOM 套件（`ui_beautify`、`history_live_paths`、`composer_model_menu`、`wave3_app_backtest` 等 35 项） | 35/35 |

## 4. 真浏览器验证（Playwright + Chromium，非 SSR、非 jsdom）

被测物：`npm run build:wave3` 的真实产物（`public/assets/wave3-app-*.js`）经静态服务器加载，
每次用**全新 context**（= 真实"首次访问"的 localStorage），`pageerror` / console error 全部计入。

| 场景 | 视口 | 断言（摘要） | 结果 |
|---|---|---|---|
| 首次访问（未配置） | 1440×900 | 右栏 `data-right-open="true"`、宽 380；空态 161px、无 `.oa-onboarding`、按钮=`empty-example`+`empty-open-settings`；设置区已无长段落（仅剩 1 行状态），2 条 `title` 承载说明；示例点击后输入框值 = 示例全文；`sidebar-overflow-menu` 默认 `display:none` 且含 `session-import`（文案「导入会话 JSONL」）；点开后 `aria-expanded=true`；行内菜单默认关闭、含导出/删除、行内无「导出」文字按钮 | 10/10 |
| 点击「收起」→ 刷新 | 1440×900 | 关：`data-right-open=false`、`display:none`；`oa-ui-right-panel-v1=closed`；刷新后仍关 | 4/4 |
| 再开 → 刷新 | 1440×900 | 显式打开同样被记住（`true`） | 1/1 |
| 完成配置（填网关 + key）→ 刷新，**期间从未点过收起** | 1440×900 | 写标记 `oa-ui-setup-done-v1=1` 且 **无** 面板偏好键；刷新后右栏 `display:none`；需要时一键可再开；空态仍短 | 5/5 |
| 窄屏 | 540×940 | 未配置时右栏作为抽屉打开（宽 540）；`scrollWidth - innerWidth = 0`（无横向溢出）；收起后 `display:none`；抽屉内 `⋯` 菜单在屏内（left 79 / right 267 / vw 540）；空态短文案 | 6/6 |
| 触屏（hasTouch+isMobile）390×844 | 390×844 | 行内 `⋯` 无需 hover 即可见（opacity 1，22×32）；菜单在视口内、含导出+删除；点外部关闭；偏好 `closed` 时右栏仍关；无页面错误 | 6/6 |

**合计 33/33 断言通过**；证据截图（临时目录，随会话清理）：
`desktop-1-first-visit / desktop-2-overflow-menu / desktop-3-configured-default-closed /
desktop-4-setup-done-default-closed / desktop-5-configured-reopened / narrow-1..3 / touch-1-row-menu / clip-*`。

可复现：

```bash
npm ci && npm run build:wave3          # 产物在 public/assets
# 静态服务 public/（新建一张只引 wave3-app-<hash>.js 的空白壳页面）
node <playwright 脚本>                  # 断言与上表一一对应
```

## 5. 改动面

```
src/app/ui-prefs.ts                     新增：偏好 + setup 标记 + 推导（89 行，纯函数/可注入存储）
src/app/wave3-app.tsx                   右栏默认值/持久化、侧栏与行内溢出菜单、空态、tooltip、CSS
src/ui/Composer.tsx                     可选 seed（nonce 触发一次性填充）
tests/oa_panel_simplify_20261214.test.tsx  新增 6 条静态契约
tests/run_oa_panel_simplify_20261214.sh    新增本轮回测 runner
tests/composer_model_menu.test.tsx      注释随空态改词（原注释引用了已删除的「3 发送消息」按钮）
```

未触碰：服务层/网关/凭据/vault/会话序列化；`public/index.html`、legacy `index-*.js`、
已入库的 `wave3-app-*` 产物（换入口脚本属于另一次 OA-REBUILD 提交，本次不发）。

## 6. 边界与已知取舍

- **偏好是"每浏览器"而非"每账号"**：无后端用户态，本地存储是本仓既有约定（`oa-theme`、
  `oa.wave3.sessions.v1` 同款）。隐身模式写不进去 → 退回推导默认，不影响使用。
- **不自动收起**：配置过程中（刚粘完 key、还想顺手切模型）不抢面板；只有在"刷新 / 下次进入"
  这个自然断点上才体现默认关闭，避免输入时面板突然消失。
- **空态只给一个示例**：多示例会让空态重新变重；想换示例改 `EMPTY_STATE_EXAMPLE` 一行即可。

## 7. 交付

- 分支：`fix/one-agent-panel-simplify-20261214`（基线 `origin/beta` `f87044b`，仅推送本分支）
- 代码 + 测试提交：`c7918ab0e5e69abe9ab7ef06ead16a09dc41c5ba`
- 本报告为其后一个提交，`git ls-remote --heads origin fix/one-agent-panel-simplify-20261214`
  给出的 tip 即以 `c7918ab` 为父的提交（可据此校验分支 head 未被改写）。

OA-PANEL-SIMPLIFY-20261214-DONE
