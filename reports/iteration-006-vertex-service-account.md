# GAP-006 · Vertex AI 渠道（type 41）：服务账号 / KV token / publisher URL

基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`，
对照 `relay/channel/vertex/{adaptor,service_account,url_builder}.go`（及其单测）。
队列条目：`reports/upstream-gap-queue.md` GAP-006。

## 开工前检查（Step 0）

- `/work/newapi` 是完整 git 仓库：`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 均在；
  无需 clone。凭证文件只在 `git config --global credential.helper` 中按路径引用，未读取/打印内容。
- HEAD `a34e7bb`，`git pull --ff-only origin migration/colab-20261126` → already up to date；
  `git ls-remote` 远端分支头同为 `a34e7bb`，转录中无其他会话在做 GAP-006，不存在双派。
- 工作区里有其他会话的未提交文件；本次只 `git add` 下列文件，不合并、不覆盖别人的改动。
  缺失的 `public/` / `.github/` 跟踪文件是同步残留（wrangler `[assets]` 需要它们），
  用 `git checkout --` 恢复原样，未提交这些恢复。
- 未改 `main`，未改 `src/index.js`（GAP-054 并行会话的领地），未动 schema/migrate/normalizeChannel（GAP-025 已落地）。

## 上游差距与实现

| 上游行为 | 本地实现 |
| --- | --- |
| `service_account.go::createSignedJWT`：PKCS#8 PEM → RS256 JWT，claims `iss`/`scope`/`aud`/`iat`/`exp` | 复用 `src/channels/vertex.js::buildServiceAccountJwt`：`crypto.subtle.importKey('pkcs8')` + `RSASSA-PKCS1-v1_5`/SHA-256；`kid` 取自 `private_key_id`；PKCS#1/坏 PEM 为本地配置错 |
| `requestAccessToken/exchangeJwtForAccessToken`：form POST（`grant_type` + `assertion`）换 `access_token` 与 `expires_in` | `vertexAccessToken` 自行做同一交换；非 Google token_uri 被拒绝；401（`invalid_grant`）与 502/5xx 分型透传，不缓存失败 |
| `sync.Map` 进程内 token 缓存 + 5 分钟刷新边距 | 保留内存缓存 + in-flight 去重；**KV TTL 按本任务要求改为 `expires_in - 60`**（`expirationTtl`，3600s → 3540s），短 token 低于 KV 60s 下限时只发不存；KV 读/写失败降级为直接交换 |
| `url_builder.go::BuildAPIBaseURL/BuildPublisherModelURL`：区域主机（global / us / eu / 普通区域）、一次性 API version、`projects/{p}/locations/{r}`、`publishers/{p}/models/{m}:{action}` | `vertexEndpoint` 补齐 `global`/`us`/`eu` 主机与 `vertex_api_version`，避免 base URL 已带版本号时重复 `/v1`； GAP-006 新模块 `src/channels/vertex_gap006.js` 暴露 `publisherModelUrl()`，并按上游 action 生成 `:generateContent` / `:streamGenerateContent?alt=sse` / `:rawPredict` / `:streamRawPredict?alt=sse` |
| `info.ChannelOtherSettings.VertexProjectID`、`channel.Other` 的 region | GAP-025 已存 `setting`/`settings`/`other`；新模块 `vertexRowOptions()` 直接读这些列，不修改 schema/normalizeChannel；`prepareVertexRequest` 从 `ctx.cache` 或 `ctx.env.KV` 取 KV 绑定 |

改动文件：

- `src/channels/vertex_gap006.js`（新）：GAP-006 薄门面（JWT / token / publisher URL / GAP-025 行选项），
  复用 `vertex.js` 的单一实现，不再造第二套签名器。
- `src/channels/vertex.js`：token 边距 300s → 60s（KV TTL = `expires_in - 60`，可注入 `skewSec`）；
  `vertexEndpoint` 支持 version/action 与多区域主机。
- `src/channels/native_adapters.js`：type 41 的 `endpoint` / `prepareRequest` / `authHeaders`
  改走 GAP-006 门面（最小接线，不改 adapter 契约与 index.js）。
- `tests/test_gap006_vertex.mjs`（新）、`tests/test_channel_vertex.mjs`（同步过期断言与上游 stream URL）。

## 开源方案复用

- **采用**仓库已有的 `src/channels/vertex.js`（iteration C 的 Vertex 原生适配器）作为 JWT/KV/请求
  的单一实现来源；本 GAP 只补 TTL、URL builder 与接线，避免重复造轮子。
- **采用**上游 `service_account.go` / `url_builder.go` 的字段与 URL 形状（含 us/eu 多区域主机名），
  因为队列指定的就是该基准。
- **不采用**上游 `x-goog-user-project` 头与 Go `singleflight`：前者超出本 GAP 的三项范围；
  后者在 Worker 里已有 in-flight promise map 达成同样效果。
- **不采用**上游 express 模式的 `?key=` 查询参数：本仓库使用 `x-goog-api-key` 头，
  避免凭据落入 URL/日志（本地既有测试也固定该行为）。
- **不采用**上游开放模型（Llama MaaS）与 Imagen/向量端点：队列 GAP-006 只点名 publisher
  generateContent/rawPredict，保持 chat 范围。

## 单元测试（写码→回测循环第 1 轮）

- `node tests/test_gap006_vertex.mjs`：**11/11**（JWT 的 RS256/kid/exp 与验签；PKCS#1 报错；
  KV `expirationTtl=3540` 命中/过期刷新；短 token 的 KV 60s 下限；401/503/502 透传且不缓存；
  publisher URL 的 global/us/eu/自定义 base/version/express；GAP-025 行字段；env.KV；错误透传）。
- `node tests/test_channel_vertex.mjs`：**30/30**（同步原有 TTL/URL 断言到新语义）。
- 相关回归：`test_channels_c` 30/30、`test_channel_adapter` 15/15、
  `test_native_channel_adapters` 18/19（唯一失败为 **既有** bedrock key 格式用例，
  在未改动的 HEAD 归档上复现同样失败）、`test_gap005_*` 全通过、`test_gap025_channel_fields` 17/17。
- `npm run test:unit` 会在 `test_gap023_pat_wiring.mjs` 因需要 8787 上的 worker 而停止（既有环境限制，GAP-025 报告已记录）；
  完整回测使用下文隔离实例。

## 完整回测

- **checkpoint**：实现+单测先提交并推送为 `6ce371e`（push 后 `git ls-remote` 核对远端头一致）。
- **第一次尝试作废**：直接在主工作树起隔离实例 `:8826`（全新 D1 seed）跑出 **921/1003**，
  多出的失败是 `embeddings/moderations/rerank/completions` 的 `(void 0) is not a function`。
  原因是并行 GAP-054 会话此刻有**未提交**的 `src/index.js` 改写（51 行新增 / 1252 行删除），
  wrangler 从工作树读到了这份中间态；该结果不代表本 GAP，已丢弃。
  该隔离实例已停，未触碰 8787。
- **权威回测**：为排除并行工作树污染，改用 `git worktree add --detach /tmp/gap006-wt 6ce371e`
  （只用已推送的 checkpoint 代码 + 主仓库原有的未跟踪基础模块），全新 `--persist-to` 目录，
  `schema.sql` + 全新 seed；临时 `.dev.vars`（`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、
  `EMAIL_MOCK=1`、假 `GITHUB_CLIENT_SECRET`、`JWT_SECRET=dev-only-insecure-secret-change-me`）不提交。
  隔离 `wrangler dev --port 8827 --ip 127.0.0.1 --persist-to /tmp/gap006-wt-state`（非 8787）。
  命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8827`
  → **993/1003**，失败恰为基线 **9 × pxr + 1 × gemini-stream**，无新增回归：

  | 失败组 | 条目 |
  | --- | --- |
  | pxr（9） | previous_response_id reaches a same-wire Responses channel; Responses object echoes previous_response_id; chained request is billed once (consume log written); stateless cross-wire conversion rejects previous_response_id (400); the same cross-wire call without the reference reaches the channel; rejected stateful conversion writes no consume log; soft error is rendered in the client protocol envelope; unpriced model admitted when its channel names it (no offline echo); unpriced model request is billed |
  | gemini-stream（1） | fragmented functionCall args reach chat as one call |

- 收尾：`:8827` 隔离实例已停（仅本会话进程），临时 worktree / D1 状态 / `.dev.vars` 已清理；
  `reports/backtest-local.json|md` 同步为权威结果但不纳入本 GAP 提交；未提交任何密钥或凭据。

GAP-006-DONE
