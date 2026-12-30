# GAP-010 — `/v1/responses` WebSocket 模式（Workers 原生）

- 目标：对齐上游 `QuantumNous/new-api@185e1e5` 的 Responses WebSocket 模式，在 Cloudflare Workers 上原生实现 `/v1/responses` 的 101 升级、客户端帧解析、上游复用、流式事件回传与按 create 结算。
- 分支：`migration/colab-20261126`
- 代码范围：`src/responses_ws.js`（新增）、`src/index.js`（路由接入）、`tests/test_gap010_responses_ws.mjs`（新增）、`tests/backtest.py`（opt-in WS 用例）。未改动 `/v1/realtime`、GAP-009 的泵与转换实现，也未引入 Node `ws`。

## 1. 上游契约对照

参考文件：`controllers/responses_websocket.go`、`relay/responses_websocket.go`、`relay/websocket.go`、`router/relay-router.go`、`service/responses_usage.go`。

| 上游行为 | 本实现 | 说明 |
| --- | --- | --- |
| `GET /v1/responses` 走鉴权中间件后升级 | `handleV1` 完成 token/key/用户/分组校验，再调用 `handleResponsesUpgrade` | 401/403/429 仍在握手阶段返回 HTTP 状态；有效升级返回 101 |
| 握手不立刻选通道/计费，首个 `response.create` 才触发 | `firstCreate` 中依次执行配额/模型校验、`selectChannel`、key 解析、reserve、拨号 | 避免空闲连接占用渠道或产生 consume log |
| 每条连接复用一个上游连接，多次 create 独立结算 | `session.upstream` 只拨一次；每次 create 生成新 `generation/billing` 记录 | 与上游 `wsManager` 的连接复用语义一致 |
| `stream_id` 关联客户端事件与上游响应 | `streamMap` 记录 current/previous stream，并按 stream 过滤 delta | `response.cancel` 转发到已固定的上游 socket |
| 仅回传 Responses 事件，不含 `[DONE]` | `parseResponsesWsEvent` + `sendClient` 原样透传 Responses wire；离线 echo 也只发 Responses 帧 | 回测断言无 SSE 哨兵 |
| 终态事件携带 usage 时结算 | `RESPONSES_WS_TERMINAL_TYPES` 命中时优先使用终态 usage 结算 | 断连无终态时用已投递 delta 的本地估算结算 |
| 非 Responses 上游需要协议转换 | OpenAI wire 直接透传，其余通过既有 `convertStream` 适配 | 复用 GAP-009/协议转换层，不另写转换器 |

## 2. 实现要点

- `src/responses_ws.js` 使用 Workers 原生 `WebSocketPair` 与 `fetch(..., Upgrade)` 拨号；依赖可注入，便于 mock 测试。
- 事件解析复用 `parseRealtimeEvent`，错误映射复用 `responsesWsErrorEvent`，会话表复用 GAP-009 的 `createRealtimeSessionRegistry`（以 `createResponsesSessionRegistry` 别名导出）。
- 每次 create 都创建新 generation、新 token 计数、新计费记录；终态结算走 `billing.settleForRelay`，断连估算走 `releaseForRelay(..., 'commit')`。
- 渠道禁用等 registry 关闭请求使用 `1008`，正常收尾使用 `1000`。
- `src/index.js` 中 `/v1/responses` 的 GET 在 GAP-003 任务路由之前被认领：升级请求交给 `handleResponsesUpgrade`，非升级 GET 仍由 `handleV1` 返回规范 426；`ctx` 一直透传到 WS handler，以便 `ctx.waitUntil(session.finished)` 保持连接存活。

### Workers 运行时细节（本次修复）

1. 早期版本在返回 101 前直接把 `pair[1]` 传给 Response，workerd 报 `Can't return WebSocket in a Response after calling accept()`。正确姿势是 `pair[1].accept()` 作为 Worker 端，返回 `pair[0]` 给浏览器；事件监听和 `send()` 都在 `pair[1]` 上。
2. `routeRequest` 早期 WS 分支最初未传 `ctx`，导致 `ctx is not defined` 的 500；现已把真实 `ctx` 传给 `handleV1` 及 WS handler。

## 3. 测试

- `node tests/test_gap010_responses_ws.mjs`：23 passed / 0 failed。覆盖握手鉴权、426、首个 create 才选通道、多 create 复用 socket、stream_id 映射、cancel 转发、错误帧、断连结算、离线 echo、跨 wire 转换、配额拒绝与 registry 关闭。
- 相关回归：`tests/test_realtime_ws_gap009.mjs` 23/23；`tests/test_protocol_convert.mjs` 35/35；`tests/test_responses_compaction.mjs` 7/7；`node --check src/index.js && node --check src/responses_ws.js` 通过。
- 隔离 backtest（独立临时 checkout、独立 D1、wrangler dev local）：
  - 默认 canonical 基线：`993/1003`，失败集合与迁移基线一致：9 条 `pxr:*` 与 `gemini-stream: fragmented functionCall args reach chat as one call`。
  - `NEWAPI_WS_BACKTEST=1` opt-in：`999/1009`，新增的 6 条 `responses-ws:*` 检查全部通过（含两条双 create 完成、无 SSE `[DONE]`、2 条 consume log），原有 10 条失败不变。默认运行不增加检查数，基线保持不变。
  - WS 用例自建并删除临时 token，不与既有 redemption 用例争用状态。

## 4. 复用与取舍

- 完整复用 GAP-009 的 WS 基础设施（会话 registry、解析、错误 envelope、上游拨号、convertStream 适配），没有复制第二套 WebSocket 泵。
- 不修改 `/v1/realtime`，不引入 `ws` npm 包，所有逻辑可在 Workers runtime 运行。
- 上游 Go 侧的软错误/分组策略由现有 `handleV1` + billing 层承担；本实现只新增 Responses WS 特有的事件、stream 关联与按 create 结算。

## 5. 已知边界

- 回测中的上游为本地 mock Responses 端点；真实第三方 Responses WebSocket 兼容性取决于其返回的事件格式，非 Responses wire 走既有 `convertStream` 适配。
- `response.cancel` 是尽力转发（上游已断开时仅完成本地结算）。
- 断连无终态事件时使用本地 delta 估算，可能与上游最终 usage 有细微差异。

GAP-010-DONE
