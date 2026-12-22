# OA-BETA-VERIFY19 — one-agent beta 线上复验（窄屏布局 / 搜索模糊匹配标注 / 未命名会话区分 / 提示条遮挡）

**OA-BETA-VERIFY19-DONE**

- **Lane**: `fix/oa-beta-verify19-20261221`
- **Repo**: `one-agent`，隔离 checkout `/work/one-agent-verify19-1797796360`（唯一后缀）
- **性质**: 纯报告，不改业务代码（仅 `reports/` 下报告与证据）
- **复验时间**: 2026-12-20（UTC）
- **线上目标**: `https://agent.stickland.top/`
- **Beta head**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`（`git ls-remote origin refs/heads/beta`）

## 0. Gate0

| 检查 | 结果 |
| --- | --- |
| hostname | `2211e8101c33`，非 `hcss-ecs-47d5` → 不 BLOCKED；12 位 hex 不单独作沙箱证明 |
| `/work` | 正面核对存在 |
| 磁盘 | `overlay 108G`，可用 `107G` ≥ 20G |
| insteadOf | 已存在 broker rewrite：`https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；未改动，凭据未记录 |
| 隔离 | checkout 带唯一后缀；会话专属目录 `/tmp/lane-verify19-20261221` |

## 1. 线上入口与 head

| 对象 | 值 |
| --- | --- |
| `origin/main` | `3a8c24422b27be5cdafda9020de4a05da7d85845` |
| `origin/beta` | `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432` |
| 线上 index md5 | `54901588b7b2d7ba139ddac16e933686` |
| `origin/main:public/index.html` md5 | `54901588b7b2d7ba139ddac16e933686`（**一致**） |
| `origin/beta:public/index.html` md5 | `c116661136ed88cf4a76868faee0c70d`（**不一致**） |
| 线上主入口 | `assets/wave3-app-DqWKKpuX.js` |
| 线上 bundle sha256 | `4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56` |
| `origin/main` / `origin/beta` 的 `public/assets/wave3-app-DqWKKpuX.js` | 同 sha256，与线上一致 |
| `origin/beta` index 引用 | `assets/wave3-app-oImO4-4a.js`（sha256 `a1740502…a4d3`，f9bdccd 切回） |

线上 HTML 响应 `cf-cache-status: HIT`。即：线上实际运行的是 `DqWKKpuX`，与 `origin/main` 的 index 逐字节一致，而 `origin/beta` head 的 index 指向另一个（较早的）bundle。详见「新问题 4」。

## 2. 四项复验

方法：`playwright-core` + Chromium headless shell 真浏览器加载线上页面，预置 4 条本地会话记录（2 条正常标题、2 条同名「未命名会话」），逐项测量 DOM 几何与文本。证据见 `evidence/`。

### 2.1 窄屏布局（390×844 / 320×568）— PASS

| 视口 | `scrollWidth - innerWidth` | 关键控件是否越界 | 结论 |
| --- | --- | --- | --- |
| 1280×800 | 0 | 无 | 基线 |
| 390×844 | 0 | 无（composer 底 830 < 844，send 右 361 < 390，reason 右 374） | PASS |
| 320×568 | 0 | 无（composer 底 554 < 568，send 右 291 < 320，reason 右 304，model 底 552） | PASS |

- 侧栏在窄屏为抽屉：`data-drawer-open=false` 时 aside 位于视口左侧外（`left=-320/-268.8`，负坐标属 off-canvas，非横向溢出）；点击 header 的 `.oa-mobile-menu` 后 `data-drawer-open=true`，侧栏 `x=0`、宽 `268.8`（320 视口）/`320`（390 视口），完全在视口内，backdrop 覆盖全屏，`hOverflow=0`。截图：`evidence/drawer-open-320.png`、`evidence/drawer-open-390.png`。
- 未发现横向滚动或控件被裁切。

### 2.2 搜索模糊匹配标注 — FAIL（匹配可用，高亮标注错位）

`Ctrl+K` 打开搜索，输入经大小写/空白折叠、多 token 的查询，读取结果 DOM 的 `data-field`、snippet 与 `<mark>`：

| 查询 | 结果 | `data-field` | `<mark>` 原文 | 上下文 |
| --- | --- | --- | --- | --- |
| `  quicksort   TYPESCRIPT ` | 1 条 | body | `TypeScrip`（少 1 字符） | `请用 [TypeScrip]t 实现 QuickSort` |
| `typescript quick` | 1 条 | body | `TypeScript` | `请用 [TypeScript] 实现 QuickSort` |
| `usage budget` | 1 条 | body | `budge`（少 1 字符） | `把 [budge]t ledger 和 usage` |
| `快速` | 1 条 | title | `快速` | `写一段[快速]排序` |
| `zzz-no-such-token` | 0 条，空态 `无匹配：“zzz-no-such-token”` | — | — | — |

- 大小写/多空格折叠、title/body 字段标注、空态均正确；**当查询首 token 不是正文中最早出现的 token 时，高亮位置取最早 token 的位置、长度却取首 token 的长度**，导致高亮错位并截断（`TypeScrip`、`budge`）。截图：`evidence/search-fuzzy-390.png`。
- 对应源码 `src/app/globalSearch.ts`：`firstTokenIndex()` 取最早 token 位置，而 `matchLength: tokens[0].length`。线上 bundle 中同样复现（非本地构建差异）。

### 2.3 未命名会话区分 — FAIL（仅 DOM id 可区分）

预置两条同名、同时间戳的「未命名会话」：

| 字段 | s-un-1 | s-un-2 |
| --- | --- | --- |
| 可见文本 | `未命名会话刚刚` | `未命名会话刚刚` |
| `title` 属性 | `未命名会话` | `未命名会话` |
| 「⋯」无障碍名 | `会话操作：未命名会话` | `会话操作：未命名会话` |
| `data-session-id` | `s-un-1` | `s-un-2` |

- 侧栏可见标签唯一值数 = **1**（2 行完全相同），全局搜索 `未命名` 的 2 条结果标题也相同（唯一值 1），仅 `data-session-id` 不同。用户/读屏无法从可见文本或无障碍名区分两条会话。截图：`evidence/unnamed-search-1280.png`。

### 2.4 提示条遮挡 — PARTIAL（两条提示条各有实测遮挡）

**(a) 底部撤销提示条（`.oa-toast`，z-index 120）**：真实触发一次会话删除（⋯ → 删除会话 → 确认删除），在提示条存续期内测量：

| 视口 | 提示条 rect | 与模型选择器重叠 | 与原因行重叠 | 与输入框/发送键重叠 |
| --- | --- | --- | --- | --- |
| 320×568 | x80 y494.8 w160 h53.2 | **104×28 = 2912 px²** | **160×17.2 = 2750 px²** | 0 |
| 390×844 | x104.8 y776 w180.4 h48 | **79.2×28 = 2218.1 px²** | **180.4×12 = 2165.3 px²** | 0 |
| 1280×800 | 桌面基线 | 0 | 0 | 0 |

即窄屏下 6 秒的撤销提示条压住模型选择器（可交互控件），320 还压住「未配置…」原因行。截图：`evidence/undo-toast-real-320.png`、`evidence/undo-toast-real-390.png`。

**(b) 顶部错误提示条（`.oa-error-toast`，z-index 80）**：以线上 CSS + 与源码相同的 class/结构注入一条长错误文案测量（非真实错误态触发，明确标注）：

| 视口 | 提示条 | 与 chat header 重叠 | 与 composer/reason 重叠 |
| --- | --- | --- | --- |
| 390×844 | top 56, 366×52.8 | 358×6 = 2148 px² | 0 |
| 320×568 | top 56, 296×52.8 | 288×6 = 1728 px² | 0 |

窄屏 header 为 y18–62，提示条从 y56 开始，压住 header 底部 6px（header 按钮本身未见被覆盖）。截图：`evidence/toast-phone-320.png`。

## 3. 新问题

| # | 严重度 | 问题 | 证据 | 建议 |
| --- | --- | --- | --- | --- |
| 1 | 中 | 搜索多 token 查询时，`<mark>` 高亮位置与长度不匹配：位置取最早出现的 token，长度取查询首 token，导致错位/截断（`TypeScrip`、`budge`） | 2.2 表；线上 bundle 实测 | `firstTokenIndex` 返回 `{index, token}`，`matchLength` 用实际命中的 token 长度 |
| 2 | 低 | 多条「未命名会话」在侧栏与搜索结果中可见文本、无障碍名完全相同，仅 DOM id 不同 | 2.3 表 | 行内追加短 id/时间或首条消息摘要作副标题；无障碍名带 id 后缀 |
| 3 | 低 | 窄屏（≤390）底部撤销提示条遮挡模型选择器（320 还遮挡原因行），提示条 z-index 120 高于控件 | 2.4(a) 表 | 窄屏把提示条上移到 composer 之上，或给 composer 底部预留提示条高度 |
| 4 | 需确认 | 线上 index 与 `origin/main` 逐字节一致（入口 `DqWKKpuX`），而 `origin/beta` head index 指向 `oImO4-4a`；`cf-cache-status: HIT`。线上 composer placeholder 仍是旧文案「未配置网关地址和 API key」，beta head 源码已改为中性的「输入任务」 | 第 1 节表；`evidence/dom-search-layout-unnamed.json` 中 `composerPlaceholder` | 确认 beta 是否应上线；若是，清缓存/重新部署并核对入口；若否，明确 agent.stickland.top 部署自 main |
| 5 | 极低 | 窄屏顶部错误提示条与 chat header 底部重叠 6px | 2.4(b) 表 | 窄屏 `top` 调到 header 下沿（≥62px） |

## 4. 冒烟

纯报告支，未改业务代码 → **无代码冒烟**（不适用「修改模块 + 重跑」）。补充线上真启动证据（非 unit/build）：

- **模块**: 线上 one-agent（`https://agent.stickland.top/`，bundle `assets/wave3-app-DqWKKpuX.js`）
- **命令**: `node /tmp/lane-verify19-20261221/probe-all.mjs`（`playwright-core` + Chromium headless shell，真浏览器）
- **结果原文（节选，脱敏）**:

```text
BOOT: composer found
desktop-1280 vw 1280 hOverflow 0
phone-390   vw 390  hOverflow 0
phone-320   vw 320  hOverflow 0
errors: ["console: Loading the script 'https://static.cloudflareinsights.com/beacon.min.js/...'
         violates the following Content Security Policy directive: \"script-src 'self' ...\""]
```

说明：唯一控制台错误是外部 Cloudflare Insights beacon 被自身 CSP 拦截，与本次四项复验无关。

## 5. 结论

| 复验项 | 结论 |
| --- | --- |
| 窄屏布局 | PASS（390/320 无横向溢出，抽屉与控件均在视口内） |
| 搜索模糊匹配标注 | FAIL（高亮错位/截断，新问题 1） |
| 未命名会话区分 | FAIL（仅 DOM id 可区分，新问题 2） |
| 提示条遮挡 | PARTIAL（底部撤销条遮挡控件，新问题 3；顶部条压 header 6px，新问题 5） |

另需确认线上入口与 beta head 不一致（新问题 4）。本支仅新增报告与证据，未改业务代码。

## 6. 证据文件

`evidence/dom-search-layout-unnamed.json`（三项 DOM 测量全量）、`evidence/toast-geometry.json`（顶部错误提示条注入测量）、`evidence/undo-toast-geometry.json`（真实删除触发的撤销提示条测量）、`evidence/layout-phone-320.png`、`evidence/layout-phone-390.png`、`evidence/drawer-open-320.png`、`evidence/drawer-open-390.png`、`evidence/search-fuzzy-390.png`、`evidence/unnamed-search-1280.png`、`evidence/toast-phone-320.png`、`evidence/undo-toast-real-320.png`、`evidence/undo-toast-real-390.png`。
