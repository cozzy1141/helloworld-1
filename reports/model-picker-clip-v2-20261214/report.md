# 模型选择器：左裁剪修复 + 按钮显示模型名 + 近重复去重（V2）

- 分支：`fix/one-agent-picker-clip-20261214`（基线 `origin/beta` @ `705c692`，ls-remote 核实）
- 隔离目录：`/work/one-agent-picker-clip-20261214-r3`
- 会话临时目录：`/tmp/lane-oa-picker-clip-v2/`
- 标记：`OA-PICKER-CLIP-20261214-DONE`（见文末）

- 分支：`fix/one-agent-picker-clip-20261214`（只推该分支；`beta` 仍为 `705c692`，未合入、未删分支、未 force）
- 代码 + 测试 + 报告提交：`584f601`（`584f60127e382ceba8af2a7c4fec2c6eae9e432d`）
- 本文件末尾这一笔是纯文档提交，分支 tip 以
  `git ls-remote origin refs/heads/fix/one-agent-picker-clip-20261214` 为准（`584f601` 是其祖先，可核）

`OA-PICKER-CLIP-20261214-DONE`

## 0. Gate0（写入前确认）

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| 主机名 | 不得为控制面 `hcss-ecs-47d5` | `63f6b3cca5a8` ✅ |
| `/work` 可用 | 存在 | 存在 ✅ |
| staged 凭据 | `/work/gitcred-stage/.git-credentials` 存在 | 存在（`x-access-token@github.com`）✅ |
| 磁盘 | `/work` 可用 > 20G | 104G ✅ |

克隆只用 staged 凭据（`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`），
`--filter=blob:none`，无匿名克隆、无 `--no-filter/--unshallow`、无批量 blob 比对。

## 1. 线上复现（真机 Chromium，部署产物实测）

线上 `agent.stickland.top` 当前跑的仍是**portal 之前的旧产物** `assets/wave3-app-DnlQ1-1E.js`
（仓库里没有这个 hash，线上 `index.html` 也未被切换过）。旧实现把菜单绝对定位在
`.oa-model-wrap` 内、`right: 0; width: min(320px, 88vw)`，锚点是 chip 的右边缘：

| 视口 | chip | 菜单左边缘 | 左裁剪 | 首行文字左边缘 |
| --- | --- | --- | --- | --- |
| 1440×900 | x=352, right=432 | x=112 | 0 | 117 |
| 1280×800 | x=352, right=432 | x=112 | 0 | 117 |
| 820×700 | x=352, right=432 | x=112 | 0 | 117 |
| **540×720** | x=56, right=136 | **x=-184** | **184px** | **-179** |
| **390×700** | x=56, right=136 | **x=-184** | **184px** | **-179** |

窄屏时菜单整个左移出视口 184px，且被 composer 的 `overflow` 再裁一层——
这正是“PSEEK / epSeek / ude Haiku”（`DEEPSEEK`、`DeepSeek …`、`Claude Haiku …` 丢了开头字符）的成因。
同一次实测还确认线上 chip 文案只有 `Auto`。原始数据：`live-before.json`；截图：`00-live-before-540x720.png`。

## 2. 根因与改动

基线 `beta` 已把菜单改成 `createPortal(document.body)` + 视口坐标定位，但定位数学仍写死在组件里、
只用 `window.innerWidth`（含滚动条宽度）、没有渲染后兜底；按钮仍只渲染档位；分组仍有 12 组“同名不同行”。

改动 4 处，合计 +115/−32（不含新增文件）：

### 2.1 `src/providers/modelMenuPlacement.ts`（新增，纯函数）

- `placeModelMenu(anchorRect, viewport)`：宽度 `min(360, vw-20)`，`left` 夹在 `[10, vw-width-10]`，
  垂直方向优先向上、空间不足翻转向下，两侧都不足 160px（短横屏）时改为占满视口并留 10px 边距。
  任一视口下 `left ≥ 10` 且 `left+width ≤ vw-10`。
- `clampMenuBox(box, viewport)`：渲染后兜底。真实盒宽（缩放/字体/CSS `min-width`）超出安全区时返回修正值，
  已在安全区返回 `undefined`（无状态抖动），零宽（jsdom/未布局/`display:none`）直接跳过，避免 setState 死循环。

### 2.2 `src/app/wave3-app.tsx`

- `measureModelMenu` 改为调用 `placeModelMenu`；视口改用 `documentElement.clientWidth/clientHeight`（排除滚动条，
  否则右侧会多算 15px）。
- `useLayoutEffect` 读菜单自身 `getBoundingClientRect()`，用 `clampMenuBox` 兜底纠正，`resize`/捕获 `scroll` 仍会重测。
- 按钮：`<span class="oa-model-btn-label">{档位 · 模型名}</span>`，`title`/`aria-label` 带完整
  `档位 · 模型名 · provider/modelId`；CSS 加 `text-overflow: ellipsis`，`.oa-model-btn svg { flex: none }`
  保证窄屏截断的是文字而不是箭头；`min-width: min(240px, calc(100vw - 20px))` 让极窄视口不再撑破。
- 模型名取自目录（`pickerOptions` 的 `name`），未命中回退 `modelId`。

### 2.3 `src/providers/composerModels.ts`

`composerModelChipLabel(settings, modelName?)`：预设（Auto/Max/Hy4/Hy4 flash）→ `档位 · 模型名`；
目录直选 → 只显示模型名（档位就是模型本身，不重复）；名字与档位相同、或名字缺失时不加 `·`。

### 2.4 `src/providers/modelPicker.ts`（去重，仍不改网关拉取）

- 分组桶键新增 `identityKey`：把“数字点数字”归一为连字符，`claude-opus-4.5`（openrouter）与
  `claude-opus-4-5`（anthropic）进同一桶；`group.key` 仍用 `canonicalModelKey`，保持原有拼写与既有单测预期。
- `dedupeGroupsByName`：显示名（去标点、小写）相同的行合并成一行“首选 + 变体”，官方 provider 仍是默认项，
  其余来源保留在 `+N` 展开里，仍是可选条目。
- 结果：322 条目录项 → **275 组降到 263 组**；“同名不同行”从 **12 对降到 0**；322 条一个不丢、每条只出现一次
  （`tests/model_picker_clip_v2_20261214.test.ts` 断言）。`gpt-5.4`、`qwen3-235b-a22b` 等真版本号不动。
- 未改任何网关/目录拉取逻辑。

## 3. 回测

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app`（`tsc -p tsconfig.app.json`） | PASS，0 error |
| 构建 | `npm run build:wave3` | PASS，3m02s，`public/assets/wave3-app-cmv6Kjq8.js`（6.76 MB / gzip 2.83 MB） |
| 新增单测 | `reports/model-picker-clip-v2-20261214/run-unit.sh`（`timeout 180`） | **PASS 19/19**（新增 10 + 既有分组 9） |
| 真机浏览器 | `reports/model-picker-clip-v2-20261214/verify-browser.mjs`（真实 Chromium 1194，非 jsdom） | **PASS 121/121** |

单测运行方式：仓库是 `"type": "commonjs"`，`node --experimental-strip-types` 无法解析 `.ts` 的命名导出，
所以用仓内 `esbuild` 打包到 `/tmp/lane-oa-picker-clip-v2/unit/`（并给该目录建 `node_modules` symlink），
`node --test` 只跑纯模块；每条命令都套 `timeout`。详见 `run-unit.sh`。

jsdom 驱动的两个老套件（`composer_model_menu.test.tsx`、`oa_error_toast_v2_20261214.test.tsx`）在本容器里
“等首个 /api/proxy 请求 / 等 toast”超时；在**基线 `705c692` 的同一份干净 worktree 上跑出完全相同的结果**，
故属环境既有问题，不是本分支回归（证据：同一 esbuild+`node --test` 命令，基线与本分支都 `# fail 1`）。

### 真机浏览器实测（本分支构建产物，`wave3-app-cmv6Kjq8.js`）

| 视口 | 菜单盒 | 左裁剪 | 首行文字 | chip 文案 |
| --- | --- | --- | --- | --- |
| 1440×900 | x=286.5, 360×353, 右 646.5 | 0 | 301.5（> 菜单左+4） | `Auto · DeepSeek V4.1 Flash 1017` |
| 1280×800 | x=206.5, 右 566.5 | 0 | 221.5 | 同上 |
| 1024×768 | x=202 | 0 | 217 | 同上 |
| 820×700 | x=202, 右 562 | 0 | 217 | 同上 |
| **540×720** | **x=10, 右 370**（旧线上 −184） | **0** | **25** | `Auto · DeepSeek V4.1 Flash 1017` |
| 390×700 | 全在视口内 | 0 | ✅ | 同上 |
| 540×420（短横屏） | x=10, y=10.8, 353 高 | 0 | ✅ | 同上 |

每个视口断言的项目（全部 PASS）：

1. `menu.left ≥ 10`、`right ≤ vw-10`、`bottom ≤ vh` —— 不裁剪、不溢出视口。
2. 首行 `.oa-model-name` 的 `getBoundingClientRect().left ≥ menu.left + 4` —— 文字没被左裁
   （旧线上是 `-179`，直接对应 “PSEEK”）。
3. `menu.scrollLeft / list.scrollLeft / document.scrollLeft / body.scrollLeft` 全为 0 —— 内容不是靠横向滚动“藏起来”。
4. 菜单左边缘两点 + 中心 `elementFromPoint` 都命中菜单内部 —— 侧栏/横幅/面板没有压住左列。
5. chip 文案含模型名（非纯档位）、`title` 与 `aria-label` 都带完整 `provider/modelId`。
6. 可见行里无同名重复。
7. 搜索 `claude opus 4.5` → **恰好 1 行**（`anthropic/claude-opus-4-5`，带 `+2` 变体）。
8. 选中后菜单关闭、`localStorage` 的 `provider/modelId` 与 chip 文案一致（chip 变为 `Claude Opus 4.5 (latest)`）。
9. 重开后几何断言复跑仍全绿；**打开状态下 resize 到 540px** 后菜单仍在 `[10, 530]` 内。
10. `Escape` 仍关闭菜单（关闭语义无回归）。

### 证据文件

`reports/model-picker-clip-v2-20261214/`

- `00-live-before-540x720.png`、`00-live-before-1440x900.png`：修复前线上实测截图（540 下菜单左侧被截）。
- `live-before.json`：修复前线上逐视口坐标（540 → `x=-184`，裁剪 184px）。
- `01-desktop-1440-open.png`、`02-narrow-540-open.png`、`03-narrow-540-picked.png`、
  `04-narrow-540x420-flip.png`、`05-phone-390-open.png`：本分支构建产物实测截图。
- `browser-verify.json`：121 条断言的名称/通过标志/实测数值。
- `verify-browser.mjs`、`run-unit.sh`：可重跑。

复跑：

```bash
# 1) 构建并让临时站点指向本次产物（不改 public/index.html）
npm run build:wave3
cp -r public /tmp/lane-oa-picker-clip-v2/site
python3 scripts/wave3_entry.py switch --index /tmp/lane-oa-picker-clip-v2/site/index.html \
  --entry "$(ls -t public/assets | grep -E '^wave3-app-.*\.js$' | head -1)"
(cd /tmp/lane-oa-picker-clip-v2/site && python3 -m http.server 8931 &)

# 2) 单测 + 浏览器
reports/model-picker-clip-v2-20261214/run-unit.sh
PLAYWRIGHT=/path/to/playwright-core/index.mjs URL=http://127.0.0.1:8931/ \
  SHOTS=/tmp/lane-oa-picker-clip-v2/shots \
  node reports/model-picker-clip-v2-20261214/verify-browser.mjs
```

## 4. 边界

- 只推 `fix/one-agent-picker-clip-20261214`，未合入 `beta`/`main`，未删任何分支，未 force。
- 未改 `public/index.html`、未切换线上入口（仍指向旧产物，属既有上线审批流）；**线上要看到本次修复，需要走
  `scripts/build-wave3-release.sh` 的切换流程**（本次交付源码 + 构建 + 构建产物上的真机验证）。
- 未改网关/目录拉取逻辑；默认模型仍是 `deepseek/deepseek-flash`（`DEFAULT_PROVIDER/DEFAULT_MODEL_ID`），
  Auto 行为不变，只是 chip 现在写清它解析到哪个模型。
- 未新增任何说明性文案/提示条。
- 本次提交只含源码/测试/报告；`npm run build:wave3` 产生的 `public/assets/wave3-app-*.js` 等构建产物未入库
  （上线流程自己重建并按 hash 切换入口）。

## 5. 交付

- 分支：`fix/one-agent-picker-clip-20261214`（只推该分支；`beta` 仍为 `705c692`，未合入、未删分支、未 force）
- 代码 + 测试 + 报告提交：`584f601`（`584f60127e382ceba8af2a7c4fec2c6eae9e432d`）
- 本文件末尾这一笔是纯文档提交，分支 tip 以
  `git ls-remote origin refs/heads/fix/one-agent-picker-clip-20261214` 为准（`584f601` 是其祖先，可核）

`OA-PICKER-CLIP-V2-20261214-DONE`

## 6. 独立复跑核对（新容器、干净克隆 `-r4`）

会话迁移后在新容器（`f2d033da4c16`）从 origin 重新拉取核对了一遍，不依赖旧容器残留：

```bash
git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \
  clone https://github.com/stickland1101/one-agent.git /work/one-agent-picker-clip-20261214-r4
git checkout -B fix/one-agent-picker-clip-20261214 origin/fix/one-agent-picker-clip-20261214  # d6d83b1
npm install && npm run typecheck:app && npm run build:wave3
bash reports/model-picker-clip-v2-20261214/run-unit.sh
# 本地静态站点指向本次产物后跑真机 Chromium
PLAYWRIGHT=<playwright-core-1.55.0>/index.mjs URL=http://127.0.0.1:8931/ \
  node reports/model-picker-clip-v2-20261214/verify-browser.mjs
```

| 项 | 结果 |
| --- | --- |
| `typecheck:app` | PASS，0 error |
| `build:wave3` | PASS，1m19s，产物 hash 与 §3 完全一致：`wave3-app-cmv6Kjq8.js`（6,760.06 kB / gzip 2,830.11 kB） |
| 纯模块单测 | **19/19 PASS** |
| 真机浏览器（Chromium Headless Shell 140；6 视口 + 重开 + 打开中 resize + 短横屏） | **121/121 PASS** |

复跑数值与 §3 一致（同 hash 产物、确定性可复现）：

| 视口 | 菜单左边缘 | 左裁剪 | 首行文字左边缘 | chip 文案 |
| --- | --- | --- | --- | --- |
| 1440×900 | 286.5 | 0 | 301.5 | `Auto · DeepSeek V4.1 Flash 1017` |
| 1280×800 | 206.5 | 0 | 221.5 | 同上 |
| **540×720** | **10**（旧线上 −184） | **0** | 25 | 同上 |
| 540×420（短横屏） | 10，top 10.8 → bottom 364 | 0 | ✅ | 同上 |
| 390×700 | 10，右 370 | 0 | 25 | 同上 |

选中 `anthropic/claude-opus-4-5` 后 chip 变为 `Claude Opus 4.5 (latest)`，`title` 为
`Claude Opus 4.5 (latest) · anthropic/claude-opus-4-5`，`aria-label` 为
`模型选择器：Claude Opus 4.5 (latest)（anthropic/claude-opus-4-5）`，`localStorage` 同步为同一 provider/modelId。
复跑原始断言：`browser-verify-rerun-20261214.json`（121 条全 PASS）。

## 7. 交付确认

- 分支：`fix/one-agent-picker-clip-20261214`，tip 以
  `git ls-remote origin refs/heads/fix/one-agent-picker-clip-20261214` 为准（本文件所在提交即 tip）。
- 未合入 `beta`/`main`、未删分支、未 force、未改网关拉取、默认模型不变。

`OA-PICKER-CLIP-20261214-DONE`
