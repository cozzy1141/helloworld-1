# one-agent · 日志系统设计（pi-log v1）

> 目标站点：`https://agent.stickland.top` · Cloudflare Worker `one-agent`
> 基线版本：`a390b850`（version 70，2026-11-15T13:09:18Z）
> 上线版本：`b071450f`（version 72）

---

## 1. 代码拉取与现状分析

### 1.1 如何拿到代码

站点是 Cloudflare Workers Static Assets 应用，没有公开 Git 仓库。通过账户凭据调用 Cloudflare API 完成"拉取"：

| 步骤 | 接口 | 结果 |
|---|---|---|
| 确认域名归属 | `GET /accounts/{acc}/workers/domains` | `agent.stickland.top → one-agent` |
| 列出 Worker | `GET /accounts/{acc}/workers/scripts` | 7 个 Worker，命中 `one-agent`（`has_assets: true`） |
| 读取绑定 | `GET .../workers/scripts/one-agent/settings` | 仅 `ASSETS`；compat date `2025-06-01` |
| 拉取源码 | `GET .../workers/scripts/one-agent/content/v2` | multipart：`index.js` (67.9 KB) + `index.js.map` (83.7 KB) |
| 还原原始源码 | 解析 source map `sourcesContent` | `worker/worker/index.js`，1230 行 |
| 拉取前端产物 | 站点 `/assets/*` | 主 JS 792 KB、CSS 54 KB、`pi-tiktoken.js` 3.4 MB、favicon、`robots.txt` |

全部原始基线保存在 `original/worker/`，可随时回滚。

### 1.2 原系统结构

```
浏览器 SPA ──┬─ /api/proxy     通用上游代理（SSRF 白名单、同源校验、MODEL_LIMITER 限流）
             ├─ /api/github    GitHub 只读代理 + raw/jsdelivr 免限额回退
             ├─ /proxy/pyodide Pyodide 运行时 4 镜像竞速 + 边缘缓存兜底
             ├─ /sandbox       Pyodide / JS Worker 沙箱 HTML（iframe）
             ├─ /preview       产物预览 HTML（iframe sandbox）
             ├─ /container     WebContainer 运行时 HTML（COOP/COEP）
             └─ /*             静态资源（统一注入 CSP / 安全头 / 缓存策略）
```

**现状缺口**：没有任何应用级日志系统。没有结构化事件、没有请求链路 ID、没有错误聚合、没有可查询的历史、没有告警；唯一可观测性是 Cloudflare 平台自带的 Workers Logs（`observability.logs.enabled=true`），只能看到平台级 invocation 记录。

---

## 2. 设计目标与约束

| 目标 | 约束 / 取舍 |
|---|---|
| 全链路可观测 | 不改前端业务代码、不改 CSP 哈希集合（只加同源外部脚本） |
| 零敏感数据落库 | 密钥、Token、Cookie、请求体、URL 查询串一律不入库；IP 单向哈希 |
| 不拖慢主链路 | 日志写入走 `ctx.waitUntil`，失败静默，绝不改变业务响应 |
| 可查询、可聚合 | 用 D1（SQLite）而非 KV：无热点写、支持 SQL 聚合与索引 |
| 可回滚 | 部署前后版本可查；保留一键回滚脚本 |
| 可验证 | 全部逻辑可用历史事件流回放 + 独立 oracle 复算 |

**非目标**：不做分布式追踪后端（Jaeger/Tempo）、不做日志长期归档（Logpush/R2 可在后续接入）、不采集用户会话内容与模型提示词。

---

## 3. 架构

```
                    ┌──────────────────────── 采集层 ────────────────────────┐
浏览器           →  │ pi-logger.js：traceId 注入 / error / unhandledrejection │
(SPA + iframe)      │ 长任务、首屏性能、批量 sendBeacon 上报                  │
                    └──────────────────────┬─────────────────────────────────┘
                                           │ POST /api/logs/ingest（同源 + KV 限流）
Cloudflare Worker   ┌──────────────────────▼─────────────────────────────────┐
one-agent           │ Logger：每请求 1 实例、traceId 透传/生成、子 span、    │
                    │ 事件有界缓冲（20 条）、分级采样、级联脱敏              │
                    │ 埋点：access / proxy / github / pyodide / asset        │
                    └──────────┬───────────────────────────┬─────────────────┘
                               │ console.log(JSON)         │ ctx.waitUntil batch INSERT
                    ┌──────────▼──────────┐     ┌──────────▼──────────────────┐
                    │ Cloudflare Workers  │     │ D1: one-agent-logs          │
                    │ Logs（平台持久化）  │     │ 22 字段 + 6 索引            │
                    └─────────────────────┘     └──────────┬──────────────────┘
                                                           │ 参数化 SQL
                    ┌──────────────── 查询层 ───────────────▼──────────────────┐
                    │ /api/logs/health | /query | /trace | /stats | /ingest   │
                    │ 同源校验 + X-Log-Key（secret）+ KV best-effort 限流     │
                    └──────────────────────┬─────────────────────────────────┘
                                           │
                              /logs.html 日志台（统计卡片 / 告警 / 事件表 / 链路）
```

**双通道**：平台 Workers Logs 保留完整原始事件流（便于 `wrangler tail`、Logpush）；D1 提供应用内结构化查询与聚合。两条通道在 `Logger.flush()` 中顺序执行，任一失败互不影响。

---

## 4. 事件模型

统一 schema（`src/logger.js` 的 `normalizeEvent`），服务端与客户端上报共用：

| 字段 | 说明 |
|---|---|
| `v`, `ts`, `ts_ms` | schema 版本、ISO 时间、毫秒时间戳 |
| `trace_id`, `span_id`, `parent_span_id` | 16 hex 全链路 ID / 8 hex 子 span / 父 span |
| `level` | `debug \| info \| warn \| error` |
| `kind` | `access \| proxy \| github \| pyodide \| asset \| sandbox \| container \| preview \| ingest \| system \| client` |
| `route`, `method`, `status`, `dur_ms` | 请求维度 |
| `msg`, `attrs`, `err` | 消息、脱敏后的结构化属性、脱敏后的异常 |
| `service`, `env`, `colo`, `ray` | 服务 / 环境 / Cloudflare 机房 / Ray ID |
| `client_hash` | `SHA-256(cf-connecting-ip)` 前 16 位，不可逆 |
| `ingest_src` | `edge \| client \| backtest` |
| `ua` | 截断至 160 字符 |

客户端上报会被**强制收敛**：`kind` 仅允许 `client/access/system`，`service/env` 由服务端覆盖，防止伪造边缘事件。

---

## 5. 关键机制

### 5.1 全链路 traceId

- 优先读取请求头 `X-Trace-Id`（严格校验 16–32 位 hex），否则生成 16 hex。
- 响应统一回写 `X-Trace-Id`，前端可据此关联。
- 代理 / GitHub / Pyodide 等内部链路用 `logger.child(kind)` 生成子 span，带 `parent_span_id`。
- `GET /api/logs/trace?traceId=` 按时间顺序还原整条链路。

### 5.2 脱敏（三级）

1. **键名脱敏**：`authorization / cookie / token / api_key / secret / password / ...` 及其模糊匹配一律置 `***`。
2. **值模式脱敏**：`Bearer …`、`sk-…`、`ghp_…`、`cfat_…`、`xox…-…`、URL 中的 `?token=` 等。
3. **级联脱敏**：先从敏感键与已知密钥模式收集字面量集合，再把它们从 `msg`、`err.message`、普通属性值里全部抹掉。

> 回测中曾发现纯文本密码被拼进错误文本导致 57 处泄露，正是靠第 3 级修复并回归通过的。

另加：URL 只保留 `origin + pathname`（查询串整体丢弃）、请求体完全不记录、字符串裁剪 512 字符、`attrs` 上限 4 KB、深度上限 4 层。

### 5.3 采样与有界缓冲

- `error / warn` 100% 采集；`info` 按 `LOG_SAMPLE_RATE`（默认 1）；静态资源按 `LOG_ASSET_SAMPLE_RATE`（默认 0.05）。
- 单请求最多 20 条事件，超出计入 `dropped_events`，防止日志风暴。
- `debug` 默认不输出，`force` 可强制（异常、告警、缓存回退等场景）。

### 5.4 存储

D1 表 `logs`（`schema.sql`）：22 列 + 6 个索引（时间、trace、级别、类型、路由、来源）。写入用 `db.batch()` 批量参数化 INSERT；`GET /api/logs/*` 全部使用 `bind()` 参数化，用户输入仅作为值，不拼接 SQL。

KV `LOG_KV` 仅用于 `ingest` 的 best-effort 频率限制（每 IP 每分钟 30 批），不存日志本身。

### 5.5 查询与告警 API

| 接口 | 方法 | 鉴权 | 用途 |
|---|---|---|---|
| `/api/logs/health` | GET | 同源 | 行数、最近事件时间、采样率、D1/KV 状态 |
| `/api/logs/ingest` | POST | 同源 + KV 限流 | 批量上报（1–50 条，128 KB 上限） |
| `/api/logs/query` | GET | 同源 + `X-Log-Key` | 多维过滤 + 分页（limit ≤ 200） |
| `/api/logs/trace` | GET | 同源 + `X-Log-Key` | 链路还原 |
| `/api/logs/stats` | GET | 同源 + `X-Log-Key` | 分布、P50/P95/P99、错误率、Top 路由、告警 |

告警规则（`computeAlerts`，纯函数，可独立复算）：

| 规则 | 阈值 |
|---|---|
| `error_rate_high` | 样本 ≥ 20 且 error 占比 > 5% |
| `slow_p95` | P95 耗时 > 3000 ms |
| `log_pipeline_issue` | 出现 `kind=system` 事件 |
| `client_error_burst` | 窗口内 4xx > 20 |

---

## 6. 安全设计

- **查询密钥** `LOG_QUERY_KEY` 以 Worker secret 注入，不写入配置文件；比较用常量时间实现。
- 未配置密钥时接口退化为仅同源，配置后必须提供 `X-Log-Key`。
- `ingest` 同源校验 + 字段白名单 + 长度/数量上限 + 跨源拒绝。
- 密钥不在前端持久化（日志台不写 localStorage，只放 URL hash）。
- 所有凭据（`CLOUDFLARE_API_TOKEN`）只从环境变量读取，**代码与配置中无明文**。

---

## 7. 回测方法与结果

「回测」在本项目定义为：**把一段确定性生成的历史事件流（7 天）+ 一段真实 HTTP 请求流，回放到日志管道，用独立于被测代码的 oracle 复算期望值，逐项比对**。

| 段落 | 内容 |
|---|---|
| A 历史回放 | 400 条 / 7 天事件，覆盖正常流量、4xx/5xx、慢请求、代理拒绝、客户端异常、含密事件；108 条事件注入敏感明文 |
| B 真实请求流 | 11 条静态/页面路径 + 5 条 `/api/proxy` 契约回归 + GitHub 白名单 + 同一 traceId 链路聚合 |
| C 安全边界 | 跨源、非法 JSON、超批量、SQL 注入参数、非法 traceId、limit 夹取 |

oracle 独立复算：level/kind 分布、5xx/4xx、P50/P95/P99、告警规则集合、过滤结果、多 span 链路完整性、敏感明文零泄露。

**结果**：本地 `54/54` 通过；线上 `33/33` 通过。报告见 `reports/backtest-local.md` 与 `reports/backtest-online.md`。

---

## 8. 部署与回滚

- 部署基线保持不变：`compatibility_date=2025-06-01`、`assets.run_worker_first=true`（线上原配置 `serve_directly:false / raw_run_worker_first:true / base_path:"/"`）。
- Cloudflare 静态资源按内容寻址：本次仅上传 4 个新增/修改文件，原有 5 个文件自动复用，无丢失风险。
- 新增绑定：D1 `one-agent-logs`、KV `one-agent-logs-buffer`、3 个 vars、1 个 secret。
- 回滚点 `a390b850` 记录于 `.secrets/rollback-version.txt`，`scripts/rollback.sh` 可一键切回。

---

## 9. 已知限制与后续演进

| 限制 | 演进方向 |
|---|---|
| D1 单库写入量受免费额度约束（10 万写/日） | 接入 Analytics Engine 承接高基数事件，D1 只留错误与聚合 |
| 无长期归档与保留策略 | 定时 Worker 按 `ts_ms` 归档到 R2 / Logpush，压缩冷数据 |
| 告警仅"查询时计算"，不主动推送 | 加 scheduled Worker + Webhook / 邮件 |
| 平台日志实时订阅在本环境未能建立 WebSocket 会话 | 走 Cloudflare Workers Logs 查询 API 或 Logpush |
| 前端 SDK 采样 10% info | 按用户设置动态调整，支持服务端下发采样率 |
