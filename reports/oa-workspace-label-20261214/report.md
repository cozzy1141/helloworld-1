# OA-WORKSPACE-LABEL-20261214 · “打开工作区”命名误导修复

- Lane: `fix/one-agent-workspace-label-20261214`
- 基线: `origin/beta` @ `04e4c9c`（含金库移除、删除确认、去解释文案，不回退）
- 隔离目录: `/work/one-agent-workspace-label-20261214-2332`
- Marker: `OA-WORKSPACE-LABEL-20261214-DONE`

## Gate0

| 条件 | 实测 | 结果 |
| --- | --- | --- |
| hostname 不是 `hcss-ecs-47d5` | `b51f99380cf3` | PASS |
| `/work` 存在且可写 | `touch` 成功 | PASS |
| `/work` 可用磁盘 > 20G | `overlay 108G / Avail 105G` | PASS |

Gate0 满足后才克隆/写入。

## 核实：该入口真实目标是什么

输入区「＋ 更多操作」菜单里原有一项：

```tsx
<button data-testid="plus-open-workspace" onClick={() => { setRightPanelOpen(true); setPlusOpen(false); }}>
  打开工作区 <small>高级设置</small>
</button>
```

点击只做 `setRightPanelOpen(true)`。右侧面板本身是设置面板：

- `<aside className="oa-right" aria-label="设置面板">`
- 面板标题 `<strong>设置</strong>`
- 内容为「模型与网关」「开发者模式」等设置区块，没有任何工作区文件浏览/打开能力。

因此该入口**真实目标就是设置面板**，不是工作区文件；标题栏已有同目标的设置入口：

```tsx
<button data-testid="right-toggle" aria-label="打开设置面板" title="设置：模型与网关" onClick={() => setRightPanelOpen(true)}>
```

## 方案与依据

按任务规则「若就是设置面板，改名为“设置”（与已有设置入口重复则删此入口，只留一个）」：

- 该入口目标是设置面板，且与标题栏 `right-toggle`（`aria-label="打开设置面板"`）完全重复；
- 采用**删除此入口**的简洁方案，只保留标题栏唯一的设置入口；
- 不改右侧面板的实际职责，不加任何说明文字；
- `data-testid` 全仓检索确认 `plus-open-workspace` 无任何测试/脚本引用，删除无连带破坏。

改动（`src/app/wave3-app.tsx`）：删除「＋ 更多操作」菜单中的

```tsx
<button type="button" data-testid="plus-open-workspace" ...>
  打开工作区 <small>高级设置</small>
</button>
```

构建产物按仓库发布口径更新：`npm run build:wave3` 生成 `wave3-app-CQfSJAWS.js`，`scripts/wave3_entry.py switch` 切换 `public/index.html` 入口，移除被取代的旧入口分块 `wave3-app-DmPJk1cx.js` 及其旧分块。

## 同菜单其他项顺查

「＋ 更多操作」菜单现有项：

| 菜单文案 | 实际动作 | 一致性 |
| --- | --- | --- |
| 新建任务 | `startNewSession`（关闭菜单、开启新会话） | 一致，保留 |

顺查其余同构菜单（不改，仅确认命名与目标一致）：

- 侧栏「更多操作」：导入会话 JSONL（`sessionImportInputRef.click()`）、开发者模式下导出当前会话（`exportSessionRow`）——一致；
- 会话行 `⋯`：开发者模式下导出 JSONL（`exportSessionRow`）、删除会话（`deleteSession`）——一致。

## 回测

### 静态门

- `npm run typecheck:app`：通过（exit 0）
- `npm run build:wave3`：通过（exit 0，产出 `wave3-app-CQfSJAWS.js`，产物内 `打开工作区` 命中数 0）
- 全量 TS 单测 `bash tests/run_oa_wave3_full_suite.sh`：658 tests / 657 pass / 1 skip / 0 fail

### 真机浏览器（本地构建）

脚本：`reports/oa-workspace-label-20261214/verify-browser.mjs`（Playwright + Chromium headless，本地静态服务 `public/`，入口即 `index.html` 引用的新 bundle）。视口：桌面 `1280x860`、窄屏 `540x900`。

结果（`results.json`，20/20 PASS）：

- 右侧面板初始折叠（`data-right-open="false"`）；
- 点「＋」打开菜单，菜单文本仅 `新建任务`，无 `打开工作区` / `工作区` / 重复的 `设置` 入口；
- 点 `新建任务`：关闭菜单、不打开右侧面板（`false -> false`）；
- 标题栏仅 1 个设置入口（`aria-label="打开设置面板"`），点击后 `data-right-open="true"`；
- 右侧面板 `aria-label="设置面板"`、标题 `设置`，含「模型与网关」「开发者模式」，不含 `工作区` 字样；
- 无页面异常。

截图证据：

- `desktop-plus-menu.png` / `narrow540-plus-menu.png`：更多操作菜单只剩「新建任务」
- `desktop-settings-panel.png` / `narrow540-settings-panel.png`：设置入口打开的是「设置」面板

## 推送范围

只推 `fix/one-agent-workspace-label-20261214`；未合入 `beta`/`main`，未删除其他分支。

### 分支 head

`93d580f92f1d6dfea89b30ed1d6fe41c23df26f1` 是「代码 + 产物 + 证据 + 报告」的完整提交
（已 push）。其后的提交只在本报告目录追加本 head 记录，所以分支 head 以
`ls-remote` 输出为准：

```bash
git ls-remote https://github.com/stickland1101/one-agent.git \
  refs/heads/fix/one-agent-workspace-label-20261214
# 93d580f92f1d6dfea89b30ed1d6fe41c23df26f1  refs/heads/fix/one-agent-workspace-label-20261214（代码提交）
```

```bash
git diff 93d580f..<ls-remote 给出的 head> --stat   # 只会列出 reports/oa-workspace-label-20261214/
```

---

OA-WORKSPACE-LABEL-20261214-DONE
