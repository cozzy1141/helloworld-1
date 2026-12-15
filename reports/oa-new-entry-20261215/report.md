# OA-NEW-ENTRY-20261215 — 新建任务入口去重

分支 `fix/one-agent-new-entry-20261215`，基线 `origin/beta` = `45528ec`
（保留 beta 上金库移除/说明移除/删确认/搜索 Esc/工作区改名/Auto 置顶/选择器折叠/header 去重/侧栏标签等全部修复）。
只推本分支，未合入 beta/main，未删其他分支；未索要/填写任何 key；未新增说明性文字。

## 0. Gate0 / 环境

- hostname `55a79afdfda1`（≠ 控制面 `hcss-ecs-47d5`；12 位 hex 不单独判沙箱）。
- `/work` 存在且可写；克隆前可用 99G（>20G）。
- 隔离目录：`/work/one-agent-new-entry-20261215-1132`；临时目录 `/tmp/lane-oa-new-entry/`。
- 克隆走 staged 凭据：
  `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone https://github.com/stickland1101/one-agent.git <隔离目录>`；
  禁匿名克隆；克隆后 `git config gc.auto 0`，以 `origin/beta` = `45528ec` 建本分支。

## 1. 改动

### 1.1 仅保留侧栏主按钮一处新建任务入口

`src/app/wave3-app.tsx`

- 删除输入区 composer 的「更多操作」`+` 按钮及其 popover（`data-testid="composer-plus"` /
  `composer-plus-menu` / `plus-new-task`）——这是基线 beta 上除侧栏主按钮外唯一仍存在的
  「新建任务」重复入口。
- 同步移除已无用的 `plusOpen` 状态、Esc/外点关闭逻辑、根节点 `data-plus-open` 与
  `.oa-round-tool` / `.oa-plus-wrap` / `.oa-popover` / `.oa-plus-menu` / `data-plus-open` 相关样式。
- 保留侧栏主按钮 `data-testid="new-task"`（`＋ 新建任务`）与 `startNewSession` 真实新建会话逻辑；
  窄屏抽屉内仍由该主按钮新建，点击后照常关闭抽屉并切到新会话。
- 侧栏溢出菜单（`sidebar-overflow-menu`）仍只保留导入会话 JSONL（开发者模式另加导出当前会话），
  不含新建任务项；全局搜索仍是会话标题/消息检索，不含新建任务命令项（基线已无，回归测试锁定不再回加）。
- 全局搜索快捷键 `Cmd/Ctrl+K` 保留未动；基线未提供新建任务专用快捷键，无快捷键可保留/改动。

### 1.2 回归测试

- 新增 `tests/oa_new_entry_20261215.test.tsx` + `tests/run_oa_new_entry_20261215.sh`：
  - SSR 默认壳/开发者模式仅 1 个 `new-task`，无 `plus-new-task` / `composer-plus`，`新建任务` 文案仅出现 1 次；
  - 侧栏溢出菜单无新建任务项且仍可打开、导入仍在；
  - `Ctrl+K` 仍打开全局搜索，搜索层无新建任务按钮/命令项（含输入「新建任务」后）；
  - 窄屏汉堡打开抽屉后，侧栏 `new-task` 可达可点，点击后真实新建会话并关闭抽屉。

## 2. 回测

### 2.1 类型 + 构建

- `./node_modules/.bin/tsc -p tsconfig.app.json` → `TYPECHECK_OK`（0 error）。
- `npm run build:wave3` → `✓ built`，产物入口 `public/assets/wave3-app-tXnz1aet.js`（构建产物未提交，已清理）。

### 2.2 单元/回归（node:test）

| 套件 | 结果 |
|---|---|
| `tests/run_oa_new_entry_20261215.sh`（新增 2 条） | 2/2 pass |
| `tests/run_oa_panel_simplify_20261214.sh` | 14/14 pass |
| `tests/run_oa_sidebar_labels_20261215.sh` | 2/2 pass |
| `tests/run_oa_header_brand_20261215.sh` | 3/3 pass |
| `tests/run_oa_ui_residual_20261214.sh` | 4/4 pass |
| `tests/run_oa_wave3_app_backtest.sh` | 7/7 pass |
| 现有 `global_search.test.ts` + `ui_beautify.test.tsx` | 19/19 pass |

### 2.3 真实浏览器（本地构建产物，Chromium/Playwright）

- 静态服务：`reports/oa-header-brand-20261215/evidence/serve.mjs` 将入口改写为本分支构建的
  `wave3-app-tXnz1aet.js`；桌面 **1280×900**、窄屏 **540×900**。
- `reports/oa-new-entry-20261215/evidence/browser-verify.json`：**18/18 通过**，`pageErrors=0`。
- 核对项：
  - 桌面：全页仅 1 个可见 `new-task` 按钮（`新建任务` 按钮仅此 1 个），无 `plus-new-task` /
    `composer-plus` / `composer-plus-menu` 残留；
  - 侧栏溢出菜单打开仅 1 项「导入会话 JSONL」，无新建任务项；
  - `Ctrl+K` 仍打开全局搜索；搜索层初始与输入「新建任务」后均无新建任务按钮/命令项；
  - 实际点击侧栏 `new-task` 后 `data-session-rev` 前进、出现 `recent-task-0`、toast「已新建任务」，新建会话功能正常；
  - 窄屏 540px：汉堡打开抽屉后 `new-task` 可见可点（宽 291×高 40、在视口内、命中可点），
    菜单同样无新建任务项；点击 `new-task` 后抽屉关闭并真实新建会话；
  - 桌面与窄屏均无页面错误。
- 截图（`reports/oa-new-entry-20261215/evidence/`）：
  - `desktop-single-entry.png`
  - `narrow-drawer-single-entry.png`
- 复验脚本：`evidence/check.py`（`URL_` 指向本地静态服务）。

## 3. 结论

- 新建任务可见入口已收敛为侧栏主按钮一处；composer 更多菜单中的重复项已移除，
  侧栏溢出菜单与全局搜索均由回归测试锁定无新建任务项；
- 新建会话功能与窄屏抽屉内新建可达性保持正常；全局搜索 `Cmd/Ctrl+K` 快捷键保留；
- 未新增说明性文字，未回退 beta 既有修复；只推本分支，不合入 beta/main，不删其他分支。

**分支 head**：以 `git ls-remote origin refs/heads/fix/one-agent-new-entry-20261215` 为准
（本报告与源码在同一分支提交）。

OA-NEW-ENTRY-20261215-DONE
