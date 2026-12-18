# 侧栏内部标签清理与收起按钮无障碍名（OA-SIDEBAR-LABELS-20261215）

- 分支：`fix/one-agent-sidebar-labels-20261215`（基线 `origin/beta` = `388c94a`）
- 隔离目录：`/work/one-agent-sidebar-labels-20261215-0826`
- 临时文件：`/tmp/lane-oa-sidebar-labels/`
- 代码 + 测试提交：`944e03f`（`944e03f42580f56f21abe546dfa56b5d7a8f7ce5`）
- 本报告为随后的文档提交；分支最终 tip 以
  `git ls-remote origin refs/heads/fix/one-agent-sidebar-labels-20261215` 为准。

## 0. Gate0（写入前确认）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不是控制面 `hcss-ecs-47d5` | `83cbdd4c7013` ✅ |
| `/work` | 存在且可写 | 存在、可写 ✅ |
| 磁盘可用 | > 20G | `106G` ✅ |

克隆只用 staged 凭据：
`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone https://github.com/stickland1101/one-agent.git /work/one-agent-sidebar-labels-20261215-0826`，
未匿名克隆。克隆后设 `gc.auto=0`，从 `origin/beta`（`388c94a`）切出本分支，
未回退 beta 已有修复。

## 1. 改动

仅改 `src/app/wave3-app.tsx`：

| 位置 | 之前 | 之后 |
|---|---|---|
| 侧栏最近会话分组标签 | `最近 · 本机会话` | `最近`（保留必要短分组标签） |
| 侧栏底部用户行 | 用户名旁 `本机` badge（`span.oa-user-local`） | 删除 badge 及两处 `.oa-user-local` CSS |
| 侧栏收起按钮 | `aria-label="收起侧边栏"`，无 `title` | `aria-label` 与 `title` 随状态切换：展开态「收起侧边栏」/ 收起态「展开侧边栏」 |

顺查侧栏其余元素：默认态只余品牌名、更多操作、导入会话 JSONL、新建任务、短分组
标签「最近」、会话标题/时间、会话操作菜单、用户名；无其他默认可见的内部/调试字样。
`更多 · 开发者`、会话树、JSONL 导出仍只在既有开发者模式内，未改动该功能，也未新增
说明文字。

新增回归测试 `tests/oa_sidebar_labels_20261215.test.tsx`（2 条）：

1. 默认侧栏短分组标签「最近」存在，无「本机会话」字样，无 `oa-user-local` / `本机` badge；
2. 真实 jsdom 点击收起/展开，`data-sidebar-collapsed`、`aria-label`、`title` 同步切换。

## 2. 回测

| 项 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck:app` | PASS，0 error |
| 构建 | `npm run build:wave3` | PASS，`public/assets/wave3-app-DcCHrE5k.js`（6,719.96 kB / gzip 2,815.87 kB） |
| 新增单测 | `tests/run_oa_sidebar_labels_20261215.sh` | PASS 2/2 |
| 既有 UI 残余回归 | `tests/run_oa_ui_residual_20261214.sh` | PASS 4/4 |
| 既有 Wave3 SSR 回归 | `tests/run_oa_wave3_app_backtest.sh` | PASS 7/7 |
| 既有面板简化回归 | `tests/run_oa_panel_simplify_20261214.sh` | PASS 14/14 |

构建产物不提交，验证后已从工作树清理（`public/assets` 无改动）。

## 3. 真机浏览器复验（本地 build 产物）

方式：复制 `public/` 到 `/tmp/lane-oa-sidebar-labels/site`，用
`scripts/wave3_entry.py switch` 将临时 `index.html` 入口指向本次产物
`wave3-app-DcCHrE5k.js`，`python3 -m http.server 8941` 静态服务，
Playwright + Chromium 1259 真机渲染/点击。脚本：
`reports/oa-sidebar-labels-20261215/verify-browser.mjs`。

视口：桌面 1440×900、窄屏 540×812。结果：**16/16 PASS**（含 0 页面错误），
证据在 `reports/oa-sidebar-labels-20261215/evidence/`：

- `desktop-1440-default.png` / `.txt`、`desktop-1440-collapsed.png`
- `narrow-540-default.png` / `.txt`、`narrow-540-drawer.png`
- `browser-verify.json`

核对要点：

1. 桌面与窄屏侧栏分组标签均为「最近」，无「本机会话」字样；
2. 用户行文本仅 `oastickland1101`，`.oa-user-local` / 「本机」badge 不存在；
3. 桌面按钮默认 `aria-label="收起侧边栏"`、`title="收起侧边栏"`；点击收起后
   `data-sidebar-collapsed="true"` 且两者变为「展开侧边栏」；再次点击恢复；
4. 窄屏抽屉打开后侧栏无内部标签，关闭按钮仍为「关闭侧边栏」；
5. 桌面默认/收起态与窄屏默认/抽屉态均无横向溢出。

## 4. 边界

- 只推 `fix/one-agent-sidebar-labels-20261215`，未合入 `beta`/`main`，未删其他分支。
- 未改 beta 已有的金库移除、说明移除、删除确认、搜索 Esc、工作区改名、Auto 置顶等修复。
- 未索要/填写任何 key。

OA-SIDEBAR-LABELS-20261215-DONE
