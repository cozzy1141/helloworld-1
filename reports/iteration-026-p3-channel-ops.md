# iteration 026 P3 — 渠道运维 API（第三批：codex / plugin / ollama / vllm / sglang）

- 日期：2026-11-27
- 仓库：`/work/newapi`，分支 `migration/colab-20261126`
- 基线：`a627a2c`（`git pull --ff-only` 直达，仅带入 P2 报告）
- 上游基线：`QuantumNous/new-api @ 185e1e5`
- 执行器：`pi-remote`（qoder-cn-remote Initialize 连续两次超时，按用户要求不再切回）
- 并行会话：确认不存在第二个 GAP-026 P3；存在 GAP-025 会话在 `src/index.js` 的 `normalizeChannel` 区域工作。本次只在 `handleChannel` 内 P3 专属区域插入路由，未改动 `normalizeChannel` 及其附近代码，未改 `main`、`wrangler.toml`、schema 或任何 P1/P2 文件。

## 1. P1/P2 之后的渠道运维端点全景（先列清单再实现）

上游 `router/channel-router.go @185e1e5` 中，扣掉 P1（priority/order/reorder、ops、models、models_enabled、default_base_urls、tag/models、update_balance task query）与 P2（upstream_updates detect/detect_all/apply/apply_all、delete disabled、batch、fix、tag disabled/enabled、PUT tag、batch/tag）后，剩余端点如下：

| 端点 | 归属 | 本批处理 |
| --- | --- | --- |
| `GET /api/channel/fetch_models/:id`、`POST /api/channel/fetch_models` | 模型拉取 | 否（批次外，未实现） |
| `POST /api/channel/copy/:id` | 渠道复制 | 否（批次外，未实现） |
| `POST /api/channel/:id/key`（含 step-up 变体） | 密钥轮换 | 否（批次外，未实现） |
| `GET /api/channel/:id/codex/usage`、`.../reset-credits`、`POST .../usage/reset`、`POST .../codex/refresh` | Codex | ✅ |
| `GET /api/channel/:id/plugin_credentials`、`POST /api/channel/:id/plugin_login`（含 step-up）、`POST /api/channel/plugin_login` | 插件登录 | 仅只读凭据视图；登录流程延后（见 §4） |
| `POST /api/channel/ollama/pull`、`POST /api/channel/ollama/pull/stream`、`DELETE /api/channel/ollama/delete`、`GET /api/channel/ollama/version/:id` | Ollama | 非流式 pull/delete/version；pull/stream 延后（见 §4） |
| `GET /api/channel/:id/vllm/status`、`GET /api/channel/:id/sglang/status` | 推理服务状态 | ✅ |

因此本批**实际实现 10 条路由**，没有触碰 `fetch_models`、`copy`、`key` 等批次外端点，也没有实现两条延后路由（不会留下半吊子入口）。

## 2. 实现内容

新增独立模块 `src/channel_ops_gap026_p3.js`（386 行），在 `src/index.js` 的 `handleChannel`（已有 `currentUser` + `requireAdmin`，管理员鉴权复用，不重复造轮子）中接入：

| 方法 / 路径 | 语义 | 上游参照 |
| --- | --- | --- |
| `GET /api/channel/:id/codex/usage` | 校验 type=57，取首行 OAuth key，GET wham/usage | `controller/codex_usage.go`、`service/codex_oauth.go` |
| `GET /api/channel/:id/codex/usage/reset-credits` | GET wham/rate-limit-reset-credits | 同上 |
| `POST /api/channel/:id/codex/usage/reset` | POST wham/.../consume，UUID v4 请求体 | 同上 |
| `POST /api/channel/:id/codex/refresh` | 用 refresh_token 向 OpenAI OAuth 换 token，解析 JWT 里的 `chatgpt_account_id`/email，写回规范化 key（含 `type=codex`、`last_refresh`、`expired`） | `service/codex_credential_refresh.go` |
| `GET /api/channel/:id/plugin_credentials` | 逐行解析插件凭据，仅返回 index/label/account_id/expires_at/needs_login | `controller/provider_plugin.go`、`service/provider_plugin_login.go` |
| `POST /api/channel/ollama/pull` | type=4，POST `{base}/api/pull`，`stream:false` | `controller/channel.go` `OllamaPull*` |
| `DELETE /api/channel/ollama/delete` | type=4，POST `/api/delete` | 同上 |
| `GET /api/channel/ollama/version/:id` | type=4，GET `/api/version` | 同上 |
| `GET /api/channel/:id/vllm/status` | type=62，并发探 `/health`、`/version`、`/v1/models`、`/metrics` | `controller/channel_inference.go` |
| `GET /api/channel/:id/sglang/status` | type=63，同上但版本路径 `/server_info` | 同上 |

关键点与边界：

- Codex 渠道号沿用上游常量：Ollama=4、Codex=57、VLLM=62、SGLang=63；OAuth URL/客户端 ID 与上游一致。
- wham 请求头 `Authorization: Bearer`、`chatgpt-account-id`、`originator: codex_cli_rs`；非 2xx 计入 `upstream_status`，非 JSON 响应原样返回（与 Go 端一致）。
- refresh 失败（key 非 JSON、无 refresh_token、HTTP 错误、非法 token 响应、超时）全部 fail-closed；刷新响应缺省 refresh_token 时保留旧值（与上游直接覆盖的差异已在源码注释标明）。返回值/审计只含非敏感摘要，不回显 token。
- 插件凭据视图对 `data` 等秘密字段一律不输出；`expires_at <= now` 标 `needs_login`。
- Ollama URL 复用本地 `src/channels/ollama.js` 的 `ollamaRoot`（去掉 `/v1` 并校验协议/主机，禁止 userinfo/query/fragment）；模型名必填，pull 用 `stream:false` 同步返回最终结果。
- vllm/sglang 四个端点独立采样：对每个失败端点记录 `status/error`（`http_error`/`request_failed`/`invalid_response`），无效指标行（bucket/负数/NaN）过滤，绝不把渠道 key 回显到响应；base URL 做 SSRF 式基本校验。
- **审计**：每条成功路由都写 `admin_audit`，action 分别为 `channel_codex_${kind}`、`channel_codex_refresh`、`channel_plugin_credentials_read`、`channel_ollama_${kind}`、`channel_ollama_version`、`channel_${vllm|sglang}_status`；detail 只记 id/name/模型和 HTTP 状态，不含凭据/token。鉴权或参数校验失败属于前置拦截，不进入业务审计（沿用 P1/P2 约定）。

## 3. 复用 / 弃用调研（开源方案）

- **采用**：上游 `QuantumNous/new-api @185e1e5` 的 `codex_usage.go`、`codex_credential_refresh.go`、`provider_plugin.go`、`channel.go` Ollama 分支、`channel_inference.go` 的路径、字段和状态码，按 Worker/D1 语义重写。理由：与上游线上一一对应，避免自造协议。
- **采用**：仓库内既有 `src/channels/ollama.js#ollamaRoot` 与 `handleChannel` 管理员守卫、`createAuditLog` 助手，避免重复实现 URL 规范化/鉴权/审计。
- **弃用**：上游 `service/provider_plugin_login.go`（约 750 行）整体移植——依赖 Go step-up 挑战、插件 HTTP 客户端、加密凭据存储和上游账号体系，本地没有等价契约；整体移植会得到无法验证的半成品。
- **弃用**：上游 Ollama pull 的 SSE 流式透传——Worker 本地测试没有稳定的上游流契约，且本批目标是运维管理面而非下载进度展示；用 `stream:false` 保持终态一致。
- **弃用**：Go `gin` 路由/middleware 与 `model/channel.go` 直接复用——运行时不同（Cloudflare Worker + D1），只借鉴语义。没有引入新的 npm/pip 依赖。

## 4. 明确延后项及理由（不是半成品）

1. **插件登录全流程**（`POST /:id/plugin_login`、`POST /plugin_login`，含 step-up）：上游包含设备码/PKCE 类挑战、插件侧端点探测、加密凭据落库、账号过期续期。当前仓库没有这些上游端点的契约或 mock，无法端到端验证；本批只实现可验证且对运维有价值的**只读凭据视图**（含 needs_login），登录流程留待单独批次连同 mock/契约测试一起做。延后项没有注册任何路由。
2. **Ollama pull streaming**（`POST /ollama/pull/stream`）：上游是 SSE 进度流，涉及分块、心跳与客户端断线语义；本批实现 `stream:false` 的管理接口，拉取动作和终态完整可用，流式进度留待专门批次。延后项没有注册任何路由。

## 5. 测试与验证

新增 `tests/test_channel_ops_gap026_p3.mjs`：**27/27 通过**。覆盖常量、key 解析与不回显错误、三个 wham 路径/请求头/UUID、JWT claim 提取、refresh 成功/保留 refresh_token/各类失败与超时、插件视图脱敏、Ollama URL/model/version、vllm/sglang URL 校验/指标过滤/四端点聚合、`index.js` 路由与 `admin_audit` 接线静态断言，以及延后路由未接线断言。

回归：`test_channel_ops_gap026` 27/27、`test_channel_ops_gap026_p2` 39/39、`test_channel_priority` 30/30、`test_gap035_model_whitelist` 36/36、`test_system_ops_gap039` 18/18、`test_channel_keys` 35/35；`node --check src/index.js` 通过。

隔离回测：在 `69210a5` 的独立 detached worktree（`/tmp/newapi-p3-backtest`）中创建全新持久化目录 `/tmp/newapi-p3-persist`，先执行 `schema.sql` 再写入 `scripts/seed.py` 新生成的种子；`.dev.vars` 位于该 worktree 且被 gitignore，使用 `GITHUB_CLIENT_SECRET` 伪值、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`；wrangler dev 独占端口 **8813**（未触碰他人 8787 等进程），回测后仅关闭本次 workerd 并移除该 worktree/临时目录。

回测命令：`JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8813`

结果：**993/1003 passed**（`reports/backtest-local.json`，生成在临时 worktree，未污染仓库）。10 个失败与预期基线完全一致：9 个 `pxr:` + 1 个 `gemini-stream: fragmented functionCall args reach chat as one call`；无新增回归。

真实 Worker 冒烟：unauth 访问 codex usage → 401；管理员访问插件凭据视图 → 200 且只返回非敏感摘要、写 `channel_plugin_credentials_read` 审计；vllm status → 200 且四个端点各自报告 `request_failed`、写 `channel_vllm_status` 审计；codex usage/refresh 对不可达上游返回友好错误且不泄露 key；拉模型请求落到正确渠道类型校验；未注册的 `plugin_login`/`pull/stream` → 404。

## 6. 提交与同步

- 代码检查点：`69210a541b7589055081e5cc1f1c0576d26dda59`，在回测前 `git pull --rebase`（autostash 保护并行会话的未提交文件）后推送。
- `git ls-remote origin heads/migration/colab-20261126` 已验证远端头部与该提交一致；未 force push。
- 本报告作为回测后的第二个提交推送；推送前再次 `git pull --rebase`，仅提交本报告，不包含并行会话的删除/新增文件和任何秘密。

GAP-026-P3-DONE
