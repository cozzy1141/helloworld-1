# OA-BETA-VERIFY18 — one-agent beta 线上/本地复验（2026-12-21）

- **Task**: `fix/oa-beta-verify18-20261221` · marker `OA-BETA-VERIFY18-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify18-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify18-1220-28854`（唯一后缀 `verify18-1220-28854`；由租约已 provision 的 `/work/one-agent` 复制，非共享 checkout）
- **Session tmp**: `/tmp/lane-oa-beta-verify18-28854/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `df1222a97c47`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`（`git ls-remote origin refs/heads/beta`，复验前后一致）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/one-agent-verify18-1220-28854` created | PASS |
| Target repo | `git rev-parse --show-toplevel` = `/work/one-agent-verify18-1220-28854` | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite；`/tmp/.gitconfig`） | PASS |
| Credentials | `credential.helper=!cred-git-helper`，`/usr/local/bin/cred-git-helper` 存在；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**103G available**（≥20G） | PASS |
| hostname | `df1222a97c47`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. Beta head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- 隔离 checkout `git fetch origin beta` 后 `git rev-parse HEAD` = `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`，与 `ls-remote` 一致。
- beta 头是 `Merge branch 'fix/cleanup-oa17-20261221' into beta`；相对 verify17 基线 `a33a38c4` 只有两份报告变更（`reports/cleanup-oa17-20261221/report.md`、`reports/oa-beta-verify17-20261221.md`），**无产品源码 delta**。
- beta 的 live 入口为 `public/index.html` → `/assets/wave3-app-oImO4-4a.js`（`f9bdccd chore(release): switch live entry to wave3-app-oImO4-4a.js`）；main 仍为 `wave3-app-DqWKKpuX.js`。

## 2. 本轮选面

按任务复验五个面，全部在 beta 头的隔离 checkout + 真启动上执行：

1. **关键页**：静态入口/资产/API 路由真请求。
2. **金库入口**：UI 文本与 live bundle 残留。
3. **删除确认**：二次确认、取消、删除、撤销。
4. **未配 key 提示**：唯一提示、三种缺失组合、「去配置」落点、真发一轮失败路径。
5. **模型目录来源**：快照计数/sha/来源、UI 计数、运行时是否请求 models.dev、选择/收藏/最近。

## 3. 环境与真启动

```console
$ cp -a /work/one-agent /work/one-agent-verify18-1220-28854
$ cd /work/one-agent-verify18-1220-28854 && git fetch origin beta && git checkout -B verify18-work FETCH_HEAD
$ npm ci --no-audit --no-fund --cache /tmp/lane-oa-beta-verify18-28854/npm-cache
(rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify18-28854/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8796 \
    --persist-to /tmp/lane-oa-beta-verify18-28854/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8796

$ cd /tmp/lane-oa-beta-verify18-28854/browser-tools && npm i playwright@1.66.1
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify18-28854/ms-playwright npx playwright install chromium
Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260) downloaded
```

**模块**: `one-agent` Wave3 Web 应用（beta 已提交的 `public/` live assets）+ 真实本地 Worker + Playwright Chromium headless。

## 4. 冒烟（确切命令 + 结果原文脱敏）

### 4.1 关键页 / 接口（HTTP 真请求）

```console
$ for p in <paths>; do curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8796$p"; done
```

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200 bytes=3249 |
| `/assets/wave3-app-oImO4-4a.js`（beta live 入口） | HTTP 200 bytes=6728798 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/logs.html` | HTTP 200 bytes=4550 |
| `/robots.txt` | HTTP 200 bytes=1248 |
| `/favicon.1e6bda1f.ico` | HTTP 200 bytes=139538 |
| `/api/mcp/_servers` | HTTP 200 `{"serverCount":0,"origin":"default"}` |
| `/api/logs/health` | HTTP 200 `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}` |
| `/api/logs/query`（本地无 LOG_QUERY_KEY，退化为同源） | HTTP 200 `{"ok":true,"schema":1,...,"total":24,"events":[...]}` |
| `/api/definitely-not-a-route` | HTTP 404 `{"error":{"message":"not found"}}` |

### 4.2 金库入口

```console
$ for s in 金库 vault VAULT 解锁; do printf '%s: ' "$s"; grep -o -i "$s" public/assets/wave3-app-oImO4-4a.js | wc -l; done
金库: 0
vault: 0
VAULT: 0
解锁: 0
```

- 浏览器 `document.body.innerText` 匹配 `/金库|vault|解锁/gi`：`[]`。
- `src/app` / `src/ui` / `public/index.html` 仅 `src/app/error-plain.ts:5,18` 两行历史注释提到 vault，无 UI 入口。

### 4.3 未配 key 提示

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify18-28854/ms-playwright node verify18.mjs   (rc=0)
$ ... node verify18b.mjs  (rc=0)
```

- 全新会话：`.oa-composer-shell` 内含「未配置」的文本节点**恰好 1 个**：`未配置网关地址和 API key`；composer 禁用，占位符 `输入任务`。
- 仅缺 key：`未配置 API key · 去配置`；仅缺网关：`未配置网关地址 · 去配置`。
- 点「去配置」：右面板打开，`document.activeElement` = `INPUT[data-testid="api-key"]`，class 含 `oa-field-attention`（两种缺失组合均是 api-key，见 §5）。
- 填入网关+key 后：reason 行消失，textarea 可用，`settings-status` = `已就绪`。
- 真发一轮（网关 `https://example.invalid/v1` + 占位 key，Enter）：

```text
generation state: error
generation status (sr-only): 502: {"message":"upstream fetch failed: internal error; reference = <redacted>"}
retry button: 1
key in visible body text: false
console: Failed to load resource: the server responded with a status of 502 (Bad Gateway)
```

### 4.4 删除确认（真会话行）

```text
rowCountBefore: 1
recent-more-0 → data-open: true
recent-delete-0 → confirm visible: true, cancel visible: true
cancel → row count: 1（未删除）
recent-delete-0 → 确认删除 → row count: 0
toast: 已删除会话「smoke round18」 撤销
撤销 → row count: 1（恢复）
```

### 4.5 模型目录来源

```console
$ python3 -c '<compare src/providers/models.dev.json with _meta.json>'
{'source': 'https://models.dev/api.json', 'fetchedAt': '2026-12-20T12:14:11.532Z',
 'providers': 5, 'providerIds': ['openrouter','anthropic','openai','deepseek','google'],
 'parsedCount': 396, 'metaCount': 396, 'shaMatch': True}
```

- `_meta.json` sha256 = `dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163`，与实际文件一致；`fetchDate` 2026-12-20，未超 `STALE_AFTER_DAYS=14`。
- 开发者模式详情：`注册表：anthropic✓ · openai✓ · google✓ · openrouter✓ · deepseek✓； 目录快照模型 396 个`；`tokens 上限 2000000`。
- 整轮浏览器请求 host 仅 `127.0.0.1:8796` 与 `blob:`，**models.dev 请求 = 0**。
- 选择器：5 个 provider section；搜索 `claude opus` 得 8 行；点选 `anthropic/claude-opus-4-5` 后 chip=`Claude Opus 4.5 (latest)`，aria 含完整 key；重开出现「最近」区；收藏后刷新仍保留（`Claude Opus 4.5 (latest)`）；无匹配搜索显示 `没有匹配的模型`。
- 320×568 视口：`scrollWidth=320 / clientWidth=320 / bodyScrollWidth=320`，无横向溢出。

### 4.6 bundle 新鲜度

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 1m 5s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
PIPE_RC=0
```

### 4.7 线上生产（只读）

```console
$ curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' https://agent.stickland.top<path>
```

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200 bytes=3249 |
| `/api/logs/health` | HTTP 200 `{"ok":true,...,"d1":true,"kv":true,...,"rows":16799,...}` |
| `/assets/wave3-app-DqWKKpuX.js` | HTTP 200 bytes=6726971 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |

- 线上入口 `wave3-app-DqWKKpuX.js` 与 **main** 的 `public/index.html` 一致；beta 的 `oImO4-4a` 尚未部署（beta 领先 main，属发布节奏，不是缺陷）。
- 本次未部署、未改线上。

## 5. 遗留问题（非本轮新，verify17 已报，beta 头仍在）

1. **[低] API key 明文进入 `value` 属性 / outerHTML。** `src/app/wave3-app.tsx` 注释称该输入框 “Deliberately uncontrolled”，实际仍传 `value={settings.apiKey}`；实测 `valueAttr="sk-...-test"`、`outerHTML`/`documentElement.outerHTML` 均含明文。仅本机同源可见，且 key 按设计存于 localStorage，故低危；但 DOM 快照/错误上报会带出明文。建议改非受控或更新注释与威胁模型。
2. **[低] 「去配置」总是聚焦 API key。** 仅缺网关时提示为 `未配置网关地址 · 去配置`，点击后 activeElement 仍是 `api-key` 而非 `gateway-base`。建议按缺失字段决定焦点。

两条均为 verify17 已 `lane_notify` 的同一问题复现，未新增通知。

## 6. 新问题

**无。** 本轮未发现新的阻断或回归项。

## 7. 结论

- **Beta head**: PASS（`2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`，复验前后一致）。
- **关键页/接口**: PASS（静态入口、关键资产、MCP/日志 API 真请求均符合预期）。
- **金库入口**: PASS（UI 0 命中，live bundle 0 残留）。
- **删除确认**: PASS（确认/取消/删除/撤销全链路）。
- **未配 key 提示**: PASS（唯一提示、三种组合、失败路径友好且不泄露 key）。
- **模型目录来源**: PASS（396 个、sha256 一致、UI 一致、运行时 0 次 models.dev 请求）。
- **bundle 新鲜度**: PASS（`--check` rc=0）。
- **线上生产**: PASS（agent.stickland.top 关键页与日志健康检查 200；线上=main，beta 未部署属正常节奏）。
- **改动**: 纯验证报告，无业务源码改动；不直推 `main`/`beta`。

OA-BETA-VERIFY18-DONE
