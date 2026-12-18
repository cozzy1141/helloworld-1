# OA-SEARCH-ESC-20261214 — 全局搜索 Esc 关闭失效修复

分支 `fix/one-agent-search-esc-20261214`，基线 `origin/beta` = `04e4c9c`
（含金库移除 / strip-explainers / delete-confirm，未回退）。
线上实测时间 2026-12-14 23:32（main `666b198`）：全局搜索打开后按 Esc 两次
（全局焦点与搜索框内）都不关闭，须点 ×，与底部「Esc 关闭」提示不符。

## 0. Gate0 / 环境

- hostname `b51f99380cf3` ≠ 控制面 `hcss-ecs-47d5`。
- `/work` 存在且可写；克隆前 `/work` 可用 107G（>20G）。
- 隔离目录 `/work/one-agent-search-esc-20261214-2332`；临时目录
  `/tmp/lane-oa-search-esc/`。
- 克隆用 staged 凭据
  `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，
  未匿名克隆，未索要/填写任何 key。
- 克隆后 `git checkout -B fix/one-agent-search-esc-20261214 origin/beta`，
  基线 `04e4c9c`。只推本分支，未合入 beta/main，未删任何分支。

## 1. 根因

App 外壳（`src/app/wave3-app.tsx`）有一个 document 级 `keydown` 监听：按 Esc 会
清掉 plus/model 菜单、抽屉、右栏等，触发 `App` 同步重渲染（keydown 属离散事件，
浏览器中同步 flush）。`GlobalSearch` 的 Esc 监听原先这样写：

```ts
const close = useCallback(() => onClose(), [onClose]);
useEffect(() => {
  if (!open) return;
  const onKeyDown = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}, [open, close]);
```

`onClose={() => setSearchOpen(false)}` 每次父组件渲染都是新函数 → `close` 身份变化
→ 上述 effect 在每次 App 重渲染时先 cleanup 移除旧监听、再注册新监听。
Esc 派发时，外壳先注册的监听先执行并同步重渲染；`GlobalSearch` 的旧监听在轮到自己
之前就被 cleanup 从 document 移除（DOM 规范：派发中被移除的监听不会执行），
而重渲染期间新加的监听也不会收到当前这次事件 → `onClose` 从未被调用，Esc 无效。
焦点在搜索框内和框外（body）都命中同一路径，所以两次都不关。

## 2. 改动

| 文件 | 改动 |
|---|---|
| `src/ui/GlobalSearch.tsx` | Esc effect 改为只在 `open` 变化时注册，`onClose` 经 `closeRef` 读取最新值，彻底消除“派发中重注册”；监听改为 document 捕获阶段并在命中 Esc 时 `preventDefault` + `stopPropagation`（仅 Esc、跳过 `isComposing`），保证模态搜索优先吃掉 Esc 且不波及下层弹层。 |
| `src/ui/GlobalSearch.tsx` | 底部快捷键说明行按「说明文字移除方向」删除（`↑↓ 选择 · Enter 打开 · Esc 关闭` 整段移除），保留真实结果计数 `n 条`。 |
| `src/app/wave3-app.tsx` | 外壳 Esc 处理在 `searchOpen` 时直接返回，避免同一次 Esc 顺带关掉搜索背后的设置/抽屉等弹层（deps 加 `searchOpen`）；搜索关闭后外壳 Esc 行为不变。 |
| `src/app/wave3-app.tsx` | `.oa-gsearch-foot` 仅剩计数，`justify-content` 改为 `flex-end`。 |
| `tests/global_search.test.ts` | 新增回归用例：模拟外壳在 Esc 派发中通过 `flushSync` 重渲染且 `onClose` 每次渲染都是新身份，断言 Esc 仍关闭；旧实现下该用例失败（`closed === 0`），新实现通过。 |

未触碰金库移除 / strip-explainers / delete-confirm 的既有改动。

## 3. 回测

### 3.1 类型与构建

- `./node_modules/.bin/tsc -p tsconfig.app.json` → 0 error（`TYPECHECK_OK`）。
- `npm run build:wave3` → `✓ built`，入口产物 `public/assets/wave3-app-CKymSEL-.js`
  （按仓库惯例未提交构建产物，验证后已清理 `public/assets` 下未跟踪产物）。

### 3.2 单元测试

| runner | 结果 |
|---|---|
| `tests/global_search.test.ts`（tsc 编译后 node --test） | 13/13 pass（含新增 Esc 派发中重渲染回归用例；旧实现下该用例 0/1 fail） |
| `tests/run_oa_panel_simplify_20261214.sh` | 14/14 pass |
| `tests/run_oa_darkmode_20261205.sh` | 9/9 pass |

（编译测试时 `jsdom` 缺 `@types/jsdom` 的 TS7016 提示为仓库既有环境告警，不阻塞
emitted JS，`tsconfig.app.json` 类型检查不包含 tests。）

### 3.3 真机浏览器（Chromium 1259 / Playwright，本地 build 产物）

服务方式：`public/` 复制到 `/tmp/lane-oa-search-esc/public-new` 并把 `index.html`
入口改写指向本次构建 `wave3-app-CKymSEL-.js`，静态服务后由 Playwright 驱动。
视口：桌面 1440×900、窄屏 540×812。证据在 `evidence/`（脚本 `verify.mjs`、
原始结果 `verify.json`、各状态截图）。

| 断言 | 桌面 1440×900 | 窄屏 540×812 |
|---|---|---|
| 打开后焦点在搜索框 | `global-search-input` | `global-search-input` |
| 底部只剩计数、无 Esc 说明文案 | `0 条` / hasEscHint=false | `0 条` / hasEscHint=false |
| 搜索框内聚焦按 Esc 关闭 | pass | pass |
| 框外聚焦（BODY）按 Esc 关闭 | pass | pass |
| Ctrl+K 仍能打开搜索 | pass | pass |
| 设置面板开着时开搜索，Esc 只关搜索、设置仍在 | pass | pass |
| 再按一次 Esc 正常关闭设置面板 | pass | pass |
| 搜索已关时按 Esc 不误开/不报错 | pass | pass |
| 页面 JS 运行时错误 | 0 | 0 |

证据文件：
- `evidence/desktop-search-open.png` / `narrow-search-open.png`：打开状态（可见底部仅计数）。
- `evidence/desktop-search-closed-input-esc.png` / `narrow-search-closed-input-esc.png`：框内 Esc 关闭后。
- `evidence/desktop-search-over-settings.png` / `narrow-search-over-settings.png`：设置面板上方打开搜索。
- `evidence/desktop-settings-after-search-esc.png` / `narrow-settings-after-search-esc.png`：Esc 后搜索关、设置仍在。
- `evidence/verify.json`：上述逐项布尔结果。

## 4. 结论

- Esc 在搜索框聚焦与框外聚焦两种情况下都能关闭全局搜索；不误关下层设置/弹层，
  不吞 Ctrl+K、方向键、Enter 等其它快捷键。
- 底部快捷键说明行已删除，保留真实结果计数，不再存在与行为不符的文案。
- 分支只含本次修复与回归用例/报告，基线 `04e4c9c` 的既有改动全部保留，
  未合入 beta/main，未删其他分支。

**分支 head**：以 `git ls-remote origin refs/heads/fix/one-agent-search-esc-20261214`
为准（本报告与修复在同一分支提交；`ls-remote` 指向包含本报告的提交）。

OA-SEARCH-ESC-20261214-DONE
