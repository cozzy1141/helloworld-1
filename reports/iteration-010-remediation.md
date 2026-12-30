# GAP-010 降级项修复：`/v1/responses` WebSocket 模式

- 日期：2026-11-29
- 分支：`migration/colab-20261126`；隔离 worktree：
  `/work/gap010-remediation-wt`（基线 `dd23116`，推送前持续 rebase 跟踪并行会话的分支头）
- 上游基线：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
  （本地解包于 `/work/upstream-src/new-api-185e1e51a0110b09098f466cebbdf4633cea2855`）
- 审计来源：`reports/queue-audit-20261129.md` 第 1 节第 26 行、第 2 节 P0 第 5 项。

## 1. 审计判定与实证方法

审计报告把 GAP-010 判为 **PARTIAL**：`src/index.js` 已接 responses WS handler、
`reports/iteration-010-responses-ws.md` 末行已有 `GAP-010-DONE`，但
`tests/test_gap010_responses_ws.mjs` 不在 `test:unit`。

实证结论：**审计理由对当时基线成立，但对当前分支头已过时**。
`git log -S 'test_gap010_responses_ws.mjs' -- package.json` 显示提交 `bd236d0`
（`test(gap010): add responses WebSocket suite to test:unit`）已是当前分支头的祖先，
`package.json::scripts.test:unit` 现含 `node tests/test_gap010_responses_ws.mjs`；
之前的 `reports/iteration-010-011-014-remediation.md` 已记录过同一修复。
因此本会话不重做已完成的接线，只核实其真实性并补上防回归断言。

步骤 0（工作区检查）：主工作树 `/work/newapi` 有 `.git`、`wrangler.toml` 与
根目录 `schema.sql`；仓库（含远端分支树）没有 `scripts/schema.sql`——
`scripts/migrate.py` / `scripts/seed.py` 都从仓库根目录读 `schema.sql`，
故视为工作区完整，无需 clone。所有修改与重活都在隔离 worktree（Colab 侧）完成；
新 worktree 的 `node_modules` 以 symlink 指向 `/work/newapi/node_modules`，
wrangler 4.162.0 可直接使用。

## 2. 逐项实证（对照上游 @185e1e5 与当前分支头）

| 验收项 | 证据 | 结论 |
| --- | --- | --- |
| 上游契约 | `router/relay-router.go:78` 在 `Use(ModelRequestRateLimit())`（:80）**之前**注册 `GET /responses`；`controller/responses_websocket.go:41` 的每个 `response.create` 经 `TokenAuth + ModelRequestRateLimit` runner；`relay/responses_websocket.go:130,189` 首个 create 才选渠道、后续 create 复用 socket、`stream_id` 关联与 `response.cancel` 控制帧；`service/responses_usage.go` 终态 usage 优先、断连估算 | 定义明确 |
| handler 真的可达 | `src/index.js:328` 导入 `handleResponsesUpgrade`/`isResponsesWebSocketUpgrade`；`:620` 在 GAP-003 任务协议路由之前认领 `GET /v1/responses`；`:5859-5861` 在 `handleV1` 内把鉴权解析出的 `token/user/key/pricingCfg/groupCtx/ctx` 交给 `handleResponsesUpgrade`。运行时 opt-in 回测的 WS 用例对真实 worker 完成 401 拒绝、两次 create 的 delta/terminal 与两条 consume log（见 §5） |可达，不是只写了模块文件 |
| 与现有 handler 一致 | `src/responses_ws.js:43` 从 GAP-009 的 `realtime_ws.js` 复用 `isWebSocketUpgrade`、`parseRealtimeEvent`、`createRealtimeSessionRegistry`、`defaultConnectUpstream`；握手上下文与非升级 GET 的 426 与 `/v1/realtime` 走同一 `handleV1` 分支；跨 wire 复用 `protocol_convert.js` 的 `convertStream`/`toChatRequest`/`fromChatRequest` 与 relay pipeline 的 key 选择，未复制第二套 WebSocket 泵。每个 create 先跑 `admitModelRequest`（`src/responses_ws.js:610` 起）再选渠道/预留/结算，与上游 runner 次序一致 |一致 |
| 测试文件存在且在 `test:unit` | `tests/test_gap010_responses_ws.mjs` 522 行（修复后 528 行）；`package.json` 的 `test:unit` 含 `node tests/test_gap010_responses_ws.mjs`（`bd236d0` 已落地） |是 |
| 测试通过 | `node tests/test_gap010_responses_ws.mjs` → **24 passed / 0 failed**（含新增的入口守护断言；修复前基线为 23/23） |是 |

### 采用 / 不采用上游实现的理由

- **采用**：上游的路由次序（WS GET 在 rate-limit 中间件之前）、按 create 重跑普通鉴权/限流、
  首个 create 选渠道并固定上游 socket、`stream_id` 关联、终态结算优先——这些语义已由
  `src/responses_ws.js` 与 `src/index.js` 按 Workers 原生方式实现并逐条测试，继续复用。
- **采用**：GAP-009 已提交的 Workers WS 基础设施与 `src/protocol_convert.js` 的协议转换，
  避免重复造轮子；Workers 没有 Goja/Gin，上游 Go controller/relay 文件不能直接搬。
- **不采用**：Node `ws` 包（Workers 不支持）、第二次 WS 事件泵、为 Responses 单独写的 SSE→Responses
  转换器；也不改动 `/v1/realtime` 或其他 GAP 的实现。

## 3. 本次修改

- `tests/test_gap010_responses_ws.mjs`：在 `wiring + upstream parity` 段新增 1 条断言，
  直接读 `package.json::scripts.test:unit`，要求包含
  `node tests/test_gap010_responses_ws.mjs`。这样审计指出的 CI 入口缺口会由本项单测
  自己守住，而不是只存在于历史提交里。没有删任何断言，没有改 handler 或其他 GAP 文件。
- `package.json` 无需再改：入口已由 `bd236d0` 落地并在每次 rebase 后复核仍在。
- 本报告：`reports/iteration-010-remediation.md`。

## 4. 单测结果（最终 rebase 后重跑）

| 命令 | 结果 |
| --- | --- |
| `node tests/test_gap010_responses_ws.mjs` | 24 passed / 0 failed |
| `node tests/test_realtime_ws_gap009.mjs` | 23 passed / 0 failed |
| `node tests/test_protocol_convert.mjs` | 35 passed / 0 failed |
| `node tests/test_responses_compaction.mjs` | 7 passed / 0 failed |
| `node --check src/index.js && node --check src/responses_ws.js` | 通过 |

`npm run test:unit` 整链在本机跑到既有用例
`tests/test_gap023_pat_wiring.mjs` 时会以 `ECONNREFUSED 127.0.0.1:8787` 退出
（该用例要求外部已启动 worker，非本项范围）；GAP-010 段在链中可达且单跑全绿。

## 5. 隔离 fresh-D1 全量回测

在 `/work/gap010-remediation-wt` 使用独立端口 `8897`、`--no-reseed`：

1. 全新 D1：`rm -rf .wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql -y`
   → migrate → `python3 scripts/seed.py --local --reset`。所有命令都在隔离 worktree 执行。
2. **迁移合并执行（同语义）**：`scripts/migrate.py --local` 原本对每个 TABLE/MIGRATION/INDEX/
   DATA_MIGRATION 单独调用一次 wrangler CLI，冷启动极慢。按既有惯例用
   `/tmp/gap010-gen-merged-migrate.py` 读取本次 worktree 的 `migrate.py` 常量并对新库做
   sqlite introspection，生成等价 SQL（46 条语句：缺失的 DDL、一次性 data migration 标记、
   abilities 导入），再用**一次** `wrangler d1 execute --file /tmp/gap010-final-migrate.sql -y`
   执行。生成物保留在 `/tmp/gap010-final-migrate.sql`。
3. `.dev.vars`（仅隔离 worktree，gitignore）含
   `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
   伪 `GITHUB_CLIENT_SECRET`、`JWT_SECRET=dev-only-insecure-secret-change-me`。
   另外设置 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=1-65535`：
   当前分支头含 GAP-020 的 SSRF 接线（`e812c18`），回测器的 mock upstream 使用
   `127.0.0.1:<随机端口>`，不做此本地配置时 99 条用例会因
   `base_url rejected: port ... is not allowed` 失败（实测 902/1004）。
   这是本地测试夹具的新前置配置，不是 GAP-010 回归；未改生产代码。
4. `wrangler dev --local --ip 127.0.0.1 --port 8897`，不复用/不重启其他会话实例。
5. `python3 tests/backtest.py --mode local --base http://127.0.0.1:8897 --no-reseed`
   → **1004/1004 passed，exit 0，FAIL 0，SKIP 0**
   （日志 `/tmp/gap010-final-backtest.log`；最终 rebase 后同法复跑仍为 1004/1004，日志
   `/tmp/gap010-last-backtest.log`）。
6. 另起全新 D1 后运行 opt-in WS 套件
   `NEWAPI_WS_BACKTEST=1 python3 tests/backtest.py --mode local --base http://127.0.0.1:8897 --no-reseed`
   → **1010/1010 passed，exit 0**；新增 6 条 `responses-ws:*` 全部通过：
   建 token、未鉴权 101 握手被 401 拒绝、两次 create 均收到
   `response.output_text.delta` + `response.completed`、无 SSE `[DONE]`、同一 socket 两条
   consume log（日志 `/tmp/gap010-final-ws-backtest.log`）。
7. 回测写出的 `reports/backtest-local.json/.md` 已还原到 HEAD，未覆盖其他会话的报告。

失败归因：默认回测与 opt-in 回测均无失败；第一次 902/1004 是 §5.3 的本地 SSRF 前置配置
问题，修正测试环境配置后同一代码库得到 1004/1004，无新回归。

## 6. 落地与约束

- 修复提交：`test(gap010): pin responses WebSocket suite in npm test:unit` + 本报告提交；
  推送后的最终 SHA 见会话最终输出。
- `git pull --rebase` 在隔离 worktree 多次执行（远端依次前进到 `c17ffa7`、`42224ad`、
  `7c7ca16`，含 GAP-011/013/005/027/014/032-033/003 并行提交），每次均无冲突；
  最终 rebase 后重新核对接线、`test:unit` 入口与单测，并再次跑 fresh-D1 全量回测 1004/1004。
- 未合 `main`；未改其他 GAP 的代码/报告；未覆盖并行会话的未提交改动；未提交任何凭证。

GAP-010-DONE
