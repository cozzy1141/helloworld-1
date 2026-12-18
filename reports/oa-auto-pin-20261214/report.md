# 模型选择器：Auto / Auto Router 置顶（OA-AUTO-PIN-20261214）

- 分支：`fix/one-agent-auto-pin-20261214`（基线 `origin/beta` @ `04e4c9c`，只推本分支）
- 隔离目录：`/work/one-agent-auto-pin-20261214-2332`
- 临时文件：`/tmp/lane-oa-auto-pin/`
- 代码 + 测试提交：`18a5222`（`18a5222f...`，以 `git show 18a5222` 为准）
- 本报告是随后的纯文档提交；分支 tip 以
  `git ls-remote origin refs/heads/fix/one-agent-auto-pin-20261214` 为准（`18a5222` 是其祖先）

`OA-AUTO-PIN-20261214-DONE`

## 0. Gate0（写入前确认）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不是控制面 `hcss-ecs-47d5` | `b51f99380cf3` ✅ |
| `/work` | 存在且可写 | 存在、可写 ✅ |
| 磁盘 | 可用 > 20G | 104G ✅ |

克隆只用 staged 凭据（`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`），
无匿名克隆。克隆后从 `origin/beta` @ `04e4c9c` 切出本分支，未回退 `04e4c9c` 之前的金库移除等提交。

## 1. 根因与改动

基线里模型按 provider 分组，预设档位 `Auto`（`deepseek/deepseek-flash`）没有独立入口；
`openrouter/openrouter/auto`（Auto Router）埋在 OpenRouter 分组里，只有搜索 `auto` 才能看到。
手动选过模型后要回 Auto 只能搜索，且当前选中态只有颜色/加粗，不够明确。

改动：

### 1.1 `src/providers/modelPicker.ts`（纯函数，可单测）

- `autoPinEntries(options, defaultProvider, defaultModelId)`：把 `Auto`（默认路由
  `deepseek/deepseek-flash`）与目录里存在的 `Auto Router`（`openrouter/openrouter/auto`）
  解析为置顶条目，顺序固定 `Auto` → `Auto Router`。
- `autoPinMatchesQuery`：标签也进入搜索 haystack；搜索 `auto` 时两条仍按
  `Auto`、`Auto Router` 顺序排在最前；搜索 `deepseek flash` 也会命中 Auto。
- `withoutPinnedVariants`：从下方分组里移除已置顶条目，避免同一模型渲染两次
  （不修改入参数组/对象）。

### 1.2 `src/app/wave3-app.tsx`

- `model-list` 顶部新增 `data-testid="model-auto-pin"`（“自动路由”）：
  第一行 `Auto`（副标题 `→ DeepSeek V4.1 Flash 1017`，即它实际路由到的模型），
  第二行 `Auto Router`（副标题 `openrouter/auto`）。
- 置顶区渲染在“最近使用/收藏/provider 分组”之前；搜索时也排在最前；回车默认选第一条
  （`visibleAutoPins[0]` 优先）。
- `Auto` / `Auto Router` 从下方分组和最近/收藏列表去重，不再出现第二份。
- 选中态：置顶行及普通行都带 `data-active`、`aria-current="true"` 与可见的「当前」徽标；
  当前行还有 accent 背景，选中态明确。
- 一键回 Auto：点击第一行 `Auto` 写回 `deepseek/deepseek-flash`，按钮文案变为
  `Auto · DeepSeek V4.1 Flash 1017`，`title`/`aria-label` 带 `deepseek/deepseek-flash`。
  `Auto Router` 选中后写回 `openrouter/openrouter/auto`，按钮文案 `Auto Router`。
- 按钮已显示模型名、搜索可用、弹出层不裁剪等既有行为均保留（未改 `modelMenuPlacement`）。

### 1.3 选择器底部价格长句说明

基线 `beta`（含 `8c8054f` strip-explainers）已经删除了选择器/设置里的
「价格仅供参考…」长句；本次实测选择器内没有任何可见价格长句（`$`/`价格`/`USD`/`百万`
在 `innerText` 中均不出现），仅保留每行 hover `title` 的短标签（`provider/id · 入 $x / 出 $y`）。
无需再删，未回退该既有改动。

## 2. 回测

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | PASS，0 error |
| 构建 | `npm run build:wave3` | PASS，`public/assets/wave3-app-D2kfyTVu.js`（6.72 MB / gzip 2.82 MB） |
| 新增 + 既有纯单测 | `reports/oa-auto-pin-20261214/run-unit.sh`（timeout 180） | **PASS 25/25**（新增 6 + 既有 clip 10 + grouping 9） |
| 真机 Chromium | `reports/oa-auto-pin-20261214/verify-browser.mjs` | **PASS 30/30**（1440×900 与 540×720 各 15 条） |

说明：jsdom 套件 `tests/composer_model_menu.test.tsx` 在本容器仍在等待首个 `/api/proxy`
请求处超时（与 `model-picker-clip-v2` 报告记录的环境既有问题一致；同一容器基线也超时），
不属本次回归；该套件的选择器点击/active 断言已跑过，超时点在后续 `sendPrompt` 等待。
实际路由一致性由按钮 `title`/`aria-label`、`localStorage` 中的 `provider/modelId`
以及既有 `composer_model_menu` 断言共同核对。

### 真机浏览器实测（本分支构建产物，`wave3-app-D2kfyTVu.js`）

每个视口（桌面 1440×900、窄屏 540×720）均验证：

1. 选择器第一个 section 为 `model-auto-pin`，第一行 `Auto`，第二行 `Auto Router`。
2. 选中态清楚：`Auto` 行 `data-active="true"`、`aria-current="true"`、可见「当前」徽标；
   任意时刻只有一个 active 模型（同一模型的最近使用/分组副本除外）。
3. 搜索 `auto`：第一行仍是 `Auto`，第二行 `Auto Router`。
4. 手动选 `deepseek/deepseek-v4-pro`：菜单关闭，按钮 `Max · DeepSeek V4 Pro`，
   存储 `deepseek/deepseek-v4-pro`；重开后手动模型为当前、Auto 非当前。
5. **一键回 Auto**：点击置顶第一行 `Auto` → 菜单关闭，存储
   `deepseek/deepseek-flash`，按钮 `Auto · DeepSeek V4.1 Flash 1017`，
   `title`/`aria-label` 含 `deepseek/deepseek-flash`；重开后 Auto 置顶且标记当前。
6. 点击 `Auto Router`：存储 `openrouter/openrouter/auto`，按钮 `Auto Router`，
   `title` 含 `openrouter/openrouter/auto`。
7. 置顶条目不在下方分组重复出现；菜单仍在视口内（1440 左 286.5 / 右 646.5；
   540 左 10 / 右 370）；选择器内无价格长句；Escape 仍可关闭。

### 证据文件

`reports/oa-auto-pin-20261214/`

- `desktop-1440-open.png`、`desktop-1440-search-auto.png`、`desktop-1440-picked-manual.png`、
  `desktop-1440-back-auto.png`、`desktop-1440-auto-router.png`
- `narrow-540-open.png`、`narrow-540-search-auto.png`、`narrow-540-picked-manual.png`、
  `narrow-540-back-auto.png`、`narrow-540-auto-router.png`
- `browser-verify.json`：30 条断言名称/通过标志/实测数值
- `verify-browser.mjs`、`run-unit.sh`：可重跑

复跑要点：

```bash
npm ci
npm run typecheck:app && npm run build:wave3
reports/oa-auto-pin-20261214/run-unit.sh
cp -r public /tmp/lane-oa-auto-pin/site
entry="$(ls -t public/assets | grep -E '^wave3-app-.*\.js$' | head -1)"
python3 scripts/wave3_entry.py switch --index /tmp/lane-oa-auto-pin/site/index.html --entry "$entry"
(cd /tmp/lane-oa-auto-pin/site && python3 -m http.server 8933 &)
PLAYWRIGHT=.../playwright-core/index.mjs URL=http://127.0.0.1:8933/ \
  SHOTS=/tmp/lane-oa-auto-pin/shots \
  node reports/oa-auto-pin-20261214/verify-browser.mjs
```

## 3. 边界

- 只推 `fix/one-agent-auto-pin-20261214`，未合入 `beta`/`main`，未删其他分支，未 force。
- 未改 `public/index.html` 的线上入口；构建产物仅用于本地真机验证，未提交 `public/assets`。
- 未索要/填写任何 key；未改网关或目录拉取逻辑。

`OA-AUTO-PIN-20261214-DONE`
