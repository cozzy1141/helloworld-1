# OA-BETA-VERIFY21 — one-agent beta 线上/本地复验第 21 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify21-20261221` · marker `OA-BETA-VERIFY21-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify21-20261221`（纯报告；不写 `main`/`beta`）
- **Isolated checkout**: `/work/oa-verify21-0348`（唯一后缀 `0348`；经 broker `insteadOf` 克隆）
- **Session tmp**: `/tmp/lane-oa21-0348/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `2211e8101c33`（12 位 hex 名称**不**单独作沙箱证明；`/work`、可写性、broker remote、insteadOf、凭据通路均已正面核对）
- **Beta head（实测基线）**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`
- **Beta head（本轮结束时）**: `5a57160c117d352504a596bf2cc7c61a63226c01`（运行中 verify19/20 报告合入；见 §1）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，不改业务源码；只推本分支。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `2211e8101c33`，非 `hcss-ecs-47d5`；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在且可写（`drwxr-xr-x 17 root root`），隔离目录 `/work/oa-verify21-0348` 新建成功 |
| 磁盘 | overlay 108G，`df -h /work` 可用 **104G** ≥ 2G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| 隔离 | clone 到带唯一后缀的目录；会话专属 `/tmp/lane-oa21-0348` |

## 1. head 与 verify19/20 去重

### 1.1 head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432	refs/heads/beta     # 开工时/实测基线
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
# 收尾时再次 ls-remote
5a57160c117d352504a596bf2cc7c61a63226c01	refs/heads/beta
```

- 本轮浏览器/Worker 实测基于 `2fe872b2`；运行期间 beta 前进到 `5a57160`。
- `git diff --name-only 2fe872b2 5a57160` **仅** `reports/` 下的 verify18/19/20 报告与证据，**无产品源码/资产 delta**，因此 §3 结论对新 head 仍成立。
- 线上入口仍为 `assets/wave3-app-DqWKKpuX.js`（与 `origin/main:public/index.html` 一致）；beta head 的 `public/index.html` 指向 `assets/wave3-app-oImO4-4a.js`。该线上/beta 差异 verify19 列为待确认（新问题 4），verify20 判定为发布节奏；不重复报告。

### 1.2 verify19/20 已下结论（读自 beta 上的报告，不重复）

| 轮次 | 已报结论 |
| --- | --- |
| verify19 | 窄屏基础布局 PASS；搜索模糊高亮错位 FAIL；未命名会话不可区分 FAIL；撤销/错误提示条遮挡 PARTIAL；线上 index 与 beta head 不一致待确认 |
| verify20 | beta head 未变；线上/本地关键页 200；真浏览器冒烟（未配置提示、模型搜索、去配置焦点、320 无溢出、0 次 models.dev）；eval 50/50；bundle fresh；新问题无 |

> 去重口径：7258/7263（对应 verify19/20 的两个在飞任务）的任务正文不在仓库内，按其**已推送报告**核对。本轮不重复上述四项窄屏基础测量、搜索/未命名/提示条、线上关键页全表、eval 与 bundle fresh。
> 本轮只取三个仍未覆盖的面：**窄屏几何的额外视口与浮层**、**未配 key 的发送/流式路径**、**模型目录来源的 UI 侧一致性**。

## 2. 环境与真启动

```console
$ npm ci --no-audit --no-fund --cache /tmp/lane-oa21-0348/npm-cache       # rc=0
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa21-0348/wrangler-state --file schema.sql -y # rc=0
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8811 \
    --persist-to /tmp/lane-oa21-0348/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8811
$ cd /tmp/lane-oa21-0348/browser-tools && npm i playwright@1.66.1            # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa21-0348/ms-playwright npx playwright install chromium
Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260) downloaded
```

端口说明：`8797` 已被另一 lane 的 `workerd` 占用（`ss -ltnp`：`127.0.0.1:8797 users:(("workerd",pid=18780))`），本轮改用 `8811`，未触碰他人进程。

**模块**: `one-agent` Wave3 Web 应用（beta `public/` live assets）+ 真实本地 Worker（workerd）+ Playwright Chromium headless。

## 3. 冒烟（确切命令 + 结果原文脱敏）

### 3.1 本地关键页 / 接口

```console
$ for p in / /assets/wave3-app-oImO4-4a.js /assets/catalog-data-v3.js \
           /assets/pi-logger-c5fd8d090d.js /logs.html /robots.txt \
           /api/mcp/_servers /api/logs/health /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8811$p"; done
```

| 路径 | 结果 |
| --- | --- |
| `/` | HTTP 200 bytes=3249 |
| `/assets/wave3-app-oImO4-4a.js`（beta 入口） | HTTP 200 bytes=6728798 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/logs.html` | HTTP 200 bytes=4550 |
| `/robots.txt` | HTTP 200 bytes=1248 |
| `/api/mcp/_servers` | HTTP 200 `{"serverCount":0,"origin":"default"}` |
| `/api/logs/health` | HTTP 200 `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":false,...}` |
| `/api/definitely-not-a-route` | HTTP 404 `{"error":{"message":"not found"}}` |

### 3.2 窄屏几何（verify19 未覆盖的视口与浮层）

命令：`PLAYWRIGHT_BROWSERS_PATH=... node /tmp/lane-oa21-0348/scripts/narrow.mjs`（rc=0，4 个新 context）。

| 视口 | 横向溢出（初始/关浮层后） | 模型菜单（x→right, bottom / 视口） | 设置面板宽×高 | 侧栏抽屉宽 | console error |
| --- | --- | --- | --- | --- | --- |
| 320×568 | 0 / 0 | 10→310, 512 / 320×568 | 320×307 | 269 | 0 |
| 360×640 | 0 / 0 | 10→350, 584 / 360×640 | 360×346 | 302 | 0 |
| 390×844 | 0 / 0 | 10→370, 788 / 390×844 | 390×456 | 320 | 0 |
| 768×1024 | 0 / 0 | 162→522, 964 / 768×1024 | 320×1024 | 无（桌面侧栏） | 0 |

补充（320×568，`narrow2.mjs`）：

```text
composer bottom=480, reason top=480 bottom=512, verticalOverlapPx=0, reasonInViewport=true, docOverflowX=0
right panel: scrollHeight=439 clientHeight=237 canScroll=true；滚到底后 dev-mode-section 可见
```

- 模型菜单、设置面板（窄屏全宽浮层）、抽屉均在视口内；原因行与 composer **无重叠**。verify19 已覆盖的 320/390 基础溢出与抽屉行为不再重复结论。

### 3.3 未配 key 的发送 / 流式

命令：`PLAYWRIGHT_BROWSERS_PATH=... node /tmp/lane-oa21-0348/scripts/unkeyed-stream.mjs`（rc=0）。

**(a) 未配 key/网关时发送不可达**

| 状态 | 原因行 | textarea disabled | 按 Enter 后 |
| --- | --- | --- | --- |
| 两者都缺 | `未配置网关地址和 API key · 去配置` | true | 无 generation 面板、消息数不变 |
| 仅网关 | `未配置 API key · 去配置` | true | 同上 |
| 仅 key | `未配置网关地址 · 去配置` | true | 同上 |

- 「去配置」→ 设置面板打开，`document.activeElement` = `INPUT[data-testid="api-key"]`（两种缺失组合一致；verify17/18/20 已报的焦点问题复现，非本轮新增）。
- 强制路径防护：脚本移除 textarea 的 `disabled` 属性并注入输入事件后按 Enter → **仍不发送**（`generation-actions` 不存在，消息数 1）。

**(b) 已配 key + 不可达网关（真实 `/api/proxy` 请求）**

```text
t≈1.9s  streaming  status=等待首 token…  skeleton=true  stop=true
t≈2.1s  streaming  ...（重复采样同上）
t≈2.6s  error      502: {"message":"upstream fetch failed: internal error; reference = ..."}
        retry=true, stop=false, skeleton=false
点击「重试」→ 再次 error（retry 仍=true）
```

- 流式态确实先出现（骨架 + 停止按钮），失败后进入 error 并提供重试；未挂死。
- key 泄露检查：可见正文 `innerText` 不含测试 key（false）；`documentElement.outerHTML` 含明文（true）→ verify17/18/20 已报的遗留低危，非本轮新增。

**(c) 成功 SSE（OpenAI 兼容 chunk）**

- 测试边界：上游在 `/api/proxy` 的 HTTP 边界由 Playwright route 注入 SSE；**UI、流解析、消息落库均为真实代码路径**。之所以不用真实上游：Worker SSRF 白名单只允许公网 https 且会拼接 `/chat/completions`，本地 mock 不可达；尝试的公共上游在携带 11 个 tool 定义时不产出可用流。
- 结果原文：

```text
proxyHits=1
最终 generation-actions=null（流结束清除）
assistant message: 你好，这是流式回复。
```

- 控制台仅有上述真实 502 的资源错误，无其他异常。

### 3.4 模型目录来源

命令：`PLAYWRIGHT_BROWSERS_PATH=... node /tmp/lane-oa21-0348/scripts/catalog.mjs`（rc=0）。

快照（`src/providers/models.dev.json` vs `_meta.json`）：

| 项 | 值 |
| --- | --- |
| source | `https://models.dev/api.json`（两份一致） |
| fetchedAt / fetchDate | `2026-12-20T12:14:11.532Z` / `2026-12-20` |
| providers | 5（openrouter, anthropic, openai, deepseek, google） |
| 模型数 | 实际计数 **396** = `_meta.modelCount` **396** |
| sha256 | 实际 `dc8ae362…f6a163` = `_meta.sha256`（match） |
| 新鲜度 | 0.34 天 < `STALE_AFTER_DAYS=14`（未过期） |
| `catalog-data-v3.js` | 140285 bytes，sha256 `149aa77d2cc9fc9ff658fd78622ff902e752edb2f8b2aa8bf473f9d26d32aca9` |

UI（390×844）：

- 菜单分组计数：`deepseek 3 · openai 16 · anthropic 11 · google 19 · openrouter 222`；展开 anthropic 后 11 行，与分组计数一致。
- 搜索 `claude opus` → 8 行；选 `anthropic/claude-opus-4-5` → chip `Claude Opus 4.5 (latest)`，aria 含完整 key；重开出现「最近使用」1 行。
- 收藏 `openai/gpt-5.1` 后刷新：`data-favorited=true`，「收藏」区 1 行（与最近区按设计去重）。
- 无匹配搜索 `zzzz-no-such-model-21` → `没有匹配的模型`。
- 开发者模式 + 「详情」：`注册表：anthropic✓ · openai✓ · google✓ · openrouter✓ · deepseek✓； 目录快照模型 396 个`。
- 整轮浏览器请求 host 仅 `127.0.0.1:8811`（及空 host 的 blob/data），**models.dev 运行时请求 = 0**。

### 3.5 线上生产（只读）

```console
$ curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' https://agent.stickland.top<path>
```

| 路径 | 结果 |
| --- | --- |
| `/` | HTTP 200 bytes=3249（入口 `assets/wave3-app-DqWKKpuX.js`） |
| `/api/logs/health` | HTTP 200 `{"ok":true,...,"d1":true,"kv":true,"rows":16835,...}` |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |

未部署、未改线上；与 verify20 §2 一致，不重复展开。

## 4. 新问题

**无。** 本轮未发现新的阻断或回归项，未触发 `lane_notify` blocked。

- verify19 已报的新问题 1–5（搜索高亮、未命名会话、提示条遮挡、线上/beta 入口、顶部提示条 6px）仍在飞，非本轮新增，不重复报告。
- 遗留低危（verify17/18/20 已报）：API key 进入 `value`/outerHTML；「去配置」总聚焦 api-key。本轮仅复现，未新增通知。

## 5. 限制

- 7258/7263 的任务正文不可从仓库读取，去重依据是已推送的 verify19/20 报告；若其未推送的结论与本轮选面重叠，以对方最终报告为准。
- 成功 SSE 的上游在 HTTP 边界注入（§3.3(c)）；真实上游路径本轮只覆盖到 502 错误流。

## 6. 结论

| 复验项 | 结论 |
| --- | --- |
| 窄屏几何（360/768、菜单、设置面板、原因行） | PASS（4 视口 0 横向溢出，浮层均在视口内，原因行 0 重叠） |
| 未配 key 发送/流式 | PASS（UI 不可达；强制启用仍不发送；真实 502 流式→error→retry；SSE 成功路径渲染正确；无可见 key 泄露） |
| 模型目录来源 | PASS（396 = meta，sha 一致，未过期，UI 一致，运行时 0 次 models.dev） |
| 本地关键页/接口 | PASS（均为预期 200/404） |
| 线上关键页 | PASS（只读 200，线上=main，beta 未部署属发布节奏） |

- 纯报告，无业务源码改动；只推 `fix/oa-beta-verify21-20261221`，不直推 `main`/`beta`。

OA-BETA-VERIFY21-DONE
