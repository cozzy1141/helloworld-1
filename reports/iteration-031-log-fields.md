# Iteration 031 — 日志字段扩展（GAP-031）

## 结论

- 已实现上游 `use_time` / `is_stream` / `ip` / `other` 四个日志字段：DDL + 幂等迁移 + 全量写入点 + 查询/导出读侧透出。
- 代码 checkpoint 已提交并推送：`a825a835095efeb37376971bf913599434418e14`。
- 单元验收：**11/11 通过**（`node tests/test_gap031_log_fields.mjs`）。
- 隔离回测：**993/1003**，失败集合与同步基线完全一致（9 × pxr + 1 × gemini-stream），**零新增回归**。

## Step 0 / 并发安全

- `/work/newapi` 为完整仓库：`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 均存在。
- 分支 `migration/colab-20261126`，开工前本地/远端同为 `36daabd`；`git pull --ff-only origin migration/colab-20261126` → `Already up to date`。
- `git ls-remote`、提交信息（`git log --all --grep=031`）与本地 `.pi/` 转录检索均未发现其他会话在做 GAP-031。
- 工作树中其他会话的未提交/未跟踪文件（dashboard、settings、passkey、tasks 等）未被 stage、覆盖或回退。GAP-003 的未跟踪文件 `src/tasks/protocol_engine.js` 未纳入本次提交；该文件的新增字段写入保留在工作树中，且 `db.addLog()` 对缺失字段提供上游默认值，单测对“干净 checkout 中不存在该文件”的情况做了跳过处理。

## 上游源码对照（QuantumNous/new-api @ `185e1e5`）

对照 clone `/work/upstream-new-api`，基准 `185e1e51a0110b09098f466cebbdf4633cea2855`：

- `model/log.go` 的 `type Log struct`：
  - `UseTime int \`json:"use_time" gorm:"default:0"\`` — 请求耗时秒数。
  - `IsStream bool \`json:"is_stream"\`` — 是否流式请求。
  - `Ip string \`json:"ip" gorm:"index;default:''"\`` — 客户端 IP，带索引。
  - `Other string \`json:"other"\`` — JSON 字符串形式的附加信息。
- `model/log.go` 的 `RecordConsumeLog`（约 285–320 行）：
  - `UseTime: useTimeSeconds`、`IsStream: isStream`、`Other: other.JSONString()`。
  - IP 不是无条件记录：先 `GetUserSetting(userId, false)`，仅当 `settingMap.RecordIpLog` 为真才 `c.ClientIP()`，否则空串。本仓库 `src/users/fields.js` 的 `record_ip_log: false` / `src/self_account.js` 的设置项正是同一语义，因此本实现沿用该隐私开关。
- `service/text_quota.go` / `service/quota.go` / `service/log_info_generate.go`：`other` 由 `Generate*OtherInfo` 汇总 `cache_tokens`、`cache_write_tokens` 等，并在 `other.public` / `other.admin_info` 中分层。本仓库原本没有该分层设施，故按基准兼容方式写扁平 JSON 对象。

差异调整：上游 `UseTime` 是 Unix 秒差，本地 `src/log_fields.js:elapsedSeconds()` 以 `startedAt`（relay/task 起点）和结算时刻计算；上游 `IsStream` 为 bool，D1 用 `INTEGER 0/1` 存储，读侧投影为 boolean；上游 `Ip` 有索引，本地增加 `idx_logs_ip`。

## 可复用开源方案检索与取舍

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 上游 `model/log.go` + `RecordConsumeLog` 字段语义 | **采用** | 任务目标就是对齐该 commit；字段默认值、耗时单位、IP 隐私门控、`other` JSON 化均按其实现复刻。 |
| 上游 GORM `AutoMigrate` / ClickHouse 日志表 | **不采用** | 本仓库是 Cloudflare D1/SQLite，没有 GORM；迁移统一走 `scripts/migrate.py` 的 `(table, column, DDL)` 幂等 ALTER，引入 AutoMigrate 会造成双写与冲突。ClickHouse 专用索引/分片在这里无对应物。 |
| npm IP 解析库（`request-ip`、`ipware` 等） | **不采用** | 仓库已有 `src/ip_acl.js:clientIpFromRequest()`，正确处理 `CF-Connecting-IP` / `X-Forwarded-For` 与可信代理；新增依赖既无必要，又可能把可伪造头误当真实 IP。 |
| 新版上游的 `other.public` / `other.admin_info` 嵌套结构 | **不采用** | 基准 commit 的 `other` 是 JSON 字符串；现有 `/api/log*`、NDJSON 导出和 dashboard 消费者按扁平对象读取。为 GAP-031 保持线格式兼容，分层留给后续独立 gap。 |

## 实现清单

1. `schema.sql`：`logs` 末尾新增
   `use_time INTEGER NOT NULL DEFAULT 0`、`is_stream INTEGER NOT NULL DEFAULT 0`、
   `ip TEXT NOT NULL DEFAULT ''`、`other TEXT NOT NULL DEFAULT '{}'`。旧行天然获得安全默认值。
2. `scripts/migrate.py`：四条 `(logs, column, DDL)` 幂等 ALTER + `CREATE INDEX IF NOT EXISTS idx_logs_ip ON logs(ip)`。
3. 新模块 `src/log_fields.js`：统一 `logExtraFields()` / `logView()` / `normalizeOther()` / `ipForLog()` / `elapsedSeconds()`；`other` 强制为有界 JSON object，`ip` 受 `record_ip_log` 门控，读侧对缺字段旧行返回 0/false/''/'{}'。
4. 写入点：
   - `src/relay/pipeline.js`（GAP-054 收敛后的 relay 主路径，经 `logRequest` 拿到 Request）及其 7 个调用方 `completions / embeddings / moderations / rerank / images(×2) / audio`；
   - `src/index.js` 中 4 个 `bill()` 包装器（OpenAI / Anthropic / Responses / Gemini）、tool proxy、签到日志；
   - `src/tasks/service.js`（tracked）与工作树中的 `src/tasks/protocol_engine.js`；
   - `db.addLog()` 统一兜底归一化，任何遗漏的调用点也写入上游默认值。
5. 查询侧：`db.js` 的 `listLogs` / `listAllLogs` / `listLogsByToken` / `EXPORT_COLUMNS` 返回四字段；`src/index.js:logView()` 投影 `is_stream` 为 boolean；`src/log_export.js:exportLine()` 在 NDJSON 每行透出四字段，旧行缺字段不崩。

## 测试

### 单元（`node tests/test_gap031_log_fields.mjs`）

11/11 通过，覆盖：

- `schema.sql` 四列及默认值；`migrate.py` 与 `LOG_EXTENDED_DDL` 一致、含 `idx_logs_ip`；
- 同一迁移执行两遍且旧行保留原值、获得新默认值；
- `elapsedSeconds()` 秒级差值与负值/脏值兜底；
- `other` 非 JSON / 数组 / 超大输入均回退 `'{}'`；
- 流式与非流式 `addLog()` 均写入四字段（IP 使用测试文档地址 `192.0.2.10` / `192.0.2.44`，无真实凭据）；
- `record_ip_log` 关闭时 `ip` 为空（与上游隐私门控一致）；
- `db.addLog()` 缺省字段默认值；
- 所有已提交 `db.addLog()` 调用点含 `logExtraFields`，且流式标志分别来自 `body.stream`、`parsed.stream`、`!compact && body.stream`；
- `listLogs` / `listAllLogs` / `listLogsByToken` / `exportLogsPage` / `exportLine` 均返回四字段；
- `logView()` / `exportLine()` 面对缺字段旧行不抛错。

### 回测（隔离环境）

- 干净 detached worktree `/tmp/gap031-wt`（checkout `a825a83`），node_modules 软链复用依赖；
- 本地忽略文件 `.dev.vars` 写入 oracle 要求的 `JWT_SECRET`（测试值，未打印、未提交）；其余键沿用本地 mock 配置；
- 全新隔离状态目录 `/tmp/gap031-wrf-state`，先 `wrangler d1 execute --local --file schema.sql`，再 `seed.py --reset` 生成的全新种子；未复用默认 `.wrangler` 状态；
- 独占端口 **8913**（非 8787，避开并行会话的 8841/8899），`wrangler dev --local --persist-to`；回测结束已停服并确认端口释放；
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:8913 --admin-password <fixture> --no-reseed`：
  - **993 / 1003**（1003 checks，993 passed，10 failed，0 skipped）；
  - 失败为 9 × `pxr: ...` + 1 × `gemini-stream: fragmented functionCall args ...`，与同步基线 `reports/backtest-local.md` 的失败集合逐项一致；
  - 零新增回归，因此无需回炉修改。

## 提交 / 推送核对

- 代码：`git commit a825a83 GAP-031: extend consume logs with use_time/is_stream/ip/other`。
- 推送前：`git -c rebase.autoStash=true pull --rebase origin migration/colab-20261126`（工作树有其他会话未提交改动，使用 autostash 保护它们）→ `Current branch ... is up to date`，autostash 已还原。
- `git push origin migration/colab-20261126` → `9f8cfb4..a825a83`。
- `git ls-remote origin refs/heads/migration/colab-20261126` → `a825a835095efeb37376971bf913599434418e14`，与本地 `HEAD` 一致。全程无 force push。
- 未打印、未提交任何 token/密钥/凭据；日志 IP 仅使用 RFC 5737 测试地址。

GAP-031-DONE
