# GAP-006 · 复核（Vertex AI 渠道 type 41）

本轮接手时发现 GAP-006 **已经在本分支落地并推送**：提交 `6ce371e`（实现 + 单测）与
`d7c255a`（回测报告），原始报告见 `reports/iteration-006-vertex-service-account.md`。
两者均为当前分支头的祖先，远端 `migration/colab-20261126` 亦包含它们。因此本轮
**没有重写实现、没有重复造轮子、没有触碰 main 或其他 GAP**，只做独立复核并把结果留档。

## 第 0 步与撞车检查

- `/work/newapi` 是完整 git 仓库（`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 均在）；
  无需 clone，凭证文件仅通过既有 `credential.helper` 按路径引用，未读取或打印其内容。
- `git pull --ff-only origin migration/colab-20261126`：已同步。接手时本地/远端头为
  `e812c18`（任务描述中的 `a34e7bb` 是更早的头；分支已被其他会话推进）；
  收尾时其他会话又推进到 `f8d2560`（GAP-007 / GAP-031 / GAP-003）。
- 转录检索：唯一提到 GAP-006 的历史会话是已结束的 GAP-008 会话（附录引用），
  没有正在做 GAP-006 的会话；`ps` 中也无并发的 GAP-006 进程，不存在双派。
- 共享工作树中有其他会话的未提交改动（`src/index.js`、`schema.sql`、`public/` 等）。
  本轮所有写操作均在 detached worktree 完成；回测另用独立 worktree，未合并或覆盖他人改动。

## 1. 上游源码对照（QuantumNous/new-api @ 185e1e5）

读取了 `relay/channel/vertex/{service_account,url_builder,adaptor}.go`：

- `service_account.go::createSignedJWT`：PKCS#8 PEM → `jwt.SigningMethodRS256`，claims
  `iss`/`scope`/`aud`/`iat`/`exp`（`exp = iat + 35min`）；`requestAccessToken` 用
  `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` + `assertion` 换取
  `access_token` / `expires_in`，进程内 `sync.Map` + `singleflight` 缓存，5 分钟刷新边距。
- `url_builder.go::BuildAPIBaseURL/BuildPublisherModelURL`：`global` / `us` / `eu` 主机差异、
  API version 只追加一次、`projects/{p}/locations/{r}`、`publishers/{p}/models/{m}:{action}`。
- `adaptor.go`：按发布者选择 `generateContent` / `streamGenerateContent?alt=sse` /
  `rawPredict` / `streamRawPredict?alt=sse`。

本地现状（`src/channels/vertex.js` + `src/channels/vertex_gap006.js` +
`src/channels/native_adapters.js`）逐项吻合三项要求：

1. `buildServiceAccountJwt()` 用 WebCrypto `crypto.subtle.importKey('pkcs8', …)` 与
   `RSASSA-PKCS1-v1_5`/SHA-256 签 RS256 JWT；PKCS#1 私钥报本地配置错，不发网络请求。
2. `vertexAccessToken()` 把 token 放入 KV（`{get,put}` 接口，`ctx.cache || ctx.env.KV`），
   `expirationTtl = expires_in - 60`（3600 → 3540），短 token 低于 KV 60s 下限时只发不存；
   读/写失败降级为直接交换，in-flight promise 去重替代 Go `singleflight`。
3. `publisherModelUrl()` 复用 `vertexEndpoint()`，覆盖 global/us/eu 与自定义 base、
   version 去重、publisher action/`:stream…?alt=sse`；express 模式不带 project 段。
   GAP-025 的 project/region 由 `vertexRowOptions()` 从 `setting`/`settings`/`other` 读取，
   本轮未改 schema/migrate/normalizeChannel。

## 2. 开源方案复用结论（沿用原始 GAP-006 裁决并复核）

- **采用**仓库既有的 `src/channels/vertex.js`（iteration C 的原生 Vertex 适配器）作为
  JWT/KV/流的单一实现；GAP-006 门面只做薄封装，避免第二套签名器。
- **采用**上游 185e1e5 的字段与 URL 形状（含 us/eu 多区域主机名、action 列表）。
- **不采用** Go `singleflight` / `x-goog-user-project`：Worker 已有 in-flight promise map，
  且前者超出队列点名的三项。
- **不采用** express 的 `?key=` 查询参数：本仓库固定用 `x-goog-api-key` 头，
  避免凭据进入 URL 与日志。
- **不采用**上游 open-source / Imagen 端点：GAP-006 只点名 publisher chat 类端点。

## 3. 写码 → 回测循环

由于实现已落地，本轮不再写入新代码，直接回归验证：

| 套件 | 结果 |
| --- | --- |
| `node tests/test_gap006_vertex.mjs` | 11/11 |
| `node tests/test_channel_vertex.mjs` | 30/30 |
| `node tests/test_channel_adapter.mjs` | 15/15 |
| `node tests/test_gap025_channel_fields.mjs` | 17/17 |
| `node tests/test_native_channel_adapters.mjs` | 18 通过 / 1 既有失败（bedrock key 格式，原始 GAP-006 报告已记录，与本 GAP 无关） |

单测全部使用注入的 mock fetch/KV，未访问任何真实 Google 端点；私钥仅来自本地测试 fixture。

### 完整回测（隔离实例）

- 头：`e812c18`（回测开始时的工作树/远端头；GAP-006 提交已在其中）。
- `git worktree add --detach /tmp/gap006-verify-wt e812c18`，`node_modules` 符号链接；
  独占端口 **8837**（非 8787，未停他人 wrangler），全新 `--persist-to /tmp/gap006-verify-state`，
  全新 `schema.sql` + `scripts/seed.py` seed，未复用旧 D1 目录。
- 本地 gitignored `.dev.vars`：OAuth/email mock 假值、oracle 默认 JWT_SECRET，
  并按 GAP-020 接线要求补 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空=不限端口）、
  `COOKIE_SECURE=false`；不含真实密钥，工作树清理时一并删除。
- 首次尝试 **902/1004（3 skipped）** 作废：漏配 SSRF 回测开关，导致
  `base_url rejected: port … is not allowed` 连锁失败；这是配置问题，不是代码回归。
- 权威结果：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8837`
  → **1004/1004 passed，0 failed，0 skipped**（退出码 0）。
- 与基线对照：原 GAP-006 报告记录的是 **993/1003（9 pxr + 1 gemini-stream）**；
  其后分支上的 PXR/Responses 与 gemini-stream 修复已使当前头的同步基线变为
  **1004/1004**（见 `reports/iteration-020-security.md` 的隔离回测记录）。
  本轮结果与当前头基线完全一致，新增回归 0；没有把旧数当作本轮结果。
- 收尾：只停掉自己 pid 的 wrangler（8837 已关闭），移除临时 worktree、D1 状态、
  seed 文件与 `.dev.vars`；共享工作树未被改动。

## 结论

GAP-006 已经完整落地并推送，本轮复核确认三项能力（RS256/PKCS#8 JWT、KV TTL
`expires_in - 60`、publisher model URL）与上游 185e1e5 对齐，单测与全量回测均无新增回归。
本轮唯一新增内容是这份复核报告；提交前按需 rebase 到分支头，push 后用 `git ls-remote`
核对远端。未改 main，未动其他 GAP，未提交任何凭据。

GAP-006-DONE
