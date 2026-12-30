# GAP-055 收尾报告 · 轮询 vs SSE 取舍 + 语言完整性

- 分支：`migration/colab-20261126`。开工执行 `git fetch origin` + `git checkout migration/colab-20261126`，远端与本地头同为 `a753982`（`git pull --ff-only` 确认已是最新）。
- 上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`。环境里原先没有 `/home/collin/upstream-new-api` 克隆，因此先 `git clone --filter=blob:none https://github.com/QuantumNous/new-api.git` 到 `/work/upstream-new-api`，再 `git checkout 185e1e5` 后只读比对。
- 范围约束：只改 GAP-055 的前端静态资源、其单测和本报告；未改 `src/`、未新增后端端点、未改 `package.json`（`tests/test_gap055_followups.mjs` 原本就在 `test:unit` 链里，保留原位），未触碰其他 GAP 的代码或报告。
- 代码提交：`c6525d2 fix(gap-055): mark dashboard polling as non-streaming and align 7 locales`，已单独 push 到本分支；`git ls-remote` 核对为 `c6525d200b9b5773ad58e5e8249e72242cc54acc`。

## 1. 上游复核：先看有没有可复用的东西，再决定落地方式

搜索命令与结果（上游树内执行）：

```sh
ls web/src/i18n/locales
sed -n '1,80p' web/src/i18n/config.ts      # supportedLngs / fallbackLng
rg -n -i 'ko-kr|\bko\b|한국어' web/src
rg -n -i 'sse|text/event-stream|stream' router/
rg -n 'EventSource|text/event-stream|ReadableStream|getReader\(' web/src
sed -n '355,370p' router/api-router.go
sed -n '1,80p' web/src/features/dashboard/api.ts
```

结论：

1. **上游没有看板 SSE 端点。** `router/api-router.go:361-367` 只有 `GET /api/data`、`/api/data/users`、`/api/data/self`、`/api/data/flow`、`/api/data/flow/self`、`/api/data/perf-metrics/summary`；`router/dashboard.go` 只有计费订阅/用量两个普通 JSON GET。`web/src/features/dashboard/api.ts` 全部是 `api.get(...)`，摘要卡在 `summary-cards.tsx` 用 react-query（`staleTime: 60 * 1000`），没有 `EventSource`。
2. 上游**确实有 SSE**，但都在别的协议上：模型中继流（`relay/helper/common.go:206` 写 `text/event-stream`）、Ollama 拉模型进度（`router/channel-router.go:96`、`controller/channel.go:2468`）、插件自声明的动态 SSE 路由（`router/plugin_router_test.go`）。它们都不是看板数据源，协议与 `/api/data*` 的快照结构无关。
3. **上游没有 ko-KR 语言包。** `web/src/i18n/locales/` 只有 `en.json`、`fr.json`、`ja.json`、`ru.json`、`vi.json`、`zh-TW.json`、`zh.json`；`web/src/i18n/config.ts` 的 `supportedLngs` 是 `['en','zhCN','fr','ru','ja','vi','zhTW']`、`fallbackLng: 'en'`；`web/src/i18n/languages.ts` 的 `INTERFACE_LANGUAGE_OPTIONS` 也是同样 7 项。`web/src` 中唯一与 `ko` 相关的命中是任务插件测试里的语言标签列表和法语 `"100 Ko"` 单位字符串，与界面语言无关。

### 上游 / 本地差异表

| 项目 | 上游 @185e1e5 | 本地（改动后） | 差异与决策 |
| --- | --- | --- | --- |
| 看板数据源 | `GET /api/data*`，按时间窗取 JSON 快照 | 同端点；摘要 10 s 轮询，三张明细表按搜索条件加载一次 | **采用**相同端点契约；未新增路由 |
| 看板流式端点 | 无 SSE/WebSocket 流 | 无服务端流；`dashboard-stream.js` 本地定时 `request()` 后派发 `snapshot` 回调 | **轮询等价实现、非流式**；不虚构上游没有的 SSE 端点 |
| 帧格式 | 仅 `/v1/*` 中继使用 `event:` / `data:` 帧 | `toFrame()` / `parseFrame()` 只做回调负载的 SSE 形状归一化，代码/UI 明示 non-streaming | 保留为格式兼容工具，**不是**线上协议；不作为“已接 SSE”的证据 |
| 刷新机制 | react-query 查询 + 60 s staleTime / 手动 refetch | 10 s 摘要轮询 + 失败退避 20/40/…≤60 s + 立即刷新；明细表不随轮询重建 | 概念采用（定时/手动刷新、无整页刷新），参数按静态站调整 |
| 语言包 | 7 份：`en/zhCN/zhTW/ja/fr/ru/vi` | 7 份同名 JSON，键集完全一致（各 1194 键），无 `ko*.json` | **采用**上游语言集合与 `en` 回退规则 |
| ko-KR | 无；浏览器检测到 ko 会按 `supportedLngs` 回退 | 选择器保留 한국어，`I18n.normalize('ko-KR') === 'en'`，标签永不为空 | **不新增**上游没有的语种；详见第 3 节 |
| 翻译内容覆盖 | 每份 7782 键（React 全站文案） | 每份 1194 键，覆盖本静态站实际使用的字符串；与上游字面相同的 176 键沿用上游译文 | 不整包复制：其余键的上游文案属于未移植的 React 页面；本地键以英文源串 + 中文别名索引 |
| i18n 运行时 | `i18next` + `react-i18next` + `LanguageDetector` | 约 9 KB 原生 `public/js/i18n.js`，预加载 JSON、同步切语言 | **不采用**上游运行时：静态站无 React/打包器（此前 follow-up 已记录同一理由） |
| 主题 | `newapi:theme:v1:mode`，`system` 走 `matchMedia`，`html` 加 `.light/.dark` | 同一存储键兼容读取，另写 `ui-theme`；`html[data-theme]` + `data-theme-pref`，跟随系统变化 | 概念采用、实现适配；主题 preset/字体/圆角控件**不采用**（无 React、超出本任务） |
| 其他开源 SSE 实现 | 中继/Ollama/插件 SSE；前端 `playground.js` 的 `parseSseBuffer` | 未复用 | **不采用**：它们消费的是 `text/event-stream` token 增量，而看板没有这样的服务端流；复用等于凭空造协议 |

## 2. SSE / 轮询决策（二选一）

**决策：轮询等价实现、非流式（poll-equivalent, not SSE）。**

理由：上游 185e1e5 的看板只有 `/api/data*` JSON 查询，没有流式端点；GAP-055 同时禁止改 `src/` 和新增后端端点。因此保留真实端点、用定时器刷新摘要，并把状态文案从 `Streaming updates` 改为 `Polling updates`（`public/js/admin-dashboard.js:125-130`）。`public/js/dashboard-stream.js` 头部明确写出“轮询等价实现、非流式”，并导出 `TRANSPORT='polling'`、`STREAM_MODE='poll-equivalent-not-sse'`，每个流实例也带同样的 `transport` / `mode` 标记（第 19-20、208-209、228-229 行）。代码中没有 `new EventSource`、没有 `fetch()` SSE 路由、没有消费 `text/event-stream`；`toFrame()` 的输出只是回调格式兼容，不会被浏览器当成网络流。失败时保留最后一次好数据、退避重试并可手动刷新——这些是本地适配器的行为，不代表上游协议。

若上游后续新增看板 SSE 端点，应先在 `router/` 与前端 `api.ts` 中确认协议，再替换计时器；本轮不提前发明端点。

## 3. ko-KR 取舍

**结论：不新增 ko-KR 翻译文件。** 上游没有 ko-KR，若本地单独造一份译文就不是“对齐上游”而是引入未核实的新语种；同时不能让韩国语用户看到空标签，所以保留选择器中的 한국어项，`I18n.normalize('ko-KR')` 与 `setLanguage('ko-KR')` 都落到 `en`，`LANGUAGES` 里的 `locale: 'ko-KR'` 只用于浏览器标签回退。7 份本地语言包键集完全相同，新增的轮询文案在 7 语中都有非空值。若上游后来加入 ko 包，再按同一 1189+ 键表补 `public/i18n/ko.json`、加入 `SUPPORTED` 与 `LANGUAGES` 即可；本轮不预置。

## 4. 本轮代码改动

- `public/js/dashboard-stream.js`：显式传输标记与“非流式”注释；行为（10 s 轮询、退避、快照归一化）不变。
- `public/js/admin-dashboard.js`：状态文案改为轮询措辞，避免 UI 暗示真实 SSE。
- `public/i18n/{en,fr,ja,ru,vi,zhCN,zhTW}.json`：各新增 5 个键（`Polling updates`、`Polling paused` 与 3 个中文别名），每份 1189 → 1194 键，仍保持跨语言键集一致；JSON 按原有 `sort_keys=True` / 2 空格格式写回。
- `tests/test_gap055_followups.mjs`：新增 4 项断言（上游 7 语言集合/无 ko 包与 en 回退、7 语键集一致含轮询文案、适配器显式 polling/non-SSE 标记且无 EventSource/fetch SSE、UI 文案不再宣称 streaming）。

## 5. 测试与回测证据

### 前端与单元测试

| 命令 | 结果 |
| --- | --- |
| `grep -c test_gap055_followups.mjs package.json` | `1`，条目位于 `test:unit` 链中（GAP-052 之后、GAP-021 之前） |
| `node tests/test_gap055_followups.mjs` | **17 passed, 0 failed**（原 13 项 + 本轮 4 项） |
| `node tests/test_admin_frontend.mjs` | **36 passed, 0 failed**（离线部分；无死按钮、无内联事件） |
| `find public/js -name '*.js' \| xargs -n1 node --check` | 27 个前端 JS 全部通过；新增测试文件 `node --check` 也通过 |
| `git diff --check` | 通过 |

新增取舍/语言项均有对应测试（第 4 节所列 4 项），不存在“只写报告无测试”的语言项。完整 `npm run test:unit` 链包含大量其他 GAP 的共享 worker 用例，本轮没有改动其文件；前端验收以上面两条直接相关套件 + 全量回测为准。

### 完整回测（同一头基线 → 改动后对比）

为避免污染共享工作区和 `reports/backtest-local.*`，在隔离副本 `/tmp/gap055-final-run` 中准备全新持久化 D1（`schema.sql` → `migrate.py` 的 TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS → `seed.py::build_sql(reset=True)`），使用分支原有 `.dev.vars` 约定的本地 mock 配置（mock GitHub/email、oracle 默认 JWT_SECRET、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、空 `SSRF_ALLOWED_PORTS`），未提交/打印真实凭据。

| 阶段 | 代码 | 端口 / D1 状态目录 | 命令 | 结果 |
| --- | --- | --- | --- | --- |
| 基线留底 | 开工头 `a753982`（改动前） | 8857 / `/tmp/gap055-final-state-c` | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8857 --no-reseed` | **1004/1004 passed, 0 failed, 0 skipped** |
| 改动后 | `c6525d2` | 8858 / `/tmp/gap055-final-state-d` | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8858 --no-reseed` | **1004/1004 passed, 0 failed, 0 skipped** |

- 原始报告分别留在 `/tmp/gap055-final-baseline.json` / `.md` 与 `/tmp/gap055-final-post.json` / `.md`（隔离目录内，不覆盖分支上的 `reports/backtest-local.*`）。
- 基线时间戳 `2026-11-29T14:10:04Z`，改动后 `2026-11-29T14:15:15Z`。两边失败项集合均为空且完全一致；连 1004 个检查项的名称顺序也逐项一致。
- 说明：首次隔离实例漏配 SSRF/mock OAuth 环境变量时得到 880/1004（例如 `port 8856 is not allowed`、GitHub secret 未配置），属于回测环境配置问题；按仓库既有回测约定补齐 `.dev.vars` 后，用全新 D1 重跑的上表两轮才是验收证据。
- 静态资源也由改动后 worker 直接返回 200（`GET /js/dashboard-stream.js` 含 `poll-equivalent-not-sse`），没有只在本地文件里改而漏掉页面加载路径。

## 6. 分批推送与边界

1. 第一批（代码 + 测试）：`c6525d2`，已 `git push origin migration/colab-20261126`，远端头核对一致；推送前 `git pull --rebase origin migration/colab-20261126` 为 “Already up to date”，其他 lane 的提交未被改写。
2. 第二批（本报告）：作为独立的 docs 提交推送。
3. 未做：上游 React 页面/打包器移植、主题 preset、真实 SSE 服务端点、ko-KR 自造译文；这些都在上文差异表/取舍段写明理由。本轮没有修改其他 GAP 的代码或报告。

GAP-055-DONE
