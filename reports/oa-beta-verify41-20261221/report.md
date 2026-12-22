# OA-BETA-VERIFY41-DONE - one-agent beta 复验续（未配 key 提示 / 模型目录来源 / 窄屏）

- **Task**: `fix/oa-beta-verify41-20261221` · marker `OA-BETA-VERIFY41-DONE` · repo `one-agent`
- **Branch**: `fix/oa-beta-verify41-20261221`（从 `origin/beta` 切出；只推本分支，不写 `main`/`beta`）
- **Isolated checkout**: `/work/oa41-1418`（本轮开始时不存在；经 broker `insteadOf` 隔离 clone 创建）
- **Session tmp**: `/tmp/lane-oa41-1418/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志）
- **Host**: `82be358eead6`（12 位 hex 名称**不**单独作沙箱证明；下表 `/work`、磁盘、broker remote 均为正面核对）
- **Beta head（起点）**: `b4212799a33041e554698b781f25db1d3ce1b343`
- **Beta head（收尾/合入基线）**: `44c396672b52284ef895e53010c65dbc54bfbcc2`（工作期间 beta 前进，已 fast-forward 并入本分支；未写 beta）
- **main（对照，未触碰）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 真浏览器 + 真 Worker 复验；发现一个低危焦点缺陷并最小修复（源码 + 回归用例），其余无缺陷如实报。

## 0. Gate0 正面核对

**PASS。**

| 检查 | 结果 | 判定 |
| --- | --- | --- |
| hostname | `82be358eead6`，不是控制面 `hcss-ecs-47d5` | N/A（不单独作证明） |
| `/work` | 存在且可写；`/work` 下有目标仓来源 | PASS |
| 磁盘 | `df -h /work`：overlay 108G，可用 **107G** | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）已存在 | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| checkout | `/work/oa41-1418` 初始不存在 → 经 insteadOf 从 GitHub 写法隔离 clone 成功 | PASS |

未触发 blocked；没有零写入停止。凭据由 capability broker 注入，未读取、未回显、未写入日志/报告/提交。

## 1. 去重与选面

先读 `origin/beta` 上 verify4–verify39 的已推送报告，不重复其结论。本轮按 brief 只复验三项现状：

1. **未配置 key 提示**：composer 内是否重复、三种缺失组合、占位符、`去配置` 落点。
2. **模型目录来源标注**：分区/分组/变体来源计数与 UI 是否一致、是否运行时请求 models.dev。
3. **窄屏**：320×568 与 390×844 下无横向溢出，提示行、模型菜单、设置 sheet、抽屉、长输入均在视口内。

## 2. 环境与真启动

```console
$ node -v
v22.23.5
$ npm -v
11.21.3
$ npm ci --no-audit --no-fund --cache /tmp/lane-oa41-1418/npm-cache
（rc=0）
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa41-1418/wrangler-state --file schema.sql -y
（rc=0；success: true）
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8837 \
    --persist-to /tmp/lane-oa41-1418/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8837
$ curl -sS -o /dev/null -w 'GET / HTTP %{http_code} bytes=%{size_download}\n' http://127.0.0.1:8837/
GET / HTTP 200 bytes=3249
```

Playwright：`playwright` npm 安装 rc=0；`playwright install chromium` rc=0（Chrome Headless Shell 161.0.8219.4）。

> 首次冒烟时本地 D1 尚未建表，`POST /api/logs/ingest` 返回 500 并污染 console 断言（`D1_ERROR: no such table: logs`）。这是本地环境缺表，不是应用缺陷；执行 `schema.sql` 后复跑，console 无错误。

## 3. 真实构建（构建产物真跑）

修复前：

```console
$ npm run build:wave3 -- --outDir /tmp/lane-oa41-1418/wave3-build
（rc=0）
$ python3 scripts/wave3_entry.py select --dir /tmp/lane-oa41-1418/wave3-build/assets
wave3-app-YeuVCotF.js
sha256 0ae1bb0b7ab7b428166192bbc007c2c475d0c7daee83a472e559153249352477e
```

修复后：

```console
$ npm run build:wave3 -- --outDir /tmp/lane-oa41-1418/wave3-build2
（rc=0）
$ python3 scripts/wave3_entry.py select --dir /tmp/lane-oa41-1418/wave3-build2/assets
wave3-app-Bv3O2v3X.js
sha256 01b8515f800512ef1fecae986863c5631752cd8fb2c4f5fc795544bfc814bf20
```

冒烟时临时把新构建放进 `public/assets` 并切换 `public/index.html` 入口；跑完已恢复：

```console
$ git checkout -- public/index.html && git clean -fdq public/assets
$ git status --short public
（空）
```

仓库里已提交的 live bundle 相对源码是 stale 的（本轮未改它，属 bundle-guard lane 的载荷，不碰）。

## 4. 三项现状

### 4.1 未配置 key 提示

冒烟命令（真 Worker + 真 Chromium，脚本 `/tmp/lane-oa41-1418/browser-tools/verify41.mjs`）：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa41-1418/ms-playwright node verify41.mjs
（修复前 rc=0；629 checks，0 fail）
（修复后 rc=0；630 checks，0 fail）
```

- 新会话、无本地设置：`.oa-composer-shell` 内含「未配置」的可见文本节点**恰好 1 个**：`未配置网关地址和 API key`；composer 禁用；占位符为中性 `输入任务`。
- 仅缺 key：`未配置 API key · 去配置`；仅缺网关：`未配置网关地址 · 去配置`；两者齐备：reason 行 0，composer 可用。
- 设置面板打开时，页面内会出现第二处同样的 readiness 文案（设置区内 `settings-status`）。这是设置区的上下文状态，不是 composer 内的重复提示；composer shell 始终只有 1 处。
- **缺陷**：仅缺网关时点「去配置」，焦点落在 `api-key` 而不是 `gateway-base`（verify17/18 记录过、未修）。本轮最小修复，见 §5。

### 4.2 模型目录来源标注

- 5 个 provider 分区，与 `_meta.json` 的 `providerCount=5` 一致；每个分区头部计数 = 实际 group 行数。
- 所有 group 的 `data-model-id` 全局唯一（跨分区无重复行）。
- 抽样 12 个多来源 group：`+N` 与展开后的变体数 `N+1` 一致，`title` 中的 `N 个来源` 与之一致，变体 provider 标签非空、变体 id 唯一。
- 抽样包含 `openai/gpt-4o`（7 个来源，provider 覆盖 openai/openrouter）与 `deepseek/deepseek-v4-flash`（3 个来源），全部通过。
- 搜索 `gpt-4o` 有结果；无匹配搜索显示 `没有匹配的模型`。
- 开发者模式详情：`目录快照模型 396 个`，与 `_meta.json` 的 `modelCount=396` 一致；整轮浏览器请求中 **0 个 models.dev 请求**。

### 4.3 窄屏

| viewport | 横向溢出 | 提示行 | 模型菜单（含搜索） | 设置 sheet | 抽屉 | 24 行长输入 |
| --- | --- | --- | --- | --- | --- | --- |
| 320×568 | 无 | 在视口内 | 在视口内 | 在视口内，字段不越界 | 在视口内，backdrop 可关闭 | composer 在视口内，无溢出 |
| 390×844 | 无 | 在视口内 | 在视口内 | 在视口内，字段不越界 | 在视口内，backdrop 可关闭 | composer 在视口内，无溢出 |

两档 viewport 的 console errors 均为空。

## 5. 缺陷与修复

**模块**: `src/app/wave3-app.tsx`（`去配置` 焦点）+ `tests/oa_ui_residual_20261214.test.tsx`（回归用例）。

**现象**：仅缺网关（key 已填）时，reason 行为 `未配置网关地址 · 去配置`，点击后 `document.activeElement` 却是 `api-key`，且高亮也落在 key 上。

**验收先行（修复前红）**：

```console
$ ./node_modules/.bin/tsc <src 全量 .ts/.tsx/.d.ts> tests/oa_ui_residual_20261214.test.tsx \
    --outDir /tmp/lane-oa41-1418/target-build --rootDir . --target ES2022 --module ESNext \
    --moduleResolution Bundler --jsx react-jsx --strict --skipLibCheck \
    --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable
（rc=0）
$ OA_REPO_ROOT=/tmp/lane-oa41-1418/target-build node --test \
    /tmp/lane-oa41-1418/target-build/tests/oa_ui_residual_20261214.test.js
（rc=1）
not ok 2 - 「去配置」 lands on the gateway field when only the gateway is missing
# tests 5
# pass 4
# fail 1
```

**修复（最小）**：把只认 API key 的 `focusApiKey` 改为 `focusField("api-key" | "gateway-base")`；给网关输入框加 ref 与 attention class；`去配置` 在「缺网关且 key 已填」时聚焦网关，其余情况保持聚焦 key。未新增任何副标题/说明文字。

**修复后绿（同一命令）**：

```console
$ ./node_modules/.bin/tsc <同一 src 列表> tests/oa_ui_residual_20261214.test.tsx ... （rc=0）
$ OA_REPO_ROOT=/tmp/lane-oa41-1418/target-build2 node --test \
    /tmp/lane-oa41-1418/target-build2/tests/oa_ui_residual_20261214.test.js
（rc=0）
# tests 5
# pass 5
# fail 0
```

真浏览器复验（新构建）：`key-prompt.key-only.focus = gateway-base`，`gateway-base` 带 `oa-field-attention`；630 checks 0 fail。

## 6. 类型检查与全量套件

```console
$ npm run typecheck:app
（rc=0）
```

修复前基线：

```console
$ OUT=/tmp/lane-oa41-1418/full-build bash tests/run_oa_wave3_full_suite.sh
（rc=0）
# tests 695
# pass 694
# fail 0
# skipped 1
```

修复后：

```console
$ OUT=/tmp/lane-oa41-1418/full-build2 bash tests/run_oa_wave3_full_suite.sh
（rc=0）
# tests 696
# pass 695
# fail 0
# skipped 1
```

（比修复前多 1 个用例：本轮新增的「去配置」网关焦点回归。）

## 7. 新问题

**无新增。** 三项均按现状复验；唯一缺陷（`去配置` 焦点）已在本分支最小修复并有回归用例。另记录一条既有低危、本轮未修：API key 仍作为受控 `value` 出现在 input 的 DOM 属性/outerHTML 中（verify17/18 已报，非本轮三项范围）。未触发 `lane_notify(blocked)`。

## 8. 全流程（资源 / 不存在怎么办 / 欠账）

**本轮碰的资源**

| 资源 | 状态 / 处理 |
| --- | --- |
| `/work/oa41-1418` 隔离 checkout | 开始时不存在 → 先查 insteadOf（存在）→ 从 GitHub 写法 clone，经 broker rewrite 成功 |
| `/tmp/lane-oa41-1418/` 会话目录 | 不存在 → `mkdir -p`；npm cache、wrangler state、Playwright、脚本、日志都在此 |
| 本地 `wrangler dev` :8837 + D1 local | 启动成功；D1 表缺失导致 logs ingest 500 → 执行 `schema.sql` 后消除 |
| Playwright + Chromium | 未预装 → 装到会话目录；浏览器下载 rc=0 |
| `fix/oa-beta-verify41-20261221` 分支 | 新建并只推它；`main`/`beta` 未写 |
| `public/index.html` + `public/assets` | 仅为冒烟临时切换新构建，跑完已恢复为空 diff；未提交 bundle 变更 |

**不存在怎么办**：checkout 缺失先查/补 insteadOf，再隔离 clone；broker 仍不通则如实 blocked、零写停。会话目录缺失就建；本地 D1 表缺失就按 `schema.sql` 初始化；浏览器缺失就装到会话 tmp。凭据只走 capability broker，永不入日志/报告/提交。

**欠账（入 PLAN）**

1. 已提交 live bundle 相对源码 stale（本轮改动后仍 stale）：由 bundle-guard lane（7463）处理，本 lane 不碰其载荷。
2. API key 明文进入受控 input 的 value 属性/outerHTML（低危，verify17/18 已记录）：本轮未修，留待单独决策（改非受控或更新注释/威胁模型）。
3. 本轮无其他欠账；`DESIGN_TODO.md` 未改动（仓库无独立 PLAN 文件，欠账记录于此节）。

## 9. 结算

| 项目 | 结果 |
| --- | --- |
| Gate0 | PASS |
| 真 Worker 启动 | PASS（Ready，GET / 200） |
| 真构建 | PASS（rc=0，修复后 `wave3-app-Bv3O2v3X.js`） |
| 未配置 key 提示 | PASS（composer 内唯一；三种组合正确）；焦点缺陷已修 |
| 模型目录来源标注 | PASS（计数/变体/provider 标注一致；0 次 models.dev 运行时请求） |
| 窄屏 320×568 / 390×844 | PASS（无横向溢出；菜单/sheet/抽屉/长输入均在视口内） |
| 真浏览器冒烟 | PASS（修复后 630 checks，0 fail，rc=0） |
| 回归用例 | PASS（修复前 rc=1 → 修复后 rc=0，5/5） |
| Typecheck | PASS（rc=0） |
| 全量 TS 套件 | PASS（rc=0；696 tests，695 pass，1 skip，0 fail） |
| 推送范围 | 只推 `fix/oa-beta-verify41-20261221`；未写 `main`/`beta` |

**OA-BETA-VERIFY41-DONE**
