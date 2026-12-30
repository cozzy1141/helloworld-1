# newapi · Cloudflare 版设计文档

## 1. 背景与目标

`newapi.stickland.top` 是一个 NewAPI（LLM API 中转/管理系统）实例。第一次执行时该域名为空——
无 DNS 记录、无 Cloudflare Worker/Pages。本任务的目标：从零搭建一个**自包含、可回测、可自动部署**
的 Cloudflare 原生版本，并在后续逐次迭代中不断完善。

设计参照：
- `stickland1101/new-api-middleware`（轻量 NewAPI 前端 + API 代理，含完整 API 文档 `docs/`）
- New API 上游的统一响应格式与数据模型（`{success,message,data}`、token/用户/日志模型）

## 2. 架构

```
浏览器 ──HTTPS──> Cloudflare Edge
                    │
                    ├─ /config, /api/*, /v1/*  ──> Worker (src/index.js 路由)
                    │                                  ├─ D1 (newapi-db): users/tokens/logs/redemptions/options
                    │                                  ├─ KV  (newapi-kv): 会话/缓存预留
                    │                                  └─ 上游 LLM (可选 UPSTREAM_BASE_URL)
                    └─ 其它路径 ──> Workers Assets (public/ 静态看板)
```

- **运行时**：单个 Worker，`compatibility_date=2025-06-01`，`run_worker_first=true`。
- **数据**：D1 关系库，5 张表 + 5 个索引（见 `schema.sql`）。
- **凭据**：`JWT_SECRET` / `ADMIN_PASSWORD` / `UPSTREAM_*` 仅通过 secret / env 注入，不入库。

## 3. API 契约（对照 new-api-middleware/docs）

| 端点 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `/config` | GET | 公开 | 品牌名/GitHub ClientId/版本，前端启动读取 |
| `/api/status` | GET | 公开 | 健康检查、版本、用户/模型计数 |
| `/api/user/login` | POST | 公开 | 登录，下发签名会话 Cookie |
| `/api/user/register` | POST | 公开 | 注册（含邀请码返利） |
| `/api/user/logout` | GET | 会话 | 清除 Cookie |
| `/api/user/self` | GET | 会话 | 当前用户信息（quota/aff 等） |
| `/api/user/models` | GET | 会话 | 可用模型名列表 |
| `/api/user/topup{,/info,/self}` | GET/POST | 会话 | 充值配置/记录/兑换码 |
| `/api/user/aff_transfer` | POST | 会话 | 邀请收益划转 |
| `/api/user/reset` | POST | 会话 | 修改密码 |
| `/api/token/` `/api/token/:id` | GET/POST/PUT/DELETE | 会话 | 令牌 CRUD |
| `/api/log/self` | GET | 会话 | 使用日志（分页/过滤） |
| `/api/pricing` | GET | 公开 | 模型定价 + group_ratio + vendors |
| `/api/oauth/*` `/api/verification` | - | - | 迭代 1 占位（无邮件/OAuth provider） |
| `/v1/models` | GET | Bearer sk- | OpenAI 兼容模型列表 |
| `/v1/chat/completions` | POST | Bearer sk- | 聊天补全 + 配额扣减 + 日志；`stream:true` 时为 SSE 流 |
| `/v1/messages` | POST | Bearer/x-api-key | Anthropic Messages 协议中转（迭代 11） |
| `/v1/responses` | POST | Bearer sk- | OpenAI Responses API 中转；`stream:true` 时为 Responses SSE（迭代 12） |
| `/v1/embeddings` | POST | Bearer sk- | OpenAI 兼容向量接口（RAG 召回；prompt-token 计费，迭代 24） |
| `/v1/rerank` | POST | Bearer sk- | Cohere/Jina 兼容重排序（RAG 精排；query+documents 按 prompt token 计费，迭代 31） |
| `/v1/images/generations` | POST | Bearer sk- | OpenAI 图像生成（按次 `ModelPrice` 计费，`n≤128`）；有渠道透传、无渠道离线回显（迭代 29） |
| `/v1/images/{edits,variations}` | POST | Bearer sk- | 明确 501 `NOT_IMPLEMENTED`（迭代 29） |

统一响应：管理类接口始终 HTTP 200 + `{success,message,data}`；`/v1/*` 遵循 OpenAI 错误格式。

**流式补全（迭代 3）**：`POST /v1/chat/completions` 带 `stream:true` 时，响应改为
`Content-Type: text/event-stream`（`no-cache` + CORS），逐帧下发 OpenAI 兼容的
`chat.completion.chunk`：首帧 `delta.role=assistant`，其后 `delta.content` 分片，
倒数第二帧 `finish_reason=stop`；当 `stream_options.include_usage=true` 时追加一个
`choices:[]` 的 usage-only 帧，最后以 `data: [DONE]` 结束。配额与日志计费对流式/非流式
共用同一 `bill()` 逻辑，保证不遗漏。上游可通过 `TransformStream` 透传并从帧中累计 usage。

## 4. 安全设计

- **密码**：PBKDF2-SHA256 / 100000 迭代 / 16B 随机盐，格式 `pbkdf2$iters$salt$hash`。
  JS（WebCrypto）与 Python（hashlib）实现互操作——回测用 Python oracle 独立验签，确保一致。
- **会话**：HMAC-SHA256 签名 token，含 `uid/iat/exp`（30 天），HttpOnly + SameSite=Lax Cookie。
  回测用 Python `hmac` 独立验证签名与过期。
- **API Key**：`sk-` 前缀随机 48 hex，库中只存 SHA-256，明文仅在创建时返回一次。
- **配额**：每次补全按 token 用量计费，同步扣用户与令牌额度并落日志。
- **越权防护**：令牌/crud/日志查询均按 `user_id` 隔离；模型白名单按令牌校验。

## 5. 回测设计（每次提交前必跑）

`tests/backtest.py` 是一套**事件回放 + 独立 oracle** 测试：

1. 用 Python `hashlib.pbkdf2_hmac` / `hmac` 独立实现密码与会话校验（不复用 JS 代码），
   因此若 Worker 的加密逻辑有偏差，oracle 校验会失败。
2. 覆盖：公开端点、登录正负例、会话验签、令牌 CRUD、`/v1`  Relay、用量日志、配额扣减、
   兑换码单次使用、静态资源。
3. `local` 模式自动 `--reset` 本地 D1，保证**可重复执行**（已实测连续两次 26/26）。
4. `online` 模式对已部署域名跑冒烟，对一次性兑换码做容错。

CI（`.github/workflows/deploy.yml`）：`main`/`beta` 均跑构建校验 + 本地回测；仅 `main`
在回测通过后部署生产 + 线上回测。即"提交前回测"被固化为流水线门禁。

## 6. 迭代记录

### 迭代 1（2026-11-16）
- 从空域名 bootstrap：创建 GitHub 仓库 `stickland1101/newapi`、D1 `newapi-db`、KV `newapi-kv`。
- 完成 Worker API（15+ 路由）、D1 schema、静态看板接入、回测与 CI/CD。
- 本地回测 26/26；部署后线上回测 26/26。

### 迭代 2（2026-11-16）— 前后端契约对齐（本次）
对照随仓库交付的静态看板 `public/js/api.js` 与上游 New API 的 API 契约，发现并修复 3 处真实缺陷：
- **`/api/pricing` 响应结构**：原返回 `{data:{data:PRICING,...}}`（多嵌套一层）且 `ok()` 忽略了第 3 个参数导致 CORS 头丢失，
  看板定价卡片因此无法渲染。改为上游一致结构 `{success,message,data:PRICING[],group_ratio,vendors}` 并显式用 `json()` 保留 CORS。
- **兑换码字段别名**：看板 `redeemTopupCode` 发送 `{key}`，Worker 只读 `body.code`。改为两者兼容；新增种子码 `ALIAS-2026` 供回测。
- **修改密码路由**：看板 `changePassword` 使用 `PUT /api/user/self` + `{original_password,password}`，Worker 未实现。
  新增该路由（兼容旧 `POST /api/user/reset` 的 `old_password`），返回与原密码错误校验。
- 版本号统一升至 `1.1.0-cloudflare`。
- 回测新增 8 项断言（定价顶层结构/CORS、key 别名兑换、PUT 改密正例/错旧密码/新密码登录），本地 **34/34**、连续两次幂等通过；
  部署后线上回测 **34/34** 通过。Worker 版本 `d7a866e4`，回滚点 `22e2361f`。

### 迭代 3（2026-11-16）— 流式 SSE 补全（本次）
对照上游 New API 的 `/v1/chat/completions`，发现 CF 版**完全忽略 `stream` 参数**：
即便请求 `stream:true` 也返回一次性 JSON（`object: chat.completion`），导致 OpenAI 官方 SDK、
LobeChat、ChatGPT-Next-Web 等所有默认流式客户端无法逐字渲染甚至解析失败——这是 API 网关最核心
能力之一的实质性缺失。本次补齐：
- 新增 `src/sse.js`：`sseHeaders` / `frame` / `buildChatStream` / `completionToStream` /
  `passthroughUpstreamStream`，完整实现 OpenAI `chat.completion.chunk` 分帧、`[DONE]` 与
  `stream_options.include_usage` 的 usage-only 帧（`choices:[]`）。Cloudflare Workers 原生
  `ReadableStream` / `TransformStream` 使边缘流式零额外依赖。
- `src/index.js`：`/v1/chat/completions` 分流流式/非流式；计费+日志抽成共用 `bill()`，
  两条路径统一扣配额、落日志。有上游时以 `TransformStream` 透传并从 SSE 帧累计真实 usage 计费，
  上游若忽略 `stream` 返回 JSON 则降级为单帧 SSE；无上游时分块流式输出本地 echo。
- 错误路径（未知模型/无权限/额度不足）在建立流之前校验，仍返回 OpenAI JSON 错误，不污染 SSE。
- 版本号升至 `1.2.0-cloudflare`。
- 回测新增 16 项独立断言（SSE 头/CORS/no-cache、多帧、`[DONE]`、chunk 结构、role 首帧、
  内容重组、finish_reason、usage 帧与空 choices、流后配额扣减、错误回退 JSON），
  本地连续两次 **50/50** 通过。

### 迭代 4（2026-11-16）— 管理员用户管理后台（本次）
对照上游 New API 的 `adminRoute`（`router/api-router.go`，整组挂 `middleware.AdminAuth()`），
发现 CF 版数据模型里**已有管理员角色（`role=10`），却没有任何一个管理端点**——管理员无法列出、
搜索、创建、编辑、禁用或删除用户，也无法调整额度或提升/降级用户。一个"中转管理系统"却缺失
最核心的运营后台能力。本次对照上游 `controller/user.go` / `user_quota.go` 逐项补齐：

- 新增管理端点（全部 `role>=10` 门禁）：
  - `GET /api/user/` `GET /api/user/search` `GET /api/user/:id` — 分页列表/关键字搜索/详情，
    字段白名单投影，**绝不外泄 `password_hash`**；支持 `p/page`、`page_size`、`role`、`status`、
    `sort_by`/`sort_order`（排序列白名单，防 SQL 注入）。
  - `POST /api/user/` `PUT /api/user/` `DELETE /api/user/:id` — 创建/更新/硬删除（级联清理令牌、
    日志、兑换记录引用）。
  - `POST /api/user/manage` — `add_quota`（`mode=add|subtract|override`，正值校验、越界保护）、
    `disable`/`enable`、`delete`、`promote`/`demote`（仅 root 可提升管理员）。
  - `GET /api/audit/` — 追加式管理员操作审计流水。
- 权限模型忠实上游 `canManageTargetRole`：`myRole==100(root) || myRole>targetRole`，普通管理员
  不可操作同级/更高角色、不可创建同级/更高角色、不可禁用超级管理员、不可禁用自己；`promote`
  仅 root 可用。角色/额度/字段二次白名单（DB 层 defence-in-depth）。
- `schema.sql` 幂等新增 `admin_audit` 表与索引；`seed.py --reset` 同步清理审计表以保证回测幂等。
- 版本号升至 `1.3.0-cloudflare`。
- 修复实现中发现的 `status`/`quota` 列占位符错位 bug（并固化为回归断言）。
- 回测新增 24 项独立断言（非管理员 403、列表/搜索/详情、无密码哈希外泄、创建与列序回归、
  同级提权拒绝、三种额度模式+回读、非正 delta 拒绝、禁用/启用+登录强制、更新持久化、
  审计流水、同级管理拒绝、删除级联），本地连续两次 **74/74** 通过。
### 迭代 5（2026-11-16）— 令牌过期时间（expired_time）
对照上游 `model/token.go` 与 `middleware/auth.go`：上游令牌有 `ExpiredTime`（默认 `-1` 表示永不过期），
鉴权中间件对每个请求执行 `expired_time != -1 && expired_time < now` 判定，命中则返回 401
`ACCESS_TOKEN_EXPIRED`。随看板下发的建令牌表单已在发送 `expired_time`（7/30/90/365 天或永不过期），
但 CF 版此前**完全没有该字段**：schema 无列、`createToken` 忽略该参数、`/v1/*` 从不校验——
本应到点自动失效的令牌（临时/对外分享）会永久有效，是鉴权体系的实质缺口。本次补齐：
- `schema.sql` 的 `tokens` 增加 `expired_time INTEGER NOT NULL DEFAULT -1`；新增幂等迁移脚本
  `scripts/migrate.py`（按 `pragma_table_info` 判断缺列才 `ALTER TABLE`，local/remote 均可重复执行），
  并接入 `scripts/deploy.sh`——因 `CREATE TABLE IF NOT EXISTS` 不会给已存在的线上表加列。
- `src/db.js` `createToken` 写入 `expired_time`（缺省 `-1`，非数值回退 `-1`）。
- `src/index.js`：建令牌接收 `expired_time`（缺省 `-1`）；`tokenView` 回传该字段供看板读取；
  `/v1/*` 在解析令牌后、路由分发前统一校验过期，命中返回 OpenAI 风格 401
  （`code: ACCESS_TOKEN_EXPIRED`，与上游对齐），`/v1/models` 与 `/v1/chat/completions` 同时覆盖。
- 版本号升至 `1.4.0-cloudflare`。
- 回测新增独立 oracle 断言（三组令牌：永不/未来/过去）：字段回显、默认值 `-1`、
  两组 `/v1` 端点的放行/拒绝、`ACCESS_TOKEN_EXPIRED` 错误码与错误信息、按上游规则独立计算期望，
  并在用例末尾清理令牌。
- 回测：与管理端功能合并后本地连续两次 **89/89**（令牌过期相关新增 15 项断言：三种 expired_time
  情形 × 两端点 + 字段/错误码），Worker dry-run 构建通过。提交后随 main 自动部署并跑线上回测。

### 迭代 6（2026-11-16）— 每日签到（Daily Check-in）（本次）
对照上游 New API 的 `controller/checkin.go` + `model/checkin.go` + `setting/operation_setting/checkin_setting.go`
（路由 `selfRoute.GET/POST /api/user/checkin`），发现 CF 版**完全没有签到能力**：既无 `checkins` 表，也无
`/api/user/checkin` 端点，用户无法每日领取免费额度——这是新 API 最核心的用户留存/促活功能之一。本次补齐：

- `schema.sql`：新增 `checkins` 表，`UNIQUE(user_id, checkin_date)` 复合唯一约束作为**并发安全的原子防重闸**，
  配套 `(user_id, checkin_date)` 索引；`seed.py --reset` 同步清理以保证回测幂等。
- 配置对齐上游 `CheckinSetting`：`CHECKIN_ENABLED` / `CHECKIN_MIN_QUOTA` / `CHECKIN_MAX_QUOTA`
  （wrangler.toml vars，默认 `true` / 1000 / 10000）；`/config` 增 `checkinEnabled` 供前端控制显隐。
- `GET /api/user/checkin?month=YYYY-MM`：返回 `{enabled,min_quota,max_quota,checked_in_today,stats}`；
  `stats` 含本月记录（仅 `checkin_date`/`quota_awarded`，绝不外泄 `user_id`）与全时段 `total_checkins`/`total_quota`。
  日期用 **UTC** `YYYY-MM-DD`，规避边缘节点时区差异。
- `POST /api/user/checkin`：WebCrypto **拒绝采样**生成 `[min,max]` 无偏随机奖励（忠实上游 `rand.Intn`）；
  以 `INSERT OR IGNORE` + `meta.changes` 判定是否首次签到，重复当天请求拒绝且不重复入账；
  成功后额度入账并记 `type=1` 系统日志（对齐上游 `LogTypeSystem`）。
- 前端：余额页新增签到卡片（受 `/config.checkinEnabled` 控制），`api.js` 增 `getCheckinStatus`/`doCheckin`，
  `dashboard.js` 增签到动作与状态刷新，`ui.js` 进入余额页时刷新卡片，`shared.css` 增样式。
- 版本号升至 `1.5.0-cloudflare`（在迭代 5 令牌过期的 `1.4.0` 基础上递增）。
- 回测新增 18 项**独立 oracle** 断言（配置面/鉴权/额度范围/UTC 日期/额度精确入账/重复拒绝且不双扣/
  月度记录/全时段统计/字段脱敏/系统日志/非法 month 回退）。与迭代 5 令牌过期功能合并后，
  **两套功能同时在线**，本地连续两次 **107/107** 通过（本地全新 D1 重建以纳入 `expired_time` 列）。

### 迭代 7（2026-11-16）— 双因素认证 TOTP（本次）
对照上游 `common/totp.go` + `model/twofa.go` + `controller/twofa.go` + `service/twofa.go`
（路由 `selfRoute.GET/POST /api/user/2fa/*`、`userRoute.POST /api/user/login/2fa`），
发现 CF 版**完全没有 2FA**：既无 `twofa` 表，也无任何端点，密码是唯一凭证——对中转管理系统而言，
账户被盗即可耗尽全部额度，是账户安全的实质缺口。本次对照上游逐项补齐：

- `src/totp.js`（新）：RFC 6238 TOTP——base32 编解码（RFC 4648）、WebCrypto HMAC-SHA1、
  8 字节大端计数器的动态截断、6 位码、`±1` 步校验窗口（对齐 `pquerna/otp` 默认 skew）；
  20 字节随机密钥、otpauth:// URI、4 个 `XXXX-XXXX` 备用码。
- `schema.sql`：`twofa` 表（user_id 主键 / secret / is_enabled / backup_codes JSON /
  failed_attempts / locked_until）；备用码只存 SHA-256 哈希，密钥永不外泄。
- 登录两段式：启用 2FA 后 `POST /api/user/login` 不再直接下发会话，而是返回短时效 HMAC
  挑战 token（`purpose=2fa-login`，5 分钟，独立于会话密钥用途，不可互相重放）；
  `POST /api/user/login/2fa` 用 TOTP 或备用码兑换真实会话。会话 token 结构保持不变，
  既有登录回测零回归。
- 管理端点（均需会话 + 密码 step-up）：`GET /api/user/2fa/status`（enabled/剩余备用码/locked，
  绝不外泄密钥）、`POST setup`（生成密钥+备用码，待确认）、`POST enable`（oracle TOTP 确认激活）、
  `POST disable`、`POST backup_codes`（重新生成）。
- 锁定策略忠实上游 `MaxFailAttempts=5` / `LockoutDuration=300s`：`login/2fa` 连续失败达 5 次
  锁定 300 秒，锁定期间即使正确验证码也拒绝；成功兑换/重新生成备用码清零计数。备用码单次使用。
- 版本号升至 `1.6.0-cloudflare`。
- 回测新增 **40 项独立 oracle** 断言：Python `hashlib/hmac` 独立实现 RFC 6238（不复用 JS），
  覆盖 base32/密钥长度/otpauth URI 参数/备用码格式与唯一性/错码拒绝/密钥确认激活/两段式登录
  （挑战签发且不下发会话/错码拒绝/正确 TOTP 兑换/会话有效）/备用码登录与单次使用/重新生成/
  锁定（连续失败 + 锁定期内拒绝正确码）/密码 step-up/关闭后恢复密码登录/鉴权门禁/密钥脱敏。
  本地连续三次 **144/144** 通过；Worker dry-run 构建通过。提交后随 main 自动部署并跑线上回测。

### 迭代 8（2026-11-16）— 管理员兑换码管理（本次）
对照上游 `controller/redemption.go` + `model/redemption.go` + `common/constants.go`
（路由 `redemptionRoute`，整组挂 `middleware.AdminAuth()`），发现 CF 版**只能兑付种子脚本静态写入的兑换码**：
既无 `expired_time` 字段（兑换码永不过期），也无任何运营接口——管理员无法通过 API 批量生成充值卡、
按状态/关键字检索、改额度/禁用、批量删除或清理失效码。对中转计费系统而言，这是运营侧的实质缺口。本次补齐：

- 数据模型对齐上游：`redemptions` 增 `expired_time`（0=永不过期）与 `user_id`（创建管理员）；
  状态码由旧 CF 语义（2=已用）迁移为上游语义（1=启用/2=禁用/3=已用）。`scripts/migrate.py`
  新增幂等加列 + 一次性数据迁移（options 表 marker 守护，避免重复执行误伤合法的 status=2 禁用码）。
- `redeemCode` 复刻上游 `model.Redemption()`：校验 `status==1` 与 `expired_time`（0 或 >= now），
  以 `UPDATE ... WHERE status=1` 的 CAS 保证并发单次使用；新增 `expired`/`used` 原因，
  `/api/user/topup` 映射为「已过期/已被使用/无效」。
- 管理端点（全部 `role>=10` 门禁，路由 `/api/redemption*`）：
  `GET /`（分页列表）、`GET /search`（keyword/status 过滤）、`GET /:id`、
  `POST /`（批量生成 1-100 张 32-hex 码，name 1-20 rune、quota>0 且 <=2^53-1、过期时间校验）、
  `PUT /`（更新；`?status_only=1` 仅翻转启用/禁用）、`POST /batch`（批量删除 1-1000）、
  `DELETE /invalid`（清理已用/禁用/过期）、`DELETE /:id`。
- 过滤语义忠实上游：`status=1` 仅启用且未过期、`status=expired` 为启用但过期、`status=2/3` 为禁用/已用；
  keyword 为纯数字时 `id=keyword OR name LIKE keyword%`，否则 `name LIKE keyword%`；`id DESC` 排序。
- 字段投影：对外用 `key/redeemed_time/user_id` 等上游字段名，绝不外泄密码类字段；
  所有写操作追加 `admin_audit`（`redemption.create/update/delete/delete_batch/delete_invalid`）。
- 版本号升至 `1.7.0-cloudflare`。
- 回测新增 **40 项独立 oracle** 断言：非管理员 403、列表信封与种子可见、6 组新增校验（空名/超长/count/quota/过期）、
  批量生成 32-hex 唯一性、关键字/状态过滤、详情投影、完整更新、status_only 禁用→拒兑→启用→兑付、
  额度精确入账(+22222)/单次使用/状态 3 过滤、过期拒绝与过期过滤、批量删除与清理、审计流水。
  本地连续三次 **174/174** 通过；Worker dry-run 构建通过。提交后随 main 自动部署
  （回滚点 `e1d3b0a8`，生效版本 `0e51cde1`），CI 线上回测 **174/174** 通过。

### 迭代 9（2026-11-16）— 渠道管理 + 加权选路（本次）
对照上游 New API 最核心的"多渠道中转"能力：`model/channel.go` +
`model/channel_cache.go:GetRandomSatisfiedChannel` + `service/channel_select.go`，
路由 `adminRoute /api/channel/*`（AdminAuth）。发现 CF 版**完全没有渠道概念**——`/v1/*`
仅能通过单一 `env.UPSTREAM_BASE_URL` 转发，无法注册多个 LLM 供应商渠道、无法按模型白名单
路由、无法用权重/优先级做负载均衡、无法单独禁用故障渠道。对一个"API 中转管理系统"而言，
这是架构级的实质缺失。本次对照上游逐项补齐：

- `schema.sql`：新增 `channels` 表（对齐上游 `model.Channel` 的 `type/key/status/weight/
  priority/base_url/models/group/model_mapping` 字段），配套 `(status)` 与 `(group,status)` 索引；
  `seed.py --reset` 同步清理保证回测幂等。
- 管理 API（`role>=10` 门禁 + 审计，全部对齐上游 `/api/channel/*`）：
  `GET /api/channel/`（分页/关键字/状态/分组过滤、优先级排序）、`GET /api/channel/search`、
  `GET /api/channel/:id`、`POST /api/channel/`、`PUT/PATCH /api/channel/:id`、
  `DELETE /api/channel/:id`、`POST /api/channel/:id/status`、`POST /api/channel/status/batch`。
  字段白名单（路由层 + DB 层双重）、必填校验、未知字段忽略；**key 绝不明文外泄**，仅回传脱敏
  前缀（如 `sk-SUP…3456`）；更新时空白 key 视为"保持原值"。所有操作写 `admin_audit`。
- 加权选路 `db.selectChannel`（忠实上游 `GetRandomSatisfiedChannel`）：筛出 `status=1` 且
  (模型白名单为空或命中) 且 (分组匹配或 default 兜底) 的渠道 → 仅取**最高优先级层** →
  层内按 `weight` 加权随机（全 0 则等权 100、均值 <10 则 ×100 平滑，与上游常量一致），
  WebCrypto 无偏采样。无匹配渠道时 `null`，回退到旧 `UPSTREAM_BASE_URL`/本地 echo——**零回归**。
- `/v1/chat/completions`：鉴权+额度校验后按模型选路；渠道 `base_url`/`key` 覆盖全局上游，
  `model_mapping` 重写上游 model 名（计费仍按用户请求模型）；响应头 `x-newapi-channel`
  与 `x-newapi-upstream-model` 暴露选路决策供客户端/回测观测；流式与非流式共用选路与 `bill()`，
  日志 `content` 记录所用渠道。`/v1/models` 行为不变。
- 版本号升至 `1.8.0-cloudflare`（迭代 8 兑换码管理已占用 1.7.0）。
- 回测新增 **23 项独立 oracle** 断言：未认证 401、普通用户 403、CRUD、key 脱敏、字段白名单、
  空名拒绝、列表/搜索/详情、Python 独立复现 `oracle_channel_tier` 预测获胜层、按模型路由、
  `model_mapping` 生效、禁用渠道后重选、批量禁用、更新持久化、审计流水、删除清理。
  与迭代 8 兑换码功能合并后本地连续两次 197/197 全绿；Worker dry-run 构建通过。提交后随 main 自动部署并跑线上回测。

### 迭代 10（2026-11-17）— 用户分组倍率计费（Group Ratio Billing）（本次）
对照上游 New API 的 `setting/ratio_setting/group_ratio.go` + `service/group.go`
（`GetUserGroupRatio` / `GetUserUsableGroups`）+ `controller/group.go`（`GetGroups` /
`GetUserGroups`）+ `controller/pricing.go`（按用户组下发倍率 map）+ `option.go`
（`GroupRatio` option 校验），发现 CF 版**分组倍率体系完全缺失**：
- `users` 表根本没有 `group_name` 列——全部代码靠 `user.group_name || 'default'` 兜底，
  用户无法归属任何计费分组；
- `/v1/*` 计费 `estimateQuota(model, ..., 1)` 把 groupRatio **硬编码为 1**，即便配置了 VIP
  折扣分组也永不生效——这是中转计费系统的实质功能缺失（VIP/渠道折扣无法表达）；
- `/api/pricing` 的 `group_ratio` 硬编码数字 `1`，无 `usable_group` / per-group map；
- 无 `/api/user/groups`、`/api/group/*` 端点，管理员也无法配置分组倍率或设置用户分组。

本次补齐（保持既有前端/回测零回归）：

- **数据模型**：`users` 增 `group_name TEXT NOT NULL DEFAULT 'default'`（上游 `users.group`）；
  `scripts/migrate.py` 幂等加列（保护线上已存在的表）。分组倍率持久化到 `options` 表
  （key=`group_ratio` / `group_group_ratio`），对应上游 `Option("GroupRatio")`。
- **`src/groups.js`（新）**：忠实上游的两级倍率——`group_ratio[g]` 基础倍率 +
  `group_group_ratio[userGroup][g]` 特例覆盖（`resolveUserGroupRatio` 优先特例）；
  `parseRatioMap` / `validateRatioMap` / `validateGroupGroupRatio` 校验倍率 >= 0 且为有限数，
  非法数据整表回退默认，杜绝 NaN/负倍率；`groupNames` / `usableGroups` /
  `effectiveGroupRatios` 对齐上游分组目录与 `/api/pricing` 下发结构。
- **计费落地**：`/v1/chat/completions` 解析当前用户计费组 → `groups.billingRatio()` 求倍率 →
  `estimateQuota(model, p, c, groupRatio)` 真实计费；流式/非流式/上游透传三条路径共用同一
  `bill()`。响应头 `x-newapi-group` / `x-newapi-group-ratio` 暴露计费决策供客户端与回测观测；
  日志 `content` 记录分组与倍率，`group_name` 落真实分组。
- **API**：`GET /api/user/groups`（会话）返回 `{group:{ratio,desc}}`；管理端（role>=10）
  `GET /api/group/` 分组列表、`GET/PUT /api/group/ratio` 读写倍率（写操作写 `admin_audit`）；
  `adminCreateUser` / `adminUpdateUser`（`POST|PUT /api/user/`）支持 `group` 字段并投影到
  `adminUserView`。`/api/pricing` 保留数字 `group_ratio`（兼容看板 `api.js`）并新增
  `group_ratio_map` / `group_group_ratio` / `usable_group`（对齐上游结构）。
- **鉴权分层**：`/api/group/*` 未认证返回 401、非管理员返回 403（对齐上游语义）。
- 版本号升至 `1.9.0-cloudflare`。
- 回测新增 **26 项独立 oracle** 断言：Python 复刻 `estimateQuota`（Math.round 语义），
  覆盖 pricing 双结构兼容、user/groups 映射、401/403 门禁、倍率 map 校验与拒绝后不变、
   discounts 下发、建不同组用户、长 prompt + 高价模型下 1x/0.5x 精确扣减、
  group_group_ratio 0.2x 覆盖计费、响应头暴露、审计流水。
  本地连续两次 **223/223** 全绿；Worker dry-run 构建通过。提交后随 main 自动部署并跑线上回测。

### 迭代 11（2026-11-17）— Anthropic Messages 协议（/v1/messages）（本次）
对照上游 `router/relay-router.go` 的 `POST /v1/messages`（`RelayFormatClaude`）与
`one-api-workers` 的一等代理路由 `/v1/messages`，发现 CF 版**只讲 OpenAI `/v1/chat/completions`**：
Claude Code、Anthropic 官方 SDK 及所有 Anthropic 协议客户端默认请求 `/v1/messages`，在 CF 版直接 404，
是 API 网关协议覆盖面的实质缺口。本次补齐：

- **鉴权兼容**：`/v1` 同时接受 `Authorization: Bearer sk-` 与 Anthropic 的 `x-api-key: sk-`；
  错误响应按协议分流——`/v1/messages` 返回 Anthropic 错误信封
  `{type:"error",error:{type,message}}`（`authentication_error` / `permission_error` /
  `not_found_error` / `rate_limit_error` / `api_error`），其余端点沿用 OpenAI `{error}` 结构，零回归。
  CORS `access-control-allow-headers` 增补 `x-api-key` / `anthropic-version`。
- **`src/anthropic.js`（新）**：Anthropic 线协议工具——错误信封与错误类型常量、`event:`+`data:`
  双行 SSE 分帧、`contentText` 内容块（string / `[{type:text}]`）解析、`buildMessage` 非流式消息对象
  （`id: msg_*` / `type: message` / `content:[{type:text}]` / `stop_reason` / `input_tokens`+`output_tokens`）、
  `buildMessageStream` 流式事件序列（`message_start` → `content_block_start` → `content_block_delta*` →
  `content_block_stop` → `message_delta` → `message_stop`，**无 `[DONE]`**）、
  `passthroughAnthropicStream` 上游透传并从 `message_start.input_tokens` + `message_delta.output_tokens` 累计真实用量。
- **`handleAnthropicMessages`**：与 OpenAI 路径复用同一套选路（迭代 9 加权渠道 + `model_mapping`）、
  分组倍率计费（迭代 10 `group_ratio`/`group_group_ratio`）、令牌白名单/额度校验；Anthropic 用量
  `input_tokens`/`output_tokens` 映射进共用 `bill()`，日志 `content` 标注 `协议: anthropic`，响应头
  `x-newapi-channel` / `x-newapi-group` / `x-newapi-group-ratio` 同样暴露。上游调用 `/v1/messages`
  并携带 `x-api-key` + `anthropic-version`；流式上游若忽略 `stream` 返回 JSON 则降级为单段 Anthropic SSE；
  无上游时确定性本地 echo。错误路径（未知模型 400 / 无权限 403 / 额度不足 429）在建流前校验，不污染 SSE。
- 版本号升至 `1.10.0-cloudflare`。
- 回测新增 **28 项独立 oracle** 断言：Python 从零解析 Anthropic 线协议（不复用 JS），覆盖 x-api-key 鉴权
  与缺失/错误 key 的错误信封、非流式消息对象字段（`msg_` 前缀/type/role/model/content 文本块/
  stop_reason/usage）、提示词回声、独立 `estimateQuota` 复现配额扣减、anthropic 协议日志、模型白名单 403、
  未知模型 400、SSE 的 `event:` 行与事件顺序（message_start 打头 / message_stop 收尾 / 无 `[DONE]`）、
  text_delta 重组、message_start/message_delta 的用量字段与 CORS。本地连续两次 **251/251** 全绿
  （223 既有 + 28 新增）；Worker dry-run 构建通过。提交后随 main 自动部署并跑线上回测。

### 迭代 12（2026-11-17）— OpenAI Responses API（/v1/responses）（本次）
对照上游 `router/relay-router.go` 的 `POST /v1/responses`（`RelayFormatOpenAIResponses`）与
`one-api-workers` 的一等代理路由 `/v1/responses`（`openai-responses-proxy.ts`），
发现 CF 版**只讲 OpenAI Chat Completions（`/v1/chat/completions`）与 Anthropic Messages
（`/v1/messages`）**：默认走 Responses API 的 OpenAI Agents SDK / Codex CLI / 新版 OpenAI 客户端
在 CF 版直接 404，是 API 网关协议覆盖面的又一处实质缺口。本次对照上游逐项补齐：

- **`src/responses.js`（新）**：Responses 线协议工具——`event:`+`data:` 双行 SSE 分帧、
  `input`（string 或 `[{role,content}]`）/ `instructions` 文本抽取、`buildResponse` 非流式响应对象
  （`id: resp_*` / `object: response` / `status: completed` / `output:[{type:message,
  content:[{type:output_text,text,annotations}]}]` / `usage:{input_tokens,
  input_tokens_details.cached_tokens,output_tokens,output_tokens_details.reasoning_tokens,total_tokens}`）、
  `buildResponseStream` 流式事件序列（`response.created` → `response.in_progress` →
  `response.output_item.added` → `response.content_part.added` → `response.output_text.delta*` →
  `response.output_text.done` → `response.content_part.done` → `response.output_item.done` →
  `response.completed`，**无 `[DONE]`**，用量在 `response.completed`）、
  `passthroughResponsesStream` 上游透传并从 `response.completed`/`output_text.delta` 累计真实用量。
- **`handleResponses`**：与 OpenAI/Anthropic 路径复用同一套加权选路（迭代 9 `model_mapping`）、
  分组倍率计费（迭代 10 `group_ratio`/`group_group_ratio`）、令牌白名单/额度校验；Responses 用量
  `input_tokens`/`output_tokens` 映射进共用 `bill()`，日志 `content` 标注 `协议: responses`，
  响应头 `x-newapi-channel`/`x-newapi-group`/`x-newapi-group-ratio` 同样暴露。向上游调用 `/v1/responses`
  并携带 Bearer key；流式上游若忽略 `stream` 返回 JSON 则降级为单段 Responses SSE；无上游时确定性
  本地 echo。错误沿用 OpenAI `{error}` 信封（非 Anthropic）。本次延续 Bearer 鉴权，零回归。
- 版本号升至 `1.11.0-cloudflare`。
- 回测新增 **34 项独立 oracle** 断言：Python 从零解析 Responses 线协议（不复用 JS），覆盖 Bearer 鉴权
  与缺失/错误 key 的 OpenAI 错误信封、非流式响应对象字段（`resp_` 前缀/object/status/model/output
  message 项/output_text 文本块/顶层 output_text 一致）、usage 字段与 details 结构、total=input+output、
  独立 `estimateQuota` 复现配额扣减、responses 协议日志、模型白名单 403、未知模型 400、SSE 的
  `event:` 行与事件顺序（created 打头 / completed 收尾 / 无 `[DONE]`）、text_delta 重组、
  output_text.done 与重组一致、response.completed 携带用量与 completed 状态。本地默认流程连续两次
  **285/285** 全绿（251 既有 + 34 新增）；Worker dry-run 构建通过。提交后随 main 自动部署（生效版本
  `592b11f`，PR #3），线上 `/v1/responses` 34/34 新增断言全过；线上全套件 282/285，3 项失败为
  共享生产库既有状态问题（一次性兑换码被 CI 与本地回测并发兑付、历史迭代遗留的高优先级渠道使
  oracle 预测层失配），与本功能无关（本地全新 D1 下 285/285）。

### 迭代 13（2026-11-17）— 用量统计 `/api/log/self/stat`（本次）
对照上游 `router/api-router.go` 的 `logRoute.GET("/self/stat")` →
`controller.GetLogsSelfStat` → `model.SumUsedQuota`，以及新版看板用来渲染用量图表的
`{quota, rpm, tpm}` 聚合接口，发现 CF 版**只有原始日志列表 `/api/log/self`**：
前端调用 `/api/log/self/stat` 会直接落到 `handleLog` 的 `not found` 分支返回 404，
用户无法看到累计消耗额度与实时 RPM/TPM，是 API 契约覆盖面的又一处实质缺口。本次逐项对齐：

- **`src/db.js` 的 `getLogStats`**：一条 SQL 聚合 consume 日志（`type=2`）得到
  `quota = SUM(quota)`；另一条**滚动 60 秒**窗口得到 `rpm = COUNT(*)` 与
  `tpm = SUM(prompt_tokens)+SUM(completion_tokens)`（与上游一致：RPM/TPM 窗口忽略
  `start_timestamp`/`end_timestamp`，只共享文本过滤条件）。`model_name`/`token_name`/
  `group` 过滤沿用上游 `applyExplicitLogTextFilter` 语义——无 `%` 精确匹配，含 `%` 走
  `LIKE`，全部参数化绑定无 SQL 注入。COALESCE 保证空结果返回 0 而非 null。
- **`src/index.js` 的 `handleLog`**：新增 `GET /api/log/self/stat`，复用现有 `currentUser`
  鉴权，从 query 读过滤条件，返回与上游一致的 `ok({quota, rpm, tpm})`（`{success,message,data}`
  信封）。`group` 映射到 CF 日志的 `group_name` 列。
- 版本号升至 `1.12.0-cloudflare`（`/config` 与 `/api/status` 同步）。
- 回测新增 **21 项独立 oracle** 断言：Python 直接读 `/api/log/self` 原始日志，独立重算
  三项聚合（不复用 JS 聚合逻辑），覆盖 401 鉴权、响应信封与字段类型、`quota/rpm/tpm`
  与 oracle 逐项相等、系统日志（type=1 签到奖励）被排除、model_name/token_name/group
  精确过滤、未知值归零、`%` 走 LIKE、时间边界只约束 quota 不影响滚动窗口 RPM/TPM、
  不可能组合的零态。本地全新 D1 下全绿；Worker dry-run 构建通过。

### 迭代 14（2026-11-17）— GitHub OAuth 登录（`/api/oauth/*`）（本次）
对照上游 `controller.GenerateOAuthCode` / `controller.GitHubOAuth`（见
`new-api-middleware/docs/11-aff-api.md` §第三方 OAuth）与参照前端 `login.js` /
`oauth-callback.js` 的完整发起—回调流程，发现 CF 版存在**端到端断裂的实质缺陷**：
`/config` 已广播 `githubClientId`（`Ov23liyewC84QxEW67z1`）、静态站已部署
`oauth-callback.html`、users 表已有 `github_id` 列，但后端 `/api/oauth/state` 返回
`ok({state:'',enabled:false})`（且 `data` 是对象而非前端期望的 state 字符串）、
`/api/oauth/github` 直接返回 501 —— 用户点击「GitHub 登录」必然失败。本次逐项补齐：

- **`src/lib.js` 的 `signOAuthState`/`verifyOAuthState`**：HMAC-SHA256 签名 state
  （`purpose:'oauth-state'` 防止与会话 Cookie/2FA 挑战串用，10 分钟 TTL，随机 nonce），
  内含 `aff`/`redirect_uri`/`iat`/`exp`，无需服务端 session 即可在回调中还原邀请码与回跳地址，
  且不可伪造。Python 回测用 `hmac` 独立验签。
- **`src/db.js`**：新增 `getUserByGithubId`（github_id 为权威身份键）、`getUserByEmail`
  （仅用于绑定既有本地账号，避免同名劫持）、`linkGithubId`、`createGithubUser`
  （`password_hash='github-oauth'`，随机 aff_code，500000 注册奖励）。
- **`src/index.js` 的 `handleOAuth`**：`GET /api/oauth/state` 修复契约为 `ok(stateString)`
  （`data` 直接是字符串，匹配前端 `stateData.data`）；`GET /api/oauth/github` 验签 state →
  code 换 access_token → 拉 `/user` 与 `/user/emails`（主邮箱）→ 按 github_id find-or-create
  （幂等：重复登录 `created=0`）→ 携带 state 中的 aff 发放邀请返利（inviter 的 aff_count/aff_quota/
  aff_history_quota +1/+100000）→ 签发与密码登录同构的会话 Cookie。`resolveGithubIdentity`
  支持 `GITHUB_TOKEN_URL`/`GITHUB_API_BASE` 可配置；`GITHUB_OAUTH_MOCK=1` 时支持
  `code=mock:<base64url(JSON)>` 离线解码，仅用于回测，生产不设该变量故无伪造漏洞。
  生产需设置 `GITHUB_CLIENT_SECRET` secret（与 JWT_SECRET 同为部署引导项）。
- 版本号升至 `1.13.0-cloudflare`。
- 回测新增 **23 项独立 oracle** 断言：Python 从零验签 OAuth state（HMAC + purpose + exp +
  aff/redirect_uri/nonce）、state 唯一性、mock 端到端注册（created=1）与会话验签、
  github_id 落库、重复登录幂等、aff 邀请返利计数与额度、坏 state/缺 code 400、篡改签名被拒；
  线上模式仅冒烟 config clientId 与 state/错误路径（不依赖 mock/secret）。本地全新 D1 连续两次
  **327/327** 全绿；Worker dry-run 构建通过。合并进 main 后 CI 的 ci 与 deploy-production
  两个 job 均全绿（生效 merge commit `1f67a02`，线上 `/config` 返回 `1.13.0-cloudflare`）；
  线上独立回测 **306/307**，新增 3 项 OAuth 线上冒烟全过，唯一失败为共享生产库既有问题
  （历史渠道导致 oracle 选层预测失配 `picked=12 expected=[36]`），与本功能无关（本地全新 D1 全绿）。

### 迭代 15（2026-11-17）— 邮箱验证码 + 密码找回（Email Verification & Password Recovery）
对照上游 `controller/verification.go`（`GET /api/verification` 发邮箱验证码）、
`api/user/reset` 密码找回（`GET /api/reset_password` + `POST /api/user/reset {email,token}`），
以及参照文档 `10-email-register-api.md` / `12-password-reset-api.md`，发现 CF 版存在**端到端缺失**：
`/api/verification` 是硬编码返回 `disabled:true` 的占位，`/api/reset_password` 路由不存在，
用户既无法用邮箱验证码注册（注册接口从不校验 `verification_code`），也无法在忘记密码时通过邮件
自助找回——一个中转管理系统最基础的用户自助能力完全缺失。本次逐项补齐：

- **`src/verification.js`（新）**：WebCrypto 无偏随机——6 位数字邮箱验证码、32-hex 找回 token
  （对齐上游 `strings.ReplaceAll(uuid.NewString(),"-","")`）、12 位随机新密码；`validEmail`/
  `normalizeEmail` 身份归一；`deliverCode` 通用 HTTP 邮件 webhook 投递（best-effort，可选）。
- **数据模型**：`schema.sql` 新增 `verification_codes` 表（`email/code_hash/purpose/expires_at/used`），
  仅存 SHA-256 哈希、明文仅通过邮件/mock 传递；`scripts/migrate.py` 无需加列（新表由 `CREATE TABLE
  IF NOT EXISTS` 创建）；`seed.py --reset` 同步清理保证回测幂等。
- **`src/db.js`**：`createVerificationCode` / `consumeVerificationCode`（`WHERE used=0` 的 CAS 保证
  一次性使用，并发下不双消耗）、`countRecentCodes`（60s 窗口限流，对齐上游 CriticalRateLimit）、
  `deleteVerificationCodesForEmail`。
- **`src/index.js`**：
  - `GET /api/verification?email=` 发注册验证码；`GET /api/reset_password?email=` 发找回 token
    （**反用户枚举**：未注册邮箱也返回成功但 token 为空，不泄露注册表）。
  - 注册接口在 `EMAIL_VERIFY_ENABLED` 开启（或配置 `MAIL_WEBHOOK_URL`）时强制校验验证码：
    无效邮箱/未注册邮箱拒绝、缺码/错码/过期码拒绝、重复邮箱拒绝、验证码单次使用；
    未开启时保持开放注册（**零回归**，既有回测注册无需改动）。`password2` 二次确认对齐上游。
  - 公共 `POST /api/user/reset {email,token}` 在鉴权闸门前处理（找回密码时用户无会话）：校验
    token → 生成 12 位新密码 → 更新哈希 → 失效既有 2FA（避免丢失验证器后被锁死）；原有的
    认证态改密分支 `{old_password,password}` 保持不变（用 `request.clone()` 避免 body 二次消费）。
  - `/config` 增 `emailVerificationEnabled` / `passwordResetEnabled` 供前端控制显隐；
    版本号升至 `1.14.0-cloudflare`。
- **可测性**：`EMAIL_MOCK=1` 时验证码/token 在响应中回显（沿用迭代 14 OAuth mock 模式），
  生产不设该变量故无泄露漏洞；`ttl` mock 覆写用于确定性测试过期。
- 回测新增 **24 项独立 oracle** 断言：配置标志、邮箱格式校验、6 位数字/32-hex/12 位密码格式、
  默认 TTL、缺码/错码/过期码拒绝、有效码注册成功、验证码单次使用、重复邮箱拒绝、
  反用户枚举（未知邮箱无 token 泄漏）、错误 token 拒绝、找回成功返回新密码、旧密码失效/新密码可用、
  token 单次使用、限流 429。本地全新 D1 连续两次 **351/351** 全绿（327 既有 + 24 新增）；
  Worker dry-run 构建通过。
- 合并进 main（PR #6，squash `a56b5b6`）后 CI 自动部署生效版本 `1.14.0-cloudflare`：
  `ci` job 全绿（本地 351/351），线上 6 项邮箱断言全过；线上全套件 **312/313**，唯一失败为
  共享生产库既有问题（历史迭代遗留渠道使 oracle 选层预测失配 `picked=12 expected=[45]`），
  与本功能无关（本地全新 D1 全绿）。随后回测竞态修复（`3a71cad`，在线邮箱配置断言改为
  重新拉取 `/config`）亦已推送。

### 迭代 16（2026-11-17）— 令牌 IP 白名单 AllowIps（本次）
对照上游 `model/token.go::GetIpLimits` + `common/ip.go::IsIpInCIDRList` +
`middleware/auth.go` 的 token-IP 校验（配置 IP 限制后，客户端 IP 无法解析或不在
白名单内即 403，fail closed），发现 CF 版**令牌级 IP 白名单完全缺失**：`tokens` 表
无 `allow_ips` 列，令牌 CRUD 与 `/v1/*` 鉴权链路都不校验来源 IP——任何盗取的 key
可从任意网络使用。本次补齐（对标上游语义，保持既有零回归）：
- **数据模型**：`tokens` 增 `allow_ips TEXT NOT NULL DEFAULT ''`（上游 `tokens.allow_ips`，
  换行/逗号分隔的 IP 或 CIDR）；`scripts/migrate.py` 幂等加列保护线上已有库。
  `db.createToken` / `updateTokenAllowIps` 存取，`tokenView` 回显 `allow_ips` 数组。
- **`src/ip_acl.js`（新）**：纯标准库、无 I/O、无 Node 原生模块、Workers 友好（BigInt
  处理 IPv6）。`parseAllowIps` 对标 `GetIpLimits`（去空格、逗号/换行分隔、去重去空）；
  `ipMatchesEntry` 对标 `IsIpInCIDRList`（CIDR 命中优先，回退单 IP 精确匹配；IPv4-mapped
  IPv6 归一化后与纯 IPv4 相等，对齐 `net.IP.Equal`）；`checkIpAllowlist` 实现 fail-closed
  决策（无配置放通 / 命中放通 / IP 无法解析或不在名单则拒绝）；`clientIpFromRequest`
  优先取 Cloudflare 可信的 `CF-Connecting-IP`，回退 `x-forwarded-for` 首段（本地 dev）。
- **鉴权落地**：`handleV1` 在 token+user 校验后、协议分发前统一做 IP 判定，对
  `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、`/v1/models` 全部生效；
  返回协议感知错误体（Anthropic `permission_error`，其余 `access_denied` + code
  `ACCESS_DENIED`）；管理端 `POST/PUT /api/token/` 支持配置/更新 `allow_ips`。
- **版本号** `1.15.0-cloudflare`（迭代 15 邮箱功能已占用 1.14.0）。
- **回测**：单元测试 `node tests/test_ip_acl.mjs` **40/40**；Python `ipaddress` 独立
  oracle 交叉验证 17 向量 0 分歧；本地全量回测新增 48 项独立 oracle 断言（IPv4/IPv6
  CIDR 命中/未命中、单 IP 精确、三协议统一拦截、fail-closed、无限制令牌放行、PUT
  动态更新、字段回显），合并邮件功能后全量 **402/402** 全绿；`py_compile` 与
  `wrangler deploy --dry-run` 构建通过（BigInt 等无 Workers 兼容问题）。

### 迭代 16（2026-11-17）— 令牌用量查询 `GET /api/usage/token/`（本次）
对照上游 `controller/token.go::GetTokenUsage` + `middleware/auth.go::TokenAuthReadOnly`，
发现 CF 版存在**端到端缺失**：持有 `sk-` API Key 的客户端（SDK / 用量看板 / 脚本）无法查询
本令牌及其所属用户的额度快照——CF 版完全没有 `/api/usage/*` 路由。这是中转系统最基础的
「Key 持有者自查额度」能力。本次逐项补齐：

- **对比发现的不足**：上游 `GET /api/usage/token/` 以 Bearer API Key 只读鉴权，返回
  `token_usage` 对象（`total_granted/total_used/total_available/unlimited_quota/model_limits`
  映射/`expires_at`，且仅当令牌 `allow_user_quota_query` 为真时附带 `user_quota`）；
  `TokenAuthReadOnly` 只拒绝「显式禁用」的令牌，过期令牌仍可读（只读不强制过期/额度），
  并复用 IP 白名单与用户状态校验。CF 版改前：无该路由，`/api/usage/*` 落到 404。
- **`src/usage.js`（新）**：纯函数 `parseBearer`（对齐上游 split(' ') 恰好两段、scheme 大小写不敏感）、
  `modelLimitsMap`（逗号分隔 → `{model:true}`）、`buildTokenUsage`（total_granted =
  remain+used、`expires_at` -1→0、`user_quota` 条件附带）。无副作用，可独立单测。
- **数据模型**：`tokens` 表新增 `allow_user_quota_query INTEGER NOT NULL DEFAULT 1`；
  `scripts/migrate.py` 幂等加列用 `DEFAULT 0`——**对齐上游语义**：新令牌默认开启查询，
  历史（升级前）令牌保持关闭。`db.createToken` 显式写入 1/0（默认 1）；新增
  `getTokenByKeyRaw`（不过滤 status，用于区分禁用与非法 key）、`updateTokenAllowUserQuotaQuery`。
- **`src/index.js`**：路由 `/api/usage/token[/]/` → `handleTokenUsage`：
  Bearer 解析 → 裸 key 查库 → 禁用令牌 401 → IP 白名单 fail-closed 403 → 用户状态 403 →
  返回上游 `{code:true,message:'ok',data}` 信封（刻意区别于管理端 `{success,...}`）。
  管理端 `POST/PUT /api/token/` 支持配置/更新 `allow_user_quota_query`，`tokenView` 回显；
  `/config` 增 `tokenUsageEnabled` 供前端显隐。版本升至 `1.16.0-cloudflare`。
- **可测性 + 回测**：单元测试 `node tests/test_usage.mjs` **29/29**；Python 独立 oracle
  断言新增 **29 项**（字段派生、total_granted=avail+used、model_limits 映射、expires_at -1→0、
  user_quota 开关与 PUT 动态切换、缺失/非法 key/wrong scheme/双空格 401、禁用令牌 401、
  过期令牌仍可读且 expires_at 正确、CORS、新令牌默认开启）。本地全新 D1 连续两次
  **431/431** 全绿（402 既有 + 29 新增）；`py_compile` 与 `wrangler deploy --dry-run` 通过。
  零回归：既有 402 项（含 OAuth、邮箱、分组计费、SSE、IP 白名单）全部通过。

### 迭代 17（2026-11-18）— 管理端日志审计与保留清理（v1.17.0）
对照上游 `controller/log.go` + `model/log.go` + `router/api-router.go`，CF 版此前只实现了两条
自助视图（`/api/log/self`、`/api/log/self/stat`），运营侧日志能力整体缺失：

- **无跨用户审计**：上游 `GET /api/log/`（AdminAuth）支持按 type / username / token_name /
  model_name / group / channel / 时间检索全站调用；CF 版该路由 404，管理员只能看自己的日志。
  上游 `GET /api/log/stat` 同理缺失。
- **无渠道维度**：上游 `logs.channel_id` + 索引可用于按渠道核算成本、定位故障渠道；CF 版
  `logs` 表没有该列，渠道只以 `name#id` 字符串塞进 `content`，无法过滤/聚合。
- **无 Key 自助日志**：上游 `GET /api/log/token`（TokenAuthReadOnly）在 CF 版缺失，API Key
  持有者无法查看自己最近的调用记录（只有额度快照 `/api/usage/token/`）。
- **无保留策略**：上游用系统任务（`CountOldLog` + `DeleteOldLogBatch`）分批清理旧日志；CF 版
  `logs` 只增不减，D1 存储/扫描成本无上限。
- **无查询护栏**：`/api/log/self` 接受任意 `start_timestamp`，构造 `start_timestamp=1` 就能让
  D1 全表扫描；`page_size` 无上限。上游 `common.GetPageQuery` 有分页上限，非管理员查询另受
  `log_setting.max_range_days`（默认 365 天）限制。

本次改进（只聚焦日志域，保持既有零回归）：
- **`src/log_query.js`（新，纯函数、无 I/O）**：`normalizePaging`（page≥1、page_size≤100）、
  `limitTimeRange`（对齐 `limitLogTimeRange`：缺省 start=end−365d；显式跨度 >365d 报错；
  admin 不限制）、`textFilter`（对齐 `applyExplicitLogTextFilter`：含 `%` 走 LIKE，否则精确）、
  `resolveCleanupTarget`（retention_days 优先，拒绝未来时间/非法值）、`normalizeBatchSize`。
- **数据模型**：`logs` 新增 `channel_id INTEGER NOT NULL DEFAULT 0`，并补
  `idx_logs_created` / `idx_logs_channel` / `idx_logs_token`；`scripts/migrate.py` 幂等加列+建索引，
  线上旧库无需重建。`/v1/chat/completions`、`/v1/messages`、`/v1/responses` 三条计费路径统一
  写入实际选中的渠道 id（0 = 直连上游/未配渠道）。
- **`src/db.js`**：`listAllLogs`（username 走子查询，count 不 join 全表；仅页查询 join users 取
  username）、`sumLogUsage`（把 iteration 13 的 `getLogStats` 泛化为可跨用户统计，`getLogStats`
  保留为薄封装）、`listLogsByToken`（最近 1000 条，对齐 `common.MaxRecentItems`）、
  `countLogsBefore` / `deleteLogsBefore`（按 id 分批删除，单条 SQL 最多 1000 行）。
- **`src/index.js`**：新增 `GET /api/log/`（管理员，`{page,page_size,total,items}`，行内含
  `username` 与上游字段 `channel`）、`GET /api/log/stat`、`GET /api/log/token`
  （复用抽出的 `readOnlyKeyAuth`：与 `/api/usage/token/` 同一套只读鉴权 + 令牌 IP 白名单 +
  用户状态校验，仅显式禁用令牌 401）、`GET /api/log/cleanup/preview` 与
  `POST /api/log/cleanup`（单次最多 20 批 × 1000 行，为 D1 subrequest/CPU 留余量；写
  `log_cleanup` 管理审计）。自助视图补上 365 天窗口与分页上限（管理员不受限）。
- **回测**：单元测试 `node tests/test_log_query.mjs` **42/42**；本地回测新增 40 项独立 oracle
  断言（跨用户列表/倒序/分页上限、username/模型/令牌/分组/类型/渠道/时间过滤、`%` LIKE 语义、
  全局 stat 与列表求和一致、令牌日志隔离与 401/禁用令牌、清理预览/参数校验/分批删除/审计），
  全量 **471/471** 全绿；`py_compile`、`node --check`、`wrangler deploy --dry-run` 均通过。

### 迭代 18（2026-11-18）— 模型倍率配置 + 缓存感知计费（v1.18.0）
对照上游 `setting/ratio_setting/`、`relay/helper/price.go`、`service/text_quota.go`、
`controller/option.go` 与 `controller/pricing.go`，CF 版计费域存在三类偏差：

- **倍率不可配置**：上游 5 张 ratio map（ModelRatio / CompletionRatio / ModelPrice /
  CacheRatio / CreateCacheRatio）均可由管理员经 `/api/option/` 动态修改，CF 版是
  `src/catalog.js` 静态常量，改一个价格必须重新部署。
- **计费公式语义错误**：旧 `estimateQuota` 为
  `(prompt*ratio + completion*ratio*completion_ratio)/1000*2*group`，把 completion_ratio
  当成绝对 USD/1M，且分母 1000 与 `QUOTA_PER_DOLLAR=500000` 叠加后与上游 quota 差 500 倍；
  缓存读/写、图片/音频 token、固定价 `model_price` 完全未计费。
- **参数真值错误**：catalog 多个 completion_ratio 实为 USD/1M（gpt-4o=0.5 而非 4、
  claude-sonnet=0.75 而非 5），deepseek-chat/reasoner 的 1.1 与上游 1 不符，
  gemini-2.5-pro / qwen-plus / glm-4.6 / claude-haiku 的 model_ratio 亦偏离上游。
  看板按 `ratio*2` 展示输入价，因此这些行连展示价都是错的。

本次改进（只聚焦模型倍率与计费，协议/渠道/分组逻辑不动）：
- **`src/model_pricing.js`（新）**：`loadModelPricing` 以 catalog 默认为底、D1
  `options` 覆盖层为上层；`validatePricingMap` 对齐上游 JSON loader 并加 Workers 护栏
  （≤2000 模型、数值有限非负、名称长度/控制字符、仅结尾 `*` 通配）；`lookupRatio`
  精确匹配优先 + 最长结尾通配；`resolveModelPricing`（ModelPrice 优先，返回 quota_type）；
  `effectiveModelNames`（通配模式不进 `/v1/models`）；`computeQuota` 实现上游
  `text_quota.go`：base 扣缓存并 clamp、cache/create_cache 折扣、completion 倍数、
  group 倍率、四舍五入、可计费请求最少 1 quota、零倍率保持免费。
- **`src/catalog.js`**：15 个模型的 ratio/completion/cache/create_cache 对齐上游；
  `completion_ratio` 明确为输出/输入价格倍数；移除误导性的 `estimateQuota`。
- **`src/index.js`**：新增管理员 `GET/PUT /api/option/`、`GET /api/option/model_pricing`、
  `POST /api/option/rest_model_ratio`（allowlist + 审计）；`/api/pricing` 改为从生效配置
  实时生成并补 `cache_ratio / create_cache_ratio / quota_type / model_price /
  pricing_version`；`/v1/models`、三条 relay 的模型校验与 `bill()` 统一走
  `isKnownModel` / `computeQuota`；`/config` 与 `/api/status` 升 `1.18.0-cloudflare`。
- **流式缓存计费**：`anthropic.js` 从 `message_start.usage` 采集
  `cache_read_input_tokens` / `cache_creation_input_tokens`；`responses.js` 透传完整
  usage（含 `input_tokens_details.cached_tokens`），非流式路径不再丢弃缓存字段。
- **回测**：新增 `tests/test_model_pricing.mjs` **42/42**（默认值/校验/通配/价格模式/
  usage 归一化/缓存结算/固定价/取整/D1 合并）；`tests/backtest.py` 更新 3 个独立 oracle
  的公式与倍率，并新增 14 项管理端配置断言（401/403、非法 key/value、覆盖合并、
  `/api/pricing` 实时值、按配置倍率结算、ModelPrice 固定价、reset 恢复）；CI 先跑
  4 个纯逻辑单测。本地全新 D1 全量 **486/486** 通过，`node --check`、
  `py_compile`、`wrangler deploy --dry-run` 均通过。
- **部署修复（v1.18.1）**：`schema.sql` 移除 `idx_logs_channel`。旧库尚无
  `logs.channel_id` 时，`wrangler d1 execute --file=schema.sql` 会先于
  `scripts/migrate.py` 的 ALTER 执行索引并报 `no such column`。索引统一由
  `migrate.py` 在补列后创建；本地 CI/README 也补跑 `migrate.py --local`。

### 迭代 19（2026-11-18）— 登录/找回失败限流（v1.19.0）

**对标上游**：`middleware/rate-limit.go`（`CriticalRateLimit` / `rateLimitFactory` /
`writeRateLimited`）、`common/constants.go`（`CriticalRateLimitNum = 20`，
`CriticalRateLimitDuration = 20 * 60`）、`router/api-router.go` 对
`/api/user/login`、`/api/user/login/2fa`、`/api/user/register`、
`/api/user/reset`、`/api/verification` 的挂载。上游用 Redis Lua 固定窗口按客户端
IP 计数；Cloudflare 版此前**完全没有**登录限流，密码可被无限次猜测。

**发现的不足**
1. `POST /api/user/login` 无任何频率限制：不存在的用户直接返回、存在的用户逐个
   跑 PBKDF2，暴力破解与用户名枚举均无成本。
2. `POST /api/user/reset` 的 32-hex token 校验也无频率限制（仅验证码“发送”有
   每邮箱 10 次/分钟的限制）。
3. Workers 无 Redis / 进程内状态跨 isolate 不可靠，直接照搬上游计数器不可行。

**实现**
- 新增 `src/rate_limit.js`（纯逻辑，可离线单测）：
  - 默认 `20 次失败 / 1200 秒`，与上游常量一致；`AUTH_RATE_LIMIT_MAX` /
    `AUTH_RATE_LIMIT_WINDOW` 可覆盖，非法值回落默认，上限 10000 / 7 天；
    `AUTH_RATE_LIMIT_ENABLED=false|0|off|no` 关闭。
  - key = `scope|client_ip|normalized_identifier`；用户名/邮箱统一 trim+小写、
    去控制字符、限长 64，避免大小写绕过与超长 key。
  - 固定窗口判定：窗口从第一次失败开始，过期即放行；命中上限返回
    `retry_after = window - age`（至少 1 秒）。
- D1 新表 `auth_failures(key PRIMARY KEY, window_start, count)`：
  `INSERT ... ON CONFLICT DO UPDATE` 原子自增；窗口过期自动重置为 1。
  D1 单主库保证并发递增不丢计数，避免 KV 读改写竞态。
- `src/index.js`：
  - 登录分支在查库/校验密码前检查窗口；失败（用户不存在、密码错误）计数，
    成功（含禁用账号密码正确）不计/清零。命中窗口时即使密码正确也先 429。
  - 找回 token 分支按 `reset` scope + 邮箱计数，成功后清零。
  - 429 响应带标准 `Retry-After`，正文仍为统一 `{success:false,message}` 信封。
  - D1 读写异常时 fail-open（限流是纵深防御，不阻断登录可用性）。
  - 新增 `scheduled` 处理器 + `wrangler.toml` 每日 cron，清理过期窗口行。
- `scripts/seed.py --reset` 清理该表，保证本地回测可重复。

**与上游的有意差异**：上游按“所有请求/IP”计数，本实现按“失败/IP+账号”计数。
原因：共享出口 IP（NAT/公司网络）下，按请求计数会让一个用户的正常登录把整栋楼
锁死；只统计失败仍能挡住密码猜测，成功登录立即清零，且不同账号互不影响。
上限/窗口/429/Retry-After 语义保持一致。

**回测**
- `tests/test_rate_limit.mjs` 36/36（配置解析、标识规范化、key 构造、窗口边界、
  时钟回拨、数值强制转换）。
- `tests/backtest.py` 在本地全新 D1 上 **498/498** 通过；新增 12 项集成断言：
  3 次失败仍为普通错误、成功清零、第 20 次仍放行、第 21 次 429、
  `Retry-After` 合法、窗口内正确密码也 429、同 IP 其他账号不受影响、
  同账号换 IP 不受影响（仅本地；线上 CF 会覆盖该头）、reset token 20 次后 429。
- `node --check`、`py_compile`、`wrangler deploy --dry-run` 均通过；
  本地手动触发 `/cdn-cgi/handler/scheduled` 验证过期行被删除。

### 迭代 20（2026-11-18）— 额度预扣 + 精确结算退款（v1.20.0）

**对标上游**：`service/quota.go`（`PreConsumeTokenQuota` / `PostConsumeQuota`）、
`service/billing_session.go`（`BillingSession` 预留、提交、回滚）、
`relay/helper/price.go`（`QuotaToPreConsume`）、`model/token.go`
（`DecreaseTokenQuota` / `IncreaseTokenQuota`）、`model/user.go`
（`DecreaseUserQuota` / `IncreaseUserQuota`、`ErrWalletQuotaLimitExceeded`）。

**发现的不足**
1. 三条 relay 只在入口判断 `!unlimited_quota && remain_quota <= 0`，随后直接请求
   上游，响应后才扣费。并发 N 个请求都能通过同一份旧余额检查，最终把令牌/钱包
   扣成负数；上游用预扣 + 事务提交避免该竞态。
2. 无限额度令牌绕过了钱包检查：用户 `quota = 0` 时仍可持续消耗上游成本。
3. 上游网络失败返回 502 时没有退款概念（因为尚未扣费），但也没有预留，
   无法在失败前保护余额；流式客户端中断时旧的 `TransformStream.flush()` 不执行，
   请求完全不计费，若先预扣则会永久占用额度。
4. 最终扣费与日志写入是两条独立 `UPDATE`，D1 异常时令牌与钱包可能只更新一半。

**实现**
- 新增 `src/billing.js`（纯逻辑 + D1 编排）：
  - `estimatePromptTokens` 序列化完整请求体（messages/system/tools/图片）按 4 字符
    ≈1 token 向上取整，工具密集型请求不会被低估；不可序列化时 fail-closed 为 1。
  - `reserveCompletionTokens` 读取 `max_tokens` / `max_completion_tokens` /
    `max_output_tokens`，上限 131072，防止显式大输出把余额打穿；未声明输出上限时
    只预扣输入（与上游 `QuotaToPreConsume` 一致）。
  - `planReservation` 复用 `computeQuota`，因此模型倍率、固定价、分组折扣与最终
    结算完全同一套价格表；缓存折扣不参与预扣（冷请求尚无缓存命中）。
  - `settlementDelta = actual - reserved`：正数补扣、负数退款。
- `src/db.js` 新增四个原子操作，全部用条件 `UPDATE` / D1 `batch`：
  - `reserveTokenQuota`：非无限令牌 `remain_quota >= amount` 才扣，`used_quota`
    同时累加；无限令牌只累加 used，不动 remain。
  - `reserveUserQuota`：`quota >= amount` 才扣。
  - `releaseTokenQuota` / `releaseQuotaReservation`：失败路径回滚令牌与钱包。
  - `settleQuotaAtomically`：令牌 remain/used 与用户 quota/used_quota/request_count
    在一个 D1 batch 内提交，避免半更新。
- `src/index.js`：三条协议（OpenAI/Anthropic/Responses）统一在选路后、请求上游前
  预扣；钱包不足返回 429 `insufficient_quota`（Anthropic 为 `rate_limit_error`）；
  上游 fetch 异常先释放预留再返回 502；结算只执行一次（`reservationOpen` 门闩）。
- `src/sse.js`：用 `ReadableStream` 手写泵替代 `pipeThrough(TransformStream)`，
  正常结束、上游报错、下游 `cancel()` 三条路径都只调用一次 `finalize()`；OpenAI
  透传、Anthropic 事件流、Responses 事件流共用该泵，客户端中断也会按已收到的
  usage 结算（无 usage 时退化为 0，全额退款）。
- 版本号：`/config` 与 `/api/status` 升 `1.20.0-cloudflare`，
  `pricing_version` 升 `cf-1.20.0`。

**与上游的有意差异**：CF 版没有 Redis，也没有上游的“信任额度”旁路
（`TrustQuotaUSD`），因此**每个请求都预扣**。这比上游更严格：小余额用户不会在
并发下透支，代价是每次 relay 多一次 D1 条件写。未声明输出上限时仍只预扣输入，
极端情况下实际输出可能高于预留，但并发放大已被消除；显式上限会被完整预留。

**回测**
- 新增 `tests/test_billing.mjs` **16/16**：请求体估算、输出上限解析/夹取、
  与 `computeQuota` 的预扣一致性、分组倍率、结算差额、SSE 正常结束/客户端取消/
  空 usage 的 finalizer 恰好执行一次。
- `tests/backtest.py` 新增 **23 项**集成断言（一次性用户，结束后删除）：
  零钱包 + 无限令牌 429 且令牌 used 回滚为 0；有界令牌低于预扣 429 且不扣减；
  `/v1/messages`、`/v1/responses` 同样在入口拒绝；本地确定性 echo 下精确验证
  “预留→结算→退款”后 `remain = reserve-1`、`used_quota = 实际费用`、
  用户钱包扣减 = 日志 quota = 实际费用；预留不足的后续请求 429 且余额不为负；
  上游连接失败 502 后令牌与钱包完全回到请求前。
- 本地全新 D1 全量 **521/521** 通过；`npm run test:unit`、`node --check`、
  `py_compile`、`wrangler deploy --dry-run` 均通过。

### 迭代 21（2026-11-19）— 令牌级分组（token.group）+ 请求时校验（v1.21.0）

**对标上游**：`model/token.go`（`Token.Group`、`CrossGroupRetry`）、
`middleware/auth.go`（令牌分组通过 `GetUserUsableGroups` / `ContainsGroupRatio`
校验后用 `using_group` 覆盖用户分组）、`controller/token.go`（新建/更新时
`Group` 字段与 AutoGroups 校验）、`service/group.go`（可用分组与两级倍率）。

**发现的不足**
1. `tokens` 表、`db.createToken`、`tokenView` 都没有 `group`：上游允许一个
   账号持有多个不同计费/选路分组的令牌，CF 版所有令牌只能跟随账号分组。
2. 看板 `submitTokenForm` 读取了 `#token-group`，但随后固定发送 `group:"auto"`，
   后端也完全忽略该字段——UI 选择一个不存在的“分组能力”。
3. 三条 relay（OpenAI/Anthropic/Responses）均直接使用 `user.group_name` 选路和
   计费，无法按令牌隔离渠道/倍率（例如给外包同学单独发 vip 令牌）。
4. `PUT /api/token/:id` 只要没传 `status` 就默认写 1，改 IP/额度/分组会把已禁用
   令牌悄悄重新启用；同时数值 `status:2` 被当成 truthy 写成启用。
5. 分组被管理员从 `group_ratio` 删除后，已签发令牌没有请求时校验，继续按旧
   分组名选路，行为不可预期。

**实现**
- `schema.sql` / `scripts/migrate.py`：`tokens.group_name TEXT NOT NULL DEFAULT ''`，
  空串表示继承账号分组，legacy 令牌行为不变；迁移幂等。
- `src/groups.js`（新增纯函数）：
  - `normalizeTokenGroup`：trim、限长 64；空值及旧看板的 `auto` 归一为“继承”；
    非字符串拒绝。CF 版没有 AutoGroups/跨分组重试调度，不虚构自动切组。
  - `validateTokenGroup`：非空分组必须存在于 `usableGroups(userGroup)`（内置
    default/vip/svip ∪ 管理员配置的 group_ratio）；未知/已删除分组返回错误。
  - `resolveRequestGroup`：请求时复校验，返回 effective group + inherited +
    `resolveUserGroupRatio` 计算的倍率；`group_group_ratio` 仍按“用户组→using组”
    两级语义生效。
- `src/db.js`：`createToken` 落 `group_name`；新增 `updateTokenGroup`（按
  `id + user_id` 隔离）。
- `src/index.js`：
  - 建令牌接收 `group`/`group_name`，校验后存储并回显；`PUT` 先校验分组再写，
    避免坏分组造成半更新。
  - 修复 `PUT` 状态语义：只有显式传 `status` 才改启停，数值 2/布尔 false 为禁用。
  - `/v1/*` 在解析令牌后、协议分发前统一 `resolveRequestGroup`，失效分组直接
    403（OpenAI `permission_error` / Anthropic `permission_error`），不请求上游。
  - OpenAI/Anthropic/Responses 三条路径统一用 `groupCtx.group` 选渠道、用
    `groupCtx.ratio` 计费与写日志/响应头，不再各自读 `user.group_name`。
- 看板：`#token-group` 从注释中恢复为可见下拉框，`loadTokenGroupOptions()`
  动态拉取 `/api/user/groups`（显示倍率），空选项=跟随账号；令牌列表新增
  “分组”列（空显示“跟随账号”），新建令牌真正提交所选分组。
- 版本号：`/config`、`/api/status` 升 `1.21.0-cloudflare`，`pricing_version`
  升 `cf-1.21.0`。

**与上游的有意差异**：上游 Token.Group 还支持 `auto` + AutoGroups 候选列表 +
`CrossGroupRetry`。CF 版没有多渠道路由重试框架（另见 open PR #8 的重试/熔断），
因此本轮把 `auto` 明确定义为“继承账号分组”，不存储候选列表、不做隐式跨组重试；
好处是行为确定、不会因自动切组产生意外倍率。上游的 `group_special_usable_group`
限制也未引入，当前所有配置分组对令牌开放，与既有 `/api/user/groups` 语义一致。

**回测**
- 新增 `tests/test_token_group.mjs` **16/16**：空值/auto 归一、trim/长度/类型、
  可用分组校验、未知分组拒绝、账号组继承、令牌覆盖、`group_group_ratio`、
  请求时 fail-closed、与 `billingRatio` 一致性。
- `tests/backtest.py` 新增 **7 项**集成断言：default 用户建 vip 令牌后按 0.5x
  计费且响应头为 vip/0.5；`auto` 落库为空；未知分组创建失败；PUT 改分组成功；
  改分组不重新启用已禁用令牌（并覆盖数值 `status:2`）；非法 PUT 不改变分组。
- 本地全新 D1 全量 **528/528** 通过（连续两次）；`npm run test:unit` 全部通过、
  `node --check src/*.js`、`py_compile`、`wrangler deploy --dry-run` 均通过。

### 迭代 22（2026-11-19）— 模型请求限流（v1.22.0）

**对标上游**：`setting/rate_limit.go`（`ModelRequestRateLimitEnabled` /
`DurationMinutes` / `Count` / `SuccessCount` / `Group`，窗口上限
`maxRateLimitDurationSeconds=24h`、计数上限 `maxModelRequestRateLimitCount=1e9`）、
`middleware/model-rate-limit.go`（Redis 固定窗口：先检查，成功后再累计
`SuccessCount`；`GetGroupRateLimit` 按 using group 取 `[count, success]` 覆盖）、
`controller/option.go`（管理员通过 `/api/option/` 读写这些设置）。

**发现的不足**
1. CF 版只有登录/找回失败限流（`src/rate_limit.js`，迭代 19），relay 侧完全没有
   模型请求 RPM / 成功数限制：一个令牌被盗或脚本失控可以无限打上游。
2. 上游 `ModelRequestRateLimitGroup` 支持按分组覆盖 `[count, successCount]`，CF 版
   没有任何对应配置面；`PUT /api/option/` 只允许 5 个价格倍率键。
3. Workers 没有 Redis，不能照搬上游 list 计数器；需要 D1 原子方案，且必须避免
   “先查再写”的并发竞态（多边缘同时通过检查后一起超额）。
4. 上游只统计成功请求的 `SuccessCount`；如果 CF 版在入口先预占成功槽，配额不足/
   上游失败时必须释放，否则失败请求会吃掉用户成功额度。
5. 三条 relay（OpenAI/Anthropic/Responses）必须共享同一 subject（上游按 user 限流），
   否则切换协议即可绕过限制；错误信封和 `Retry-After` 也要协议感知。

**实现**
- `schema.sql` / `scripts/migrate.py`：新增
  `model_rate_limits(key PRIMARY KEY, window_start, total_count, success_count)`
  与 `idx_model_rate_limits_window`；`migrate.py` 增加幂等 `TABLES` 创建，已存在的
  库自动补表。
- `src/model_rate_limit.js`（新增，纯逻辑 + D1 适配）：
  - 与上游同名同义的 5 个 option；严格校验窗口 1..1440 分钟、计数 0..1e9、
    分组 `{name: [count, success]}`（success>=1、最多 100 组、组名 1..64）；
    非法配置拒绝写入，不会让整站 relay 变 429。
  - `loadModelRateLimitConfig`：D1 option 覆盖 `MODEL_RATE_LIMIT_*` env 兜底；
    坏行忽略并回退，不让配置读取故障拖垮 relay。
  - `admitModelRequest`：`INSERT ... ON CONFLICT DO UPDATE ... WHERE 未超限
    RETURNING` 一条 SQL 完成“窗口重置 + 计数 + 限流判定”，多边缘并发下不会
    同时越过 `Count`；总请求数与成功数在准入时同时预占。
  - `lease.fail()`：配额不足、未知模型、上游网络/HTTP 失败时把成功槽原子减 1
    （window_start 限定，幂等），`lease.commit()` 在成功结算时确认；总请求数保留
    （与上游“尝试即计数”一致）。
  - subject = `user id`；命中分组覆盖时追加 `|group` 作用域，避免用户切组共享桶。
  - 定时清理 `window_start < now-2d` 的旧窗口；D1 故障时 fail-open 并记录日志。
- `src/index.js`：
  - `GET /api/option/` 追加 5 个限流设置（字符串/JSON 编码，与上游一致）；
    新增 `GET /api/option/model_rate_limit` 返回 effective 配置 + defaults；
    `PUT /api/option/` 允许这 5 个键，写审计 `model_rate_limit.update`。
  - `/v1/*` 在鉴权 + 分组解析后、协议分发前统一准入；OpenAI/Anthropic/Responses
    共享同一 subject。超限返回 429、`Retry-After`、
    `x-newapi-ratelimit-reason: total|success`，OpenAI/Responses 用
    `rate_limit_error` + `RATE_LIMIT_EXCEEDED`，Anthropic 用其错误信封。
  - 三条路径的未知模型/令牌模型限制/额度预扣失败/上游网络失败均释放成功槽；
    HTTP 非 2xx 的上游响应在结算时以 `success=false` 释放（总尝试仍计数）。
  - scheduled cron 同时清理 `auth_failures` 与 `model_rate_limits`。
- 版本号：`/config`、`/api/status` 升 `1.22.0-cloudflare`，`pricing_version`
  升 `cf-1.22.0`。

**与上游的有意差异**：上游用 Redis list 记录每个窗口的请求明细，并在成功响应后
再累加成功数；CF 版用 D1 单行窗口计数器，成功数在准入时预占、失败时释放。
优点是无 Redis 依赖、并发安全、成功/失败判定与 relay 生命周期一致；代价是
极端情况下 D1 写入比 Redis 慢，且 D1 故障时选择 fail-open（可用性优先）。
上游的“按 IP 限流”与模型维度限流未引入：当前 subject 与上游一致按用户；如需
按 IP/模型细分可在同一表上扩展 key 前缀。

**回测**
- 新增 `tests/test_model_rate_limit.mjs` **39/39**：默认/环境/落库合并、严格
  option 校验、分组 map 边界、序列化、全局 vs 分组覆盖、key 作用域、窗口半开
  区间、0=不限、准入/成功槽释放/幂等、D1 故障 fail-open、清理。
- `tests/backtest.py` 新增 **34 项**集成断言（一次性用户 + 一次性分组，finally
  恢复配置/分组并删除用户）：匿名/非管理员拒绝；5 个 option 键与编码；7 类非法
  值拒绝；成功数/总请求数分别 429；`Retry-After` 与 reason 头；额度失败释放
  成功槽；未知模型计入总数但不吃成功额度；`/v1/messages`、`/v1/responses` 共享
  桶与各自错误信封；分组隔离不影响 default；本地另测全局 `Count`。
- 本地全新 D1 全量 **562/562** 通过；`npm run test:unit`、`node --check`、
  `py_compile`、`wrangler deploy --dry-run` 均通过。

### 迭代 23（2026-11-19）— 渠道健康运维：连通性探测 + 余额查询（v1.23.0）

**对标上游**：`controller/channel-test.go`（`GET /api/channel/test/:id`、
`GET /api/channel/test` 批量、`testChannel`/`testAllChannels`，按 `channel.type`
选 OpenAI / Anthropic / Responses 协议，`allowDisable` 控制是否按结果改状态，
失败判据含 `automaticDisableKeywords`）、`controller/channel-billing.go`
（`GET /api/channel/update_balance/:id`、批量 `/update_balance`，OpenAI 兼容
`/v1/dashboard/billing/subscription` + `/v1/dashboard/billing/usage` 换算余额）、
`common/constants.go`（`AutomaticDisableChannelEnabled=false`、
`AutomaticEnableChannelEnabled=false`、`AutomaticDisableStatusCodeRanges`、
`ChannelTestMode`）。

**发现的不足**
1. CF 版没有任何“这条渠道现在还能不能用”的入口：线上排障只能靠真实请求打
   `/v1/chat/completions`，既消耗额度又污染用户日志，出错时也无法区分
   “用户 key 问题”还是“上游挂了”。
2. 渠道表没有健康观测字段（上次测试时间/耗时/测试模型/余额），看板与管理 API
   都无法展示上游 `tested_at`/`response_time`/`balance` 这类运维信息。
3. 没有自动禁用/恢复策略：一条 401 的上游会一直留在选路池里，每条用户请求
   都以 401 失败告终（上游默认关闭自动禁用，但能力必须存在）。
4. OpenAI 兼容上游会在 **HTTP 200** 的响应体里返回 `{"error":...}`（额度耗尽），
   只看状态码会把欠费渠道判成健康。
5. Workers 请求没有 Node socket 控制，若无超时+响应体上限，一个挂死的上游
   会吃掉整个 invocation 的 CPU/墙钟预算；批量测试也不能无界 fan-out
   （子请求上限）。
6. Anthropic 渠道需要 `x-api-key` + `anthropic-version`，用量/错误信封与
   OpenAI 不同；Responses 的 `output` 结构也不同，必须按协议分别校验。

**实现**
- `src/channel_health.js`（新增，纯逻辑、无 fetch/D1，便于单测）：
  - `normalizeBaseUrl`：仅 http/https，拒绝账号密码/查询串/锚点，去尾斜杠。
  - `resolveTestEndpoint`：`openai|anthropic|responses`（含别名），缺省按渠道
    类型推断（`type=14` → anthropic，其余 openai）；未知值本地拒绝。
  - `pickTestModel`：请求参数 > `channel.test_model` > `models[0]`；限长 100、
    拒空白/控制符；无可用模型时返回明确错误而不发请求。
  - `buildChannelTestRequest`：OpenAI `/v1/chat/completions`、
    Anthropic `/v1/messages` + `x-api-key` + `anthropic-version: 2023-06-01`、
    Responses `/v1/responses`；`max_tokens=16`、`prompt="hi"`（与上游同量级，
    尽量不花钱）。
  - `validateTestPayload`：按协议校验成功结构（`choices[].message` /
    `content[].text` / `output[]`），200 内出现 `error` 判失败。
  - `summarizeTestResult`：0=网络失败（本地超时/异常，不解禁），非 2xx 带
    上游错误文本，非 JSON 判失败，message 截断 300 字符；`localError` 标记
    配置类错误，便于前端区分。
  - `shouldAutoDisable`：默认 `401` 状态码区间 + 上游同源 7 条关键词
    （credit balance too low / invalid api key / account deactivated …），
    仅本地网络失败不禁用；`shouldAutoEnable`：只有 `status=3`（自动禁用）
    被成功探测才恢复，手工禁用（2）永不被自动开启（与上游一致）。
  - `supportsBalanceQuery`（仅 `type=1`）、`balanceDateRange`（100 天 UTC
    窗口，规避上游免费额度区间限制）、`buildBalanceRequests`、
    `parseSubscriptionLimit`（`hard_limit_usd`/`system_hard_limit_usd`/`soft_limit_usd`）、
    `parseUsageCents`（`total_usage` 单位为美分）、`computeBalanceUsd`
    （保留 4 位小数）、`summarizeBalance`（两次调用都需成功，失败带上游文本）。
  - 常量：`MAX_TEST_CHANNELS=10`、`MAX_BALANCE_CHANNELS=5`、`TEST_CONCURRENCY=4`、
    `BALANCE_CONCURRENCY=2`、`TEST_TIMEOUT_MS=15000`、`BALANCE_TIMEOUT_MS=10000`、
    `MAX_RESPONSE_BYTES=64KB`。
- `schema.sql` / `scripts/migrate.py`：channels 新增幂等列
  `test_model`、`tested_at`、`response_time`、`balance`、`balance_updated_at`、
  `balance_error`；既有库由 `migrate.py` 自动补列。
- `src/db.js`：`CHANNEL_COLUMNS` 带上新列（`channelView` 因此自动暴露）；
  新增 `recordChannelTest`（只写测试遥测，不碰 key/状态）、`recordChannelBalance`
  （余额成功/失败都落库，便于看板标记“上次刷新失败”）、`listChannelsForHealth`
  （仅 `base_url` 非空，支持 `ids` 精确选择，上限 1..50）。
- `src/index.js`：
  - 路由 `/^\/api\/channel\/(test|update_balance)(?:\/(\d+))?$/`，GET-only，
    admin（role>=10）限定；`?ids=1,2,3` 批量（非法/超限 400），单渠道不存在 404。
  - `probeChannel`：`redirect: 'manual'`（不跟随跳转，避免把 3xx 判健康）、
    `AbortSignal.timeout`、响应体按 64KB 截断读取；`queryChannelBalance`
    串行两次调用，各自独立超时。
  - `persistChannelTestOutcome` / `persistChannelBalance`：写遥测 → 可选自动
    禁用/启用 → `addAdminAudit`（`channel_test` / `channel_balance`，批量另记
    `channel_test_batch` / `channel_balance_batch`）。
  - 自动策略默认关闭，可用 env（`AUTO_DISABLE_CHANNEL_ENABLED` /
    `AUTO_ENABLE_CHANNEL_ENABLED` / `CHANNEL_AUTO_DISABLE_STATUS_CODES` /
    `CHANNEL_AUTO_DISABLE_KEYWORDS`）或单次请求 `?disable=1` / `?enable=1`
    显式开启（对应上游 `allowDisable` 参数）。
  - `runBounded`：有界并发（测试 4 / 余额 2），批量响应返回
    `tested|updated / succeeded / failed / truncated / limit / results`。
- 版本号：`/config`、`/api/status` 升 `1.23.0-cloudflare`，`pricing_version`
  升 `cf-1.23.0`。

**与上游的有意差异**：上游按 `ChannelTestMode` 定时全量扫描并写 Redis 缓存；
CF 版只提供管理端按需触发（单渠道/最多 10 个），状态与遥测直接落 D1，不引入
定时全量扫描（Workers cron 里逐渠道探测会快速耗尽子请求与 CPU 预算）。
余额查询只支持 OpenAI 兼容类型（与上游 `/v1/dashboard/billing/*` 契约一致），
不做 OneAPI/NewAPI 自有 billing 端点。自动禁用只作用于本次探测结果，不做
连续 N 次失败计数（上游也是单次判定）。

**回测**
- 新增 `tests/test_channel_health.mjs` **42/42**：URL 规范化、endpoint 解析、
  模型选择与非法值、三种协议请求构造、成功结构校验、错误提取、状态区间/关键词
  解析、自动禁用/恢复判定、余额换算与失败聚合、并发上限断言。
- `tests/backtest.py` 新增 **34 项**集成断言（本地起 mock 上游，成功后自动
  删除测试渠道）：探测成功携带 `endpoint/http_status/response_time_ms`；
  遥测落库并在列表/详情可见；key 仍脱敏；禁用渠道可探测；401 失败带上游原文；
  默认不改状态；200+error 判失败；type=14 走 `/v1/messages`；`?endpoint=` /
  `?model=` 覆盖并持久化；非法 endpoint / 无 models / 无 base_url / 不存在 id
  的本地错误；非管理员 403；`?disable=1` → status=3、`?enable=1` → 恢复 1；
  `ids` 批量（计数、无 base_url 排除、异常 ids、上限 10）；余额 42.5 换算与
  落库、401 失败留痕、非 OpenAI 类型拒绝、批量 3 个（1 成功 2 失败）；
  审计包含 `channel_test` / `channel_balance`。
- 本地全量回测连续两轮 **595/595** 通过；`npm run test:unit`（新增脚本入链）、
  `node --check`、`py_compile`、`wrangler deploy --dry-run` 均通过。
- 线上回测需真实上游 key，本轮不冒用生产 key（避免产生费用），线上仅验证
  鉴权与路由（403/404 分支）。

### 后续迭代候选（逐次完善方向）
- 签到连续天数加成 / 节假日双倍（上游基础签到已对齐，进阶玩法可迭代）。
- 定价从上游 `/api/pricing` 拉取并缓存到 KV，支持分组倍率 `group_ratio`（渠道 `group` 已就绪）。
- 管理员操作前端页面（渠道/用户/兑换码后端 API 均已就绪，当前看板无管理 UI）。
- 前端看板接入流式渲染（后端能力已就绪，当前看板仍用非流式请求）。
- 渠道健康巡检定时化：cron 分批探测（受子请求预算限制）与失败计数趋势图。
- 余额查询扩展到 OneAPI/NewAPI 自有 billing 端点（上游 `channel-billing.go` 其余分支）。
- 日志域后续：NDJSON 流式导出（上游 `/api/log/export`）与 `request_id` 关联上游请求。
- 可观测性：结构化日志 + D1 慢查询/错误告警。

### 迭代 24（2026-11-19）— OpenAI 兼容向量接口 `/v1/embeddings`（v1.24.0）

**上游对标**：`relay/embedding_handler.go`（`POST /v1/embeddings`）、
`dto/openai_embedding.go`、`relay/channel/*/adaptor.go` 的 Embedding 分支、
`setting/ratio_setting/model_ratio.go` 中 `text-embedding-*` 倍率。CF 版此前
只代理 chat/completions/messages/responses 三种“对话形”协议，任何 RAG / 向量
检索客户端（LlamaIndex、Dify、Cherry Studio 知识库等）调用 `/v1/embeddings`
都会 404，属于整条能力缺失而非参数差异。

**实现**
- 新增 `src/embeddings.js`（纯函数，便于单测）：
  - `normalizeEmbeddingRequest`：`input` 支持单字符串 / 字符串数组 / 单 token
    数组 / token 数组的数组；拒绝空串、空数组、混合类型、非整数 token、
    负数 token、越界 token（`2^32`）；批量上限 `2048` 条、单条上限 `8192`
    token；`encoding_format` 仅 `float|base64`；`dimensions` 仅接受数字或数字
    字符串，范围 `1..3072`（显式拒绝 `true`/数组，避免 `Number(true)===1` 与
    `Number([])===0` 被误收）。
  - `localDimensionsFor`：`text-embedding-3-small=1536`、`-large=3072`、
    `ada-002=1536`、`text-embedding-004=768`、`gemini-embedding-001=3072`、
    `text-embedding-v1=1536`；仅 `text-embedding-3-*` 支持请求侧 `dimensions`
    降维（与 OpenAI 契约一致），其余模型传 `dimensions` 返回 400。
  - 离线向量：无渠道时用 FNV-1a + xorshift32 生成确定性向量并 L2 归一化，
    保证同一输入/维度结果稳定、可复现；`encoding_format=base64` 按
    little-endian float32 编码（每维 4 字节），与 OpenAI SDK 解码方式一致。
  - `usageFromUpstream`：优先信任上游 `usage.prompt_tokens`（>0 的有限整数），
    缺失/为 0/非法时回退到本地估算；强制 `completion_tokens=0`（向量接口
    没有生成 token，不能让上游脏字段把计费翻倍）。
- `src/catalog.js`：补齐 embedding 模型定价（每 1K prompt token 的倍率）：
  `text-embedding-3-small 0.01`、`text-embedding-3-large 0.065`、
  `text-embedding-ada-002 0.05`、`text-embedding-004 0.001`、
  `gemini-embedding-001 0.075`、`text-embedding-v1 0.05`，均
  `completion_ratio=1`、`quota_type=0`、`tags=["embedding"]`，因此
  `/api/pricing`、前端价格表、`/v1/models` 自动可见。
- `src/index.js`：
  - `/v1/embeddings` 纳入统一 API Key 鉴权、令牌模型白名单、IP 白名单、
    分组倍率与模型限流准入（`isRelayPost`）。
  - 计费走既有“预扣 → 上游 → 结算/退款”链路：预扣按请求体估算、结算按
    上游 `usage.prompt_tokens`；上游非 2xx、网络异常、本地校验失败均退款，
    已用 `tests/backtest.py` 断言钱包零变动。
  - 渠道选择复用 `db.selectChannel(DB, model, group)` + `model_mapping`，
    透传上游响应的 `data/model/usage`；上游 2xx 但无 `usage` 时用请求估算
    结算；响应头暴露 `x-newapi-channel / x-newapi-group / x-newapi-group-ratio
    / x-newapi-upstream-model`，与对话接口一致。
  - 日志写入 prompt_tokens 与向量条数/维度摘要（`向量: N条/M维`），
    `completion_tokens=0`、`quota` 为实际结算值，`/api/log/self`、
    `/api/log/self/stat`、令牌用量统计自动覆盖。
  - 离线兜底：无可用渠道时本地生成确定性向量（上限 64 条输入），让新装
    实例/演示环境也能跑通知识库链路；有渠道时绝不本地伪造。
- 版本号：`/config`、`/api/status` 升 `1.24.0-cloudflare`，`pricing_version`
  升 `cf-1.24.0`。

**与上游的有意差异**：上游按渠道类型分派各厂商 embedding 适配器（Azure、
Gemini、Cohere、Jina 等），CF 版只实现 OpenAI 兼容 `{input,model,...}` →
`{data:[{embedding}],usage}` 的透传（非 OpenAI 上游可由渠道 `model_mapping`
或自建转换层适配）；离线兜底向量仅用于无渠道演示，绝不会在配置了渠道时
返回假数据。上游 `dimensions` 对非 v3 模型也会透传，CF 版提前 400，避免
上游返回难懂的错误。

**回测**
- 新增 `tests/test_embeddings.mjs` **22/22**：输入归一化（单串/批量/token
  数组/混合类型/空值/上限）、`dimensions` 与 `encoding_format` 校验、
  模型默认维度与降维白名单、离线向量确定性/长度/L2 范数/base64 字节数、
  上游 usage 信任与回退、completion 强制归零、prompt-only 计费
  （1000 token × 0.01 = 10，分组 0.5 → 5，3 token 向上取整为 1）。
- `tests/backtest.py` 新增 **40 项**集成断言：`/api/pricing` 暴露 embedding
  倍率与 tag、`/v1/models` 列出 embedding 模型、缺失 key 401、未知模型 400、
  7 类非法输入 400、`ModelRatio=10` 下离线请求 `ceil(len/4)*10` 与钱包扣减
  精确一致、日志 prompt/Completion/quota 校验、批量顺序、token 数组计费、
  `dimensions=8`、base64 32 字节、ada 默认 1536 且拒绝降维、令牌模型白名单
  403、令牌余额不足 429 且钱包零变动；本地 mock 上游覆盖渠道路由、向量
  字节级透传、上游 usage 计费（7×10=70）、日志 channel_id、`model_mapping`
  改写上游模型、上游缺 usage 时估算结算（3×10=30）、上游 400 原样透传且
  退款、失败请求不写消费日志；最后 `rest_model_ratio` 恢复目录倍率并删除
  测试令牌/渠道。
- 本地全量回测 **635/635** 通过（上一轮 595 项 + 本轮 40 项）；
  `npm run test:unit`（新脚本已入链）、`node --check`、`py_compile`、
  `wrangler deploy --dry-run` 均通过。
- 线上回测仅验证无效 key 在到达上游前被 401 拒绝，不冒用生产 key。

### 迭代 24.1（2026-11-19）— 无 base_url 渠道不参与向量请求（v1.24.1）

线上回测暴露一个归因问题：生产 D1 中残留了一个 `base_url` 为空的测试渠道
（`bt-low-*`），`selectChannel` 仍会按模型命中它，`/v1/embeddings` 于是走
离线兜底，但响应头与消费日志把本地演示向量记到了该渠道名下。行为上向量本身
正确（确定性离线向量），但可观测性误导，且线上断言 `x-newapi-channel=direct`
失败。

修复：选路后先解析实际上游地址（渠道 `base_url` → 环境变量
`UPSTREAM_BASE_URL`）；两者都为空时把 `channel` 置空，离线兜底按 `direct`
上报，日志 `channel_id=0`。配置了任一上游时行为不变。

回测：`tests/backtest.py` 新增 2 项（模型命中但无 base_url 的渠道 → 离线
向量 + `x-newapi-channel: direct` + 日志 `channel_id=0`）；本地全量
**637/637** 通过，`node --check` / `py_compile` / `wrangler deploy --dry-run`
通过；线上回测该断言转为 PASS，版本 `1.24.1-cloudflare`。

### 迭代 25（2026-11-19）— 仪表盘用量聚合 /api/data*（v1.25.0）

上游 `router/api-router.go` 的 data 组提供五个只读聚合端点：`/api/data/`
（管理员，按模型+小时）、`/api/data/users`（管理员，按用户+小时）、
`/api/data/self`（登录用户，自己的按模型）、`/api/data/flow`（管理员，按
令牌/分组/模型/渠道）与 `/api/data/flow/self`（登录用户，自己的流向）。
上游靠后台 goroutine 每 `DataExportInterval` 分钟把内存缓存刷进
`quota_data` 表；Worker 没有常驻协程，且 relay 热路径不应为每个请求多付一次
D1 写入，因此 CF 版改为**按需聚合 `logs` 表**：数据天然无刷盘延迟，额外成本
只在仪表盘查询时发生。`created_at` 沿用上游的小时桶（`ts - ts % 3600`），
前端可按小时/天/周自行归并；`src/usage_data.js` 另提供 `groupQuotaRowsByDay`
纯函数（支持时区偏移）供服务端日粒度聚合复用。

不足（对照上游）：
1. 整条能力缺失：CF 版此前只有 `/api/log/self/stat`，没有模型/用户/流向维度
   的时间序列，看板无法画出趋势图、无法按用户或令牌归因。
2. `logs` 表没有缓存 token 列，缓存读/写只能拼在 `content` 文本里，无法聚合。

改进：
- 新增 `src/usage_data.js`（纯函数：时间范围解析、小时桶对齐、行规范化、
  确定性排序、按天归并、汇总），`src/db.js` 新增 5 个聚合查询。
- 路由 `GET /api/data`、`/api/data/users`、`/api/data/self`、`/api/data/flow`、
  `/api/data/flow/self`；管理员端点复用 `requireAdmin`，self 端点强制
  `user_id = 当前用户`，普通用户访问管理端点返回 403。
- 行字段与上游 `QuotaData` / `FlowQuotaData` 对齐；flow 的 token/channel
  名称在聚合 SQL 内 LEFT JOIN 解析，令牌被删除时回退到日志里的名称快照
  （上游直接留空）。
- `logs` 新增 `cache_read_tokens` / `cache_creation_tokens` 列（幂等迁移，
  历史行为 0），三条 relay 结算路径（chat / anthropic / responses）写入缓存
  用量，仪表盘可直接算缓存命中率。
- Workers 适配护栏：`created_at` 范围必填（缺省近 1 天）、显式倒序范围报错、
  窗口上限 `DATA_MAX_RANGE_DAYS`（默认 31，硬上限 365）、结果行数上限
  （模型序列 5000、流向 1000）、新增 `idx_logs_created_model` 支撑范围扫描
  与分组。

回测：`node tests/test_usage_data.mjs` **43/43**；`tests/backtest.py` 新增
33 项（字段契约、小时对齐、三视图总额一致、self 隔离、管理员 403、username
过滤、缺省/倒序/超窗口/未知路由/非 GET 边界），本地全量 **673/673** 通过；
`npm run test:unit`、`node --check`、`py_compile`、`wrangler deploy --dry-run`
均通过。

### 迭代 28（2026-11-18）— 渠道多密钥池：随机/轮询选钥 + 单 Key 状态（v1.28.0）

上游 `model/channel.go` 的 `IsMultiKey` / `MultiKeyMode` / `MultiKeyStatusList`
与 `controller/channel.go` 的 `ManageMultiKeys` 支持一个渠道挂多个上游 Key：
创建时把多行 Key 存进同一渠道（`multi_to_single`），请求时按 random 或 polling
取下一个启用 Key；单个 Key 可手动/自动禁用、删除，全部耗尽时渠道不可用。
CF 版此前只把 `channels.key` 当一个字符串直接放进 `Authorization` 头。

不足（对照上游）：
1. 多行 Key 会被原样写入 HTTP 头，带换行后上游必然 401；运维只能一个 Key 建一个
   渠道，渠道数、优先级与权重表被 Key 数量放大，无法表达“同一供应商的 Key 池”。
2. 没有 Key 级健康状态：一个 Key 欠费/失效只能禁用整个渠道，池内其他 Key 被连坐。
3. 没有轮询游标，无法做供应商侧的配额均摊；也没有 Key 级审计与脱敏预览。
4. 余额刷新只查一个 Key，多 Key 渠道的可用余额被低估。

改进：
- 新增 `src/channel_keys.js`（纯逻辑）：按行解析/规范化 Key（去空行、CRLF、控制
  字符、最多 100 个、单 Key ≤2048 字符、总文本 ≤20000）；`random` 用 WebCrypto
  拒绝采样在**启用 Key** 中等概率选择，`polling` 从持久游标向后扫描并跳过禁用项，
  返回下一个游标；状态 JSON 同时兼容对象 `{index:{status,reason,time}}` 与上游
  旧的数字 map；删除 Key 时重新编号并修正游标。
- `channels` 新增 `multi_key_mode` / `multi_key_status` / `multi_key_polling_index`
  三列（幂等迁移）。`multi_to_single` 直接复用上游“一行一个 Key”的存储约定，历史
  行若本来含多行 Key，迁移后自动成为 random 池，无需重写密钥。
- relay 四条协议（chat / anthropic / responses / embeddings）统一在预扣额度前解析
  本次 Key：只选启用项，响应头 `x-newapi-key-index` + 消费日志 `密钥: #N` 可观测；
  polling 游标写 D1，写失败只重复一次 Key、不影响请求。选路阶段先把“Key 池全禁用”
  的渠道过滤掉，让流量落到低优先级健康渠道；**所有候选都耗尽时才返回 503 且不预扣
  额度**，绝不回退到 `UPSTREAM_API_KEY` 误用其他账户。
- 管理端点 `POST /api/channel/multi_key/manage` 对齐上游 action：
  `get_key_status`（分页/按状态过滤/全量统计/脱敏预览）、`disable_key`、
  `enable_key`、`enable_all_keys`、`disable_all_keys`、`delete_key`、
  `delete_disabled_keys`；全部管理员限定并写 `channel_multi_key_manage` 审计。
- 渠道更新：`key` 变化时重置 Key 状态与游标（避免新 Key 继承旧 Key 的禁用状态），
  相同 key 回显则保留；`multi_key_mode` 只接受 random/polling。
- 健康运维适配：连通性探测使用当前选中的启用 Key；余额刷新按上游语义汇总最多 5 个
  启用 Key（2 次上游调用/Key，批量仍受 `MAX_BALANCE_CHANNELS` 约束），部分失败
  整个刷新失败，不把局部余额当池余额。
- 显式取舍：全部 Key 禁用时**不**改写渠道 `status`（上游会置为手动禁用）。CF 版让
  “渠道健康状态”与“Key 池状态”保持正交，避免启用一个 Key 时错误覆盖管理员对渠道
  的手动禁用；不可用性由 503 + `multi_key_enabled=0` 暴露。

Workers 适配：选钥是 O(Key 数) 纯 CPU 且只在已有请求路径上执行；polling 每请求最多
一次轻量 D1 UPDATE（不写 `updated_at`，避免管理列表因流量抖动）；random 默认零写入；
余额聚合有 5 Key 上限；控制字符/长度校验阻止头注入与超长 Header。

回测：`node tests/test_channel_keys.mjs` **35/35**（解析/模式/状态兼容/随机与轮询/
禁用跳过/越界与陈旧游标/删除重编号/分页视图/预览不泄漏）；`tests/backtest.py` 新增
19 项（多 Key 创建与脱敏、Key 状态查询、polling 轮转、禁用后不再选中、全禁用时让位
低优先级渠道、无备选时 503、启用/删除、模式更新、101 Key 与非法模式拒绝、审计），
本地全量 **723/723** 通过；
`npm run test:unit`、`node --check`、`py_compile`、`wrangler deploy --dry-run` 均通过。

### 迭代 29（2026-11-19）— OpenAI 图像生成 `/v1/images/generations`（v1.29.0）

**上游对标**：`router/relay-router.go` 的 `/v1/images/generations`（`RelayFormatOpenAIImage`）、
`relay/image_handler.go` 的 `ImageHelper` / `PrepareImageBillingForRequest`、
`relaykit/dto/openai_image.go`（`ImageRequest`、`MaxImageN=128`、`ImageCount`）、
`relaykit/dto/legacy_dalle_image.go`（`legacyDallePriceRatio`）、
`service/image_billing.go`、`setting/ratio_setting/model_ratio.go` 的 `defaultModelPrice`
与 `ImageRatio`。CF 版此前只代理四类“对话/向量”协议，任何图像客户端
（OpenAI SDK `images.generate`、LobeChat、Dify、Cherry Studio、SillyTavern）调用
`/v1/images/generations` 都会落到静态资源回退拿 404。

不足（对照上游）：
1. 完全没有图像入口；`/v1/models` 也不含任何图像模型。
2. 没有“按次计价”的计费路径：`ModelPrice`（`quota_type=1`）在定价表里存在，
   但只有 chat 结算会读它，图像请求无法给出确定金额。
3. 上游的 `n` 上限（`MaxImageN`）与 `n=0` 历史默认值、DALL·E 尺寸/质量倍率
   均无处落地；若简单透传，`n` 超限或为负会让按次金额溢出。
4. 上游对 `/v1/images/edits`、`/v1/images/variations` 有明确实现/未实现语义，
   CF 版此前只有笼统 404。

改进：
- 新增 `src/images.js`（纯逻辑，零依赖）：
  - `normalizeImageRequest`：`model`/`prompt` 必填、`prompt ≤ 32000` 字符；
    `n` 必须是 1..128 的整数（`n=0` 按上游语义视为 1），负数/小数/字符串/超限
    一律 400；`size` 只接受 `WIDTHxHEIGHT` 或 `auto`（统一小写），`quality` 字符串、
    `response_format ∈ {url, b64_json}`、`stream` 布尔——全部在动钱包之前校验。
  - `imagePriceRatio`：忠实复刻 `legacyDallePriceRatio`（`256x256=0.4`、
    `512x512=0.45`、`1024x1792/1792x1024=2`；`dall-e-3` + `hd` 再 ×2，
    矩形尺寸 ×1.5；非 `dall-e*` 恒为 1）。
  - `planImageCharge`：`ModelPrice × QUOTA_PER_DOLLAR × 尺寸/质量倍率 × n × 分组倍率`
    四舍五入；正数请求最低 1 配额，封顶 `MAX_SETTLED_QUOTA`；`n` 先钳到 128。
    只接受已配置按次价格的模型：纯倍率模型（如 `gpt-image-1`，依赖上游图像 token
    用量）**fail closed** 返回 400 `MODEL_PRICE_NOT_CONFIGURED`，而不是按提示词
    token 少收费；显式价格 0 仍视为免费模型。
  - `buildLocalImageResponse` / `imageResponseError`：无上游时的确定性 1×1 PNG
    回显（`url`/`b64_json` 两种格式），以及 “HTTP 200 + error 信封”的软失败识别。
- `catalog.js` 新增 `dall-e-3`、`imagen-3.0-generate-002`、
  `black-forest-labs/flux-1.1-pro`（`quota_type=1`、`model_ratio=0`、`tags=["image"]`）
  与厂商 “Black Forest Labs”；`model_pricing.js` 新增 `DEFAULT_MODEL_PRICES`
  （0.04 / 0.03 / 0.04 USD，对齐上游 `defaultModelPrice`）并作为 `ModelPrice`
  的默认层，管理员 `PUT /api/option/` 仍可覆盖、`rest_model_ratio` 可回默认。
- `billing.reserveForRelay` 新增可选 `quota`：图像请求按**确定金额**预扣（上游
  `PrepareImageBillingForRequest` 同语义），chat/embeddings 仍走 token 估算，行为不变。
- `index.js` 新增 `POST /v1/images/generations`：Bearer 鉴权、令牌 `model_limits`、
  加权选路 + `model_mapping`、多 Key 池、`ModelPrice` 预扣，然后
  1) 有上游则透传（错误状态照抄并释放预扣；`content-length` 超过 8MB 的
     `b64_json` 直接流式转发，避免 Worker 内存峰值）；
  2) 无上游则返回确定性离线回显；两条路径都用计划金额精确结算并写消费日志
     （`completion_tokens=0`、内容含 `图像: N张`）。
  响应头新增 `x-newapi-image-count` / `x-newapi-image-unit-quota` /
  `x-newapi-image-quota`，并连同既有的 channel/group/upstream-model 头一起加入
  CORS `access-control-expose-headers`，浏览器端可读。
- `/v1/images/edits` 与 `/v1/images/variations` 明确返回 501 `NOT_IMPLEMENTED`
  （上游对 variations 亦是 `RelayNotImplemented`），不再落到静态资源 404。
- 版本号 `1.29.0-cloudflare`；`/api/status` 模型数随目录从 24 起算。

Workers 适配：校验与定价是 O(1) 纯 CPU；预扣/结算仍是两次 D1 batch；大图响应
按 `content-length` 直接透传 `r.body`（不整包读入内存）；离线回显固定 68 字节 PNG，
`n ≤ 128`，不会放大内存；无 Node 原生依赖。

回测：
- `node tests/test_images.mjs` **31/31**：请求规范化（缺字段/类型/边界/`n=0`/
  `n>128`/尺寸质量响应格式）、DALL·E 倍率矩阵、按次计价与分组倍率、`n` 钳制、
  1 配额下限、`MAX_SETTLED_QUOTA` 封顶、免费模型、纯倍率模型 fail closed、
  管理员覆盖、离线 PNG 回显、软失败识别、显式额度预扣/回滚/零额度跳过。
- `tests/backtest.py` 新增 42 项：定价目录 `quota_type=1`、`/v1/models` 含图像模型、
  12 条非法输入矩阵、edits/variations 501、纯倍率模型 400 且不扣费、离线回显
  信封与 PNG 头、`0.04×500000=20000` 计费 oracle 与响应头一致、消费日志
  （quota/`completion_tokens=0`/`图像: 1张`）、`n=3 × 512x512(0.45)=27000`、
  `hd + 1792x1024=3×`、`n=0→1`、令牌白名单 403、余额不足 429 且不扣费、
  mock 上游透传/`model_mapping` 重写/上游 400 释放预扣/200 软错误不扣费。
  本地全量 **765/765** 通过。
- `npm run test:unit` 全链路、`node --check`、`py_compile`、
  `wrangler deploy --dry-run` 均通过。

### 迭代 30（2026-11-18）— OpenAI 兼容音频接口 `/v1/audio/*`（v1.30.0）

**上游对标**：`router/relay-router.go` 的 `/v1/audio/speech`、`/v1/audio/transcriptions`、
`/v1/audio/translations`（`RelayFormatOpenAIAudio`）、`relay/audio_handler.go`（`AudioHelper`）、
`relay/channel/openai/audio.go`（`OpenaiTTSHandler` / `OpenaiSTTHandler`）、
`relaykit/dto/audio.go`（`AudioRequest` / TTS 参数）、`service/quota.go`（`calculateAudioQuota`）、
`setting/ratio_setting/model_ratio.go` 的 `whisper-1=15` / `tts-1=7.5` / `tts-1-hd=15` /
`gpt-4o-mini-tts`（及 `defaultAudioRatio` / `defaultAudioCompletionRatio`）。
`one-api-workers` 亦将音频作为 OpenAI 兼容协议家族的一部分。CF 版此前只代理
chat / Anthropic messages / Responses / embeddings / images，任何语音客户端
（OpenAI SDK `audio.speech.create`、Whisper 客户端、LobeChat / Dify / Cherry Studio
的语音功能）调用 `/v1/audio/*` 都落到静态资源回退拿 404。

不足（对照上游）：
1. 完全没有音频入口：`/v1/audio/speech`、`/v1/audio/transcriptions`、
   `/v1/audio/translations` 三条路由均 404。
2. 定价目录缺少 whisper/tts 模型与 `audio_ratio` / `audio_completion_ratio`，
   音频 token 的计费（上游 `calculateAudioQuota` 的四项加权）无处落地。
3. 语音是二进制响应、转写是 multipart 上传，与既有 JSON 转发路径的解析/校验
   不同；若简单透传，`speed`/`temperature`/`response_format` 非法值会让上游
   报错甚至被误计费。
4. 上游对 STT 的 `verbose_json` 结构、TTS 的 `response_format`→MIME 映射、
   以及 provider 回传的 `input/output_tokens_details.audio_tokens` 有明确语义，
   CF 版此前都无从对齐。

改进：
- 新增 `src/audio.js`（低依赖纯逻辑）：
  - `normalizeSpeechRequest`：TTS JSON 校验——`model`/`input` 必填、`input ≤ 4096` 字符、
    `voice` 默认 `alloy`、`response_format ∈ {mp3,opus,wav,flac,pcm,aac}`、
    `speed ∈ [0.25,4]`（对齐 OpenAI 与上游 `AudioRequest` 边界）；非法值一律 400，
    动钱包/上游之前拒绝。
  - `normalizeSttRequest`：STT multipart 元数据校验——`model`/`file{name,size}` 必填、
    文件 ≤ 10MB、`prompt ≤ 2000`、`language`/`temperature ∈ [0,1]`、
    `response_format ∈ {json,text,srt,verbose_json,vtt}` 且 `verbose_json` 仅
    transcriptions 支持（忠实上游 Whisper 语义）。
  - `audioInputTokens`：`gpt*` 模型按 ~4 字符/token 估算（Worker 无 BPE tokenizer），
    其余按字符数（上游 `TokenTypeTextNumber`），永不为 0。
  - `planAudioCharge`：镜像上游 `calculateAudioQuota`——ratio 模型
    `输入文本 token × model_ratio × group` 为底，若 provider 回传 audio token，
    再按 `audio_ratio` / `audio_completion_ratio` 加权追加；price 模型走
    `modelPrice × QUOTA_PER_DOLLAR × group`。未知模型 fail closed，
    封顶 `MAX_SETTLED_QUOTA`。
  - 离线回显：确定性 1 秒 8kHz 静音 WAV（合法 RIFF 头 + base64），STT 按
    `response_format` 返回 `json` / `text` / `srt` / `vtt` / `verbose_json`
    （含 segments）；`audioResponseError` 识别 200 软错误，
    `extractAudioUsage` 兼容 OpenAI 两套 usage 命名。
- `catalog.js` 新增 `whisper-1`、`tts-1`、`tts-1-hd`、`gpt-4o-mini-tts`
  （OpenAI，`model_ratio` 15/7.5/15/0.3，`tags=["audio","stt"|"tts"]`），
  并把 `AUDIO_RATIOS` 挂到目录项供 `resolveModelPricing()` 读取；
  `/api/pricing`、`/v1/models`、`/api/status`（模型数 24→28）自动一致。
- `index.js` 新增 `handleAudio`：Bearer 鉴权 + 令牌 `model_limits`，复用迭代 9
  加权选路 + `model_mapping`、迭代 28 多密钥池、迭代 18 定价、迭代 20 原子预扣；
  TTS 透传二进制音频流、STT 透传 JSON 并按 provider usage 精算，二者上游失败
  均释放预扣；离线路径按计划金额结算并写消费日志（`语音:`/`任务:` 备注、
  `completion_tokens=0`）。响应头新增 `x-newapi-audio-{kind,quota,tokens}`
  并加入 CORS `access-control-expose-headers`。
- 版本号 `1.30.0-cloudflare`。

回测：
- `node tests/test_audio.mjs` **26/26**：两类请求规范化（缺字段/类型/边界/`speed`/
  `temperature`/`response_format`/`verbose_json` 限制）、输入 token 估算、定价目录
  暴露、TTS 计费 oracle（100 字符 ×7.5=750）与分组倍率、whisper 最低 15、
  audio token 追加项、`MAX_SETTLED_QUOTA` 封顶、静音 WAV 头、五种 STT 回显结构、
  软错误识别、双命名 usage 提取。
- `tests/backtest.py` 新增 32 项：定价目录 audio 标签、`/v1/models` 含音频模型、
  两条鉴权、12 条非法输入矩阵、离线 TTS 二进制 200 + 计费 oracle +
  观测头、STT `text`/`verbose_json`/translations 回显与 15 配额 oracle、
  消费日志、令牌白名单 403、余额不足 429 不扣费、mock 上游 TTS 二进制透传 /
  STT usage 透传 / `model_mapping` 重写。本地全量连续两次 **797/797** 通过。
- `npm run test:unit` 全链路、`node --check`、`py_compile`、
  `wrangler deploy --dry-run` 均通过。

### 迭代 31（2026-11-18）— Cohere/Jina 兼容重排序 `/v1/rerank`（v1.31.0）

**上游对标**：`router/relay-router.go` 的 `httpRouter.POST("/rerank", RelayFormatRerank)`、
`relay/rerank_handler.go`（`RerankHelper`）、`relay/common_handler/rerank.go`（Jina 兼容响应转换）、
`relaykit/dto/rerank.go`（`RerankRequest` / `RerankResponse`）、以及 `relay/channel/{ali,jina,
xinference,siliconflow}` 的 rerank 能力。上游 README 明确把 `POST /v1/rerank` 与
`POST /v1/embeddings` 并列为 Embeddings/rerank 能力。CF 版此前只有 `/v1/embeddings`，
任何 RAG 精排客户端（Cohere/Jina SDK、Dify、RAGFlow、LlamaIndex、Cherry Studio 知识库）
调用 `/v1/rerank` 都落到静态资源回退拿 404——是 RAG "召回 + 精排" 链路缺了一半。

不足（对照上游）：
1. 完全没有 `/v1/rerank` 入口，RAG 管线只能召回不能重排，排序质量与召回上下文窗口受限。
2. 定价目录缺少 rerank 模型（jina-reranker / bge-reranker / gte-rerank）与其 token 计费位，
   上游按 query+documents 的 prompt token × model_ratio 结算的语义无从落地。
3. rerank 请求参数（`query`、`documents[]any`、`top_n`、`return_documents`）与响应
   （Jina 兼容 `{results:[{index,relevance_score,document?}],usage}`）有明确语义，
   简单透传会让非法 `top_n`/`return_documents` 上游报错甚至被误计费。
4. 与迭代 9/18/20/22/28 已有设施（选路、定价、原子预扣、限流、多密钥池）没有对接点。

改进：
- 新增 `src/rerank.js`（纯函数，便于单测）：
  - `normalizeRerankRequest`：`model`/`query`（非空 ≤8192 字符）/`documents`（非空数组，
    元素为字符串或 `{text}`，单条 ≤32768 字符，总数 ≤1024）校验；`top_n` 正整数并
    夹到文档数（对齐 Cohere 上限），`return_documents` 布尔默认 false（对齐上游
    `GetReturnDocuments`）。非法值一律 400，动钱包/上游之前拒绝。
  - `requestPromptTokens` / `estimateTextTokens`：沿用 4 UTF-16/token 估算，query +
    每条文档各 ≥1 token，与 chat/embeddings/audio 计费口径一致，永不为 0。
  - `buildLocalRerankResponse`：无上游时的确定性精排回显——按 query 与文档的
    词项重叠度（CJK 逐字切分 + 拉丁词整块，避免中文短语永不重叠）打 0..1 分，
    分数降序、同分按原始 index 稳定排序，`top_n` 截断，`return_documents` 时回填
    `{text}`；响应严格对齐上游 `RerankResponse`（`results` + prompt-only `usage`）。
  - `usageFromUpstream`：兼容上游 `Usage.TotalTokens→PromptTokens` 语义，缺省/零值
    回退到请求侧估算，保证 provider 省略 usage 也不会免费；`rerankResponseError`
    识别 HTTP 200 软错误（ali `code` / 通用 `error`）。
- `catalog.js` 新增 Jina AI(11)/BAAI(12) 厂商与 4 个 rerank 模型
  （`jina-reranker-v2-base-multilingual`/`jina-reranker-m0`/`gte-rerank-v2`/
  `bge-reranker-v2-m3`，`tags=["rerank"]`，token 计费 ratio 0.02），
  `/api/pricing`、`/v1/models`、`/api/status`（模型数 28→32）自动一致。
- `index.js` 新增 `handleRerank`：Bearer 鉴权 + 令牌 `model_limits`，复用迭代 9
  加权选路 + `model_mapping`、迭代 28 多密钥池、迭代 18 定价、迭代 20 原子预扣、
  迭代 22 限流（rerank 纳入 relay POST 计数）；有渠道透传 `/v1/rerank` 并按
  provider usage 精算、失败释放预扣，无渠道离线回显按估算结算并写消费日志
  （`重排:N条 top_n=M` 备注、`completion_tokens=0`）。响应头新增
  `x-newapi-rerank-{quota,tokens,results}` 并加入 CORS `access-control-expose-headers`。
- 版本号 `1.31.0-cloudflare`。

回测：
- `node tests/test_rerank.mjs` **22/22**：请求规范化（缺字段/空值/类型/长度/`top_n`
  边界与夹取/`return_documents`）、CJK 词项切分与确定性排序、`top_n` 截断、
  `document` 回填、离线批次上限、双命名 usage 回退、软错误识别、prompt-only 计费 oracle。
- `tests/backtest.py` 新增 36 项：定价目录 rerank 标签、`/v1/models` 含 rerank 模型、
  两条鉴权、9 条非法输入矩阵、离线精排信封与相关性排序、`return_documents` 回填、
  prompt-only 计费 oracle（6 token ×10=60）、观测头、消费日志、`top_n` 截断、
  令牌白名单 403、余额不足 429 不扣费、mock 上游结果透传 / `usage.total_tokens`
  透传计费（7×10=70）/ `model_mapping` 重写 / 无 usage 回退 / 软错误与网络错误释放预扣。
  本地全量连续两次 **833/833** 通过。
- `npm run test:unit` 全链路、`node --check`、`py_compile`、
  `wrangler deploy --dry-run` 均通过。

### 迭代 10.x（合入 PR #10）— 令牌模型限制规范化匹配（TokenModelLimitAllows）

对标上游 `middleware.TokenModelLimitAllows` + `ratio_setting.FormatMatchingModelName`：
- `src/model_limit.js`（新增纯函数）：`parseModelLimits` 做 trim/去空/去重；
  `tokenModelAllowsModel` 依次做 精确 → `@` 修饰符剥离 → legacy `-thinking` 折叠 →
  thinking/gizmo 通配折叠 的多候选匹配。空配置=不限，非空但解析为空=全拒（fail-closed），
  条目按字面比较（`*` 不当 glob，对齐上游 map 字面语义）。
- `index.js` 四处入口（`/v1/models`、`/v1/chat/completions`、`/v1/messages`、`/v1/responses`）
  统一走 `tokenModelAllowsModel`；`tokenView` 与 `usage.js::modelLimitsMap` 复用
  `parseModelLimits`，鉴权/查询/看板三方一致。合入 main 时保留了后续迭代新增的
  `group`、`rateLease.fail()`、`pricing.effectiveModelNames`。
- 回测：`test_model_limit` 33/33、`test_ip_acl` 40/40、`test_usage` 29/29，
  全量本地回测零回归；单测纳入 `npm run test:unit`。

### 迭代记录补记（2026-11-18）— PR 处理与功能取舍

**PR #10（令牌模型限制规范化匹配）— 已合入 main**
- 两个开放 PR 中，#10 与 main 分叉 37 个提交、`src/index.js` 有 6 处冲突。已在 main 上逐提交变基，
  手工解决冲突并**保留 main 后续新增**的 `group`（令牌分组）、`rateLease.fail()`（请求限流租赁失败）、
  `pricing.effectiveModelNames`（定价模型目录）三处逻辑，仅叠加 `tokenModelAllowsModel` 规范化匹配。
- 因 main 已把 CI 单测统一为 `npm run test:unit` 单一入口（PR #10 时代还是显式列表），
  额外把 `tests/test_model_limit.mjs` 加入 `package.json` 的 `test:unit`，避免新单测被 CI 漏跑。
- 复验全绿：单测 33/33（model_limit）、29/29（usage）、40/40（ip_acl）、三协议 e2e 18/18、
  全量本地回测 **839/839**（833 基线 + 新增 6 项），零 FAIL。已推送 main 并关闭 PR #10。

**PR #8（请求重试 + 故障渠道熔断）— 暂不合入，记录为后续独立迭代**
- #8 落后 main **44 个提交**，把三条协议（`chat`/`messages`/`responses`）的 handler 整体重构进
  `relay_runtime.js`。但该分支分叉早于迭代 21/22/26/28，其 `channelContext()` 直接用 `channel.key`，
  会**绕过** main 现已具备的多密钥池（`channelKeyForRelay`/`keyLogSuffix`）、令牌分组计费
  （`groupCtx`）、请求限流租赁（`rateLease.commit/fail`）与请求 ID 关联（`relayMeta`）。
- 变基实测 `src/index.js` 12 处内容冲突、`wrangler.toml` 冲突；强行取 #8 一侧会静默丢失上述能力并
  破坏 839 项基线。遵循"每次提交前回测、零回归"的门禁，本轮不合入该 refactor。
- 其纯逻辑模块 `retry_policy.js`（重试/禁用状态机）与 `channel_failover.js`（KV 冷却 + 有界 failover）
  设计正确且自带单测（44/44 + 9/9），保留为参考。**后续迭代方向**：在当前 main 上，仅用这两个纯模块
  包住三条协议的 `fetch` 调用（保留现有渠道/密钥/计费/限流逻辑），新增 `excludeIds` 版 `selectChannel`
  与 `x-newapi-attempts` 响应头，默认 `RETRY_TIMES=0` 关闭，再完整回测后单独立项提交。

### 迭代 32（2026-11-18）— 转发重试 + 故障渠道熔断（v1.32.0）

**上游对标**：`common/constants.go::RetryTimes`、
`setting/operation_setting/status_code_ranges.go`（AutomaticRetryStatusCodeRanges /
alwaysSkipRetryStatusCodes / AutomaticDisableStatusCodeRanges）、
`service/relay_error.go::DecideRelayRetry`、`service/channel.go::ShouldDisableChannel`。
CF 版此前每条 `/v1` 请求只打一次上游：任一瞬时 5xx/网络抖动直接把错误抛给客户端，
既没有重试也没有故障渠道隔离，而这是中转网关的核心韧性能力。这正对应此前
**PR #8** 提出的方向；本轮按当时记录的"安全路径"在 main 上重做，不合并 PR #8 的整体重构。

**发现的不足**
1. 整条重试/熔断能力缺失：一次上游失败 = 一次用户可见失败，无 failover。
2. 无渠道冷却：一个持续欠费/401 的渠道会被反复选中，直到人工禁用。

**实现（默认关闭，零行为变化）**
- `src/retry_policy.js`（纯函数）：`RETRY_STATUS_RANGES`（1xx/3xx/4xx 除 400/408/
  5xx 除 504/524）、`ALWAYS_SKIP_RETRY_CODES=[504,524]`、`DISABLE_STATUS_RANGES=[401]`、
  `AutomaticDisableKeywords`；`decideRelayRetry`（对标 DecideRelayRetry，重试次数有界 ≤5）、
  `shouldDisableChannel`（local 故障不熔断、网络异常立即熔断）、env 解析（坏配置不抛异常）。
- `src/channel_failover.js`：KV 冷却（`ch:cool:<id>` + expirationTtl，最小 60s）、
  `channelContext`（model_mapping/base_url/key/label 一处解析）、
  `makeSelectAvailable`（按优先级 tier 排除失败渠道，池耗尽 fail-open 允许重试瞬时故障渠道，
  冷却渠道始终排除）、`relayWithFailover`（有界尝试循环，本地故障 `noRetry` 不 failover）。
- `src/relay_retry.js`：`runRelay` 把上述两者接到协议层，`retrySettings` 读 env。
- `src/db.js::selectChannel` 增加向后兼容的第 4 个 `excludeIds` 参数（Set/数组），空集 = 原行为。
- `src/index.js` chat/completions 的选路+取 Key+fetch 抽成 `attempt(channel, ctx)` 回调，
  由 `runRelay` 驱动；最终渠道（model_mapping/label/key 日志后缀/channel_id）在结算前
  定稿到"真正服务请求的渠道"。保留多密钥池、令牌分组计费、原子预扣/释放、
  请求限流租赁 commit/fail、请求 ID 关联、SSE 透传与 JSON→SSE 转换全部既有能力。
- `RETRY_TIMES=0`（默认）时 `runRelay` 只跑一次、无 KV I/O —— 与旧代码逐字节等价。
- 响应头 `x-newapi-attempts`（含 CORS 暴露）暴露实际尝试次数。

**与上游的有意差异**
- 上游把 RetryTimes 作为全局 env 常量；CF 版同样用 env（`RETRY_TIMES`），不引入 D1 option，
  保持与上游配置面一致且避免每次转发多一次 D1 读。
- 上游网络异常无预算重试；CF 版始终受 maxRetries(≤5) 约束，防止边缘 CPU 失控。
- 上游按渠道亲和/固定渠道约束跳过重试；CF 版用 `excludeIds` + fail-open 近似，小池也能重试。

**回测**
- `node tests/test_retry.mjs` **35/35**：状态区间、always-skip、DecideRelayRetry 预算、
  env 钳制、KV 冷却 TTL/列表/direct 忽略、channelContext model_mapping 与 label、
  failover 循环（单次成功/无渠道/500 failover 成功/noRetry 不 failover/异常重试/
  onDisable 开关/预算耗尽）、runRelay 端到端（默认关=单尝试同渠道、开启后 500 跨渠道成功）。
- `python3 tests/backtest_retry_e2e.py` **11/11**：独立启动 mock 上游（每 Key 首次 500）
  + `RETRY_TIMES=2` 的 Worker，单次请求跨两渠道共 3 次尝试后成功，mock 记录 3 次调用，
  `x-newapi-attempts=3`，验证真实 Worker 运行时的重试/选路/计费接线。
- 全量本地回测（`GITHUB_OAUTH_MOCK=1`/`EMAIL_*` 按 CI 配置）连续 **839/839**，零 FAIL。
- `npm run test:unit` 全链路、`node --check`、`py_compile`、`wrangler deploy --dry-run` 均通过。

**PR #8 处理**：其整体重构落后 main 44 提交，会把选路/多密钥/分组计费/限流租赁/请求 ID
全部回退（见上一节记录），继续不合入；本轮把其两个纯模块的思路在 main 上安全落地并补齐
端到端证据，关闭 #8 时注明"由迭代 32 以安全方式实现"。

### 迭代 33（2026-11-19）— OpenAI 兼容文本补全 `/v1/completions`（v1.33.0）

**上游对标**：`router/relay-router.go`（`POST /completions`）、
`relay/constant/relay_mode.go`（`RelayModeCompletions` / `Path2RelayMode`）、
`setting/ratio_setting/model_ratio.go`（`gpt-3.5-turbo-instruct`=0.75 / `davinci`=10 /
`text-curie-001`=1 等 legacy 倍率）。CF 版此前覆盖 chat / messages / responses /
embeddings / rerank / images / audio，唯独缺最初的 `/v1/completions`：仍在用
`client.completions.create()` 的旧 SDK、代码补全插件、CLI 调用会落进静态资源兜底 404。
这又是一整条能力缺失，而非参数差异。

**发现的不足**
1. `/v1/completions` 整条端点缺失：legacy 文本补全客户端全部 404。
2. 定价目录未收录 legacy 补全模型，即使补了路由也会 unknown model。

**实现（与其它 relay 完全对齐）**
- `src/completions.js`（纯函数，无 Worker/DB 绑定）：`normalizeCompletionRequest`
  把 OpenAI CompletionsRequest 规范化为 `{model, prompts(字符串|token 数组|批量), n,
  max_tokens, stream, suffix, echo, stop, stream_options.include_usage}` 并做边界校验
  （prompt 条数≤128/单条≤32768 字符/n≤128/max_tokens≤32768）；`buildLocalCompletionResponse`
  生成 `object:"text_completion"` 的确定性离线回显（FNV-1a+xorshift32，prompt-major × n
  顺序、suffix/echo 语义、prompt+completion usage）；`completionUsageFromUpstream` 优先用
  上游 usage、脏字段 fail-safe 回退估算（绝不让 Bad Request 变免费）；`completionResponseError`
  识别 HTTP 200 的 provider 错误信封；`buildCompletionStreamChunks` 产出 `text_completion`
  帧（注意 text 而非 chat 的 delta）与可选 usage-only 尾帧。
- `src/index.js::handleCompletions`：Bearer 鉴权（路由层）→ 模型目录校验 → 令牌模型
  白名单 → 加权选路 + model_mapping + 多密钥池 → 原子预扣 → 上游透传（含 soft-error
  检测与流式计费）/离线回显 → 结算 + 消费日志。保留令牌分组计费、请求限流租赁
  commit/fail、请求 ID 关联、`x-newapi-*` 可观测头全部既有能力。
- `src/catalog.js` 收录 4 个 legacy 补全模型（倍率对齐上游 model_ratio.go）；
  `src/lib.js` CORS 暴露 `x-newapi-completion-tokens`。
- 单测入口 `npm run test:unit` 纳入 `test_completions.mjs`（避免 CI 列表漂移）。

**回测**
- `node tests/test_completions.mjs` **35/35**：请求规范化全矩阵（含混合 prompt 类型拒绝、
  token 数组）、离线回显 envelope / choice 顺序 / suffix / echo / 确定性、usage 回退、
  200 软错误、流式帧、计费 oracle。
- 全量本地回测 **874/874**，零 FAIL：新增 33 项 completions 用例覆盖鉴权/参数校验/
  模型白名单/额度不足/offline 计费 oracle（charged=110）/日志/批量/suffix/echo/SSE/
  mock 上游透传（usage 7+5 ×10=120）/model_mapping 改写。
- 提交前修复了 3 处**回测用例自身**的断言缺陷（实现无误）：日志查询 `/api/log/self`
  需 UserAuth cookie 而非 Bearer key、需取 `data.items`；SSE 头需按小写 key 取值。
- `npm run test:unit` 全链路、`node --check`、`py_compile`、`wrangler deploy --dry-run`
  均通过。

### 迭代 34（2026-11-19）— SSE 流活跃性与带类型终止（v1.34.0，issue #42）

**发现的不足（对比上游 New API / one-api-workers）**
`agent.stickland.top` 的 BYOK agent 实测（deepseek-v4-pro @ jpn.cdn.moxuna.com，2026-11-19）：
上游返回 504 后 SSE 流未以可识别方式结束，界面冻结在「已接收 130 KB」数分钟，既无 `[DONE]` 也无错误帧。
归因到 `src/sse.js::passthroughSSE` 是一个忠实透传泵：有数据就转发、`done` 就 `close()`、读异常就 `error()`，
缺乏三样东西：①上游静默期间的保活心跳；②异常结束时在流内写入带类型终止帧（使 #37 规划的
`retryable`/`suggested_action` 语义没有载体送达 agent）；③流空闲超时（挂起会长期占用预扣配额）。
上游 New API（Go，edge/`service/relay*.go`）与 one-api-workers 都把流当一等可观测对象；Cloudflare 版此前没有。

**实现（全部 opt-in，零行为变更给未传 options 的调用方）**
- `src/sse.js`：给 `passthroughSSE` 增加可选 `options`（heartbeatMs / idleTimeoutMs / terminalBuilder /
  detectPrematureClose）。统一的 `closeStream(reason)` 保证正常结束、读异常、空闲超时、客户端取消四条路径里
  `finalize()` 与 `close()`/`error()` 各**恰好调用一次**，不重复计费、不遗留预扣。心跳用 SSE 注释帧
  `: heartbeat`（所有客户端忽略、代理据此保活），与 `pull()` 背压协调。终止帧 `chatTerminalFrame()` 复用
  #37/#38 的 `retryable`/`suggested_action`/request_id/upstream/degraded 字段体系：
  `idle_timeout → upstream_timeout(504, retryable:false, switch_channel)`、`read_error → upstream_error(502)`、
  `premature_close → upstream_disconnect(502)`；正常结束（reason=null）不注入任何帧，逐字节保持原样。
- `envSseHeartbeatMs` / `envSseIdleTimeoutMs`：纯函数解析 env，钳制到 5s..120s / 15s..600s，0 关闭，坏值回退默认（15s / 120s）。
  `SSE_HEARTBEAT_MS=15000`、`SSE_IDLE_TIMEOUT_MS=120000` 加入 `wrangler.toml`。
- `passthroughUpstreamStream` 接收 `{env,requestId,model,upstream,degraded,...}`：有 env 才开启心跳/超时/终止帧，
  并暴露 `x-newapi-upstream` / `x-newapi-degraded` 诊断头（加入 CORS expose）；无 env 保持旧 faithful relay。
- `src/index.js::handleV1` 的 `/v1/chat/completions` SSE 分支传入 env 与关联元数据；版本号升至 1.34.0
  （`/api/config`、`/api/status`、`pricing_version` 同步对齐）。

**回测（提交前全过）**
- 新增 `tests/test_sse.mjs`：13 项，覆盖六类终止路径（正常结束 / 504 读异常语义 / 读抛错无 DONE / 提前 close /
  idle 心跳 / idle 超时）、env 钳制、错误分类、终止帧字段、cancel 恰好结算一次，并纳入 `test:unit`。
- 新增 `tests/backtest_sse_e2e.py`：真实 Worker + 挂起 mock 上游端到端 14 项，实测心跳帧、
  `finish_reason:error` + `error.type=upstream_timeout` + `retryable:false` + `switch_channel` 终止帧、
  诊断头、15s 空闲超时命中（而非等满 mock 的 20s 挂起）。
- 全量本地回测 **874/874 零 FAIL**（与迭代 33 基线一致）；`npm run test:unit` 全链路、`node --check`、
  `py_compile`、`wrangler deploy --dry-run` 均通过。

## 迭代 36（2026-11-19）— Gemini 原生协议 `/v1beta`（v1.36.0）

**对标上游**
- `router/relay-router.go`：`/v1beta/models`、`/v1beta/models/{model}:{action}`、
  `/v1beta/openai/models`，`RelayFormatGemini` → `relay/gemini_handler.go`。
- `relay/channel/gemini/adaptor.go`：`x-goog-api-key` 鉴权、`alt=sse` 流式、
  错误体为 `{error:{code,message,status}}`。
- `relaykit/dto/billing_usage.go` `canonicalGeminiUsage`：prompt/completion/cached 的
  字段拼装规则（thoughts 计入 completion，工具提示计入 prompt）。
- `middleware/token-auth.go`：Gemini 凭证也能通过 `?key=` 与 `/v1/models` 探测路径。

**本轮前差距**：CF 版只支持 OpenAI / Anthropic / Responses 三种 wire format。
`/v1beta/*` 全部落到静态资源回退（404），Google 官方 SDK 与 Gemini CLI 完全不可用，
尽管定价目录里早就有 gemini 模型。

**实现**
- 新增 `src/gemini.js`（纯逻辑 + SSE 构造）：路径解析（`models/` 前缀归一、`generateContent` /
  `streamGenerateContent` / `countTokens` / 未实现 action 分类）、严格请求校验
  （contents/parts/文本长度/tools/candidateCount/temperature/maxOutputTokens 全部在动钱包前完成）、
  usageMetadata → 计费语义映射、确定性离线回显、SSE 组装与上游 SSE 透传。
- `src/index.js`：`routeRequest` 放行 `/v1beta/`（含 OPTIONS 预检）；
  `handleV1` 增加 Gemini 鉴权分支（`x-goog-api-key` / `?key=`）、Google 错误信封、
  限流 401/429 信封适配、`/v1beta/openai/models` 与 Gemini 形状的 `/v1/models`；
  新增 `handleGemini`：令牌模型白名单、分组倍率、预扣→结算、日志（含缓存/思考 token、
  channel_id、request_id、upstream_request_id）、上游错误原样透传并释放额度、
  4MB 以上响应流式转发不缓冲。
- `src/db.js::selectChannel` 增加第 5 个可选参数 `{types, excludeTypes}`，并在**未指定 types 时
  默认排除 type=24**：本版没有 adaptor 转译层，Gemini 渠道不能被 OpenAI 请求误用。
- `src/billing.js::reserveCompletionTokens` 识别 `generationConfig.maxOutputTokens`，
  预扣额与 Gemini 真实输出上限一致。
- `src/model_pricing.js::extractUsage` 增加 `reasoning`（Gemini thoughtsTokenCount），
  日志/看板可区分隐藏思考；`src/lib.js` CORS 放行 `x-goog-api-key` 等头。
- `src/channel_health.js`：探测支持 `endpoint=gemini` 与 `type=24`（`x-goog-api-key`、
  URL 由 `geminiUpstreamUrl` 生成、`candidates` 结构校验）。
- 版本 `1.36.0-cloudflare` / `pricing_version=cf-1.36.0`。

**回测**
- 新增 `tests/test_gemini.mjs` **36 项**（路径/校验/usage/计费/SSE/URL 规则），已入 `npm run test:unit`。
- `tests/backtest.py` 新增 **35 项**集成断言（模型目录、`?key=` 鉴权、`/v1/models` 双形状、
  11 类非法请求体、countTokens 404、embedContent 501、未知 action 404、离线回显计费 oracle、
  令牌模型白名单、余额不足、type-24 选路隔离（本地 mock）、model_mapping、
  usageMetadata 缓存/思考计费 313、上游错误释放、SSE 透传、线上 401 冒烟）。
- `npm run test:unit` 全绿、`node --check`、`py_compile`、`wrangler deploy --dry-run` 通过。

## 迭代 39（2026-11-19）— 多密钥池按密钥自动禁用（v1.39.0，PR #55）

**上游对标**：`model/channel.go::handlerMultiKeyUpdate` / `UpdateChannelStatus` —— relay
判定渠道应禁用时，多密钥渠道只把失败的那把密钥置 3（auto disabled）+ reason/time，
只有 `hasEnabledMultiKey` 为假（全部密钥不可用）才把整渠道置 auto-disabled。

**缺口**：CF 版迭代 28 已有多密钥池状态字段（`multi_key_status`），但 relay 失败路径
没有密钥级状态跃迁：命中禁用状态码/关键词/传输错误时只能整渠道冷却或禁用，会连同
同池健康密钥一起下线，违背"池"在故障场景下继续服务的意义。

**实现**（PR #55，`improve/multi-key-auto-disable-2026111906` → main，merge b38702f）
- 新增 `src/key_auto_disable.js`：开关 `AutomaticDisableKeyEnabled`（D1 选项优先 /
  `AUTO_DISABLE_KEY` env 兜底 / **默认 false = opt-in**，现有部署行为逐字节不变）；
  `isKeyFault` 复用 `retry_policy.shouldDisableChannel`（与上游同源）；`applyKeyAutoDisable`
  写前重读渠道防陈旧写、幂等、不覆盖人工禁用、末把密钥耗尽才 `setChannelStatus(3)`、
  D1 写失败吞掉不让请求失败。
- `src/channel_keys.js::autoDisableKey`（纯函数）：索引越界/非多密钥 fail-closed；
  人工禁用不覆盖、已 auto 幂等；写入截断 reason 与时间，返回 remaining/allDisabled。
- `src/channel_failover.js`：`onKeyDisable` 回调，禁用 worthy 故障优先禁密钥，仅当池仍有
  余量（禁密钥成功且非全耗尽）才跳过整渠道冷却；单密钥/耗尽/开关关闭走旧逻辑。
- `src/relay_retry.js`：失败路径惰性读开关（成功请求零额外 D1 读）；`src/index.js` chat
  `attempt` 上报 `keyIndex`、`/api/option/` 暴露并允许 PUT 开关（审计
  `channel_multi_key_auto_disable.update`）；版本 `1.39.0-cloudflare` / `cf-1.39.0`。

**回测**：新增 `tests/test_key_auto_disable.mjs` 20 项 + `tests/backtest.py` 7 项确定性
e2e（自指 base_url + 无效 key 造 401：只禁被用密钥、池继续服务、末把耗尽禁渠道、开关复位）。
`npm run test:unit` 全绿、全量本地回测 **969/969（0 FAIL）**、`wrangler deploy --dry-run` 通过。

**审查结论**：对标准确，无需修改。人工禁用优先/幂等/全量耗尽才禁渠道/重读防陈旧写/
成功请求零开销/默认关闭向后兼容，六项均核实。**覆盖面说明**：当前仅 chat 端点走
`runRelay`；其余 9 个端点本就无渠道级禁用，统一接入编排属跨端点重构，列为后续候选。

---

## 迭代 40（2026-11-19）— 远程定价同步 /api/pricing/sync（v1.40.0）

**上游对标**：`controller/ratio_sync.go::FetchUpstreamRatios` + `GetSyncableChannels` +
前端 `upstream-ratio-sync` —— 管理员从"可同步渠道 / 官方预设（basellm.github.io、
models.dev）/ OpenRouter"的 `/api/pricing`（或 `/v1/models`、`/api.json`）拉取模型倍率，
规范化为 `model_ratio/completion_ratio/cache_ratio/create_cache_ratio/model_price` 五张
map，与本地对比生成 `differences/prices/test_results`，人工选择来源后再应用。

**缺口**：CF 版迭代 18 起已具备完整的定价引擎（`src/model_pricing.js` 五张 option map +
缓存感知结算）与 `/api/option/` 管理接口，但**没有任何从上游拉取定价的能力**——管理员
只能逐条手改五张 map。上游是"一键同步 + 差异审查 + 选择应用"，CF 版是"纯手工"，这是
运维效率上的整条能力缺失，也是"后续迭代候选"清单明确列出的一项。

**实现**（功能分支 `improve/pricing-sync-20261119XX` → main）
- 新增 `src/pricing_sync.js`（纯函数）：`resolveFetchUrl` 仅允许 http(s)、拒绝 userinfo、
  支持 new-api / OpenRouter / models.dev 三种端点归一化；`parseUpstreamPayload` 解析
  new-api 顶层 data 数组 / one-api map 形 data / OpenRouter `/v1/models`（USD×500000 折算
  ratio）/ models.dev `/api.json`，复用 `validatePricingMap` 护栏、缓存 6 位小数；
  `buildPricingDifferences`（epsilon=1e-9，相等标 `same`）/ `buildPricesTable` /
  `buildApplyPlan`（字段白名单 + 数值上限二次校验）。
- `src/index.js` 新增管理员端点：`GET /api/pricing/sync/sources`（可同步渠道 + models.dev
  预设）、`POST /api/pricing/sync/fetch`（≤8 源、10s 超时、10MB 响应上限、KV 缓存快照、
  审计 `pricing_sync.fetch`）、`POST /api/pricing/sync/apply`（合并写入 option map、审计
  `pricing_sync.apply`）。三端点均需 admin 会话；fetch/apply 全部落审计日志。
- `src/model_pricing.js::getPricingOptionMap`：读取单张有效 map（目录默认 + D1 覆盖），
  apply 时合并而非替换，避免丢掉无关模型。
- 版本 `1.40.0-cloudflare` / `cf-1.40.0`。

**安全（CF 特有，严于上游）**：仅 http(s)、禁 userinfo（SSRF 面收敛）；单响应 10MB 上限、
单源 10s 超时、≤8 源（Worker CPU/内存/子请求预算）；数值与模型名校验复用 model_pricing
的护栏，恶意上游无法把 Infinity/超大 map 写入 D1；所有写操作审计。

**回测**：新增 `tests/test_pricing_sync.mjs` 41 项（URL/SSRF、三种格式解析、差异、
apply 计划、护栏）+ `tests/backtest.py` 迭代 40 e2e（sources 鉴权、mock `/api/pricing`
拉取→差异→应用→`/api/pricing` 反映→非法字段拒绝→空源拒绝→共享库还原）；接入
`npm run test:unit` 单一入口。

**向后兼容**：纯新增端点 + 版本号提升，不改动现有定价/结算/路由行为；默认无任何源配置，
现有部署不受影响。

## 迭代 41（2026-11-19）— 渠道优先级重排 /api/channel/priority/*（v1.41.0）

**上游对标**：`controller/channel_priority.go` 的 `GetChannelPriorityOrder` /
`ReorderChannelPriority` + `model/channel_priority.go` 的
`planChannelPriorityMove` / `channelPriorityRevision` + `router/channel-router.go`
的 `GET /priority/order`（ChannelRead）与 `POST /priority/reorder`（ChannelWrite）。

**缺口**：CF 版自迭代 9 起 `channels.priority` 字段已存在，`db.selectChannel` 也已按
「最高优先级层 + 层内权重随机」选路，但**完全没有管理端重排优先级的 API**——管理员
只能建渠道时写死一个 priority、之后逐条 PUT，无法做「把某渠道插到另一渠道之前 /
同层 / 之后」的拖拽式排序，也没有并发保护（两人同时改会互相覆盖）、预览与撤销。
上游是一套带 revision 乐观锁 + preview + undo 的成熟排序流程，CF 版是「纯手工」，
属整条能力缺失。

**实现**（功能分支 `improve/channel-priority-20261119` → main）
- 新增 `src/channel_priority.js`（纯函数，逐行对标上游 Go）：
  - `channelPriorityRevision(items)`：对按 id 升序的 `{id,priority}` 序列做
    WebCrypto SHA-256（64 hex），等价于上游 `common.Marshal(items) -> sha256`；
    null/undefined priority 视作 0，与 Go `*int64 nil -> 0` 一致。
  - `planMove(items, move)`：支持 `before`/`after`/`same` 三种插入语义与
    `restore` 撤销路径。等优先级渠道保持同层；当相邻整数层无空位时，按「受影响
    渠道数较少」的一侧整体位移来腾位，并在 ±(2^53-1) 边界内做安全钳制（对齐上游
    10 条 TestChannelPriorityPlan 向量，含 upper/lower safe bound）。
  - `applyMove(rows, move)`：先用 revision 乐观锁校验快照未被并发改动，再规划变更、
    计算新 revision；`preview` 只算不写。
  - 优先级上限 `MAX_SORTABLE_PRIORITY = 2^53-1`（JS 安全整数），避免 JSON number
    精度丢失导致 revision 不稳定。
- `src/db.js`：`listChannelPriorities`（id 升序快照）、`applyChannelPriorityChanges`
  （D1 `batch` 原子写入，每条 UPDATE 带 `previous` 守卫，防快照读→写之间的并发改动）。
- `src/index.js` 在 `handleChannel` 内、集合路由之前新增两个 admin 端点（均在
  `requireAdmin` 之后）：
  - `GET /api/channel/priority/order` → `{revision, items, changes:[]}`。
  - `POST /api/channel/priority/reorder` → 解析→规划→（preview 跳过写入）；
    commit 原子写 D1 + 审计 `channel_priority_reorder`；冲突返回 409 + 中文提示。
- 版本 `1.41.0-cloudflare` / `cf-1.41.0`。

**安全（CF 特有，严于上游）**：D1 无 `SELECT ... FOR UPDATE` 行锁，改用 revision
乐观锁（读快照→校验→单 isolate 内写）+ 每条 UPDATE 的 `previous` 值守卫；冲突显式
409，绝不静默覆盖。所有重排写操作审计。优先级 ±2^53-1 上限 + 数量上限（10000）防止
异常载荷拖垮 isolate。仅 admin（role>=10）可达。

**回测**：新增 `tests/test_channel_priority.mjs` 30 项（上游 11 条 plan 向量 +
非法位置/自指/未知 id + 范围护栏 + restore/undo 四例 + parseMove + revision 稳定性
+ preview/commit/undo 端到端纯逻辑），纳入 `npm run test:unit`；`tests/backtest.py`
迭代 41 e2e 13 项（鉴权 401/403、order 结构、建 3 渠道、preview 不落库、commit
持久化且相对顺序正确、陈旧 revision 409、undo 还原优先级与 revision、finally 清理
共享库）。提交前本地全量回测 992/992 通过。

**向后兼容**：纯新增两个端点 + 版本号提升；不改动 `selectChannel` 选路、计费或既有
渠道 CRUD。`priority` 语义与上游一致（数值越大越优先），现有渠道未重排则行为不变。
