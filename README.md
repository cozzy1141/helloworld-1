# one-agent · 日志系统（pi-log v1）

为 `https://agent.stickland.top` 设计的**结构化日志系统**：全链路 traceId、三级脱敏、D1 持久化、SQL 查询/聚合、告警规则、前端日志台，已完成编码、回测与生产部署。

- 设计文档：[DESIGN.md](./DESIGN.md)
- 回测报告：[本地 54/54](./reports/backtest-local.md) · [线上 33/33](./reports/backtest-online.md)
- 线上日志台：**https://agent.stickland.top/logs.html**（需填写 Log Key）

---

## 目录

```
├── src/
│   ├── index.js              主 Worker（原 1230 行源码 + 日志埋点，业务逻辑未改）
│   ├── logger.js             日志内核：事件模型/脱敏/采样/缓冲/D1 写入/KV 限流
│   └── log-api.js            /api/logs/* 五个接口（参数化 SQL、鉴权、限流）
├── public/                   线上静态资源（原样保留 + 3 个新增文件）
│   ├── index.html            新增一行 pi-logger.js 引用（CSP 哈希未变）
│   ├── logs.html             日志台页面
│   └── assets/
│       ├── pi-logger.js      前端采集 SDK
│       ├── pi-log-viewer.js  日志台前端
│       └── catalog-data-v3.js 模型能力目录（动态 import，vendor 资源，勿删）
├── original/worker/          拉取到的线上原始基线（可回滚）
├── schema.sql                D1 表 + 6 个索引
├── wrangler.toml             部署配置（保持原 assets 行为 / compat date）
├── tests/backtest.py         历史事件流回放 + 独立 oracle 回测器
├── scripts/
│   ├── deploy.sh             部署（记录回滚点 → secret → 上传 → 校验）
│   ├── verify_online.sh      线上关键路径 + 冒烟回测
│   ├── gen_catalog.py        从 models.dev 重建 catalog-data-v3.js
│   └── rollback.sh           一键切回部署前版本
└── reports/                  回测报告（.md / .json）
```

---

## 快速开始

### 本地开发 + 回测

```bash
npm install                                   # wrangler 4
printf 'LOG_QUERY_KEY=local-backtest-key-0123456789\n' > .dev.vars
./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
./node_modules/.bin/wrangler dev --local --port 8787 &
python3 tests/backtest.py --base http://127.0.0.1:8787 --mode local \
  --events 400 --out reports/backtest-local
```

### 生产部署

凭据只走环境变量，**不要**写进任何文件：

```bash
export CLOUDFLARE_API_TOKEN='<你的 API 令牌>'
export CLOUDFLARE_ACCOUNT_ID='<你的账户 ID>'
export LOG_QUERY_KEY="$(python3 -c 'import secrets;print(secrets.token_urlsafe(24))')"

bash scripts/deploy.sh
LOG_QUERY_KEY="$LOG_QUERY_KEY" bash scripts/verify_online.sh
```

`deploy.sh` 会自动记录部署前生效版本到 `.secrets/rollback-version.txt`。

### 紧急回滚

```bash
bash scripts/rollback.sh       # 把流量切回部署前的 Worker 版本
```

---

## API 速查

```bash
KEY="$(cat .secrets/log-query-key)"
B=https://agent.stickland.top

# 健康检查（无需 key）
curl "$B/api/logs/health"

# 最近 1 小时统计 + 告警
curl -H "X-Log-Key: $KEY" "$B/api/logs/stats?window=1h"

# 查询 error 事件
curl -H "X-Log-Key: $KEY" "$B/api/logs/query?level=error&limit=50"

# 按链路还原（首页响应头 X-Trace-Id 即为 traceId）
curl -H "X-Log-Key: $KEY" "$B/api/logs/trace?traceId=<16位hex>"

# 客户端批量上报（同源，无需 key）
curl -X POST -H 'Content-Type: application/json' -H "Origin: $B" \
  -d '{"events":[{"level":"info","kind":"client","msg":"hello","attrs":{"step":1}}]}' \
  "$B/api/logs/ingest"
```

`query` 支持：`from` / `to`（毫秒）、`level`、`kind`、`route`（模糊）、`traceId`、`src`、`q`（消息模糊）、`limit`（≤200）、`offset`。
`stats` 支持 `window=1m..90d`（`m|h|d`）。

---

## v23 · WebContainer 部署预览工具

模型侧新增 `deploy` 工具（宿主 realm 桥接，非 shell 直接调用）：读取 `/workspace` 文件 → 挂载到 WebContainer → `npm install` → 启动 dev server → `server-ready` 回传 URL → 前端 iframe 卡片展示。

- 补丁链：`patch_deploy_v23.py`（工具）→ `patch_deploy_v24.py`（独立预览窗）→ `patch_deploy_v25.py`（隐藏 iframe + 小窗）→ `patch_deploy_v26.py`（面板内联到对话流）
- **当前产物**：`public/assets/index-bce50394f8.js`（含 v28 catalog 韧性加载；`index.html` 已更新引用）
  - 演进链：`index-3b8be6b8e3.js`（v27 缓存标签）→ `index-e654a4f253.js`（v27 前台多会话并发合并）→ `index-bce50394f8.js`（v28 catalog 加载韧性）
- Worker 同步：`ASSET_CSP.frame-src` 放行 `*.webcontainer.io`；`/container` 页新增 `serve()` / `stop` 消息与 `window.__piContainerServe`
- v25 UI（本次）：
  - **无弹窗跳转**：宿主桥 `window.__piContainerFrame()` 在主页面内建一个隐藏 iframe（`/container?standalone=1&embed=1`，带 `allow="cross-origin-isolated"`），`run`/`deploy` 均经 `iframe.contentWindow` postMessage 并校验 `e.source`，不再 `window.open('/container')`；`/container` 收到 `embed=1` 后静默运行，不展示调试 UI。
  - **小窗预览**：默认右下角 420×300 小窗，点标题栏或 ⤢ 放大、⤡ 还原、点遮罩还原；按钮精简为「放大/还原」「关闭」两个，去掉「新窗口打开」。
  - **风格统一**：配色/圆角/字体改用站点 CSS 变量（`--card/--ink/--hairline/--raised/--pi-brand/--pi-radius/--scrim` 等），自动跟随明暗主题。
  - **主页面 COI**：`CONTAINER_INLINE_COI = true`，根页/HTML 响应头改为 `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: credentialless`（同源 iframe 内 WebContainer 需要 SAB；credentialless 不阻断无 CORP 的跨源图片）。
- v26 UI（本次）：预览面板从 `position:fixed` 浮层改为**内联卡片**，挂载到当前助手消息的 `#__stream-slot .pi-cards`，跟随对话滚动、不遮挡底部输入框；默认卡片宽 100%，只有点击 ⤢ 才临时覆盖放大，⤡/遮罩还原；`MutationObserver` 在流式落库重渲染冲掉节点后用保存状态重建，预览结果不丢。
- 回测：`python3 tests/deploy_backtest.py --js public/assets/index-3b8be6b8e3.js --worker src/index.js --out reports/deploy-backtest-v26` → **45/45 PASS**（完整性 + 工具 6 + 容器 4 + 桥接 4），报告见 `reports/deploy-backtest-v26/report.md`
- 回滚：恢复 `src/index.js` / `public/index.html` 并把 `public/index.html` 的 JS 引用改回 `index-bae96fb698.js`，删除新产物即可

> 注意：`server-ready` 域名仅在容器窗口存活期间有效，不是公网部署；`deploy` 会执行模型生成的代码，生产环境建议加 `require-confirm` Hook。

---

## 运维要点

| 项 | 位置 / 命令 |
|---|---|
| 查询密钥 | Worker secret `LOG_QUERY_KEY`；本地 `.dev.vars`，生产 `.secrets/log-query-key` |
| 采样率 | `wrangler.toml` 的 `LOG_SAMPLE_RATE` / `LOG_ASSET_SAMPLE_RATE`，改后重新部署 |
| 查看平台日志 | `wrangler tail one-agent --format json`（结构化事件带 `pi_log:1`） |
| 清理历史 | `wrangler d1 execute one-agent-logs --remote --command "DELETE FROM logs WHERE ts_ms < ..."` |
| 当前版本 | `GET /accounts/{acc}/workers/scripts/one-agent/deployments` |

**容量**：D1 免费额度 10 万写/日；若流量增长，建议把 info 级采样率下调，或把高基数事件迁到 Analytics Engine。

**隐私**：请求体、URL 查询串、Authorization/Cookie/Token 等一律不入库；客户端 IP 只存 SHA-256 前 16 位；`attrs` 上限 4 KB、字符串 512 字符、深度 4 层。

---

## 本次交付状态

| 项 | 结果 |
|---|---|
| 代码拉取 | Worker 源码 + source map 还原 1230 行 + 全部前端产物，基线存于 `original/worker/` |
| 设计 | 双通道（Workers Logs + D1）、11 类事件、traceId、三级脱敏、4 条告警规则 |
| 编码 | 3 个 Worker 模块 + 3 个前端文件 + schema + 部署/回测脚本 |
| 回测 | 本地 54/54、线上 33/33，含 oracle 复算与脱敏回归 |
| 部署 | 当前 version `3bd15f8a`（由 GitHub Actions 自动部署），静态资源零丢失，CSP/运行模式与原版一致 |
| GitHub | 仓库 `stickland1101/one-agent`，仅 `main` 单一分支（push 即 CI 校验 + 生产自动部署） |
| CI/CD | `.github/workflows/deploy.yml`：push main → CI（v18/v19/v20/v21 四层回测）+ 部署 + 冒烟，已实测 success |

---

## 回归修复：models.dev 模型目录 404（2026-11-16）

**现象**：浏览器报 `Failed to fetch dynamically imported module: /assets/catalog-data-v3.js?v=085b779a`，模型目录（models.dev 数据）加载失败。

**根因**：前端主 JS 通过动态 `import()` 加载 `catalog-data-v3.js`，它不在 HTML 的 `src/href` 中。初次部署时按 HTML 引用 + 路径探测收集静态资源，漏掉了这个**仅动态引用**的构建产物，导致新版本 manifest 不含它 → 404。

**修复**：
1. 从权威源 [models.dev/api.json](https://models.dev/api.json) 重建该文件：遍历 324 个 provider / 9878 条模型，按前端 `ty()` 规则规范化 key，产出 2311 条 `[ctx, out, flags, label]`，格式与 `sy()`/`ny()` 严格对齐。
2. 生成逻辑固化为 `scripts/gen_catalog.py`，可随时复现：`python3 scripts/gen_catalog.py`。
3. 重新部署（当前 version `d95e6b4a`），Cloudflare 确认仅新增该文件、其余 9 个资源复用。

**验证**：
- 线上 `catalog-data-v3.js?v=085b779a` → 200，md5 与本地一致；
- 无头 Chrome 经 CDP 实测：动态 import 成功（2311 keys），该报错消失，无未捕获异常；
- D1 已出现该资源的 access 日志。

**经验**：静态资源收集不能只靠 HTML 引用扫描，必须覆盖 JS 内的动态 `import()`/URL 引用。已全量复扫主 JS，确认这是唯一的动态资源引用；`one-agent-skills-v2.js`/`progressive-skills.js` 为内联 UMD 代码，非独立文件。

---

## 回归修复：会话树重复 system prompt（2026-11-16 下午）

**现象**（用户截图）：「会话节点」面板里出现多条完全相同的 system 消息
`You are a minimal, extensible coding agent running entirely in the user's browser...`，
夹杂「系统配置检查点」，节点数异常膨胀。

**根因**：前端主 JS 里 `qi(session, msg)` 每次都向会话树 **append** 一个 `system_checkpoint`
节点。构造函数与 `restore()` 有 `some(role==="system")` 去重守卫，但 `refresh()` **无条件**
调用 `qi()`——而 `refresh()` 在发消息前、配置变更、工具探测、技能/模式切换、文件保存等
十余处被调用，于是每次刷新都往会话树塞一条 system checkpoint，越积越多。

**修复**（`public/assets/index-e293f269eb.js`，原 `index-eadbd69592.js`）：
1. `qi()` 改为 **upsert**：当前祖先链已有 checkpoint 就就地更新其内容（配置刷新仍生效），
   不再新增节点；无则追加。→ 治本，杜绝继续膨胀。
2. 会话树面板 `Cy()` 展示层去重：同一分支只显示最后一个 checkpoint；历史遗留的重复节点
   被折叠，节点数按去重后显示。→ 兼容已被旧版本污染的存量数据，且不改动会话树结构。
3. 主 JS 换 hash 文件名（`index-eadbd69592.js` → `index-e293f269eb.js`）并更新 HTML 引用，
   绕过 `immutable` 一年缓存，确保老用户拿到修复。

**验证**：Node 模拟会话树——反复调用 17 次 `qi()` 后 checkpoint 恒为 1 且内容最新；
无头 Chrome + CDP 实测——修复后应用正常加载、无脚本异常；向 IndexedDB 注入含 6 个
system_checkpoint 的污染会话后，会话树面板仅显示 1 条 system。均通过。

---

## Git 分支与自动部署（CI/CD）

### 分支策略：仅 main 单一分支

仓库只保留 `main` 一个分支（已移除 beta）。所有改动直接提交到 main：

| 分支 | 用途 | push 后行为 |
|---|---|---|
| `main` | 唯一分支 / 生产分支 | GitHub Actions 先跑 CI 校验（构建 + catalog + 四层回测），通过后自动部署到 `agent.stickland.top`（Worker: one-agent）+ 线上冒烟 |

### 首次配置（仓库创建后一次性完成）

1. **GitHub Secrets**（仓库 → Settings → Secrets and variables → Actions → New repository secret）：
   - `CLOUDFLARE_API_TOKEN`：Cloudflare API 令牌（需 Workers Scripts:Edit + D1/KV 权限）
   - `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 账户 ID
   - `LOG_QUERY_KEY`：日志查询密钥（与 Worker secret `LOG_QUERY_KEY` 保持一致）

2. **保护 main 分支**（可选）：Settings → Branches → 添加 main 的 branch protection。
   注：当前为单分支直推模式，若开启保护则需通过 PR 合入 main。

### 日常使用

```bash
# 改代码 → 直接提交到 main
git checkout main
git commit -am "..." && git push origin main
# push 后 GitHub Actions：CI 校验（构建 + catalog + v18/v19/v20 回测）
#   → 通过后自动部署生产 → 线上冒烟验证
```

> 本地可先跑 `python3 tests/hook_backtest.py`、`ext_conflict_backtest.py`、
> `delivery_check_backtest.py` 三条回测，全部 PASS 再 push。

### 手动部署（等价入口）

```bash
bash scripts/deploy.sh          # 本地手动部署（读 .secrets/）
bash scripts/rollback.sh        # 一键切回部署前版本
```

> 工作流定义见 `.github/workflows/deploy.yml`；CI 部署脚本见 `scripts/deploy-ci.sh`。
> 回滚点由部署脚本自动记录到 Cloudflare deployments（也可用 `rollback.sh` 一键切回）。

---

## v19 · 长程任务扩展 + 扩展冲突消解

在「扩展与模板」面板新增内置**长程任务**扩展，并解决多扩展同时启用的冲突。

### 长程任务扩展
- 面板新增第 5 个扩展 `long-task`（默认关闭，需显式信任）。
- 启用时自动向 HookBus 注册内置 manifest，并挂载 `todo` 工具；复用 4 个已接线点：
  `getSteeringMessages`（清单引导）+ `transformContext`（投影注入）+ `beforeToolCall`（步骤闸门）
  + `finishTurn`（v18 `evidence-check` 证据化自检）。
- 关闭时自动 `enable(false)`；零扩展 / 单扩展时行为与改造前逐字节等价。

### 冲突消解
统一生效层 ` __piResolveExts()`，被 `Gi()`（system sections）、`Rs()`（denyTools）、
`$p()`（prompt 注入）三条路径共用：
- **group 互斥**：同组只保留 `priority` 最高者（如 long-task 覆盖 context-budget 组的 concise）；
- **prompt 语义去重**：归一化后相同 prompt 只保留一个；
- 面板显示「冲突已消解（X → 原因）」提示，透明可解释。

### 补丁与回测
```bash
# 确定性补丁（锚点唯一校验、幂等、可回滚）
python3 scripts/patch_ext_conflict_v19.py \
  --src public/assets/index-0e458e004c.js --out public/assets/ --html public/index.html

# 回测（从产物真实源码提取 resolver/manifest 回放 + 独立 oracle 交叉验证）
python3 tests/ext_conflict_backtest.py \
  --js public/assets/index-e704608123.js --out reports/ext-conflict-backtest-v19
```
当前产物：`index-e704608123.js`（11/11 PASS），CI 已接入。需在控制台启用
`long-task` 扩展（或导入 `long-task-evidence.json`）才会生效——默认关闭是有意为之。

---

## v20 · 交付自检集成到长程任务

在 v19 长程任务 manifest 里新增 `delivery-check` handler，与 v18 `evidence-check` 互补，
形成完整交付闭环。

- **evidence-check**（priority 12）：核对 todo 清单未完成项 + `expectAny` 文本证据（清单/证据层）。
- **delivery-check**（priority 14）：核对交付物本体——工具结果里是否有文件写入路径证据
  （`requirePaths`，默认 `/workspace/`）、可选预览登记（`requirePreview`）；缺证据时在终答轮
  注入纠正消息，带 `maxRetries` 熔断（默认 1）。
- 两者共用已接线的 `finishTurn` chain；Decide 合并为 OR（end 优先、continue 保留），互不覆盖。
- 仅新增 1 handler + 1 manifest hook，内核循环 / HookPoint / 现有 handler 全部不动；
  零扩展 / 单扩展逐字节等价不变。

```bash
python3 scripts/patch_delivery_check_v20.py \
  --src public/assets/index-e704608123.js --out public/assets/ --html public/index.html
python3 tests/delivery_check_backtest.py \
  --js public/assets/index-ba300ec461.js --out reports/delivery-check-backtest-v20
```
当前产物 `index-ba300ec461.js`（v20 10/10 + v19 11/11 + v18 14/14 PASS），CI 已接入。

### 分支与部署
- 仅 `main` 单一分支：push 后由 GitHub Actions 自动部署生产环境（Cloudflare Worker `one-agent`）。

---

## v21 · 长程任务扩展「面板可见」修复

**现象**：线上「扩展与模板」面板只显示 4 个扩展（删除保护 / 精简上下文 / 交付自检 / 上下文压缩），看不到 v19 加入的「长程任务」。

**根因**：会话加载时的扩展合并逻辑（v15 遗留）**只补 `compact` 一个内置 id**。老会话的 IndexedDB 快照里有 `compact`、没有 `long-task`，合并逻辑不会补它，而面板直接渲染 `w.extensions.map(...)`，于是 long-task 不出现在列表里。此外 `long-task` 定义缺 `enabled`/`trusted` 字段，`concise` 缺 `group`（README 声称的「同组互斥」并未真正生效）。

**修复**（3 处最小改动，不动内核 / HookBus / 回测链路）：
1. 合并逻辑改为补齐 `V21_BUILTIN = ["compact", "long-task"]` 中所有缺失 id——**只补缺失、不覆盖用户改过的 enabled/trusted、不动自定义扩展**；
2. `long-task` 定义补 `enabled:!1, trusted:!1`（显式默认关闭，需显式信任）；
3. `concise` 补 `group:"context-budget", priority:10`，让与 `long-task`（priority 90）的同组互斥真正生效。

```bash
python3 scripts/patch_longtask_visible_v21.py \
  --src public/assets/index-999dec157f.js --out public/assets/ --html public/index.html
python3 tests/longtask_visible_backtest.py \
  --js public/assets/index-05429750f4.js --out reports/longtask-visible-backtest-v21
```

**效果**：老会话下次加载即自动补出「长程任务」扩展，面板可见、可切换；用户已改的设置与自定义扩展不受影响。回测从产物提取真实 `Ha()` + 合并 IIFE 回放，独立 oracle 复算。

当前产物 `index-05429750f4.js`：v21 **6/6** + v20 10/10 + v19 11/11 + v18 14/14 全 PASS。启用后需在控制台打开「长程任务」开关（与「精简上下文」同组互斥，优先级高者优先）。

---

## /lab · 完整项目运行台（WebContainer 实时预览）

站点新增 `https://agent.stickland.top/lab`（别名 `/lab.html`）：一个浏览器内的「完整项目运行 + 实时预览」工作台，
在 WebContainer 中真实运行 Node/npm 多文件工程，并把开发服务器的页面**实时显示**在 iframe 中——
比 `/sandbox`（Pyodide/JS 一次性执行）与 `/preview`（静态 HTML）更进一步：前者跑单段代码、后者只显示静态片段，
而 `/lab` 跑的是**完整项目 + 真实 dev server + 热预览**（类似 StackBlitz 的浏览器内 IDE）。

### 能力
- **多文件工程**：内置 4 类模板（静态站点 / Vite / React+Vite / Node CLI），文件树可直接编辑；
- **真实运行**：`wc.mount()` 挂载文件 → `npm install` → `spawn` 启动 dev server，全程日志输出到控制台；
- **实时预览**：监听 WebContainer `server-ready(port,url)` 事件，把开发服务器地址注入 iframe 展示；
- **跨源隔离**：响应头带 COOP `same-origin` + COEP `require-corp`，复用 `/container` 的 CSP（已放行
  `esm.sh` 与 `*.webcontainer.io`）；嵌入使用时父页面需配置相同响应头并给 iframe 加
  `allow="cross-origin-isolated"`，否则点「新窗口打开」。

### 预留的接入点（供后续智能体/宿主集成）
- **postMessage 协议**：父页向 iframe 发 `{ __piLab:'run'|'boot'|'stop'|'template'|'probe'|'teardown', token,
  template, files, install, command, args, cwd, timeoutMs }`；iframe 回发
  `pi-lab-status / pi-lab-progress / pi-lab-running / pi-lab-server / pi-lab-result / pi-lab-stopped` 与
  `__piLabReady`（`run` 结果用 `token` 匹配）。
- **宿主 API**：`window.__piLabRun(spec)` / `__piLabStop()` / `__piLabCaps()` / `__piLabProbe()` /
  `__piLabSetTemplate(name)`；WebContainer 工厂可通过 `window.__piWebContainerFactory` 注入（自托管/离线测试）。

### 实现位置与改动范围
- 全部逻辑在 `src/index.js`：新增 `LAB_CSP` / `LAB_HTML` / `labReply()`，并在 `fetch` 路由与 `routeKind` 中
  注册 `/lab`、`/lab.html`。**纯新增 483 行，未改动任何既有路由**（`/sandbox`、`/preview`、`/container`、静态资源）。
- 部署走既有 CI/CD：push main → 回测 + 部署 + 冒烟。上线后 `curl /lab` 返回 200 且带 COOP/COEP。

---

## v22 · 精简上下文默认开启

**需求**：把「删除保护」与「精简上下文」都设为默认开启（删除保护本就默认开启，本次实际改动后者）。

**改动**（`index-ca374d806f.js`，由 `index-c73e13ee40.js` 内容变更换 hash）：
1. `Ha()` 中 `concise`：`enabled/trusted` 由 `!1` 改为 `!0`，并加 `defaultOnV22: !0` 迁移标记。
2. 会话加载合并逻辑：新增一次性迁移——对**无** `defaultOnV22` 标记的内置 `concise` 升级为开启并打标记；**已打标记（含用户主动关闭）的不再覆盖**，保证幂等、尊重用户选择。
3. 面板文案与技能文档同步更新默认状态。

**效果**：
- 新会话：两个扩展默认开启。
- 老会话：下次加载 `concise` 自动升级为开启一次；此后用户可自由开关，不再被强制改写。

**验证**：五层回测全 PASS（hook 14/14、ext-conflict 11/11、delivery 10/10、longtask 7/7、compact 21/21）；真实 Node 回放确认迁移与幂等。

---

## v23 · 多会话同时运行（pi-multisession）

突破"全局单例运行器 `U` + 单一活动会话 + busy 全局锁"的串行限制：现在**多个会话可以同时运行 Agent 任务**，
A 会话在后台跑长任务时，可直接切到 B 会话继续发消息，互不阻塞。

### 设计
- **会话运行器注册表** `__piRunnerRegistry`：`sessionId → { runner:qg, host, busy }`。
  每个后台会话一个独立 `qg + Um` 内核（流层 `Eg()` 本就无状态），并发隔离。
- **后台宿主代理**：`getSession()` 恒返回自身会话（使 `assertCurrentSession()` 天然通过）、
  `onSave()` 只写自己的会话对象、UI 回调降级为按 sessionId 更新会话列表角标，绝不抢占前台单槽渲染。
- **零回归**：前台发送/切会话的 `j()` 守卫、UI 与工具链逐字节不变；注册表在**模块顶层**安装，
  未调用 API 时完全不启用（默认行为与 v22 一致）。
- **安全护栏**：同会话并发被拒（runner 级 `isBusy` + 注册表 `busy` 双锁）、并发上限 8、
  复用全局限流单例（不新开限流，避免打爆上游）、文件按 `sessionId` 隔离写入。

### 用法
```js
// 控制台 / 宿主脚本（window.__piMulti）
await __piMulti.run('会话ID', '任务描述')          // 后台并发运行；返回 {ok, reason?, sessionId}
await __piMulti.orchestrate([                       // 批量并发编排
  { sessionId: 's1', text: '做任务A' },
  { sessionId: 's2', text: '做任务B' },
])
__piMulti.status()                                  // { max:8, active:[{sessionId,busy}] }
__piMulti.stop('会话ID')                            // 请求中止
__piMulti.which('会话ID')                           // 是否已有该会话 runner
```
UI 上每个会话项显示并发状态角标（●运行 / ◐工具 / ✓完成 / !出错）；命令面板新增 `run-bg` / `stop-bg` 动作。

### 补丁与回测
```bash
python3 scripts/patch_multisession_v23.py \
  --src public/assets/index-0948cf6b12.js --out public/assets/ --html public/index.html
python3 tests/multisession_backtest.py --js public/assets/index-6799a4b4b1.js
```
当前产物 `index-6799a4b4b1.js`（deploy 工具 + 多会话并发合并产物）：multisession **15/15** + deploy 23/23 + compact 21/21 + v21 7/7 + v20 10/10 + v19 11/11 + v18 14/14 全 PASS（七层共 101/101），CI 已接入。
设计文档见 [DESIGN_MULTISESSION.md](./DESIGN_MULTISESSION.md)。

---

## v26 · Subagent 增强（pi-subagent · 并行编排 / 可观测 / 深度竞态修复）

既有内核早有只读子代理（v6：`subagent` 工具 + `__piSubRun` 独立上下文 + 结构化 compact 回传），
但一直是「一次性工具调用」，缺并行编排、可观测与并发安全。v26 在**不侵入任何 v6/v23 代码**的前提下，
以模块顶层追加注册表的方式补齐这三块能力。

### 设计
- **零侵入**：v6 `__piSubRun`/`Um`/`Rs`、v23 `__piMulti`、前台 `j()` 守卫逐字节不变；
  新增 `window.__piSub` 顶层注册表，未调用时完全不启用。
- **并行编排**：`runMany(tasks)` 在统一并发闸（MAX=4）下真并发跑多个子任务；每个任务独立
  `{id,status,result,updates}` 状态、独立 AbortController，互不串扰。
- **可观测 + 可取消**：`status()/get(id)/cancel(id)` 暴露活跃数、状态机、进度与结果；
  `onUpdate` 进度写入有上限（50 条），避免无限增长。
- **深度竞态修复**：v6 用全局 `__piSubDepth` 布尔位防递归，并行时后进入者被误判、
  一方结束又清零对方防护。v26 用**令牌作用域**：每个任务入池前把全局深度清零给执行器一个干净视图，
  `finally` 按令牌栈恢复；递归防护仍由 v6 工具白名单硬剔除 `subagent` 兜底。
- **可注入执行器**：`_setExecutor(fn)` 默认绑定 v6 `__piSubRuntime.run`，回测可替换轻量 fake
  隔离测试编排逻辑；共享全局限流，不新开桶。

### 用法
```js
// 控制台 / 宿主脚本（window.__piSub）
const r = await __piSub.run({ task: '跨文件排查 X 的调用链', focus: 'src/,public/' }) // 单任务
const rs = await __piSub.runMany([                    // 并行编排（受 MAX=4 闸约束）
  { task: '调研 A 模块' },
  { task: '调研 B 模块' },
])
__piSub.status()          // { max:4, activeCount, tasks:[{id,task,status,elapsedMs,aborted,updates}] }
__piSub.get(r.id)         // 单任务详情（含 result / error / updates 日志）
__piSub.cancel(r.id)      // 请求中止（触发 AbortController）
```
原有 `subagent` 工具调用行为不变：主代理继续通过工具委派，v6 负责隔离上下文与压缩摘要回传；
v26 API 供宿主脚本/回测做更细粒度的并发调度与观测。

### 补丁与回测
```bash
python3 scripts/patch_subagent_v26.py \
  --src public/assets/index-33e10bcd40.js --out public/assets/ --html public/index.html
python3 tests/subagent_backtest.py --js public/assets/index-bae96fb698.js
```
最终产物 `index-bae96fb698.js`（v25 deploy + v23 多会话 + v26 subagent）：
subagent **21/21** + deploy 42/42 + multisession 15/15 + compact 21/21 + v21 7/7 + v20 10/10 + v19 11/11 + v18 14/14 全 PASS（八层共 141/141），CI 已接入。
设计文档见 [DESIGN_SUBAGENT.md](./DESIGN_SUBAGENT.md)。


---

## v27 · 缓存字段位置 + 命中率计算修正

**现象**：输入框按钮行里的「4k / 31k · 缓存 100%」一直显示 100%，KV 前缀命中不可能恒为满值。

**根因**：旧式命中率 `cacheRead / input × 100` 有两个错误：
1. **分母语义随格式漂移**：Anthropic 的 `input_tokens` **不含**缓存读取（`cacheRead` 另计），
   用 `cacheRead/input` 会算出 3775% 这类荒唐值；而部分 OpenAI 兼容网关把 `prompt_tokens`
   报成等于 `cached_tokens`，又恒定得出假的 100%。
2. **无夹取、无原始值**：不限制在 [0,100]，也不展示缓存读取/输入合计，无法核对。

**修复**（确定性补丁 `scripts/patch_cachelabel_v27.py`，纯前端产物改动）：
1. 把 `#context-label` 从按钮行 `.composer-send` 移到「Enter 发送」所在的 `.composer-caption` 行；
2. 新增 `__piCacheRate(m)`：按消息 `api` 格式选分母（Anthropic = 增量+缓存读+缓存写，其余 = input），
   夹取到 [0,100]，并在 `cr>=input`（网关重复上报）时退回「增量+缓存」口径，杜绝假 100%；
3. 给标签加 `title`，鼠标悬停显示「缓存读取 X / 输入合计 Y（格式 Z）」，便于核对真实数据。

**回测**：`python3 tests/cache_backtest.py --js public/assets/index-3b8be6b8e3.js` → **9/9 + 4 项静态校验全 PASS**
（含 3775%→97%、假100%→50%、claude 别名、上限夹取，独立 oracle 复算）。CI 已接入。
最终产物 `index-3b8be6b8e3.js`：v27 9/9 + subagent 21/21 + deploy 45/45 + 多会话 15/15 +
compact 21/21 + v21 7/7 + v20 10/10 + v19 11/11 + v18 14/14 全 PASS。

---

## v28 · catalog 动态导入报错修复（Failed to fetch dynamically imported module）

**现象**：浏览器偶发 `Failed to fetch dynamically imported module:
https://agent.stickland.top/assets/catalog-data-v3.js?v=085b779a`，模型目录（models.dev 数据）加载失败。

**排查结论**：不是资源缺失——线上该文件 200、`content-type: text/javascript`、可解析出 2311 条模型，
无头浏览器冷启动也能正常加载。属**间歇性**故障，真正缺陷在加载器 `oc()`：
1. `ey ??= (async()=>{...})()` 记忆化 Promise，一旦 reject，`ey` 永久是那个 rejected promise，
   `??=` 不会重赋值 → 该 tab 内目录**永久失效**（一次瞬断 = 整个会话坏掉）；
2. 裸 `await import("./catalog-data-v3.js?v=085b779a")` 的网络级失败会以**未捕获拒绝**抛出，
   浏览器控制台直接打印上面那句错误。

**修复**（确定性补丁 `scripts/patch_catalog_resilience_v28.py`，纯前端产物改动）：
- 主路径改为 `fetch(url, {cache:"no-store"})` 拉文本 + 正则解析 JSON（不再触发动态 import 的控制台报错）；
- fetch 失败带 `&cb=<ts>` cache-bust 重试 2 次；仍失败再退回动态 import（同样带 `&r=<ts>` 重试并捕获拒绝）；
- 无论成功/失败都清空 `ey`：成功由 `$s` 缓存结果，失败则允许后续调用重试；彻底失败返回 `null`，
  `sy()` 已有 `if(!$s)return` 守卫，优雅降级（仅少模型标注，不影响对话）。
- 不依赖 `import.meta`（沿用 `location.href` 惰性拼绝对 URL），兼容非 module 的回测 vm 环境。

**回测**：`python3 tests/catalog_resilience_v28_backtest.py --js public/assets/index-bce50394f8.js`
→ **11/11 行为回放 + 7 项静态校验全 PASS**（含 fetch 成功缓存、瞬断重试、fetch→import 回退、
失败重置缓存后可重试，以及旧 `ey??=` 永久失败的负向对照）。CI 已接入。
全部既有回测零回归：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 9/9、multisession-ui 23/23、deploy 45/45。

**最终产物**：`index-bce50394f8.js`。

---

## v28 · 可视化任务清单（pi-todo · 默认不挂载）

**能力**：把 Claude Code 风格的任务清单卡片做成纯新增扩展。卡片含三态——
`✓ 完成`（灰化删除线）、`旋转环进行中`（绿色高亮、优先展示 `activeForm`）、`○ 待办`，
可折叠、计数 `已完成/总数`，随任务推进实时更新；全部完成后 3s 自动折叠。

**默认不挂载（关键）**：新增 `todo_write` 工具与 manifest `todo-visual`，二者**默认关闭**
（`enabled:false, trusted:false`）。未显式启用时，`todo_write` 不进 `agent.state.tools`、
卡片不渲染、状态为空——工具清单与基线逐字节一致，零扩展等价。

**启用方式**（显式，二选一）：
```js
window.__piTodo.enable();   // 便捷 API：自动 register+trust+enable "todo-visual"
// 或走 HookBus：
window.__piHookBus.register(window.__piTodoVisualManifest);
window.__piHookBus.trust("todo-visual");
window.__piHookBus.enable("todo-visual", true);
```
启用后模型即可调用 `todo_write`（`items:[{text,status,activeForm?}]`，`op=replace|update|clear`）。

**宿主 API（可插拔）**：`window.__piTodo` 提供 `get/set/update/clear/subscribe/render/mount/unmount/
setFactory/enable/disable`。`setFactory(fn)` 可替换渲染实现（供预览/测试/自定义主题驱动）。

**实现位置**（确定性补丁 `scripts/patch_todo_v28.py`，纯新增、4 个唯一锚点）：
- 状态只在 HookBus `todo` 命名空间保存一份；`todo_write.execute` → `patchState("todo")` +
  `emit("todo:change")` + `render`，杜绝多处状态漂移。
- 归一化：三态别名映射、条数上限 30、`text` 200 / `activeForm` 120、同 id/text 去重、
  `version` 单调递增防乱序回退；渲染用 `__piTodoEsc` 转义，杜绝 XSS。
- CSS 独立段落追加 `.pi-todo*`/spinner 关键帧，`prefers-reduced-motion` 关闭动画；不改原规则。
- 不改 v10 `todo`、HookBus 内核、`__pcThink/__pcFold`、工具结果渲染。

**回测**：`python3 tests/todo_v28_backtest.py --js public/assets/index-104b65a7f1.js`
→ **30/30 行为回放 + 14 项静态校验全 PASS**（含三态/别名、上限/去重、version、XSS、
execute 回显、set/get/subscribe/setFactory、乱序保护、不默认挂载、独立 oracle、负向）。
无头浏览器实测：默认态 `卡片0 / items0`（不渲染），启用后截图与截图形态 1:1。
全部既有回测零回归：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11。

**最终产物**：`index-104b65a7f1.js`（由 `index-bce50394f8.js` 增量生成）。

---

## v29 · /api/proxy 首字节超时 + 客户端断连取消

**现象**：模型请求与 `crawl` 都走同源 `POST /api/proxy`，但 Worker 侧 `fetch` 既没有超时、也没有把
客户端断连传给上游。上游 TCP 建连后迟迟不回响应头时，前端只能自己 45s 硬中止；用户点「停止」/
关页后，浏览器已放弃，Worker 仍在等一个没人要的响应（白耗子请求与执行时间）。

**修复**（`src/index.js`，只改代理生命周期，不碰业务语义）：
- **TTFB 超时**：新增 `PROXY_TTFB_TIMEOUT_MS`（默认 `30000`，夹取 `[1000,120000]`）。计时器只覆盖
  「发请求 → 收到响应头」；`fetch` 一返回就 `clearTimeout`，**不限制后续 body 流式传输**，长回答不会被腰斩。
- **客户端取消**：把 `request.signal` 桥接到上游 `AbortController`；请求结束/失败时移除监听，避免泄漏。
- **可区分错误**：上游超时 → `504 {"error":{"message":"upstream timeout after 30000ms"}}`；
  客户端先断 → `499 client closed request`；其他网络错误仍为 `502`。日志分别记 warn/error，带 `timeout_ms`。
- **不重试**：代理保持透明，重试仍由前端 `__piRetryCfg` 统一负责，避免两层重试放大流量与重复副作用。

**可观测**：日志台可查 `kind=proxy`、`msg=upstream ttfb timeout` / `client aborted`，`status=504/499`。

**回测**：`python3 tests/proxy_timeout_backtest.py --src src/index.js` → **32/32 行为回放 + 7 项静态校验全 PASS**
（正常透传、卡住 1s→504、断连 60ms→499、预中止、响应头后慢 body 仍读完、网络错误只请求 1 次、
配置夹取）。CI 已接入。

**回滚**：`git revert <commit>` 即可；未改 `wrangler.toml`、未改前端产物、未改依赖。

---

## v32 · 流式 body 空闲看门狗（SSE 半开连接不再无限转圈）

**现象**：上游返回首字节后如果连接半开/静默（TCP 未断开、`reader.read()` 永不 resolve），页面会一直
显示“正在思考”，用户只能手动停止；45s 定时器在**首字节到达时就被清掉**，实际只保护了 TTFB。

**根因**：`Eg()` 里 `const P=setTimeout(...,vg)`，`ha()` 的进度回调是 `() => clearTimeout(P)`；
首 chunk 后定时器消失，后续 body 不再有任何空闲超时。旧超时分支还把“超时 + 已有内容”误判成
用户 abort（保留半截回答），把“超时 + 无内容”降级成非流式重发（双请求）。

**修复**（`scripts/patch_stream_idle_v32.py`，4 个唯一锚点，只改流式生命周期）：
- 每个 chunk 到达后**重新计时**：`P && clearTimeout(P); P = setTimeout(..., idle)`，默认仍为 45s；
  可用 `window.__piStreamIdleMs` 覆盖，夹取 `[250, 300000]`。
- `ha()` 暴露同一个 `ni()` 的 `emitError`，超时错误与已流出文本落在同一条 assistant 消息。
- 超时统一走显式 `error` 终态：保留已收到的部分内容，**不**降级非流式、**不**重发、**不**提交残缺工具参数；
  用户主动 abort 仍为 `aborted`。首字节前静默文案为“响应超时”，首字节后为“响应流空闲超时”。

**回测**：`python3 tests/stream_idle_backtest.py --js public/assets/index-b6279fe4db.js --out reports/stream-idle-backtest-v32`
→ **26/26 PASS**（真实 Node HTTP/1.1 socket：完整流、分片流、首字节后静默、工具参数静默、首字节前静默、
用户 abort、阈值夹取 + 8 项静态检查）。旧产物同一 T3 用例 4s 仍未结束，作为负向基线。
真实 API（deepseek-flash）9 类场景通过，长上下文 28019 tokens、两步工具闭环、usage/cache 字段正常。

**回归**：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、
subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、deploy 45/45、
proxy-timeout 32/32；`wrangler deploy --dry-run` 通过。

**回滚**：`git revert <commit>`；只新增一个产物文件并切换 `index.html` 引用，未改依赖/Worker/内核。


## v36 · read 分页（大文件可寻址读取）

**现象**：让 agent 读日志/大文件的尾部，它只能看到开头。> 60000 字符的文件，`read` 在 6e4 处
硬截断并只回一句「…(已截断)」——不告诉模型文件有多少行、截断在第几行，也没有任何续读入口。
叠加默认开启的 context-budget（`maxToolChars=5000`）投影截断，模型实际只能看到文件开头几 KB。

**根因**：`read` 工具参数只有 `path`；执行体 `T.content.length > 6e4 ? slice(0,6e4) : ...`，
截断是终态而非可续读状态。模型侧的替代手段只有 `grep`（要能猜到正则）或 `shell`
（浏览器 Pyodide，代价高、单次 90s），对「读第 4900-4910 行」「最后一行是什么」这类请求没有稳定解法。

**上游对标**：Claude Code `Read` 有 `offset`/`limit`（默认 2000 行，截断时提示续读）；OpenAI Codex CLI
`read_file` 为行窗口；Aider `/read` 按 token 预算切片；SWE-agent `open` 带行窗口 + "view next lines"。
四者都把「截断」设计成**可继续的状态**，one-agent 之前是终止状态。

**修复**（`scripts/patch_read_paging_v36.py`，只改 `read` 工具 + 2 个 helper）：
- 新增可选 `offset`（1 起行号）/ `limit`（默认 400 行，夹取 `[1,2000]`）；行号用**文件绝对行号**，
  与默认路径同一格式（`padStart(4)` 空格对齐），续读后模型引用的行号不漂移。
- 单次返回受 60000 字符上限约束；截断时追加 `…(本段 a-b 行，共 N 行；用 offset=<next> 继续读取)`。
- 默认路径（不传 `offset`/`limit`）行为不变；只有在真的发生 60000 字符截断时，才把原来的
  「…(已截断)」换成带 `offset=<next>` 的可执行提示；单行超长时明确说明「无法整行返回」。
- `details` 增加 `totalLines/startLine/endLine/truncated/nextOffset`（UI/日志可核对）。
- 参数容错：`offset` 0/负数/NaN → 1；`limit` 0/负数/NaN → 默认 400；`limit>2000` → 2000；
  `offset` 越界 → 明确提示而非报错；空文件 → `(空文件)`。

**回测**：`python3 tests/read_paging_backtest.py --js public/assets/index-<hash>.js --baseline-js public/assets/index-b6279fe4db.js`
→ **45/45 PASS**（真实产物 + 真实 `ig()` 工具 + 最小 IndexedDB，跑真实 write→IndexedDB→read 链路）：
默认路径与旧产物**逐字节一致**、绝对行号、循环分页**无损还原 5000 行**、越界/空文件/emoji/CRLF/超长单行、
60000 字符上限、`details` 元数据、schema 暴露 `offset/limit`，外加 10 项静态检查。
负向基线：旧产物同一 192KB 文件带 `offset` 仍返回开头 60000 字符（参数被静默忽略）。

**真实端点**（`tests/live_read_paging_e2e.py`，deepseek-flash，真实 `Um` 循环 + 真实工具，每行带不可推断 token）：

| 场景 | 旧产物 | 本版 |
|---|---|---|
| 读第 4900-4910 行并答第 4905 行 id | 2 轮，`read` 无 offset，答错 | 2 轮，`read{offset:4900,limit:11}`，答对，2.8s |
| 总行数 + 最后一行 id | 2 轮，模型自述「被截断，无法确认」 | 3 轮，`read{limit:1}` 拿 totalLines → `read{offset:4995,limit:10}`，答对 |
| 前 3 行 | 通过 | 通过，`read{limit:3}` |
| 读第 4800-4900 行并答第 4850 行 | 5 轮 20.6s，退回 shell/grep | 2 轮 3.3s，`read{offset:4800,limit:101}` |

**场景矩阵**：`python3 tests/live_matrix_v36.py --js ...` → **15/15 PASS**（真实端点：基础对话、流式 SSE、
工具调用带 offset/limit、长上下文、401/400/未知模型、并发 3 路、多步工具回灌、usage 字段；
真实产物 + 本机 mock：429+Retry-After 重试成功、连续 500 重试上限、非 JSON 响应归一化、首字节前静默快速失败）。

**回归**：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、
subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、stream-idle 26/26、
proxy-timeout 32/32；`wrangler deploy --dry-run` + catalog 2311 models + 主 JS 引用一致性通过。

**回滚**：`git revert <commit>`；只新增一个产物文件并切换 `index.html` 引用，未改依赖/Worker/内核。

## v38 · grep/find 检索工具升级（上下文 / 输出模式 / 分页 / 长行窗口 / 正则安全）

**问题（真实产物 + 真实端点基线，不是纸面推断）**：`grep` 只回 `路径:行号: 行`。
- 问「每处调用在哪个函数」时没有上下文行，模型只能再 `grep` 一次函数定义（基线 3 请求 / 2 次 grep），
  而 Claude Code `Grep` 支持 `-A/-B/-C`、Cline `search_files` 先用 `file_pattern` 收窄文件集。
- 命中 300 条时仍硬截断在 200 条且不可分页。基线问「一共多少处 TODO」，模型答 **200**（实际 300）。
- 命中行只 `slice(0,300)`，长行命中在 15000 字符处时模型只看到 300 个 `x`，基线明确回答
  「拿不到 SECRET_TOKEN 的值」；也没有任何省略标记。
- 没有 `files/count` 输出模式，只想问「哪些文件包含 apiKey」也要灌全部命中行
  （基线 `prompt_tokens=6309`，count 模式 `2962`）。
- 正则直接在主线程 `new RegExp(pattern)` 同步执行：`(a|a)*$` 在 29 字符行上实测 **43 秒**，
  整页 UI 冻结且无法取消；非法正则（模型常写 `console.log(`）只报错不降级。

**改动**（只碰 `grep`/`find` 两个工具 + 新增 `__piGrepV38*` helper；默认参数逐字节不变）：
- `grep` 新增 `context`（0–10；匹配 `path:line:`、上下文 `path-line-`、分组 `--`）、
  `outputMode=content|files|count`、`limit`（1–500，默认 200）/`offset` 分页（尾部给
  `total`/文件数/`nextOffset`）、`glob` 路径过滤。
- 长行按命中位置取 300 字符窗口，前后标 `…` / `…(+N 字符)`，不再静默截断。
- 正则安全：编译失败→字面量降级（`literal=true` + note）；嵌套量词/重叠分支/多个 `.*` 串联
  → 直接拒绝并给修改建议，`allowComplexRegex=true` 可显式放行；扫描总量 8M 字符预算。
- `find` 新增 `limit`（默认 200）/`offset` + `total`/`nextOffset`，避免一次灌入数千行路径。

**回测**：`python3 tests/grep_backtest.py --js public/assets/index-12fa006187.js --baseline-js public/assets/index-d174332543.js --out reports/grep-v38`
→ **72/72 PASS**（11 静态 + 61 行为；真实产物 `ig()` + 最小 IndexedDB）：
默认输出与旧产物逐字节一致、上下文/区间合并、files/count/glob、300 条第 201–205 条分页、
长行窗口、非法正则降级、4 类危险正则拒绝（旧产物 8s 超时 = 冻结）、find 分页、schema。
旧产物负向基线：忽略 `context/offset/outputMode`、长行看不到值、`find` 不分页。

**真实端点**（deepseek-flash，真实 `Um` 循环 + 真实工具；`tests/live_grep_e2e.py`）：

| 场景 | 旧产物 | 本版 |
|---|---|---|
| 每处 calculateDiscount 在哪个函数 | 3 请求 / 2 次 grep，二次 grep 猜函数定义 | 2 请求 / 1 次 grep `context:2`，答对 |
| 300 条 TODO 总数 | 答 **200**（被截断） | `outputMode=count` → 答 **300** |
| 15000 字符处长行取 SECRET_TOKEN | 明确回答「拿不到值」 | 1 次 grep 直接答 `abc123` |
| 哪些文件包含 apiKey | 返回全部命中行（含技能文档） | `outputMode=files` 只回文件名 |

**回归**：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、
subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、stream-idle 26/26、
proxy-timeout 32/32、read-paging 45/45、edit 75/75、deploy 45/45；`wrangler deploy --dry-run` 通过；
场景矩阵 `live_matrix_v36.py` **15/15**。

**回滚**：`git revert <commit>`；只新增一个产物文件并切换 `index.html` 引用，未改依赖/Worker/内核。

## v39 · 用量会计（终态回填 / 回合与会话汇总 / 可选费用）

**问题（真实产物 + 真实端点，不是纸面推断）**：v17 建了两阶段 token 账本，但结果只写进
`globalThis.__piTokenLedger`，既不累计也不回填消息。
- 上游省略 `usage`（用户中止、网关裁剪、错误终态）时，assistant 消息 `usage` 保持 `lg()` 的全 0；
  子代理 `errMsg()` 更是硬编码 0。日志里无法区分「真的 0」与「未知」——Codex 在
  `thread_usage.rs` 用 `Option<i64>` 表达「None means unknown, not zero」，这里无条件写 0。
- 没有回合/会话口径：上下文占用是 `ht()` 估算，缓存率只显示**最后一条**消息；多轮工具调用的
  累计消耗、中止那一轮的输入、整个会话总量都不可见。Aider `calculate_and_show_tokens_and_cost()`
  同时给 message/session 两个口径，并把 cache read/write 与估算回退分开报告。
- `usage.cost` 恒为 0（`lg()` 写死 0），UI 没有任何金额入口。
- **缓存命中在真实端点上恒为 0**：OpenAI 流式分支只读 `prompt_tokens_details.cached_tokens`，
  而 DeepSeek 把命中放在顶层 `prompt_cache_hit_tokens`；实测同一段 609 token 前缀第二次请求
  上游回报 `prompt_cache_hit_tokens=384`，旧产物消息里 `cacheRead=0`。

**改动**（只碰请求收尾 / 用量 helper + `context-label` 一处；工具与网络行为不变）：
- `Ps()` 请求入口统一 `__piTokenPreflight`（原先只在 `Eg()` 主路径做，子代理裸 `ha()` 会沿用
  上一次估算），2xx 后打 `accepted` 标记。
- 新增 `__piUsageSettle()`：`finish` 与 `error`（中止 / HTTP 错误 / 空闲超时）两条终态都结算。
  上游有 `usage` → `source=upstream`；2xx 无 `usage` → 用请求前估算（输出按已产出正文估算）→
  `source=estimate`；请求未成功 → `source=none` 且保持 0（不伪造计费）。
- 新口径 `promptTokens`/`billedTokens` 格式感知：Anthropic 的 `input_tokens` 不含缓存读写，
  加回 `cacheRead+cacheWrite`；OpenAI 兼容网关的 `prompt_tokens` 已含缓存读，不再重复计数。
- 新增 `__piUsageTotals()`/`__piUsageTurnSlice()`/`__piUsageLabel()`：从消息本身求和
  （消息已持久化，刷新/切会话后仍成立）；`#context-label` 增加「本轮 / 会话」，tooltip 展开
  输入/输出/缓存读/计费 token 与「估算/未知」来源。
- 新增 `globalThis.__piUsageBook` 请求级累计（requests/upstream/estimate/unknown）便于日志取证。
- 可选费用：配置 `window.__piPricing = { "模型名": { input, output, cacheRead?, cacheWrite? } }`
  （USD / 百万 token）后按「非缓存输入 / 缓存读 / 缓存写 / 输出」分档计费；未配置时明确显示
  「未配置单价」，不显示 `$0`。默认不内置单价，避免把猜测写成账单。

**回测**：`python3 tests/usage_ledger_backtest.py --js public/assets/index-<hash>.js --baseline-js public/assets/index-12fa006187.js`
→ **23/23 PASS**（7 静态 + 16 行为；真实产物 → 真实 `Eg()`/`Ps()`/`ni()` → 本机 SSE 上游）：
上游 usage 逐字段一致、会话求和幂等、回合切片、label 文案、无 usage 估算回填、abort 回填、
401 保持 0、Anthropic/OpenAI 两种口径、分档单价、未配置单价不显示 $0、持久化 round-trip、
`__piUsageBook` 分类计数。旧产物负向基线：无 helper，且中止/无 usage 场景 usage 全 0。

**真实端点**（`tests/live_usage_v39.py`，deepseek-flash，8/8）：消息 usage 与上游逐字段相等
（13/17、25/37）；两轮会话求和 = 两次上游之和（38/54）；真实 401 → `source=none` 且 0 计费；
同一段长前缀第二次请求上游回报 `cacheHit=384`，消息 `cacheRead=384`（旧产物此处为 0）。

**回归**：cache 9/9、hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、multisession-ui 23/23、catalog 11/11、todo 30/30、
stream-idle 26/26、proxy-timeout 32/32、read-paging 45/45（CI 基线 b6279）、edit 75/75（CI 参数）、
offline_edit 3/3、deploy 45/45；`wrangler deploy --dry-run` 通过。

**回滚**：`git revert <commit>`；新增一个产物文件并切换 `index.html` 引用，未改依赖/Worker/内核。

## v40 · 会话预算护栏（token / USD）

v39 只把用量显示出来，请求路径的硬上限仍只有 `requestCount >= 80`。v40 在 `Ps()` 发请求前
插入 `__piBudgetV40Guard()`：用「消息历史已用 + 本次预扣输入」判断 token / USD 预算，
不足时通过既有 `ni()` 事件流直接报错、**不发网络请求**；余额足够时把本次 `maxTokens`
压到剩余额度，避免单次输出打穿预算。`Cg()` 摘要同样过 guard，`Fg()` 的本地摘要兜底
保证预算不足时压缩仍可用。设置页新增「会话 TOKEN 预算」「会话费用预算 USD」，
默认 0 = 不限，未配置单价时只用已定价的历史费用判断，不伪造 `$0`。
标记 `__piBudgetGuardV40`，补丁 `scripts/patch_budget_guard_v40.py`。

回测 `tests/budget_guard_backtest.py` 覆盖 token/USD 拦截、零网络、max_tokens 压缩、
恰好用尽、默认零回归；负向基线为无 helper 的 `index-481e4c4e49.js`。

## v41 · 会话预算账本（压缩/裁剪后不归零）

v40 用 `__piUsageTotals(messages)` 算「已花多少」，但压缩 `Fg()` 会把 40 条消息换成
「摘要 + 尾部 5 条」，带 usage 的 assistant 消息 20 → 2 条，预算随之“回血”：
花掉 10,000 后压缩到 1,000，预算 10,000 仍放行。v41 在 `__piUsageSettle()` 终态结算后，
把计费 token / 费用累加到按 `sessionId` 分桶的账本（WeakSet 去重，同一消息只记一次），
guard 与 label 的「已用」改为 `max(消息求和, 账本)`；账本落 localStorage，最多保留
50 个会话桶，`__piBudgetV41Reset()` 可清空当前桶。标记 `__piBudgetLedgerV41`，
补丁 `scripts/patch_budget_ledger_v41.py`。

回测 `tests/budget_ledger_v41_backtest.py`（20/20）覆盖压缩后仍拦截、used 取 max 不双倍、
会话分桶、去重、持久化/恢复、裁剪、无用量不记账、未配置预算零回归。
负向基线 `index-8bb9e939e2.js` 没有 v41 helper，压缩后放行。

## v42 · 会话级用量归属（并发交错不串账）

**缺陷（真实产物确定性复现）**：v41 的 `__piBudgetV41Accrue()` 在 `__piUsageSettle()` 内
读取全局 `__piActiveSessionId` 分桶，而该全局由 `Eg()` 在**每个请求启动时**改写。
两个会话并发时，后启动者把全局改成自己的 id；先启动者结算时就把用量记到别人的桶。
探针 `/tmp/probe_race.js` 在 `index-bf013bef6d.js` 上复现：A 延迟 250ms、B 延迟 20ms，
中途把全局切到 C，结果 `bookA=0, bookB=330 (requests=2)`——A 的预算护栏直接失效，
B 被叠加他人消耗。真实端点同样复现：两个各 15 billed 的请求结束后，旧产物
`bA=30, bB=30, bI=30`。

**修复**：请求创建时把 `sessionId` 固定到本次配置对象，后续只认这个 sid，不再读全局。

- A. 新增 `__piAccountV42Sid(cfg)` / `__piAccountV42Cfg(cfg, store)`：`undefined` 回退
  全局（兼容旧调用），显式空串落 `default` 桶（不继承全局）。
- B. `__piBudgetV41Key/Accrue/Book/Merge` 接受显式 sid；`__piBudgetV40Label` /
  `__piUsageLabel` 同样按传入 sid 读账本。
- C. `Eg()` 在创建流时写 `r.__piAccountSession = __sid`，settle / guard 只读配置。
- D. `Fg()` 压缩请求用 `__piAccountV42Cfg(n, e)` 继承父会话；子代理
  `hostCfg.__piAccountSession = __sid`，用量归父会话。
- E. UI label 传 `w.activeSessionId`，切换会话时显示各自用量。

标记 `__piSessionAccountingV42`，补丁 `scripts/patch_session_accounting_v42.py`；
产物 `public/assets/index-a53b9e082d.js`，`public/index.html` 已切换引用。

**回测**（`tests/session_accounting_v42_backtest.py`，22/22 + 基线 2/2）：

- S1–S9 静态门禁：helper、显式 sid、settle/guard 读取点、Eg 固定、压缩继承、子代理继承、
  UI label、版本标记。
- T1 双会话交错 + 第三方改写全局：A/B 各记各的，第三方 0，总账 = 两者之和。
- T2 5 路并发各自成桶；T3 预算隔离（未超放行 / 超限只算自己）；T4 显式空 sid → default；
  T5 429 重试后只记成功请求且归属发起会话；T6 `Cg()` 压缩归属；T7 子代理归属父会话；
  T8 label 按 sid 显示且超限。
- 负向基线 `index-bf013bef6d.js`：B1 A 账本为 0；B2 两笔都记到最后改写的全局会话。

**真实端点**（`tests/live_session_accounting_v42.py`，deepseek-flash，6/6）：两请求并发，
运行中切全局到 `live-intruder`；A/B 各 `billed=15`、`requests=1`，第三方 0，
guard 读到自己会话的 15。同一脚本跑旧产物为 2/6：`bA=30/bB=30/bI=30`。

**回归**（新产物）：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 通过、multisession-ui 23/23、catalog 通过、
todo 通过、proxy-timeout 通过、stream-idle 26/26、read-paging 45/45、edit 75/75、
offline_edit 3/3、grep 72/72、usage-ledger 通过、budget-guard 通过、budget-ledger 20/20、
live matrix 15/15。

**回滚**：`git revert <commit>`；只新增一个产物并切换 `index.html` 引用，未改依赖 /
Worker / 服务端。

## v45 · 工具输出预算（头尾保真投影：失败与报错不再被截掉）

**缺陷（真实产物 + 真实端点复现）**：产物里 4 处「工具结果投影」全部是 head-only
`slice(0, max)`：

| # | 位置 | 触发条件 | 预算 |
| --- | --- | --- | --- |
| 1 | `transformContext` 的内置 `context` 扩展（concise，**默认开启**） | 每个请求都走 | `maxToolChars` 默认 5000 |
| 2 | HookBus 内置 action `truncate-context` | manifest 挂 `transformContext` | `maxChars` 默认 5000 |
| 3 | HookBus 内核 `__hbTruncate()` | 长程任务 `summarize` | 同上 |
| 4 | 子代理早期结果投影 | 子代理上下文超 6 条前 | `toolResultChars` |

而工具大输出里**结论几乎都在尾部**：测试日志最后一行才是 `FAILED ... assert 42 == 41`，
部署日志末尾才是报错，traceback 的出错行在末尾。结果是模型拿到 5000 字「历次成功」的日志、
看不到最后一行失败，只能答「不知道」或凭开头臆测。

实测（`index-01cb5d1829.js` + 真实 `qg.transformContext`）：toolResult 8,123~9,845 字符、
结尾是 `FAILED ... test_window_reset - assert 42 == 41` → 投影后 5,015 字符、尾部整段丢失，
出站请求里不含 `test_window_reset` / `42 == 41` → 真实端点（deepseek-flash）答「不知道」。

上游对照：OpenHands `src/utils/automation-debug-prompt.ts` 恰好相反 ——
`MAX_ERROR_CHARS = 4000`，`keepTail()` 只保留结尾，注释写明
「A traceback's most useful part is the tail (the actual error)」，
单测用 `HEAD_MARKER`/`TAIL_MARKER` 断言头部被丢弃。本补丁取中：头尾都留。

**修复**：新增 `__piToolBudgetV45(text, limit, tag)`，四处投影统一改调它：

- 未超预算 → **原样返回**（逐字节零回归，不新增任何字符）；
- 超预算 → 开头 60% + 结尾 40%，总长仍 ≤ `limit`（**不增加 token 成本**）；
- 中间插入**可数**省略标记：`原文 N 字符 / 约 M 行；保留开头 H + 结尾 T 字符，
  中间省略 O 字符 / 约 m 行`，并提示「错误与失败通常在结尾；中段请用 grep/read 定位或缩小输出后重跑」；
- 切点优先对齐换行（±200 字符内），不把一行日志/一行代码劈成两半；
- 切点避开 UTF-16 代理对，不会切出半个 emoji（旧实现会在边界产出 lone surrogate）；
- 极小预算（<400）退回纯头部，保证标记本身放得下；
- 可观测：`globalThis.__piToolBudgetV45Stat = {calls, charsIn, charsKept, dropped, lastLimit, lastIn, lastOmitted}`。

标记 `__piToolBudgetV45`，补丁 `scripts/patch_tool_budget_v45.py`（4 锚点 + 幂等）；
产物 `public/assets/index-10b4d2a6ac.js`，`public/index.html` 已切换引用。

**回测**（`tests/tool_budget_backtest.py`，真实产物 × 双产物对照，**20/20**）：

- S1/S2 静态门禁：新产物四处 head-only 调用点清零；基线仍是四处 head-only（负对照）。
- B1 负对照：基线在同一输入上丢尾部（投影 5,015 字符、无 `test_window_reset`）。
- E1/E1b 端到端：真实 `transformContext` 投影 ≤ 5000 且尾部断言逐字保留、开头仍在。
- H2 保真不变量（独立 oracle）：`out[:H] == 原文[:H]`、`out[-T:] == 原文[-T:]`、
  `H + O + T == 原文长度`，标记里的数字不许编。
- E2 零回归：未超预算（2150 / 恰好 5000 / 4999）双产物投影**逐字节一致**。
- E3 多 text 块各自投影；E4 空文本 / 无 toolResult / `content` 为字符串时双产物行为完全一致
  （不引入崩溃）；E5 CRLF；H1 预算扫描 {200,500,1200,5000,60000} 恒 ≤ limit。
- H3 未超限零改动；H4 基线切出半个 emoji（`loneSurrogate=true`）、新产物没有；
  H5 切点落在整行边界；H6 极小预算回退；H7 统计累计；H8 1MB 输入 8ms（回归护栏）。

**真实端点**（`tests/live_tool_budget_v45.py`，4 请求串行，需 `MOX_API_KEY` 环境变量）：
A1 基线问尾部 → 答不出；A2 v45 同一问题 → 答出用例名与 `42 / 41`；A3/A4 双方都答对首行。

**回归**（新产物）：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 通过、multisession-ui 23/23、catalog 通过、
todo 通过、proxy-timeout 通过、stream-idle 26/26、read-paging 通过（体积预算 906,000 → 912,000）、
edit 通过、offline_edit 通过、grep 72/72、usage-ledger 23/23、budget-guard 21/21、
budget-ledger 20/20、session-accounting 22/22、compaction v43 20/20、compaction v44 22/22。

**回滚**：`git revert <commit>`；只新增一个产物 + 一处 `index.html` 引用 + 一个 helper，
未改依赖 / Worker / 服务端 / 协议。

---

## v46 · 出站工具消息配对修复（悬空 tool_call 不再把会话卡死）

**问题**：`ss()` 是唯一的线上 payload 构造点（主对话 / 压缩摘要 / 连通性探针 /
工具支持探针 / 标题生成全部经过它），它把内核消息直接摊平，**不校验
`tool_calls` ↔ `tool` 的配对**。内核真实会产生三类不配对历史，同一端点分别 400，
而且**永久性**——历史已在会话里，用户之后每次提问都失败：

| 形态 | 来源（内核真实路径） | 端点响应（deepseek-flash 实测） |
|---|---|---|
| `assistant(tool_calls c1,c2,c3)` 只有 c1 结果 | `Om()`/`Lm()` 里 `if (i?.aborted) break;`：用户点「停止」时批次正在执行；子代理/长程任务固定 `sequential` | 400 `An assistant message with 'tool_calls' must be followed by tool messages …` |
| `assistant(tool_calls)` 后直接 `user`（零结果） | 流式在吐出 toolCall 块之后 `error/aborted`：`Pm()` 把该消息推进 messages，`Gl()` 见 `stopReason=error/aborted` 立即 return | 400 同上 |
| 孤立 / 重复的 `toolResult` | 压缩投影 `sc()` 切头、会话导入、分支切换、重复落盘 | 400 `Messages with role 'tool' must be a response to a preceding message with 'tool_calls'` |

**改法**（一个函数、一个调用点，出站边界统一兜底，不持久化）：
`ss()` 入口调用 `__piToolPairV46(messages)`：
缺失结果的 `toolCall` 补一条 `isError` 合成结果（如实写明「未执行/被中止」，不伪造输出）；
孤立/重复的 `toolResult` 降级成 `user` 文本（内容逐字保留）；
**合法会话逐字节零改动**（返回同一批对象，不 clone、不重排）；
统计落 `globalThis.__piToolPairV46Stat = {runs, synthesized, orphaned, duplicated}`。

标记 `__piToolPairV46`，补丁 `scripts/patch_tool_pair_v46.py`（单锚点 + 幂等）；
产物 `public/assets/index-69e5b409b3.js`（911,941B），`public/index.html` 已切换引用。

**回测**（`tests/tool_pair_backtest.py`，真实产物 × 双产物对照，**61/61**）：
S1 静态门禁；B1–B5 基线在四类形态上产出非法 payload（负对照）；E1/E1b/E1c 零结果与部分结果
补齐且紧跟 assistant、文案如实；E2 真实 `$m()` + sequential 中止（只回 1 条结果）→ 出站补到 3 条；
E3/E4 孤立与重复降级且内容不丢；E5 合法历史 payload 与基线**逐字节一致**（含 prompt 协议、
anthropic 格式）；E6 幂等；E7 出站修复不改 `state.messages`；E8–E10 交错多块顺序；
E11 缺 `toolCallId`；E12/E13 prompt 协议与 anthropic 一一对应；E14 边界；E15 2000 条 < 150ms。

**真实端点**（`tests/live_tool_pair_v46.py`，10 请求串行，需 `MOX_API_KEY`）：**16/16**
——基线 L1/L2/L3/L4 全部 400，v46 同一历史全部 200；L1 的回答如实说明 b/c「未成功读取」
且不编造 `BETA/GAMMA`；合法历史对照双方 200 且三份内容齐全。

**回归**（新产物）：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 通过、multisession-ui 23/23、catalog 通过、
todo 通过、proxy-timeout 通过、stream-idle 26/26、read-paging 45/45（体积预算 912,000→916,000）、
edit 通过、offline_edit 通过、grep 通过、usage-ledger 通过、budget-guard 通过、
budget-ledger 通过、session-accounting 通过、compaction v43/v44 通过、deploy 45/45、
`wrangler deploy --dry-run` 通过、真实端点场景矩阵 15/15。

**回滚**：`git revert <commit>`；只新增一个产物 + 一处 `index.html` 引用 + 一个 helper，
未改依赖 / Worker / 服务端 / 协议 / 会话存储格式。

## v48 · Pyodide 沙箱预热失效 + 阶段化超时（issue #14 P0）

**问题**（issue #14，真实用户 `matplotlib` 任务反复失败）：执行超时把沙箱 kill 之后，
`Nn()` 只清 `Mn/Jt`，**没有让预热状态失效**——`__piWarmState` 仍是 `"ready"`，
所以下一次重试的 `__piWarmup()` 直接 `resolve(true)` 不发 `pi-warmup`，新 iframe 从零冷启动，
再次撞同一个 30s 预算 →「越重试越慢，永远失败」。同时超时不区分阶段：Pyodide 还在
`boot`（WASM 编译阻塞消息循环）或 `packages`（下载安装依赖）时同样被 `Nn()` 销毁，
已加载的运行时白丢；软超时保留沙箱后第一次重试又必然撞「沙箱忙」，旧逻辑无条件销毁，
再次白丢。旧文案「沙箱已终止；请检查代码或加大 timeout 参数」还会把模型引向错误动作
（真实端点实测：模型建议「把 timeout 加到 120 秒」）。

**改法**：
预热状态与 iframe 身份绑定（`__piWarmWin` + 代际守卫 `__piWarmGen`），`Nn()` 调 `__piWarmInvalidate()`；
`da()` 接收 `phaseRef` 并识别 `pi-phase`，`boot`/`packages` 阶段超时**保留沙箱**并带
`softTimeout/phase`，`execute` 超时文案与语义**逐字不变**；沙箱级软超时计数 `__piSoftCount`
跨调用累加，连续第二次才 kill 兜底；「沙箱忙」按阶段决策（仍在加载且未超 120s 预算 → 保留并如实告知，
已在 execute / 阶段未知 / 超预算 → 销毁陈旧沙箱）；阶段跟踪改为常驻监听 `__piPhaseOnMsg`
（软超时后本次调用的监听已移除，但沙箱仍在推进）。`/sandbox` 页面在 `boot` / `packages` /
`execute` 三个边界 post `pi-phase`。

标记 `__piWarmGen` / `__piPhaseOnMsg`，补丁 `scripts/patch_py_warm_v48.py`（产物 5 锚点 +
页面 3 锚点，幂等）；产物 `public/assets/index-96f833cf00.js`（921,912B，+5,407B），
`public/index.html` 已切换引用。

**回测**（`tests/py_warm_backtest.py`，真实产物 × 双产物对照，**38/38**）：
S1–S11 静态门禁；B1–B3 基线负对照（kill 后仍 `ready` / 重试不预热且再冷启动 / 旧 iframe 覆盖新 `ready`）；
E1–E10 行为（execute 超时零回归、kill 后重试重新预热无冷启动、boot 超时保留沙箱并同一 iframe 成功、
packages 撞忙保留且文案如实、execute 撞忙才销毁、连续第二次软超时兜底、成功清零、代际守卫、
`pi-progress` 不提前结束、JS 路径零回归、真实 `ig()` 把软超时错误回传模型）。

**真实端点**（`tests/live_py_warm_v48.py` 2 请求 + `tests/live_matrix_v36.py` 15 请求，需 `MOX_API_KEY`）：
**2/2 + 15/15** —— 旧文案让模型建议「加大 timeout」（错误动作），新文案让模型回答
「先等几秒再重试，代码不用改，重试会复用已加载的运行时」。

**回归**（新产物）：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、
multisession 15/15、subagent 21/21、cache 通过、multisession-ui 23/23、catalog 通过、
todo 通过、proxy-timeout 通过、stream-idle 26/26、read-paging 45/45（体积预算 921,000→926,000）、
edit 75/75、offline_edit 通过、grep 72/72、usage-ledger 23/23、budget-guard 21/21、
budget-ledger 20/20、session-accounting 22/22、tool-budget 20/20、tool-pair 61/61、fs-lock 38/38、
compaction v43 20/20 · v44 22/22、deploy 45/45、`node --check` 通过、真实端点场景矩阵 15/15。

**回滚**：`git revert <commit>`；只新增一个产物 + 一处 `index.html` 引用 + 预热/超时 helper，
`/sandbox` 页面仅新增 `pi-phase` post（下游无消费者时不产生行为变化），未改依赖 / Worker /
服务端 / 协议 / 会话存储格式。

详见 `reports/py-warm-v48/README.md`（含真实短板证据、未验证项与 7 条待决策问题）。

---

## v33 · 工具循环熔断（结果感知的重复调用保护）

**现象**：模型陷入「同一工具 + 同一参数 + 同一结果」的连续重复调用时，内核只在
`requestCount >= 80` 才报错收尾；一次卡死仍会真实请求上游几十轮、真实执行工具几十次，
用户长时间等待且 token 白烧。

**根因**：工具内核（`Yl()` 执行前 / `Xl()` 执行后）只有总轮数兜底，没有任何连续重复检测。
只按参数判定会误杀「改代码 → 重跑测试」这类合法迭代，所以判定键必须带上结果。

**修复**（`scripts/patch_loop_guard_v33.py`，3 个唯一锚点，只改 `Yl()` / `Xl()`，不碰代理/限流/流式）：
- `Yl()` 执行前：同一「工具名 + 规范化参数（键排序）」已**连续 3 次**得到同一「结果摘要 + isError」时，
  第 4 次直接跳过并返回可读错误（提示换参数/换工具/基于已有结果回答），第 5 次带 `terminate=true` 结束本轮。
- `Xl()` 执行后：记录工具名 + 参数稳定序列化 + 结果摘要哈希（文本 + 图片首尾 + isError）+ isError；
  **结果一变立即重置**，正常迭代不误杀。只做「连续相同」判定，不做窗口/交替判定，`read(a) → read(b) → read(a)` 不会被误判。
- 状态挂在**本轮上下文对象**（`WeakMap`）上，随每次发送的上下文快照结束而销毁：新回合从零计数，
  上一轮被熔断过的同一调用不会在新回合被立刻误杀。
- 阈值 `window.__piLoopGuardCfg = { maxSame, maxBlocks }` 可覆盖并夹取（`maxSame ∈ [2,10]`、`maxBlocks ∈ [1,5]`，
  默认 3 / 2）；`window.__piLoopGuardStats` 暴露最近一次工具名、连续次数、拦截次数、是否终止，不含参数内容。
- 保留 80 轮总上限作为最后兜底。

**回测**：在 main 最新 legacy 产物 `index-5e8df10b1b.js`（含 v31 流式截断修复）上用补丁脚本重新生成
`public/assets/index-9376c686b4.js`，执行
`python3 tests/loop_guard_backtest.py --js public/assets/index-9376c686b4.js --baseline-js public/assets/index-5e8df10b1b.js --out reports/loop-guard-v33`
→ **36/36 PASS**（真实产物 + 真实内核循环 + 本机 SSE）。6 轮重复：5 请求 / 3 真实执行 / 2 拦截 / 1 terminate
（基线 7 / 6 / 0）；30 轮重复：5 / 3 / 2（基线 31 / 30 / 0）。结果持续变化、参数交替、换工具重置、
单轮并行 3 个相同调用、连续相同错误、参数键顺序归一化、阈值夹取、**跨回合重置**（第一轮熔断后第二轮同参调用不被误杀）、
**并行内核路径**（生产默认 `toolExecution='parallel'`，单轮 4 个相同调用首轮全执行、第二轮全拦截）
均覆盖，含 10 项静态检查（熔断检查在 `beforeToolCall` 之前、观察在 `Xl` 返回之前、80 轮上限与代理/流式函数仍在）。

**回归**（分支 v33 产物 `index-a00c660365.js` 上的证据，已收录于 `reports/regression-v33/`，该旧产物未带入 main）：
hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、subagent 21/21、
cache 9/9 + 4、multisession-ui 23/23、catalog 11/11、todo 30/30、deploy 45/45。v29 proxy-timeout 只测 `src/index.js`，本次未触碰。

**风险 / 遗留**：
- 结果摘要取文本 + 图片首尾 + isError；工具结果里带时间戳/随机 ID 时不会熔断（宁可漏杀，不误杀）。
- 典型的「轮询」用法（同一命令反复拿到同样的输出，例如等 dev server 起来）会被判成重复：第 4 次跳过、
  第 5 次结束本轮，模型需要换一种写法。默认 `maxSame=3` 偏早，轮询密集的场景可设 `maxSame: 5` 放宽。
- 交替型循环（`read(a) ↔ read(b)` 都返回相同结果）不在本轮范围：只做连续判定，避免误杀。
- 同一批里恰好 3 个相同调用时，第二轮只有后 2 个带 `terminate`（`Vl()` 要求整批都 terminate 才结束），
  整体终止会顺延一轮；4 个及以上在第二轮内即整体终止（见 T13）。
- 当前 live 入口为 `wave3-app-*.js`；本 v33 产物按 patch-script lanes 惯例加入 `public/assets/` 并接入 deploy CI，
  不切换 `public/index.html`。

**回滚**：`git revert <commit>`；只新增一个产物、一处 deploy CI step 与 v33 工具/回测文件，未改 live 入口 / 依赖 / Worker / 内核。

## v31 · 流式响应截断 / 中断的静默成功修复

**问题（真实产物 + 真实 SSE 证据）**：`kg()` 在 SSE/NDJSON 读到 EOF 时，只要收到过内容就
无条件 `finish(u.finish || "stop")`。上游在发完 HTTP 头后直接断开（没有 `finish_reason`、
没有 `[DONE]`）时，调用方看到的是 `stopReason=stop`：用户看到半截回答，界面不报错、不重试，
`Eg()` 还会把它当成正常回合继续推进。若断在工具参数中途，`finalize()` 会把半截 JSON 解析成
`{_raw:"…"}` 并标记 `toolUse`，主代理可能带着残缺参数执行有副作用的工具。另外 `Ps()` 的
catch 分支在「已收到部分内容后连接中断」时返回 `state=error` 但没有 `terminal`，
`Eg()` 会退化为非流式再请求一次——重复计费、重复输出。

**修复**（确定性补丁 `scripts/patch_stream_truncation_v31.py`，4 个唯一锚点，只动 `kg()` / `Ps()`）：
- `kg()` EOF：`finish_reason` 存在 → 正常收尾（`stop`/`length`/`tool_calls` 都算明确结束）；
  不存在 → 置 `truncated`，发 `error`（`响应流在完成前中断：…`），**不再 finalize 半截工具调用**。
- `kg()` 返回值新增 `truncated`，供上层判定。
- `Ps()`：`truncated` 先于 `ok` 判定，返回 `{state:"error", truncated:true, terminal:true}`。
- `Ps()` catch：已收到内容时带 `terminal:true`，不退化非流式；首字节前失败仍保留原有退避重试。

**回测**：`python3 tests/stream_truncation_backtest.py --js public/assets/index-5e8df10b1b.js`
→ **33/33 PASS**。夹具是真实 `deepseek-flash` SSE 原始字节（`tests/fixtures/v31/`，仅省略
`reasoning_content` 分片），由 Node `vm` 把字节喂进产物里的真实 `ha()→Ps()→kg()`：
完整流 / 无 `[DONE]` 但有 `finish_reason` / `finish_reason=length` / 内容后 EOF /
工具参数中途 EOF / 读流抛错 / 首字节前失败重试 / 空流，外加 6 项静态锚点校验。
旧产物 `index-104b65a7f1.js` 在同一套回测下 **17/33**（16 项失败），修复后可区分。
既有 13 套回测零回归（hook 14、ext 11、delivery 10、longtask 7、compact 21、
multisession 15、multisession-ui 23、catalog 18、todo 30、subagent 21、cache 9、deploy 45，
以及 rebase 进来的 v29 proxy 32/32，共 256 项）。

**最终产物**：`index-5e8df10b1b.js`（由 `index-104b65a7f1.js` 增量生成，旧产物保留可回滚）。
---

## v34 · 工具执行超时与取消传播（工具挂死不再拖住整轮）

**现象**：工具永不 resolve 时（网络挂起、沙箱 Worker 不回收、扩展工具写错 Promise），整轮 run 永久
挂住，页面一直转圈；点「停止」也没用——`abort()` 只置了 run 的 signal，内核仍在等工具自己返回。

**根因**：`Ql()` 直接 `await tool.execute(...)`，没有超时、不参与取消竞争；放弃等待后迟到 reject
也没有被吞掉。

**上游对标**（源码级）：Vercel AI SDK `timeout: { toolMs, tools: { <name>Ms } }` 且把
`mergeAbortSignals(abortSignal, toolMs)` 传进工具；OpenAI Agents SDK `FunctionTool.timeout` 用
`asyncio.wait_for` 竞争、默认把超时作为工具结果回填（error_as_result）；MCP TS SDK
`DEFAULT_REQUEST_TIMEOUT_MSEC = 60_000` + signal 取消；SWE-agent 每条命令 25s timeout。

**修复**（`scripts/patch_tool_timeout_v34.py`，只改 `Ql()` + 4 个 helper + 3 个工具的 `timeoutMs`）：
- 真实执行与「超时 / 用户中止」竞争，任一先到立即释放等待，不再挂死；
- 传给工具的 signal 由「用户中止 + 超时」合并（`AbortController` 转发），协作式工具能收到取消；
  未配置超时时退化为直通、零额外对象；
- 超时按可读错误回填（`isError=true`，不设 `terminate`），模型可自我纠正；连续相同超时仍由 v33 熔断兜底；
- 逐工具 `tool.timeoutMs` 覆盖，`0` = 显式关闭；默认 300s，`window.__piToolTimeoutMs` 可覆盖并夹取
  `[100ms, 1h]`；`window.__piToolTimeoutStats` 暴露 `count/aborted/lastTool/lastMs`。

**回测**：`python3 tests/tool_timeout_backtest.py --js public/assets/index-5285dcbc10.js --baseline-js public/assets/index-a00c660365.js`
→ **43/43 PASS**（10 项静态 + 33 项行为）；旧产物 T1 挂死 3s 无结果、T4 无视 400ms 阈值等满 1.5s、
T6 并行批次被一个挂死工具拖住，作为负向基线。真实 API：基线挂死 6s（烧掉 342 tokens 无产出），
v34 按 2.5s 阈值收尾并二次请求给出终答；真实工具闭环返回 `hello-v34`。

**回归**：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、
subagent 21/21、cache 全通过、multisession-ui 23/23、catalog 全通过、todo 全通过、deploy 45/45、
proxy-timeout 全通过、stream-idle 26/26、loop-guard 26/26；`wrangler deploy --dry-run` 通过。

**回滚**：`git revert <commit>`；只新增一个产物文件并切换 `index.html` 引用，未改依赖/Worker/代理/流式。

## v35 · 流式实时渲染回调隔离（页面渲染异常不再中断网络流）

**现象**：切视图 / 会话切走 / 页面卸载时，正在流式的回答会「清空重来」或界面永久停在
「正在生成」，且同一轮在服务端账单上出现 **2 次上游请求**。v32 复核时已记录该缺口
（`window.__piLive` 抛 `TypeError: ... reading 'sessions'`），本轮补上复现与修复。

**根因**：`ha()` 的 `push` 回调内联执行 `i && window.__piLive && window.__piLive(h)`。
`__piLive` 走 `__ensureStream()` → `E("#conversation")`（`document.querySelector`）→
`.querySelector(".message-list")`，容器不在文档里时直接抛 `TypeError`。异常沿 `push` 冒泡：
- 落到 `Ps()` 的 catch → `state=error`（非 terminal）→ `Eg()` 降级成非流式**再请求一次**，
  已流出文本/工具参数被丢弃，token 双倍；
- 若 `error` 事件再次触发抛错（`push` 在 `Ps` 的 catch 里又执行一次），异常直接冲出
  `Ps/ha`，`Eg()` 的 async IIFE 变成 `unhandledRejection`，返回给调用方的事件队列再也收不到
  `done` → 界面永久转圈（真实 API 复现：20s 未结束、`agent_end=0`、2 条未捕获 rejection）。
- `window.__piLive` 被别处改成 truthy 非函数时同样直接抛，用户看到空回复。

**上游对标**（源码级）：vercel/ai `packages/ai/src/util/notify.ts` 对每个回调 `try/catch`，
注释原文 “Errors in callbacks do not break the generation flow.”；OpenHands
`src/contexts/conversation-websocket-context.tsx` 把 WS parse+分发整体 `try/catch` 只 `warn`，
`src/stores/use-event-store.ts` 把流式 `uiEvents` 与持久 `events` 拆成两条通道（渲染失败不影响
事件落库）。

**修复**（`scripts/patch_ui_live_isolation_v35.py`，只改 `ha()` 的 push 通道）：
- 新增 `__piLiveSink(enabled)`：hook 不存在/非函数 → no-op；异常 `try/catch` 吞掉并计数；
  每轮独立计数，连续失败达到阈值（默认 3，`window.__piLiveGuardCfg.maxErrors` 夹取 1..100）
  即本轮暂停渲染，不影响会话与网络；
- `push` 里先走隔离后的 sink，再**无条件** `l.push(__piSnapEvent(h))`，事件/文本/工具参数不丢；
- `window.__piLiveGuard` 暴露 `rounds/calls/dropped/trips/lastError` 供线上排查。

**回测**：`python3 tests/stream_ui_isolation_backtest.py --js public/assets/index-b0cf9ca4c3.js --out reports/ui-isolation-v35`
→ **37/37 PASS**（30 行为 + 7 静态）；旧产物 `index-8dc28d19dc.js` 同套 **17/37**（T3/T5 各 2 次请求、
T4 文本与事件全丢 + 逃逸 rejection、T6 空回复、无可观测计数）作为负向基线。

**真实 API**（moxuna `deepseek-flash`，`scripts/live_ui_isolation_check.js`，2×2 矩阵）：

| 产物 | `__piLive` | 请求数 | agent_end | 结果 | 未捕获 rejection | 耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| 旧 | 抛错 | 1 | 0 | 挂起/空 | 2 | 20s（上限） |
| 旧 | 正常 | 1 | 1 | 正确 | 0 | 1.49s |
| 新 | 抛错 | 1 | 1 | 正确 | 0 | 1.49s |
| 新 | 正常 | 1 | 1 | 正确 | 0 | 1.03s |

**回归**：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、
subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、deploy 45/45、
proxy-timeout 32/32、stream-idle 26/26、loop-guard 26/26、tool-timeout 43/43；
`wrangler deploy --dry-run` 通过；补丁可复现（同输入 sha256 一致）。

**回滚**：`git revert <commit>`；只新增一个产物文件并切换 `index.html` 引用，未改 Worker/代理/流式解析/工具内核。
