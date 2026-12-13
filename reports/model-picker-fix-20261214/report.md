# 模型选择器修复 · one-agent（2026-12-14）

- 分支：`fix/one-agent-model-picker-20261214`（基线 `origin/beta` @ `f87044b`）
- 隔离目录：`/work/one-agent-model-picker-20261214`（未触碰共享 `/work/one-agent`）
- 标记：`OA-MODEL-PICKER-20261214-DONE`

## 0. Gate0（写入前确认）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不得为控制面 `hcss-ecs-47d5` | `756510241fd7` ✅ |
| `/work` | 存在且可用空间 > 20G | 存在，可用 107G ✅ |

写入前的其它约束同样满足：只用 staged 凭据克隆（`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`），无匿名克隆；临时文件全部在 `/tmp/lane-oa-model-picker/`；只推自己的分支，没有合并 beta/main，没有删除任何分支。

## 1. 线上问题（复现结论）

`agent.stickland.top` 上点模型 chip：
1. 弹出层被侧栏/错误横幅裁掉，只剩一条价格条，几乎无法点选 —— 根因有两个：菜单是 `.oa-model-wrap` 的**绝对定位子元素**，被 `overflow` 裁剪且 z-index（20）低于右侧面板/抽屉；同时菜单宽度被父级窄容器限制。
2. 列表把 391 条目录项里的 **322 条可对话模型**逐条平铺：同一模型按 provider（含 openrouter 聚合）和按快照日期（`-2024-11-20`、`-latest`）重复；每行渲染「入 $x / 出 $y」价格，信息密度被价格占满。
3. 没有搜索、没有分组，也没有"最近使用/收藏"。

## 2. 改动

### 新增 `src/providers/modelPicker.ts`（277 行，纯函数，无 DOM/React）

| 能力 | 说明 |
| --- | --- |
| `canonicalModelKey` | 去掉 provider 前缀、`:free` 类后缀、快照日期（`-2024-11-20`、`-20251001`）、`-latest`、`-preview` 之外的名字归一（`.`↔`-`、空格）。版本号（`gpt-5.4`、`claude-haiku-4-5`）不会被误折叠。 |
| `buildModelGroups` | 322 → **275 组**；每组一个 `preferred` 默认项（优先"拥有该模型的官方 provider"，openrouter 等聚合器永远不做默认），其余作为可展开变体；40 组含多源、38 组跨 provider。 |
| `sectionGroups` | 固定顺序 deepseek / openai / anthropic / google / openrouter，空桶丢弃。 |
| `filterModelGroups` / `entryMatchesQuery` | 搜索按空格与 `/` 切词，全部命中才算命中：`claude opus`、`openai/gpt-4o`、`gpt-5.5` 都直接可用。 |
| `resolveEntryKeys` / `pushRecent` / `readKeyList` / `writeKeyList` | 最近使用（去重、最新在前、上限 6）与收藏的 localStorage 读写，对坏 JSON、配额异常、无 localStorage 全部降级不抛。 |

### `src/app/wave3-app.tsx`（+407 / −71）

1. **定位与层级**：菜单改为 `createPortal(..., document.body)`，`position: fixed` 的 `.oa-model-menu-layer`（`inset:0`，`pointer-events:none`）+ `.oa-model-menu`（`z-index: 201`）。这个层级高于页面上所有竞争者：右侧面板 30（窄屏 72）、移动端抽屉 70、右栏遮罩 69、全局搜索浮层 100、toast 120，所以侧栏/横幅再也不可能压住它。坐标在视口坐标系里实测：默认向上展开，上方空间不足时翻到下方，`max-height` 按可用空间夹取（≤440px），内部列表滚动而不撑破视口；`resize`/捕获阶段 `scroll` 重新测量。
2. **分组去重**：默认视图只展开当前 provider 的分区（deepseek 4 行），其余分区折叠且显示数量（openai 22 / anthropic 11 / google 18 / openrouter 220）；有变体的行显示 `+N` 徽标，点开才列出「其他来源」的可选条目。当前使用的模型永远排在自己分区第一行。
3. **价格默认隐藏**：行内不再出现任何 `$`，价格/来源数只在 `title`（悬停）里，形如 `openai/gpt-4o · 7 个来源 · 入 $2.50 / 出 $10.00`。
4. **搜索 + 置顶**：顶部搜索框常驻（Enter 选中第一条），「最近使用」与「收藏」（★，localStorage 持久化）固定在列表最前；空结果显示"没有匹配的模型"。
5. **关闭语义统一**：Escape / 外部点击 / 选中模型都走 `closeModelMenu()`，一并清空搜索词与展开状态 —— 修掉了"用 Escape 关掉后重开仍停留在上次搜索（可能是空列表）"的残留状态。

## 3. 回测

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | PASS（0 error） |
| 构建 | `npm run build:wave3` | PASS，16.88s，产物 `public/assets/wave3-app-CKzJG7Uj.js`（6.74 MB / gzip 2.82 MB） |
| 单测（新增） | `tests/model_picker_grouping_20261214.test.ts`（9 例） | PASS 9/9 |
| 单测（回归） | `tests/composer_model_menu.test.tsx`（2 例） | PASS 2/2 |
| 真浏览器 | `verify-browser.mjs`（1440×900 / 1280×800 / 540×720 / 540×420） | **PASS 37/37** |
| 真浏览器 | `verify-misc.mjs`（空搜索 / Escape / 外部点击 / resize / 状态同步） | **PASS 5/5** |

浏览器回测是真实 Chromium（`playwright-core` + 本地 `http.server` 起 `verify.html` 指向本次构建产物），不是 jsdom。每个用例的实测数据见 `browser-verify.json` / `browser-verify-misc.json`。

关键证据：

- 菜单完全在视口内：1440×900 → `x=66 y=487 360×353`；1280×800 → `x=66 y=387 360×353`；540×720 → `x=12 y=311 360×353`；540×420 → `x=12 y=12 360×352`（空间不足自动翻转而不是被裁）。
- 顶层性：在菜单三个不同位置做 `elementFromPoint`，命中的都是菜单内部节点（`oa-model-search` / `oa-model-row` / `oa-model-section-name`），没有侧栏或横幅压在菜单上。
- 右侧面板打开时菜单仍完整可见（1440×900 `x=133 y=400 360×440`；540×720 `x=12 y=224 360×440`）。
- `gpt-4o` 搜索：7 条目录项折叠为 `openai/gpt-4o` +6，展开后 7 条"其他来源"全部可达。
- `gpt-5.5` 搜索：2 条结果、无重复；列表内部滚动 `scrollHeight=670 / clientHeight=396`，页面本身不滚动。
- 选中后：chip 文案、菜单 `data-active`、localStorage（`oa-wave3-settings-v1` 的 `provider/modelId`）三者一致，例如 `google/gemini-3.1-pro-preview`。
- 换模型后重开：该模型出现在「最近使用」首位且带 active 标记；★ 后进入「收藏」。

默认视图实测（1280×800）：

```
[section] deepseek 4 expanded=true
  - deepseek/deepseek-flash | DeepSeek V4.1 Flash 1017 +1 | title="… · 2 个来源 · 入 $0.15 / 出 $0.60"
  - deepseek/deepseek-v4-flash | DeepSeek V4 Flash +2 | title="… · 3 个来源 · 入 $0.15 / 出 $0.60"
  - deepseek/deepseek-v4-flash-vision-exp | … +1
  - deepseek/deepseek-v4-pro | DeepSeek V4 Pro +1 | title="… · 2 个来源 · 入 $0.66 / 出 $1.98"
[section] openai 22 expanded=false
[section] anthropic 11 expanded=false
[section] google 18 expanded=false
[section] openrouter 220 expanded=false
```

（价格只出现在 `title` 属性里，行内文本不含 `$`。）

## 4. 证据文件

`reports/model-picker-fix-20261214/`

- `01-desktop-1440-open.png`、`02-desktop-1440-search.png`、`03-desktop-1440-with-right-panel.png`
- `04-narrow-540-open.png`、`05-narrow-540x420-flip.png`
- `browser-verify.json`、`browser-verify-misc.json`（逐条断言 + 实测坐标/文本）
- `verify-browser.mjs`、`verify-misc.mjs`（可直接重跑：起静态服务后 `CHROME_PATH=… node verify-browser.mjs`）

## 5. 复现命令

```bash
git clone -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \
  https://github.com/stickland1101/one-agent.git /work/one-agent-model-picker-20261214
cd /work/one-agent-model-picker-20261214
git checkout -b fix/one-agent-model-picker-20261214 origin/beta
npm install --no-audit --no-fund
npm run typecheck:app && npm run build:wave3
# 单测：tsc 打包到 /tmp/lane-oa-model-picker/build-unit 后 node --test
# 浏览器：把 public/ 拷到临时站点并让 index.html 指向本次 wave3-app-*.js
```

## 6. 边界

- 未合并 beta/main，未删除任何分支，只推 `fix/one-agent-model-picker-20261214`。
- 未改线上 `public/index.html`（线上仍指向旧产物），换产物/上线属于既有审批流程；本次只交付源码 + 构建验证 + 证据。
- 默认模型未改：`DEFAULT_PROVIDER=deepseek` / `DEFAULT_MODEL_ID=deepseek-flash`，首屏仍是 `deepseek/deepseek-flash`（Auto 行为不变）。

`OA-MODEL-PICKER-20261214-DONE`
