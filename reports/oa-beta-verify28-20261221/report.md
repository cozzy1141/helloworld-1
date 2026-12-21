# OA-BETA-VERIFY28 — one-agent beta 复验第 28 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify28-20261221` · marker `OA-BETA-VERIFY28-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify28-20261221`（含 1 处小修复 + 回归测试 + 本报告；不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify28-20261221`（唯一后缀 `verify28-20261221`；经 broker remote 独立 clone，非共享 checkout）
- **Session tmp**: `/tmp/lane-oa-beta-verify28-20261221/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `9efa393d72f7`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`）
- **main（对照）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 真实浏览器/API 冒烟；发现 1 个小缺陷并在本分支修复 + 回归测试。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `9efa393d72f7`，非 `hcss-ecs-47d5`；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在；`/work/one-agent` 与隔离目录均为 git checkout |
| 磁盘 | `df -h /work`：overlay 108G，可用 **107G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；本次未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| clone 合规 | 直接经 broker URL `git clone --branch beta`；未匿名克隆私仓，未直连 GitHub 认证重试 |

## 1. Beta head 与在飞任务

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- verify27 未在本仓留下分支/报告（`git branch -r | grep verify27` 为空）；任务说明其 `7312` 在飞。本 lane 未触碰其分支/工作区，核验期间 beta 头未变。

## 2. 本轮选面：日志台（logs.html + pi-log-viewer.js + /api/logs/*）

选择理由：

- verify14–26 对日志页只做过入口/关键页冒烟（`/logs.html` 200、`/api/logs/query` 200）；`reports/` 中 `pi-log-viewer.js` 只出现在资产存在性审计里，**没有真实浏览器交互**（筛选、trace 展开、自动刷新、401 处理）。
- 该面同时具备真浏览器 UI 与真实 API（`/api/logs/stats|query|trace`），适合做端到端冒烟。

## 3. 真启动与 API 冒烟

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify28-20261221/wrangler-state --file schema.sql -y   # rc=0
$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8842 \
    --persist-to /tmp/lane-oa-beta-verify28-20261221/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8842
```

用真实 ingest 写入 23 条事件（含 1 条明确带 `parentSpanId=00000001`），再查询：

```console
$ curl -s -H "X-Log-Key: <local test key>" "http://127.0.0.1:8842/api/logs/stats?window=7d"
{"ok":true,...,"total":23,"by_level":{"error":4,"info":18,"warn":1},
 "p50_ms":150,"p95_ms":267,"p99_ms":280,"error_rate":0.1739,
 "alerts":[{"rule":"error_rate_high",...},{"rule":"log_pipeline_issue",...}]}

$ curl -s -H "X-Log-Key: <local test key>" "http://127.0.0.1:8842/api/logs/query?limit=5&from=0&to=9999999999999"
{"ok":true,...,"total":23,"events":[...]}

$ curl -s -H "X-Log-Key: <local test key>" \
    "http://127.0.0.1:8842/api/logs/trace?traceId=a1b2c3d4e5f60718293a4b5c6d7e8f90"
{"ok":true,"traceId":"a1b2…f90","count":5,"rootSpans":5,"events":[...]}   # ← 缺陷证据：5/5 全是 root

$ curl -s -o /dev/null -w '%{http_code}\n' -H 'X-Log-Key: bad' "http://127.0.0.1:8842/api/logs/stats?window=7d"   # 401
$ curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:8842/api/logs/stats?window=7d"                       # 401
```

## 4. 真浏览器冒烟（Playwright Chromium headless）

```console
$ cd /tmp/lane-oa-beta-verify28-20261221/browser-tools
$ npm install playwright --no-audit --no-fund --cache /tmp/lane-oa-beta-verify28-20261221/npm-cache   # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify28-20261221/ms-playwright \
    npx playwright install chromium-headless-shell                                                   # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify28-20261221/ms-playwright node logs-smoke.mjs
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify28-20261221/ms-playwright node logs-smoke2.mjs
```

结果原文摘录：

| 模块 | 真调用结果 |
| --- | --- |
| 页面标题 | `one agent · 日志台` |
| 错误 key / 空 key | `Log Key 无效（401）` / `请先填写 Log Key` |
| 正确 key | `OK · 28 条 · 21:57:28`；卡片 `事件总数 28`、`error 占比 17.9%`、`5xx/4xx 5/4`、`P50/P95/P99 111/267/280 ms`、`Top 路由 /api/proxy`、`告警 2` |
| 告警区 | `[critical] error_rate_high …`、`[warning] log_pipeline_issue …` |
| level=error 筛选 | `OK · 5 条`，5 行全为 `error` |
| route=/api/proxy 筛选 | 8 行，路由列全为 `/api/proxy` |
| trace 展开 | 点击 5 事件 trace：`traceId=a1b2… · 5 个事件`，含 `seed warn in trace` / `seed client in trace` |
| 自动刷新 | `自动刷新：开` → 等待 15s → 状态行 `查询中…` 变为 `OK · 25 条 · 21:49:27` → `自动刷新：关` |
| 控制台 | 无 pageerror；唯一 console error 是故意用错 key 触发的 `401 (Unauthorized)` 资源错误 |

结论：日志台浏览器交互 **PASS**。

## 5. 发现并修复的小缺陷：客户端 `parentSpanId` 在 ingest 被丢弃

**现象**：`src/log-api.js` 的 `handleIngest` 把 `traceId`/`spanId` 传给 `normalizeEvent`，却漏传 `parentSpanId`。`normalizeEvent` 本身支持该字段（`src/logger.js:130`），`/api/logs/trace` 也用 `parent_span_id` 计算 `rootSpans`。因此客户端带父 span 的事件入库后全部变成 root（上节 `rootSpans=5/5`）。

**修复**（本分支，1 行）：

```diff
       traceId: item.traceId,
       spanId: item.spanId,
+      parentSpanId: item.parentSpanId,
       durMs: item.durMs,
```

**回归测试**：`tests/oa_logs_ingest_span_20261221.test.ts`（recording D1 mock 走 `handleLogsApi`，断言 `parent_span_id` 真的进入 INSERT 值）。

**修复后真 API 复验**（wrangler 热重载后写入 root `11111111` + child `22222222(parent=11111111)`）：

```console
$ curl -s -H "X-Log-Key: <local test key>" \
    "http://127.0.0.1:8842/api/logs/trace?traceId=ffffffffffffffffffffffffffffffff"
count 2 rootSpans 1
11111111 parent= None info root span
22222222 parent= 11111111 error child span
```

## 6. 回归与构建门

```console
$ node eval/runner.mjs --mode reference
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS

$ OUT=/tmp/lane-oa-beta-verify28-20261221/full-suite-build bash tests/run_oa_wave3_full_suite.sh
# 修复前基线
# tests 693   # pass 692   # fail 0   # skipped 1

$ OUT=/tmp/lane-oa-beta-verify28-20261221/full-suite-build2 bash tests/run_oa_wave3_full_suite.sh
# 修复 + 新回归测试后
ok 322 - logs ingest preserves parentSpanId in the D1 insert
# tests 694   # pass 693   # fail 0   # skipped 1

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3

$ npm run typecheck:app
tsc -p tsconfig.app.json   # rc=0
```

## 7. 新问题

**无未解决新问题。**

- 本轮唯一新发现（ingest 丢弃 `parentSpanId`）已在本分支修复并加回归测试。
- 未发现其它阻断/回归；未触发 `lane_notify` blocked/milestone。
- 既有、非本轮新增的记录（不展开）：搜索模糊高亮错位、同名未命名会话不可区分、窄屏 toast 遮挡、线上入口仍为 main 而 beta 未部署（verify19/22 已报）；verify22/24/25 纯报告分支未合入 beta（已结算，非产品缺陷）。

## 8. 结算节（附冒烟节）

| 模块 | 确切命令 | 结果原文脱敏 |
| --- | --- | --- |
| 日志 API（真启动） | `wrangler dev --local --ip 127.0.0.1 --port 8842 --persist-to /tmp/lane-oa-beta-verify28-20261221/wrangler-state`；`curl /api/logs/{stats,query,trace}` | `Ready on http://127.0.0.1:8842`；stats `total=23`、`alerts=2`；query `total=23`；trace `count=5`；错误/缺失 key 均 `401` |
| 日志台真浏览器 | `PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify28-20261221/ms-playwright node logs-smoke.mjs`、`node logs-smoke2.mjs` | 标题 `one agent · 日志台`；401/空 key 提示正确；卡片/告警/level/route 筛选/trace 展开/自动刷新全部通过；无 pageerror |
| 缺陷修复 + 真 API 复验 | `src/log-api.js` 传入 `parentSpanId`；重新 ingest 后 `curl /api/logs/trace?traceId=ffff…` | 修复前 `count=5 rootSpans=5`；修复后 `count=2 rootSpans=1`，child `parent=11111111` |
| 回归测试 | `OUT=… bash tests/run_oa_wave3_full_suite.sh` | `ok 322 - logs ingest preserves parentSpanId in the D1 insert`；`tests 694 pass 693 fail 0 skipped 1` |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，gate PASS |
| 构建/类型 | `bash scripts/build-wave3-release.sh --check`；`npm run typecheck:app` | bundle fresh `wave3-app-oImO4-4a.js` sha256 `a1740502…a4d3`；tsc rc=0 |
| 新问题节 | - | **无未解决新问题**（1 个已修复） |

## 9. 结论

- **Gate0**: PASS（`/work`、隔离 checkout、broker rewrite、cred helper 正面核验；hostname 仅记录）。
- **Beta head**: PASS（`9805abe29ee16422041de06068a23cda15596217`，核验期间未变）。
- **未覆盖面**: 日志台/日志 API 真浏览器 + 真 API 冒烟 PASS。
- **小缺陷**: ingest 丢弃 `parentSpanId` → 已修复、已加回归测试、已真 API 复验。
- **回归**: eval 50/50；全量 TS 套件 694 tests / 693 pass / 1 skipped / 0 fail。
- **改动范围**: `src/log-api.js`（1 行）、`tests/oa_logs_ingest_span_20261221.test.ts`、本报告；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY28-DONE
