# Iteration 031 — 日志字段扩展收尾（GAP-031）

## 结论

- 队列审计把 GAP-031 判为 PARTIAL：`schema.sql` / `scripts/migrate.py` / `src/log_fields.js` 已有四字段设施，但 `tests/test_gap031_log_fields.mjs` 未挂进 `package.json` 的 `test:unit`，且后来落地的 `/v1/realtime` WebSocket 计费调用点漏写四字段。
- 本轮补齐这两点：新提交 `568456d8ca59e8622fa195fcc08e63ab444e8d35` 已 checkpoint 推送并核对远端头；测试 12/12 通过；隔离全新 D1 回测 **1004/1004**，同步基线（同一环境、同一配置、父提交 `e812c18`）同为 **1004/1004**，失败集合均为空 → 零新增回归。
- 核心实现仍是先前已合入的 `a825a83`（DDL/迁移/写入/读侧）；本轮是把审计指出的 PARTIAL 项真正做完，不重写既有实现。

## Step 0 / 并发安全

- `/work/newapi` 是完整 git 仓库（`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 均存在），无需 clone。
- 开工前本地与远端均为 `e812c18`；`git pull --ff-only origin migration/colab-20261126` → `Already up to date`。
- 远端分支列表、`git log --all --grep=031` 与 `/tmp/.pi/agent/sessions/*.jsonl` 转录检索：没有第二个会话在做 GAP-031；同期的 GAP-024/001/007/056/032-033 会话只读取过队列文本。
- 共享工作树中其他会话的未提交改动（`src/index.js`、`schema.sql`、`wrangler.toml`、报告、新增模块等）未 stage、未覆盖。checkpoint 提交只含 `package.json`、`src/realtime_ws.js`、`tests/test_gap031_log_fields.mjs`；本轮报告提交只含报告文件。push 前按约定 `git pull --rebase`（autostash 保护他人未提交改动），无 force push。

## 上游源码对照（QuantumNous/new-api @ `185e1e5`）

按基准 commit `185e1e51a0110b09098f466cebbdf4633cea2855` 直接取源码核对：

- `model/log.go:58-79` — `Log` 结构体：`UseTime int json:"use_time" default:0`、`IsStream bool json:"is_stream"`、`Ip string json:"ip" index;default:''`、`Other string json:"other"`。
- `model/log.go:340-387` — `RecordConsumeLog`：`UseTime: params.UseTimeSeconds` 是 Unix 秒差，`IsStream: params.IsStream` 是 bool，`Other: other.JSONString()` 是 JSON 字符串；IP 仅在 `GetUserSetting(userId, false).RecordIpLog` 为真时取 `c.ClientIP()`，否则空串。`RecordErrorLog`（279-318）同语义。
- 本地语义对齐：`src/log_fields.js:elapsedSeconds()` 以起始Unix秒算耗时，`is_stream` 以 D1 `INTEGER 0/1` 存储并在 `logView()` 投影为 JSON bool，`ip` 复用现有 `record_ip_log` 隐私开关，`other` 归一为有界 JSON object；`schema.sql` 四列均带旧行安全默认值，`scripts/migrate.py` 用四条幂等 ALTER + `idx_logs_ip`。
- 差异：上游 GORM `AutoMigrate` 不适用 Cloudflare D1；新版上游的 `other.public` / `other.admin_info` 分层晚于基准 commit，本轮保持扁平线格式兼容。

## 可复用方案检索与取舍

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 上游 `model/log.go` 的 `RecordConsumeLog` / `RecordErrorLog` | **采用** | 就是本 gap 的目标语义（字段类型、耗时单位、IP 门控、other JSON 化）。 |
| `scripts/migrate.py` 既有 `(table, column, DDL)` 幂等迁移器 | **采用** | 与 `schema.sql` 共用一份列定义，旧行自动获得默认值；无需引入 GORM AutoMigrate。 |
| 仓库已有的 `src/ip_acl.js::clientIpFromRequest()` | **采用** | 正确处理 `CF-Connecting-IP` / `X-Forwarded-For` 与可信代理；新增 `request-ip` / `ipware` 等依赖既重复又把可伪造头误当真实 IP。 |
| 新版上游 `other.public` / `other.admin_info` 嵌套结构 | **不采用** | 基准 commit 的 `other` 是扁平 JSON 字符串；`/api/log*`、`log_export.js` NDJSON、dashboard 都按扁平对象读取，分层应留给独立 gap。 |
| ClickHouse 专用日志索引/分片 | **不采用** | 本仓库是 D1/SQLite，只有 `idx_logs_ip` 这类本地索引有对应物。 |

## 本轮改动

1. `src/realtime_ws.js`：`billUsage()` 的 `svc.addLog()` 调用点补 `logExtraFields({ request, user, startedAt, isStream: true, other: { protocol: 'realtime', ... } })`。这是 GAP-009/GAP-054 之后新增的流式计费点，之前只靠 `db.addLog()` 兜底默认值，审计要求显式写入。
2. `tests/test_gap031_log_fields.mjs`：
   - 调用点扫描从硬编码 4 个文件改为递归遍历 `src/`，覆盖 `index.js` / `relay/*` / `tasks/*` / `responses_ws.js` / `realtime_ws.js` / `plugin_management_gap008.js` / `relay/mj_billing.js` 等全部 `addLog` 调用点（含 GAP-003 的 `protocol_engine.js`，存在时检查）；
   - 新增完整 mock WebSocket 会话用例，断言 `/v1/realtime` 的 `response.done` 计费实际写入四字段（`is_stream=1`、`ip` 为 RFC 5737 测试地址、`other.protocol=realtime`、`use_time` 为数值）；
   - 保留迁移两遍幂等、旧行缺字段、`other` 边界、四条查询面（self/admin/byToken/export）透出等原有断言。
3. `package.json`：`test:unit` 末尾追加 `node tests/test_gap031_log_fields.mjs`，修复审计指出的“测试未挂载”。

字段写入/读取面（先前 `a825a83` 已实现，本轮验证仍完整）：`schema.sql` 四列 → `scripts/migrate.py` → `src/log_fields.js` → `src/db.js::addLog()` 兜底归一化 → `src/index.js` 的 4 个 `bill()` 包装器 / tool proxy / 签到、`src/relay/pipeline.js` + 7 个调用方、`src/tasks/service.js` / `protocol_engine.js`、`responses_ws.js`、`realtime_ws.js`、`plugin_management_gap008.js`、`relay/mj_billing.js`；查询面 `listLogs` / `listAllLogs` / `listLogsByToken` / `EXPORT_COLUMNS` / `logView()` / `log_export.js::exportLine()` 全部透出四字段。

## 测试 / 回测

### 单元

- `node tests/test_gap031_log_fields.mjs` → **12 passed, 0 failed**。
- 覆盖：`schema.sql` 四列及默认值；`migrate.py` 与 `LOG_EXTENDED_DDL` 一致并含 `idx_logs_ip`；同一迁移跑两遍且旧行保留原值并获得默认值；`elapsedSeconds` 秒差；`other` 非 JSON / 数组 / 超大输入回退 `'{}'`；流式与非流式 `addLog` 写入四字段；`record_ip_log` 关闭时 `ip` 为空；全部调用点递归扫描；realtime WebSocket 行为用例；四条查询面 + `exportLine` 透出；旧行缺字段读侧不崩。
- `npm run test:unit`（以隔离 worker 作为 `BASE`）在 `tests/test_gap034_token.mjs` 处先于本套件失败：`tokenAutoGroups is not defined`；共享工作树中其他会话有该问题的未提交修复（`src/index.js` 已 import 该模块），隔离干净 worktree 的分支头尚无此提交。与本轮改动无关；本轮套件单独执行全绿，并已挂进 `test:unit` 链。

### 隔离回测

- 隔离 worktree `/tmp/gap031b-wt`（detached `568456d`），`node_modules` 软链；端口 **8917**（非 8787，避开并行会话），独占使用，结束后已停服并确认端口释放。
- 全新状态目录 `/tmp/gap031b-state`：先 `wrangler d1 execute --local --file schema.sql`，再用全新 `seed.py --reset` 语义生成的 SQL 播种；未复用任何旧持久化目录。
- `.dev.vars`（本地 gitignored，未提交、未打印值）：oracle 默认 `JWT_SECRET`、`GITHUB_CLIENT_SECRET` 假值、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`；按 GAP-020 配置补 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（放行回测随机 mock 端口）、`COOKIE_SECURE=false`。首轮缺 SSRF 配置得到 902/1004（配置问题，不是回归），补齐后重跑如下。
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:8917 --admin-password <fixture> --no-reseed` → **1004/1004 passed，0 failed，0 skipped**。
- 同步基线：同一环境/配置、父提交 `e812c18` 的隔离 worktree `/tmp/gap031b-base-wt`，全新 D1、端口 **8918** → **1004/1004 passed，0 failed，0 skipped**。两边失败集合均为空，完全一致，零新增回归。
- 说明：任务描述中的 993/1003（9 pxr + 1 gemini-stream）是历史基线；当前分支头重跑的同步基线已是 1004/1004，因此本轮不使用旧数字。

## 提交 / 推送

- 代码 checkpoint：`568456d GAP-031: cover realtime log fields and mount acceptance suite`，push 后 `git ls-remote` 核对远端头一致；无 force push。
- 报告提交在 `git pull --rebase origin migration/colab-20261126` 后推送，并再次 `git ls-remote` 核对。
- 未打印/提交任何 token、密钥、凭据；日志 IP 仅使用 RFC 5737 文档地址（`192.0.2.10` / `192.0.2.44` / `192.0.2.77`）。

GAP-031-DONE
