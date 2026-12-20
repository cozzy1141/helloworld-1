# one-agent 窄屏 390px 实测报告（OA-NARROW-VERIFY-20261221）

- 分支：`fix/oa-narrow-verify-20261221`（marker `OA-NARROW-VERIFY-DONE`）
- 基线：`origin/main` = `3a8c244`（Merge pull request #61 from stickland1101/beta）
- 隔离目录：`/work/one-agent-oanarrow-0144`
- 临时目录：`/tmp/lane-oanarrow/`
- 性质：**纯报告，不改应用代码**；只新增本报告、证据与复现脚本。

## 0. Gate0（写入前）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不是控制面 `hcss-ecs-47d5` | `e45883165c6d` ✅ |
| `/work` | 存在且可写 | 存在、可写 ✅ |
| 磁盘可用 | ≥ 20G | overlay 108G，可用 107G ✅ |
| git rewrite | github.com → code.stickland.top | 已配置（全局与仓库级 `insteadOf` 均命中）✅ |

克隆使用已配置的 broker rewrite：
`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`，
未匿名直连 github，未记录任何凭据值。

## 1. 方法与复现

1. 隔离 clone 后从 `main`（`3a8c244`）切出本分支，未改任何应用代码。
2. `npm ci`，`npm run build:wave3` 得到 `public/assets/wave3-app-DqWKKpuX.js`（与仓库已提交入口一致，构建后工作树无源码改动）。
3. 静态服务 `public/`（`http://127.0.0.1:8942/`，POST `/api/logs/ingest` 返回 204，避免日志接口噪音）。
4. Playwright + Chromium Headless Shell 161，视口 **390×844**，`isMobile=true`、`hasTouch=true`（因此 `@media (hover: none)` 生效，触屏形态）。
5. 预置 5 条会话（其中 3 条同为「未命名会话」且时间都在 1 分钟内）与 30 条会话两种数据面；逐状态截图并回读 DOM 几何。
6. 复现脚本：`reports/oa-narrow-verify-20261221/verify-narrow.mjs`；
   原始量测：`evidence/dom-measurements.json`。

每个状态都回读 `innerWidth / documentElement.clientWidth / scrollWidth / body.scrollWidth`：
**10 个状态全部为 390 / 390 / 390，无横向溢出**（`horizontalOverflow` 均为空）。

## 2. 逐页量测

| 状态 | 关键量测（390×844） | 结论 |
| --- | --- | --- |
| 01 聊天空态 | header actions `242–374 / 390`，4 个按钮均 30×32；composer dock `668.5–844`；empty state `119.3–270.7 × 106–176` | 无溢出；空态与 composer 不重叠 |
| 02 侧栏抽屉 | sidebar `0–320 × 0–844`（320 宽）；new-task `14–305`；user row `14–305 × 796–832`；行内 title/date/⋯ 互不重叠 | 全部在抽屉内；**未命名会话不可区分**（见 §3） |
| 02b 侧栏 ⋯ 菜单 | menu `79–267 × 56–103`（188×47） | 在侧栏与视口内；导入入口可见 |
| 03 行 ⋯ 菜单 | menu `117–305 × 351.5–398.5`；确认删除态高 81.1；滚动面板 `14–305 × 58–786` | 两种菜单都未被滚动面板裁切 |
| 04 模型选择 | menu `10–370 × 471.5–788`（360×316.5）；列表 272 高 | 菜单在视口内；**完整遮住输入框与发送按钮**（见 §4 P2） |
| 05 设置底部面板 | sheet `0–390 × 388.3–844`（455.8 高，54dvh）；header 69 高；关闭按钮 52.4×32；内容 `386/426` 可滚动 | 全宽、控件都在面板内；窄屏隐藏全屏按钮；面板 z72 > scrim z69 |
| 06 全局搜索 | panel `10–380 × 67.5–414.7`（370×347.2）；输入 344 宽；结果区 `132.7–368.9` 在面板内 | 无溢出；4 条结果文本完全相同（见 §3） |
| 07 新建任务 | 行数 5→6；抽屉点击后关闭；toast `161–229 × 789.4–824`，z120，`pointer-events:auto` | toast 在视口内；**与模型按钮重叠 23×28**（见 §4 P3） |
| 08 长输入 composer | composer `0–390 × 702.5–844`；textarea `29–307.4 × 725.5–781`；tools 在 composer 内 | 无横向溢出；长文本由 textarea 内部滚动（scrollH 251 / clientH 56） |
| 09 满列表抽屉（30 条） | 30 行；面板 `clientH 728 / scrollH 1217`；user row 仍 `796–832`；末行菜单 `data-dir=up`、`700.7–747.7` | 列表可滚、底部用户行不被挤走、菜单向上翻转且不被裁切 |

## 3. 未命名会话专项

预置 3 条 1 分钟内创建的会话，侧栏实际渲染为：

| 行 | 可见标题 | 可见时间 | 行按钮可访问名 | ⋯ `aria-label` | 隐藏 `data-session-id` |
| --- | --- | --- | --- | --- | --- |
| 1 | 未命名会话 | 刚刚 | 未命名会话 刚刚 | 会话操作：未命名会话 | `sess-aaaa1111` |
| 2 | 未命名会话 | 刚刚 | 未命名会话 刚刚 | 会话操作：未命名会话 | `sess-bbbb2222` |
| 3 | 未命名会话 | 刚刚 | 未命名会话 刚刚 | 会话操作：未命名会话 | `sess-cccc3333` |

- 三行的标题、时间、`title` 属性、可访问名与 ⋯ 的 `aria-label` **完全相同**；唯一区别是 DOM 上不可见的 `data-session-id`。
- 全局搜索输入「未命名」同样返回 4 条文本完全一致的结果（标题与摘要都是「未命名会话」）。
- 影响：用户在侧栏/搜索结果里无法判断要打开或删除哪一条；读屏用户也无法区分。只有在点开后才可能靠内容辨别。

## 4. 问题清单

| ID | 严重度 | 位置 | 现象与量测 |
| --- | --- | --- | --- |
| P1 | 中 | 侧栏最近会话、全局搜索结果 | 多条未命名会话的可见文本/可访问名完全相同（§3），无法区分 |
| P2 | 低 | 模型选择菜单（390px） | 菜单 `471.5–788` 完整覆盖 textarea（`691.5–747`）和发送按钮（`315.4–361 × 714.2–747`），选择模型时看不到草稿、也点不到发送 |
| P3 | 低 | 新建任务 toast（390px） | toast `161–229 × 789.4–824`（z120、可接收指针）与模型按钮 `16–184 × 796–828` 重叠 23×28，1.8s 内会挡住局部点击 |
| P4 | 低（触控/无障碍） | 侧栏行 ⋯、header 图标 | 触屏下 ⋯ 可见但仅 22×32；header 图标 30×32、抽屉关闭 30×32，均窄于常用的 44px 触控目标，容易误点到整行打开会话 |
| P5 | 信息 | 模型按钮 | 390px 下标签 `clientW 119 / scrollW 242`（如 `Auto · DeepSeek V4.1 Flash 1017` 被省略号截断）；完整信息仍在 `aria-label`/`title`/模型菜单中，属既有省略设计 |

无横向溢出、无元素横向越出视口、无菜单被裁切、无控制台/页面错误（`pageErrors` 为空）；列表纵向滚动属正常。

## 5. 冒烟

**无冒烟。** 本任务为纯报告，不改任何模块；按任务书要求注明无冒烟。
（真机浏览器跑通空态、抽屉、行菜单、模型菜单、设置面板、全局搜索、新建任务、长输入与 30 条满列表，属于本报告的证据采集，不是代码冒烟。）

## 6. 新问题

P1–P4 为本次实测新发现的问题，已通过 `lane_notify` 上报；P5 为信息项。
其中 P1 建议后续任务单独处理（例如给未命名会话显示短 id/序号或首条内容摘要），本任务不修改代码。

## 7. 证据

`reports/oa-narrow-verify-20261221/evidence/`（sha256 前 12 位）：

| 文件 | sha256 前缀 | 内容 |
| --- | --- | --- |
| 01-chat-empty-390.png | `98e631e64b35` | 空态 |
| 02-drawer-390.png | `b5de46df07f9` | 抽屉 + 未命名会话 |
| 02b-sidebar-menu-390.png | `d3172433aa59` | 侧栏 ⋯ 菜单 |
| 03-row-menu-390.png | `90eb6a942868` | 行 ⋯ 菜单 |
| 03b-row-menu-confirm-390.png | `52e35659a3d0` | 删除确认态 |
| 04-model-menu-390.png | `cb13ab8c5557` | 模型菜单遮挡 |
| 05-settings-sheet-390.png | `b3cf0918d80e` | 设置底部面板 |
| 06-global-search-390.png | `7548c584885f` | 全局搜索 |
| 07-new-task-390.png | `12c1a6afc55b` | 新建任务 + toast |
| 08-composer-long-input-390.png | `c7d0f1831956` | 长输入 |
| 09-drawer-full-390.png | `097e0bbb5e1c` | 30 条满列表 |
| dom-measurements.json | `d902014d66af` | 全部 DOM 量测原始值 |

## 8. 分支头

- 检查点提交（报告 + 证据）：`ccef2ff079b3228effb7c47025023db07a9507c7`
- 本文件在检查点之后的修订提交为分支头；以远端为准，可核：
  `git ls-remote origin refs/heads/fix/oa-narrow-verify-20261221`
- 未直推 `main` / `beta` / `crawl`。

## 9. 补充复测（迁移后独立复跑，2026-12-20）

本轮在隔离目录 `/work/one-agent-oanarrow-0150` 重新 clone `main` @ `3a8c244` 并独立复跑（Chromium Headless Shell 140.0.7339.16 / Playwright 1.55.0，390×844，未启用 mobile 仿真；构建入口同为 `wave3-app-DqWKKpuX.js`）：

- 12 个状态 `documentElement.scrollWidth = clientWidth = 390`，无整页横向溢出；无 console/page error。
- 与上文一致的复测值：未命名会话 4 行标题/时间/`aria-label` 全同（仅 `data-session-id` 不同）；模型标签 `clientW 126 / scrollW 242`（省略号）；发送按钮 46×33、header 图标 30×32、复制 24×32、会话 ⋯ 22×32；代码块 `pre` 356 宽 / `scrollWidth` 1034 且 `overflow-x:auto`；滚到底后最后一条消息 bottom 470.8，composer top 668.5，余量 197.7px。
- **短视口复核（非问题）**：390×600 时设置面板 0,276 390×324，内层 `.oa-right-scroll` 390×254、`scrollHeight 404`、`overflow-y:auto`；滚动到底后最后一个控件 bottom 562.5，仍在视口内。即短视口下设置内容可达，不构成缺陷。

### 新问题 P6（补充）

| ID | 严重度 | 位置 | 现象与量测 |
| --- | --- | --- | --- |
| P6 | 低 | 侧栏最近会话的 2 行长标题 | `.oa-recent-title` 223.8×40.3，`scrollHeight 60 / clientHeight 40`（约 1 行被裁），`overflow:hidden`、`text-overflow:clip`、`-webkit-line-clamp:2` 但 `display:flow-root`，因此第二行裁切处**没有省略号**；完整标题仅在按钮 `title` 属性（移动端无 hover）。建议改为 `display:-webkit-box` 或加省略号/渐隐。 |

P6 已通过 `lane_notify` 上报；本任务不修改代码。
