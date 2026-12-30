# newapi D1 实时面实施（fix/newapi-d1-realtime-20261206，2026-12-06）

分支：`fix/newapi-d1-realtime-20261206`（自活动主线 `migration/colab-20261126@aceacd7`，主头未写）
上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
落地提交：`6dd2e58`（prep 合入）→ `788657b` → `3632601` → `33a6397` → `882c718` → `cf8da9f`（本报告提交另计）
3559 prep 资产（`3cfffff` 的报告/清单/离线门禁/契约测试）已 cherry-pick 入本分支后在此基础上实施。

## 与上游的差距与取舍（对照 `185e1e5` 源码逐项）

| # | 上游行为（源码） | 实施前本地 | 采用（本分支）与理由 |
|---|---|---|---|
| 1 | `relay/channel/openai/adaptor.go: SetupRequestHeader`：Realtime 客户端带 SWP 时把 key 绑进 `Sec-WebSocket-Protocol: realtime, openai-insecure-api-key.<key>` 且与 `Authorization: Bearer` 互斥；无 SWP 才发 Bearer；仅 preview 模型发 `openai-beta: realtime-v1` | 两头同发，beta 头常发 | **采用**。`src/realtime_ws.js upstreamHeaders`：SWP 路径只绑 key 不发 Authorization；无 SWP 才 Bearer；beta 头仅 preview 模型名。真实上游（严格校验互斥的代理/官方端）拒绝双头是硬伤。 |
| 2 | `GetRequestURL`：Azure 渠道用部署名 URL（`azure.com/openai/realtime?deployment=...&api-version=渠道值或默认 2025-04-01-preview`）、`remove_dots` 规范化 | Azure 与 OpenAI 同路，默认版 `2024-10-01-beta` | **采用**。新增 `azureApiVersion/azureDeployment/azureResourceRoot`（复用 `channels/azure.js` 既有 helper）拼 Azure URL，非 Azure 路径不变；容忍 base_url 已带 `/openai` 后缀。 |
| 3 | Azure 鉴权 `api-key` 头 | 发 Bearer | **采用**。Azure 仅 `api-key`（渠道 `auth_mode=bearer` 才 Bearer），不发 SWP。 |
| 4 | `middleware/distributor.go` 应用渠道 `model_mapping` 后再拨号；relay 预扣费以**origin** 模型计价、日志记 origin 模型（WS 分支 `relay_realtime.go:130-140`） | 拨号用 origin 模型名，未应用映射 | **采用**。`mappedUpstreamModel` 拨号（与既有 HTTP relay 同一映射 helper/语义）；计费与日志保持 origin 模型（上游 `ModelInfo.ModelName` 口径）。 |
| 5 | `service/token_counter.go CountTokenRealtime`：按事件类型切，`session.update` 仅带 session 时计 instructions/tools+8，`conversation.item.created` 仅 `input_text`，`response.done` 的 tools 仅非首请求计；`service/audio.go parseAudio`（pcm16/g711 之外的 default 分支不回退 pcm16、padding 公式） | 逐项 dolly 粗略实现（空格式覆盖默认、item.created 混计音频、tools 恒计） | **采用**。事件开关与音频公式逐字对齐上游（含已核查的 default 分支不覆盖）；`isFirstRequest` 语义与上游 Type A 响应一致。 |
| 6 | `relay_realtime.go`：上游 `response.done` 无 usage 时以本地累计 token 预扣费兜底（`info.Usage` 为空即用本地计数） | 无 usage 即零计费（漏计费） | **采用**。本地累计量（文本+音频+tools 口径同上）结算并清零，置 `isFirstRequest=false`；有 usage 的终态帧保持原结算路径。 |
| 7 | `router/api-router.go`：`/realtime` 位于 `ModelRequestRateLimit()` → `Distribute()` 之后 | 握手后才限流（实际拨号前无限流） | **采用**。拨号前 `admitModelRequest`，拒绝发 `rate_limit_exceeded` 并 `finalize`；拨号成功 `commit`、失败/无效模型 `fail`。复用既有 `model_rate_limit.js`，不新造限流。 |
| 8 | HTTP 门禁的 PXRFIX 口径：未定价模型仅当所选 OpenAI 兼容渠道明确列出该模型时服务（ratio 1） | 拨号硬拒「未知模型」——GA 实时模型（`gpt-4o-realtime` 等仅在 audio-completion 定价映射中）被误拒 | **采用**（握手后选渠、alla PXRFIX 一致）：新增 `channelClaimsModel` 与 index.js 同一语义；未列名仍 `invalid_request_error` 硬拒，租约 `fail`。 |
| 9 | 渠道 `header_override`、组织头 `openai_organization`（上游 adaptor 有发送路径） | 全仓未支持（HTTP 面同样无发送路径） | **不采用（实时面单独立项否决）**。已全仓核查：两项在 HTTP relay 面亦无实现，单独为 WS 造一套与全仓不一致；保持 `OVERRIDE_UNSUPPORTED` 定性，留待渠道级统一项。 |
| 10 | WS 拨号传输：上游 Go websocket dialer | 本地 `defaultConnectUpstream` 的 fetch+Upgrade 路径从未在真实 workerd 执行过（mock 注入掩盖） | **采用（OG-2 实证后重写，见下）**：TLS 走 fetch https 孪生 URL+Upgrade（保留全部头）+15s 超时；明文 `ws://` 走 WebSocket 构造器优先（子协议承载 key），失败回退 fetch。HTTP 握手失败（401 等）不跨腿重试。 |

## OG-2：真实 workerd 路径抓到的三处真 bug（mock 测不出）

1. **WebSocketPair 返回端错误**（`3632601`）：原代码 `return makeResponse(server)` 且监听 pair[0]。workerd 报错 `Can't return WebSocket in a Response after calling accept()`，且浏览器帧在 pair[1]（accepted 端）到达、监听 pair[0] 永不触发。改为与 `responses_ws.js` 一致：监听 pair[1]、返回 pair[0]；三个测试 pair 改 linked 语义（first-close-wins）并断言返回身份。
2. **拨号腿在 workerd 不可用**（`882c718`→`cf8da9f`）：fetch `ws://` 被直接拒绝（`Fetch API cannot load: ws://...`），fetch `http://`+Upgrade 挂起近 90s；据实测将拨号改为按 scheme 分腿（上表 #10），单测钉死「fetch 拒绝→WS 构造器（子协议含 key）」「401 不重试」「构造器未开→fetch 401 浮出」。
3. **GA 模型误拒**（`33a6397`）：见上表 #8。

## 验证（实际落点后端：本地 `wrangler dev --local` / workerd + 本地 D1(miniflare) + 进程内 mock WS 上游）

- 离线持续门禁：`node scripts/d1-realtime-offline-gate.mjs` — **7/7 PASS**（rowlevel 13、OAuth wire 7、realtime wire 8、GAP-009 23、realtime impl 15、OAuth existing 10、passkey 21）。
- 定向回归：GAP-010 Responses WS 24/24、`test_model_rate_limit` 39/39、`test_gap057_route_diff.py` 6 passed、GAP-032 route matrix 9/9，均 PASS。
- **workerd OG-2 真路径**：`scripts/d1-realtime-workerd-e2e.mjs` 对真实 wrangler dev（workerd）执行手写 WS 客户端 + mock 上游，**12/12 checks PASS**（101 握手、mock 恰一次拨号且路径/无 Authorization/SWP 绑 key/无 Content-Type、`session.created` 中继、`session.update→updated`、`response.create→response.done`(usage 42) 中继、无本地错误帧、干净关闭）。注：workerd 的 WebSocket 构造器腿会注入 `cf-worker` 头（cosmetic，上游忽略）。
- **API Testing MCP**（`@cocaxcode/api-testing-mcp@0.14.3`，与仓库 `.mcp.json` 同钉版；本 harness 未暴露 MCP 工具端口，故以 stdio JSON-RPC 直驱同一 server）：对候选 worker 实打 `/api/status`、登录正/误密码、`/v1/models` 带/不带 token —— **5 组断言 10/10 PASS**（含实测发现登录失败为 HTTP 200+`success:false` 的网关约定）。Collection 原生导出入仓：`reports/d1-realtime-mcp-collection.json`（5 请求、无 secret）；Postman 导出含已解析的环境 secret 且夹带无关默认请求，**不入仓**。**MCP 不验数据库，本项不冒充 DB 验证**（见下）。
- **双侧 1004 回测（同配方双跑）**：基线 `aceacd7` 与候选 `cf8da9f` 各自独立导出/`.wrangler`/端口，`wrangler d1 execute`（schema+合并 stage1/stage2）+ seed + `backtest.py --mode local --no-reseed`，`.dev.vars` 仅 dummy。结果：双侧 **1004/1004 PASS、fail=0、skip=0**（增强口径）；PASS/FAIL/SKIP 三名集机器复算**对称差 0/0/0**；跑后端口回读 closed。DB 面证据即此本地 D1 全量回测（非 MCP）。

## 未验面（如实，不冒充）

- **真实 provider**：无 `UPSTREAM_API_KEY`/真 key 环境，`KEY-RT-*` 真 key 清单（`reports/d1-realtime-true-key-checklist.json`）未执行——对 api.openai.com / Azure 的真实拨号与真实 usage 结算**未验**。
- **远端 Cloudflare 部署面**未验（本轮落后为本地 workerd）；生产部署前须在远端复跑 e2e 的等价检查。
- `header_override` / `openai_organization` 维持全仓未支持定性（见上表 #9），非本轮回归引入亦非本轮修复项。

## 变更文件（相对 `aceacd7`，含 prep 合入）

`src/realtime_ws.js`（拨号鉴权/Azure/映射/限流/计费兜底/未定价放行/双腿拨号）、`tests/test_d1_realtime_impl.mjs`（新增 15 例）、`tests/test_realtime_ws_gap009.mjs` 与 `tests/test_realtime_upstream_contract.mjs`（linked pair + 返回端断言）、`tests/mocks/realtime_upstream.mjs`（Azure 默认版/SWP 口径）、`scripts/d1-realtime-workerd-e2e.mjs`（新增 OG-2）、`scripts/d1-realtime-offline-gate.mjs`（新增 Realtime-impl 段）、`reports/d1-realtime-mcp-collection.json`（MCP 导出）、prep 资产（报告/清单/rowlevel·OAuth 契约套件）。

NEWAPI-D1-REALTIME-PARTIAL
