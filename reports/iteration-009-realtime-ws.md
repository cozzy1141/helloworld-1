# iteration 009 — Worker-native `/v1/realtime` WebSocket relay (GAP-009)

## 1. 任务依据与范围

- 队列条目：`reports/upstream-gap-queue.md` GAP-009；上游基准：`QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`（`relaykit/v0.3.8`），已拉取到 `/tmp/upstream-new-api` 逐文件对照。
- 目标：用 Cloudflare Workers 原生能力补齐 `GET /v1/realtime`，复用既有 token/group/计费链路，不引入 Node `ws` 依赖。
- 开工前检查：仓库为完整 git 工作区；分支 `migration/colab-20261126`；无其他 GAP-009 会话或远端提交（远端当时与本地同为 `3e2cf6c`）；工作区中存在其他会话的未提交改动（`public/*`、`reports/backtest-local.*`、`.pi/` 等），全程未触碰。

## 2. 上游实现对照与复用决策

对照文件：

| 上游 | 本仓库对应 |
| --- | --- |
| `router/relay-router.go`（`TokenAuth` → `ModelRequestRateLimit` → `Distribute` → `RelayFormatOpenAIRealtime`） | `src/index.js::handleV1` 中在 token 过期、用户状态、IP 白名单、定价与 group 校验之后插入分支 |
| `controller/relay.go`、`relay/websocket.go` | `src/realtime_ws.js::handleRealtimeUpgrade`（`WebSocketPair` + `fetch()` upgrade 双工中继） |
| `relay/channel/openai/relay_realtime.go`、`relaykit/dto/realtime.go` | `CLIENT_EVENT_TYPES` / `SERVER_EVENT_TYPES` / `EVENT_ALIASES`、`mapClientEvent` / `mapServerEvent` |
| `service/token_counter.go::CountTokenRealtime` | `countRealtimeTokens`（文本 / transcript / PCM16 音频 token） |
| `pkg/wsmanager/wsmanager.go` | `createRealtimeSessionRegistry` / `activeRealtimeSessions` |
| `relay/channel/api_request.go::DoWssRequest` | `defaultConnectUpstream`（带 `Authorization`、`OpenAI-Beta: realtime=v1`、`Sec-WebSocket-Protocol`） |

复用的现有模块：`src/relay/pipeline.js`（`selectChannel`、`channelKeyForRelay`、`reserveForRelay`、`settleForRelay`、`releaseForRelay`、`addLog`）、`src/billing.js`、`src/model_pricing.js::computeQuota`、`src/db.js`、`src/channel_types.js`、`src/model_limit.js`、`src/request_id.js`。没有新增依赖，没有 `require('ws')` / `from 'ws'`。

## 3. 实现内容

### 3.1 新模块 `src/realtime_ws.js`（639 行）

- 握手：`isWebSocketUpgrade()` 仅接受 `GET` + `Upgrade: websocket`；`WebSocketPair` 的 server 端 `.accept()`；返回带 `webSocket` 的响应。
- 认证复用：`handleRealtimeUpgrade` 接收 `handleV1` 已解析的 `requestId / headers / token / user / key / pricingCfg / groupCtx`，不重复查库、不发第二份 key。
- 上游连接：`model` 查询参数构造 `wss(s)://<base>/v1/realtime?model=...`；转发 bearer key、`OpenAI-Beta: realtime=v1`、`Sec-WebSocket-Protocol`（`-realtime-preview` 模型加 `openai-beta.realtime-v1`）；`deps.connectUpstream` 可注入，单测不打真实上游。
- 事件映射：客户端 `session.update` 同步 `tools / input_audio_format / output_audio_format / instructions` 到会话状态；`response.completed` 等别名归一化为 `response.done`；服务端 `session.created` 更新会话 id/model，`response.done` 解析 `usage`（含 cached / text / audio 细分）。未知事件按原样透传，畸形帧返回 `invalid_event` 错误帧而不转发。
- 计费/日志：流式音频、`response.audio_transcript.delta` 与 `session.update` 指令按上游 `CountTokenRealtime` 口径估算；`response.done` 的 usage 计算 quota 并写 consume log（含“渠道: name#id”）；连接失败释放预占，有账单则 `settleForRelay`，无账单则 `releaseForRelay`，且只结算一次。
- 生命周期：注册表 `register/unregister/close/list`；任一侧 close/error 均双向关闭、注销会话；`session.created` 改写 id 后仍按注册时的 id 注销（避免悬挂会话）；注册表 close（如渠道禁用）以 1008 关闭双端。

### 3.2 最小路由改动 `src/index.js`

1. 新增两行 import（模块入口）。
2. `fetch()` 对带 `webSocket` 的响应直接返回：重建 `new Response(response.body, ...)` 会丢掉 socket；错误帧内已带 request id。
3. `handleV1` 中在 group 校验之后、model rate limit 之前加入 `/v1/realtime` 分支：GET upgrade 转交 `handleRealtimeUpgrade`；其余方法返回 `426 WS_UPGRADE_REQUIRED`。

没有改动其他路由、计费或前端文件。

## 4. 单元测试

新增 `tests/test_realtime_ws_gap009.mjs`（23/23 通过，0 失败），并在 `package.json` 的 `test:unit` 链末尾注册。覆盖：

- 路由接线/上游事件表一致性、无 `ws` 依赖、upgrade 判定与帧解析；
- 通过真实 Worker 入口 + 内存 D1 的握手鉴权：无 key / 错 key 401，已认证但非 upgrade 426；
- mock channel + mock `WebSocketPair` 的完整会话：上游 URL/头、client→upstream 映射、upstream→client 透传、`session.created`、`response.done` 计费与 consume log；
- 断开清理（双向 close、注册表归零、settle/release 二选一）、上游错误帧透传、畸形帧、拨号失败、注册表强制关闭、缺失 model 的失败握手。

说明：`npm run test:unit` 中 `test_gap023_pat_wiring` / `test_gap034_token` / `test_gap035_model_whitelist` 预置依赖 8787 上运行的实例；本机没有 8787 实例，故按“跳过这 3 个联网套件 + 逐文件运行”验证其余 50 个离线套件，随后单独运行本 GAP-009 套件。离线链中出现的 GAP-002 接线失败来自并行会话尚未提交完的 `src/index.js`，与本 GAP 无关，未修改其文件。

## 5. 完整回测（checkpoint 推送之后）

- 代码 checkpoint：`2444520 feat(realtime): native Workers /v1/realtime WebSocket relay (GAP-009)` 已 `git push` 并用 `git ls-remote` 复核；测试链注册随后由并行会话一并合并推送。
- 隔离副本：从已推送的 `2444520` 用 `git archive` 解到 `/tmp/gap009-bt-1795843004`，`node_modules` 软链接；没有在共享工作区启动服务。
- 全新 D1：`--local` 持久化目录为副本内新建的 `.wrangler/state`，先 `schema.sql`，再按 `scripts/migrate.py` 中同一组 TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS 直接落库（4 表 / 56 列 / 24 索引 / 1 数据迁移），最后 `scripts/seed.py::build_sql(reset=True)` 全新种子；没有复用任何旧持久化目录。
- `.dev.vars`（仅键名，未打印/提交值）：伪 `GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`、`COOKIE_SECURE=false`。
- 服务：`wrangler dev --local --ip 127.0.0.1 --port 8941 --inspector-port 8942`，独占非 8787 端口；回测结束已 kill，确认 8941 无监听、进程退出；未启动/重启/干扰 8787 或其他会话实例。
- 命令：`JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --base http://127.0.0.1:8941 --no-reseed`。
- 结果：**993/1003**，与基线 `reports/backtest-local.md` 完全一致，**零新增回归**。失败集合仍为 9 条 `pxr:*`（previous_response_id reaches a same-wire Responses channel；Responses object echoes previous_response_id；chained request is billed once；stateless cross-wire conversion rejects previous_response_id (400)；the same cross-wire call without the reference reaches the channel；rejected stateful conversion writes no consume log；soft error is rendered in the client protocol envelope；unpriced model admitted when its channel names it；unpriced model request is billed）与 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。未出现旧的 970/970 口径。

## 6. 并发/安全收尾

- 开工前确认没有其他 GAP-009 会话；远端冲突提交（GAP-002/GAP-011/GAP-014）均通过独立 worktree cherry-pick 解决，只解自己的 import 冲突区域，未覆盖他人改动。
- 未提交任何 token、key、secret 或 credential；`.dev.vars` 只存在于隔离副本且被 gitignore。
- 共享工作区中其他会话的未提交文件保持原样；本次报告是本会话唯一新增的 report 文件。

## 7. 结论

`/v1/realtime` 已按上游 `185e1e5` 语义在 Worker 原生 WebSocket 上落地，鉴权/计费/日志复用既有链路；23 项单测与隔离全量回测（993/1003，零新增回归）均通过。

GAP-009-DONE
