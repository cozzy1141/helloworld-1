# 模型选择器：分组默认折叠 + 最近使用去重（OA-PICKER-FOLD-20261215）

- 分支：`fix/one-agent-picker-fold-20261215`（基线 `origin/beta` @ `388c94a`，只推本分支，不合入）
- 隔离目录：`/work/one-agent-picker-fold-20261215-0532`
- 临时文件：`/tmp/lane-oa-picker-fold/`
- 代码 + 测试提交：`af49a18`（`fix(picker): default-collapse model groups and dedupe recent shortcuts`）
- 分支 tip 以 `git ls-remote origin refs/heads/fix/one-agent-picker-fold-20261215` 为准（`af49a18` 是其祖先）

`OA-PICKER-FOLD-20261215-DONE`

## 0. Gate0（写入前确认）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不是控制面 `hcss-ecs-47d5` | `83cbdd4c7013` ✅ |
| `/work` | 存在且可写 | 存在、可写 ✅ |
| 磁盘 | 可用 >20G | 106G ✅ |

使用 staged 凭据克隆（`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`），
未匿名克隆；克隆后切 `origin/beta` @ `388c94a` 为基线并设 `gc.auto 0`，未回退 beta 既有修复。

## 1. 改动

问题：所有 provider 分组全展开时约 262 行模型形成长滚动；「最近使用」与下方分组重复渲染同一模型。
基线 beta 已含 Auto 置顶、搜索自动展开、弹出层不裁剪、按钮显名等修复，本次全部保留。

### 1.1 `src/providers/modelPicker.ts`（纯函数，可单测）

- `withoutShortcutGroups(groups, shortcutKeys)`：当某个 canonical 模型组的任一 variant 已出现在
  最近使用/收藏快捷区时，整组从下方 provider 分组移除，同一模型只渲染一次；不修改入参。
- `groupKeyForEntry(groups, entry)`：把任意 `provider/id`（含 OpenRouter 等 variant 拼写）映射到
  对应 canonical 组 key。
- `dedupeEntriesByGroup(groups, entries)`：最近使用/收藏内部同一模型的多个 variant 只保留第一条，
  保持时间顺序。

### 1.2 `src/app/wave3-app.tsx`

- **分组默认折叠**：provider 分组全部默认收起（不再默认展开当前 provider），只保留
  `搜索 + Auto / Auto Router + 最近使用 + 收藏 + 分组标题（含数量）`；点击标题才展开全量。
- **最近使用/收藏去重**：
  - 最近使用按 canonical 模型组去重后再套 `MODEL_RECENT_LIMIT`；
  - 收藏排除已出现在最近使用里的同一模型组；
  - 下方分组的组数/行数按快捷区去重后的结果计算，不再重复计数；
  - 最近区与展开分组不会出现同一 `data-model-id` 两次。
- **搜索跨组直达**：搜索时 `modelSearching` 强制展开所有命中分组，不受默认折叠影响；
  命中条目仍按组去重/排序，搜索聚合器拼写（如 `openrouter gpt-4o`）时若最近条目不匹配，
  仍可在分组中直达对应 canonical 组，不会被快捷区误藏。
- Auto 置顶、Auto Router、按钮显名、弹出层定位/滚动、Escape 关闭均原样保留。

### 1.3 测试

- 新增 `tests/model_picker_fold_20261215.test.ts`：覆盖快捷区整组去重、最近/收藏不重复计数、
  variant 折叠为单条、搜索拼写差异仍可达。
- `tests/composer_model_menu.test.tsx`：`chooseMenuModel` 在默认折叠下先展开目标 provider 分组再点击。

## 2. 回测

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | PASS，0 error |
| 构建 | `npm run build:wave3` | PASS，`public/assets/wave3-app-CSx3vS6M.js`（6,720.65 kB / gzip 2,816.03 kB） |
| 纯单测（新增 + 既有 picker 套件） | `reports/oa-picker-fold-20261215/run-unit.sh` | **PASS 29/29**（新增 4 + auto_pin 6 + clip 10 + grouping 9） |
| 真机 Chromium 浏览器复验 | `reports/oa-picker-fold-20261215/verify-browser.mjs` | **PASS 38/38**（桌面 1440×900 与窄屏 540×720 各 19 条） |

说明：jsdom 套件 `tests/composer_model_menu.test.tsx` 的 `esbuild` 编译通过，实际运行到模型选择/当前态断言后，
仍在容器内“等首个 `/api/proxy` 请求”处超时（与 `model-picker-clip-v2`、`oa-auto-pin` 报告记录的基线环境问题一致，
不属本次回归）。

### 真机浏览器实测（本分支构建产物，`wave3-app-CSx3vS6M.js`）

每个视口（桌面 1440×900、窄屏 540×720）均验证 19 条：

1. 初次打开 provider 分组全部 `aria-expanded="false"`（deepseek/openai/anthropic/google/openrouter）；
   默认仅显示 Auto 置顶两行（`deepseek/deepseek-flash`、`openrouter/openrouter/auto`），不再是长列表。
2. Auto 回归：`model-auto-pin` 仍是第一个 section，Auto 第一行且为当前，Auto Router 第二行。
3. 展开 OpenRouter 后行数等于标题计数 208，菜单盒仍在视口内且列表内部滚动。
4. 搜索 `claude opus` 自动展开命中的 anthropic/openrouter 分组并直达 8 条匹配；搜索 `gpt-4o` 直达目标行。
5. 选中 `openai/gpt-4o` 后菜单关闭、存储路由更新、chip 显示 `GPT-4o`。
6. 重开：最近使用出现 `openai/gpt-4o` 且为当前；openai 分组计数由 22 降为 21；
   展开全部 provider 分组后 `duplicateKeys=[]`、`openai/gpt-4o` 全局只出现 1 次，且不在 openai 分组中。
7. 搜索 `openrouter gpt-4o`：即使最近记录是 `openai` 拼写，仍能直达 canonical `openai/gpt-4o` 分组。
8. 所有状态菜单盒均在视口内（桌面 `left=286.5,right=646.5`；窄屏 540 `left=10,right=370`，不裁剪）。
9. 选择器内无价格长句说明；`Escape` 仍关闭弹出层。

### 证据文件

`reports/oa-picker-fold-20261215/`

- `desktop-1440-01-default-collapsed.png`、`desktop-1440-02-expanded-openrouter.png`、
  `desktop-1440-03-search-cross-group.png`、`desktop-1440-04-picked-model.png`、
  `desktop-1440-05-recent-dedup-collapsed.png`、`desktop-1440-06-all-expanded-dedup.png`
- `narrow-540-01-default-collapsed.png`、`narrow-540-02-expanded-openrouter.png`、
  `narrow-540-03-search-cross-group.png`、`narrow-540-04-picked-model.png`、
  `narrow-540-05-recent-dedup-collapsed.png`、`narrow-540-06-all-expanded-dedup.png`
- `browser-verify.json`：38 条断言名称/通过标志/实测数值
- `verify-browser.mjs`、`run-unit.sh`：可重跑

## 3. 边界

- 只推 `fix/one-agent-picker-fold-20261215`，未合入 `beta`/`main`，未删其他分支，未 force。
- 未提交 `public/assets` 构建产物；构建产物仅用于本地真机验证，未改 `public/index.html` 线上入口。
- 未索要/填写任何 key，未改网关、目录拉取或凭据逻辑。

`OA-PICKER-FOLD-20261215-DONE`
