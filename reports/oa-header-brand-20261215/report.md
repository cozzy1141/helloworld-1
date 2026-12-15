# OA-HEADER-BRAND-20261215 — header 去重品牌 + 深色切换纯图标

分支 `fix/one-agent-header-brand-20261215`，基线 `origin/beta` = `388c94a`
（`388c94a`，保留 beta 上金库移除/说明移除/删确认/搜索 Esc/工作区改名/Auto 置顶等全部修复）。
只推本分支，未合入 beta/main，未删任何分支；未索要/填写任何 key。

## 0. Gate0 / 环境

- hostname `83cbdd4c7013`（≠ 控制面 `hcss-ecs-47d5`；12 位 hex 不单独判沙箱）。
- `/work` 存在且可写；克隆前可用 107G（>20G）。
- 隔离目录：`/work/one-agent-header-brand-20261215-0532`；临时目录 `/tmp/lane-oa-header-brand/`。
- 克隆走 staged 凭据：
  `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone ...`
  禁匿名克隆；克隆后 `git config gc.auto 0`，切 `origin/beta` 建本分支。
- lane_notify：lane `oa-header-brand-20261215-r2`，start/milestone/done 按 seq 递增写入控制面 inbox。

## 1. 改动

### 1.1 header 删除重复 one-agent 标题

`src/app/wave3-app.tsx`

- 删除 `<h1 className="oa-chat-title">one-agent</h1>` 与 `.oa-chat-heading` 包装；header 只保留右侧动作图标组。
- `.oa-chat-header` 改为右对齐（`justify-content: flex-end`，垂直居中），并清理已失效的
  `.oa-chat-title` / 窄屏标题字号规则；`.oa-chat-actions` 明确 `flex-wrap: nowrap`。
- 品牌只留侧栏一处：侧栏 `.oa-brand-name` 仍是 `one-agent`；logo 增加
  `role="img" aria-label="one-agent" title="one-agent"`。
- 侧栏收起（`data-sidebar-collapsed="true"`）：品牌文字按原逻辑隐藏，logo 保持 28×28
  居中可见；折叠态隐藏溢出菜单按钮并把品牌行改为竖排，避免收起后 logo 被挤压/按钮溢出；
  窄屏抽屉恢复横排与溢出菜单。

### 1.2 深色/浅色切换改纯图标按钮

`src/ui/ThemeToggle.tsx`

- 删除「深色」/「浅色」可见文字 pill，改为纯 SVG 图标按钮（与 header 其他 `.oa-icon-btn` 同尺寸/样式）。
- 图标显示目标主题（light 时月亮=切深色，dark 时太阳=切浅色）；按钮保留
  `aria-label` 与 `title`（`切换到深色主题` / `切换到浅色主题`），并保留
  `data-testid="theme-toggle"`、`data-theme-value`、`data-target-theme`，新增 `data-icon`；
  `svg[data-icon="dark|light"]` 可辨状态；点击仍持久化 `oa-theme` 并更新 `data-theme`。
- 未新增说明文字。

`src/app/wave3-app.tsx` CSS：`.oa-theme-toggle` 去掉文字 pill 样式（圆角/边框/字号/内边距），只保留
`flex: none; padding: 0`，视觉统一走 `.oa-icon-btn`。

## 2. 回测

### 2.1 类型 + 构建

- `./node_modules/.bin/tsc -p tsconfig.app.json` → `TYPECHECK_OK`（0 error）。
- `npm run build:wave3` → `✓ built`，产物入口 `public/assets/wave3-app-B8__85gq.js`（构建产物未提交）。

### 2.2 单元/回归（node:test）

| 套件 | 结果 |
|---|---|
| `tests/run_oa_header_brand_20261215.sh`（新增 3 条：SSR 单品牌、收起仍可辨/图标可点、纯图标主题切换） | 3/3 pass |
| `tests/oa_darkmode_20261205.test.tsx`（旧「深色/浅色」文字断言按新契约同步） | 9/9 pass |
| `tests/run_oa_ui_residual_20261214.sh` | 4/4 pass |
| `tests/run_oa_panel_simplify_20261214.sh` | 14/14 pass |

### 2.3 真实浏览器（本地构建产物，Chromium/Playwright）

- 静态服务 `/tmp/lane-oa-header-brand/site`，入口改写为本分支构建的
  `wave3-app-B8__85gq.js`；桌面 **1280×900**、窄屏 **540×900**。
- `evidence/browser-verify.json`：**28/28 通过**，`pageErrors=0`。
- 核对项：
  - header 无 h1/标题、文本为空，无 `one-agent`/「深色/浅色」重复；
  - 桌面/窄屏 header 均在视口内无溢出（桌面 actions 右边界 1211.5/1280；窄屏 524/540），
    桌面 3 个、窄屏 4 个可见按钮均有 aria-label、尺寸 ≥28px、中心命中可点；
  - 实点主题切换：light↔dark 状态、`oa-theme` 持久化、`data-theme-value`/`data-target-theme`/
    `data-icon`/`svg[data-icon]`/`aria-label`/`title` 同步更新；按钮 `textContent=""`；
  - 实点全局搜索、设置面板、窄屏汉堡抽屉均正常打开；
  - 桌面收起侧栏：`data-sidebar-collapsed="true"`，`.oa-brand-name` 隐藏，
    `.oa-logo` 仍 28×28 可见、在侧栏内且 `aria-label/title="one-agent"`；
  - 窄屏抽屉内品牌 `one-agent` 可见且在视口内。

截图（`reports/oa-header-brand-20261215/evidence/`）：

- `desktop-header-light.png` / `desktop-header-dark.png` / `desktop-sidebar-collapsed.png`
- `narrow-header-light.png` / `narrow-header-dark.png` / `narrow-drawer.png`
- 复验脚本：`evidence/serve.mjs`、`evidence/check.mjs`、`evidence/browser-verify.json`

## 3. 结论

- header 重复品牌已删，侧栏为唯一品牌且收起时 logo 仍清晰可辨；
- 主题切换为纯图标按钮，aria-label/tooltip/状态齐全，无新增说明文字；
- 桌面与 540px 窄屏 header 不溢出、图标均可点；
- 只推本分支 `fix/one-agent-header-brand-20261215`，不合入 beta/main，不删其他分支。

**分支 head**：以 `git ls-remote origin refs/heads/fix/one-agent-header-brand-20261215`
为准（本报告与源码在同一分支提交）。

OA-HEADER-BRAND-20261215-DONE
