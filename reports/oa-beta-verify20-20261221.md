# OA-BETA-VERIFY20 — one-agent beta 复验第 20 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify20-20261221` · marker `OA-BETA-VERIFY20-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify20-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-lane-oa-beta-verify20-done-0333`（唯一后缀 `0333`；经 broker `insteadOf` 克隆）
- **Session tmp**: `/tmp/lane-oa-beta-verify20-done-0333/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `2211e8101c33`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`（`git ls-remote origin refs/heads/beta`，复验前后一致）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/one-agent-lane-oa-beta-verify20-done-0333` | PASS |
| Target repo | `git rev-parse --show-toplevel` = isolation dir | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite） | PASS |
| Credentials | `credential.helper=!cred-git-helper`，能力经 broker；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**107G available**（≥20G） | PASS |
| hostname | `2211e8101c33`；仅作现场记录，不作沙箱证明 | N/A |

> 会话迁移说明：上一租约传输中断，恢复快照中的 `work.patch` / `untracked.txt` 均为 0 字节（无可重建内容），故按磁盘现状重新克隆并按原计划继续。未强 apply 旧快照。

## 1. Beta head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main

$ git log --oneline -2 beta
2fe872b Merge branch 'fix/cleanup-oa17-20261221' into beta
b75691f Merge branch 'fix/oa-beta-verify17-20261221' into beta
```

- beta 头与 verify18 记录一致（`2fe872b`），本轮复验前后未前进。
- live 入口：beta `public/index.html` → `/assets/wave3-app-oImO4-4a.js`；main → `/assets/wave3-app-DqWKKpuX.js`。
- beta 相对 main 的产品 delta：composer 占位符中性化（未配置时不再重复 blocker 文案）+ 模型目录快照刷新（`_meta.json` 396 个，fetchDate 2026-12-20）+ 对应 wave3 bundle。
- 目录快照一致性：

```console
$ node -e '<sha256(models.dev.json) vs _meta.json>'
{"metaCount":396,"metaSha":"dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163",
 "actualSha":"dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163",
 "shaMatch":true,"fetchDate":"2026-12-20","source":"https://models.dev/api.json"}
```

## 2. 线上关键页（生产只读，未部署、未改动）

```console
$ for p in / /logs.html /assets/wave3-app-DqWKKpuX.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /api/logs/health /api/mcp/_servers; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "https://agent.stickland.top$p"; done
```

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200 bytes=3249 |
| `/logs.html` | HTTP 200 bytes=4550 |
| `/assets/wave3-app-DqWKKpuX.js`（线上入口） | HTTP 200 bytes=6726971 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/favicon.1e6bda1f.ico` | HTTP 200 bytes=139538 |
| `/api/logs/health` | HTTP 200 `{"ok":true,"service":"one-agent-logs","schema":1,"ts":"2026-12-20T20:00:58.461Z","d1":true,"kv":true,"query_key_required":true,"sample_rate":1,"asset_sample_rate":0.05,"rows":16823,"last_event_ms":1797796858358,"last_event_age_s":0}` |
| `/api/mcp/_servers` | HTTP 200 `{"serverCount":2,"origin":"kv"}` |

- 线上 `index.html` 入口：`<script type="module" crossorigin src="/assets/wave3-app-DqWKKpuX.js"></script>`，与 **main** 一致；beta 的 `oImO4-4a` 尚未部署，属发布节奏，不是缺陷。
- `/robots.txt`：线上 200/4507 字节，比仓库文件（1248 字节，main/beta 相同）多出的是 Cloudflare 边缘注入的 Managed content 段；不是代码差异。

## 3. 本地真启动

```console
$ npm ci --no-audit --no-fund --cache /tmp/lane-oa-beta-verify20-done-0333/npm-cache
RC=0

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify20-done-0333/wrangler-state --file schema.sql -y
（D1 执行结果 JSON；rc=0）

$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8797 \
    --persist-to /tmp/lane-oa-beta-verify20-done-0333/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8797
```

**模块**: `one-agent` Wave3 Web 应用（beta 已提交的 `public/` live assets）+ 真实本地 Worker（workerd）+ Playwright Chromium headless。

## 4. 冒烟（确切命令 + 结果原文）

### 4.1 本地 Worker 关键页 / 接口（HTTP 真请求）

```console
$ for p in / /logs.html /assets/wave3-app-oImO4-4a.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /robots.txt \
           /api/mcp/_servers /api/logs/health /api/logs/query /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8797$p"; done
```

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-oImO4-4a.js             HTTP 200 bytes=6728798
/assets/pi-logger-c5fd8d090d.js           HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                     HTTP 200 bytes=139538
/robots.txt                              HTTP 200 bytes=1248
/api/mcp/_servers                        HTTP 200 bytes=36
/api/logs/health                         HTTP 200 bytes=229
/api/logs/query                          HTTP 200 bytes=1389
/api/definitely-not-a-route              HTTP 404 bytes=33
```

响应体（节选原文）：

```text
/api/mcp/_servers: {"serverCount":0,"origin":"default"}
/api/logs/health:  {"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":false,...}
/api/logs/query:   {"ok":true,"schema":1,...,"total":3,"events":[...]}
/api/definitely-not-a-route: {"error":{"message":"not found"}}
```

### 4.2 真浏览器 UI 冒烟

```console
$ cd /tmp/lane-oa-beta-verify20-done-0333/browser-tools
$ npm i playwright@1.66.1
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify20-done-0333/ms-playwright npx playwright install chromium
Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260) downloaded
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify20-done-0333/ms-playwright node oa20.mjs
RC=0
```

`oa20.mjs` 输出原文：

```json
{
  "base": "http://127.0.0.1:8797",
  "initial": {
    "title": "one-agent",
    "composerPlaceholder": "输入任务",
    "composerDisabled": true,
    "reasonText": "未配置网关地址和 API key · 去配置",
    "unconfiguredTextNodes": [
      "未配置网关地址和 API key"
    ],
    "vaultHits": [],
    "hasApiKeyInput": true,
    "hasGatewayInput": true
  },
  "modelMenu": {
    "rect": { "x": 167, "y": 424, "w": 360, "h": 316 },
    "sections": [ "model-list", "model-auto-pin" ],
    "rows": 2,
    "search": true
  },
  "modelSearch": {
    "rows": 8,
    "first": "anthropic/claude-opus-4-5"
  },
  "afterConfigClick": {
    "activeTestId": "api-key",
    "activeTag": "INPUT",
    "attentionClass": "oa-field-attention"
  },
  "ready": {
    "placeholder": "输入任务，Enter 发送，Shift+Enter 换行",
    "disabled": false,
    "reasonPresent": false,
    "status": null
  },
  "narrow": {
    "docScrollWidth": 320,
    "docClientWidth": 320,
    "bodyScrollWidth": 320,
    "menu": { "x": 10, "y": 196, "w": 300, "h": 316 },
    "menuInViewport": true
  },
  "requestHosts": [ "", "127.0.0.1:8797" ],
  "modelsDevRequests": [],
  "consoleErrors": []
}
```

要点：未配置时占位符为中性 `输入任务`（beta delta 生效），`.oa-composer-shell` 内「未配置」文本节点恰好 1 个，reason 行独占 blocker 文案；金库/vault/解锁 0 命中；模型搜索 `claude opus` 得 8 行；「去配置」聚焦 `api-key` 并加 `oa-field-attention`；填齐后占位符恢复 Enter 提示且 reason 行消失；320×568 无横向溢出、菜单在视口内；整轮请求 host 仅本地，**models.dev 请求 = 0**；无 console error。

### 4.3 评测集回归（项目标准冒烟）

```console
$ node eval/runner.mjs --mode reference
repo report: not written (default; pass --write to update eval/*.json)
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
report: /tmp/.pi/agent/sessions/tmp/oa-eval-reference-vI3JDa/report.reference.json
regression gate (Tier A 10/10 + Tier B 40/40): PASS
```

### 4.4 live bundle 新鲜度

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 59.95s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
PIPE_RC=0
```

## 5. 新问题

**无。** 本轮未发现新的阻断或回归项。

- 遗留低危（verify17/18 已报，非本轮新增，未重复通知）：
  1. API key 明文进入输入框 `value` 属性 / outerHTML（`src/app/wave3-app.tsx:2636` `value={settings.apiKey}`，与“Deliberately uncontrolled”注释不符）。
  2. 「去配置」总是聚焦 API key（`src/app/wave3-app.tsx:1553` `focusApiKey`），即使只缺网关；本轮实测两缺失时 activeElement 仍为 `api-key`。
- 无 blocked 级问题；未触发 `lane_notify` blocked。

## 6. 结论

- **Beta head**: PASS（`2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`，复验前后一致）。
- **线上关键页**: PASS（入口/日志页/关键资产/日志健康/MCP 列表均 200；线上入口=main，beta 未部署属发布节奏）。
- **本地真启动关键页**: PASS（静态入口、live bundle、catalog、favicon、robots、MCP/日志 API 均符合预期；未知路由 404）。
- **UI 冒烟**: PASS（占位符中性、唯一提示、模型搜索、去配置焦点、320px 无溢出、0 次 models.dev、无 console error）。
- **评测回归**: PASS（reference 50/50，回归门 PASS）。
- **bundle 新鲜度**: PASS（`--check` rc=0，sha256 `a1740502…a4d3`）。
- **新问题**: 无。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY20-DONE
