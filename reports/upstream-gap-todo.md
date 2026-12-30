# 上游 new-api 差距 TODO 列表

- 上游基准：`QuantumNous/new-api` @ `185e1e5`（2026-11-22）
- 本地版本：`newapi-cloudflare` v1.39.0-cloudflare
- 回测命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8787`
- 当前基线：970/970 通过

## P0：影响核心可用性与生态对接

### 协议转换与渠道适配

- [x] 缺少统一渠道适配器抽象，无法按渠道类型转换请求/响应的问题
- [x] OpenAI 请求无法转换后发往 Anthropic 渠道的问题
- [x] Anthropic 请求无法转换后发往 OpenAI 兼容渠道的问题
- [x] OpenAI 请求无法转换后发往 Gemini 渠道的问题
- [x] Gemini 请求无法转换后发往 OpenAI 兼容渠道的问题
- [x] Responses 请求无法转换后发往 OpenAI/Claude/Gemini 渠道的问题
- [x] 流式 SSE 无法跨协议转换，只能同格式透传的问题
- [x] `/v1/chat/completions` 只排除 Gemini 类型、会误选 Anthropic 等不兼容渠道的问题
- [x] `/v1/messages` 选路不限制渠道类型、会误选不兼容渠道的问题
- [x] 渠道 `type` 字段除 Gemini 外基本不参与协议/鉴权分派的问题
- [ ] Azure OpenAI 渠道（deployment、api-key、api-version）不可用的问题
- [ ] AWS Bedrock 渠道（SigV4、Claude/Titan）不可用的问题
- [ ] Vertex AI 渠道（服务账号 OAuth、publisher model）不可用的问题
- [ ] Ollama 原生 `/api/chat` 渠道不可用的问题
- [ ] Cohere 原生请求/响应渠道不可用的问题
- [ ] Baidu、Zhipu、Ali、Xunfei、Tencent、Moonshot、MiniMax、Volcengine、SiliconFlow 等原生渠道不可用的问题
- [ ] Dify、Coze、Replicate、Cloudflare、Xinference、MokaAI 等专用渠道不可用的问题
- [ ] AdvancedCustom 自定义请求/响应模板渠道缺失的问题
- [ ] JS 插件 provider 机制缺失的问题

### 中转端点

- [ ] `/v1/realtime` WebSocket 端点缺失的问题
- [ ] `/v1/responses` WebSocket 端点缺失的问题
- [x] `/v1/responses/compact` 上下文压缩端点缺失的问题
- [x] `/v1/alpha/search` 搜索端点缺失的问题
- [x] `/v1/tools/search` 与 `/v1/tools/fetch` 缺失的问题
- [x] `GET /v1/models/{model}` 单模型元数据端点缺失的问题
- [ ] `/pg/chat/completions` Playground 端点缺失的问题
- [ ] `/dashboard/billing/subscription`、`/usage` 及 `/v1/dashboard/billing/*` 兼容端点缺失的问题
- [x] `/v1/images/edits` 返回 501、图像编辑不可用的问题
- [ ] Gemini `:predictLongRunning`（Veo 视频）缺失的问题
- [x] `/v1/engines/{model}/embeddings` Gemini 风格向量端点缺失的问题
- [ ] `/v1beta/models/*path` 等 Gemini 兼容路径覆盖不全的问题

### 异步任务、视频与 Midjourney

- [ ] `/v1/tasks/{key}` 任务提交端点缺失的问题
- [ ] `/v1/tasks/{key}`、`/artifacts`、`/artifacts/{id}/content` 任务查询与产物下载缺失的问题
- [ ] `task`、`task_artifact` 数据表缺失的问题
- [ ] `/v1/video/generations` 视频生成端点缺失的问题
- [ ] `GET /v1/video/generations/{task_id}` 视频任务查询缺失的问题
- [ ] `POST /v1/videos/{video_id}/remix` 视频 remix 缺失的问题
- [ ] `/mj/*` Midjourney 整组能力缺失的问题
- [ ] `/api/mj/*`、`/api/task/*` 任务与 MJ 管理视图缺失的问题
- [ ] 任务插件协议（openai_image/openai_video/openai_responses）缺失的问题
- [ ] 任务轮询 cron、任务计费、超时/失败退款缺失的问题

### 支付与订阅

- [ ] 订阅计划、用户订阅、订阅偏好与订阅管理 API 缺失的问题
- [ ] 在线充值（Stripe/Creem/Waffo/Epay）缺失的问题
- [ ] 支付金额预览、支付发起、支付回调端点缺失的问题
- [ ] 订阅支付回调与订阅重置任务缺失的问题
- [ ] 管理员充值订单、订阅绑定/重置/失效/删除能力缺失的问题

### 管理前端

- [ ] 管理控制台整体缺失的问题
- [ ] 渠道管理页缺失的问题
- [ ] 用户管理页缺失的问题
- [ ] 兑换码管理页缺失的问题
- [ ] 系统设置/配置项管理页缺失的问题
- [ ] 订阅、钱包、在线充值页缺失的问题
- [ ] 安全中心（Passkey、会话、2FA、访问令牌）页缺失的问题
- [ ] 模型定价/模型元数据/厂商管理页缺失的问题
- [ ] 任务、视频、Midjourney、插件管理页缺失的问题
- [ ] Setup 初始化向导缺失的问题
- [ ] 公告、用户协议、隐私政策、关于页面缺失的问题

## P1：运营、安全与数据治理

### 渠道字段与运维

- [ ] 渠道 `tag` 字段缺失，无法按标签筛选/批量操作的问题
- [ ] 渠道 `auto_ban` 字段缺失，无法按渠道控制自动封禁的问题
- [ ] 渠道 `status_code_mapping` 缺失，无法映射上游错误码的问题
- [ ] 渠道 `param_override` 缺失，无法强制覆盖请求参数的问题
- [ ] 渠道 `header_override` 缺失，无法注入供应商特殊请求头的问题
- [ ] 渠道 `setting`/`settings`/`other`/`other_info`/`channel_info` 缺失，Azure 版本/region/代理等无法表达的问题
- [ ] 渠道 `used_quota` 缺失，无法按渠道统计消耗的问题
- [ ] 渠道 `openai_organization`、`test_time` 等运维字段缺失的问题
- [ ] 渠道亲和（channel affinity）缺失，无法按用户/Key 粘滞渠道的问题
- [ ] 自动分组、Token `auto` 分组、跨组重试缺失的问题
- [ ] `abilities` 能力表缺失，每次请求全表扫描渠道的问题
- [ ] 渠道优先级排序接口（order/reorder）缺失的问题
- [ ] 拉取上游模型（fetch_models）缺失的问题
- [ ] 上游模型变更检测/应用（upstream_updates）缺失的问题
- [ ] 复制渠道接口缺失的问题
- [ ] 标签批量设置/按标签启停/按标签查模型缺失的问题
- [ ] 删除禁用渠道、批量删除渠道缺失的问题
- [ ] 修复渠道能力表（fix）接口缺失的问题
- [ ] 渠道 Key 查看（root + 安全验证）缺失，Key 丢失无法找回的问题
- [ ] 渠道 Ollama pull/delete/version 管理缺失的问题
- [ ] 渠道 Codex 凭据刷新、用量查询、重置额度缺失的问题
- [ ] vLLM/SGLang 状态查询缺失的问题
- [ ] 渠道测试/余额查询覆盖渠道类型过窄、无定时巡检的问题

### 账号与安全

- [ ] 仅支持 GitHub OAuth，缺 Discord/OIDC/LinuxDO/Telegram/WeChat 登录的问题
- [ ] 自定义 OAuth Provider CRUD 与 discovery 缺失的问题
- [ ] OAuth 绑定/解绑（用户与管理员）缺失的问题
- [ ] 邮箱绑定/换绑接口缺失的问题
- [ ] Passkey/WebAuthn 登录、注册、验证、删除缺失的问题
- [ ] 会话列表、删除、撤销其他会话、刷新接口缺失的问题
- [ ] 改密不会使旧会话失效（缺 `auth_version`）的问题
- [ ] 访问令牌（面板 API Token）与 scope 缺失的问题
- [ ] RBAC/权限目录（authz + Casbin）缺失，管理员权限不可细分的问题
- [ ] 通用安全验证/Step-up 接口缺失的问题
- [ ] Turnstile 人机验证缺失的问题
- [ ] 登录密码加密传输（encryption-key）缺失的问题
- [ ] 管理员 2FA 统计、强制关闭、Passkey 重置缺失的问题
- [ ] 邮箱验证/搜索/用户级操作限流缺失的问题
- [ ] CORS 反射任意 Origin 且允许 credentials 的问题
- [ ] 会话 Cookie 缺少 `Secure` 属性的问题
- [ ] 缺少 CSRF Origin 校验、仅依赖 SameSite=Lax 的问题
- [ ] 渠道 `base_url` 缺少 SSRF/私网/端口/域名过滤的问题
- [ ] 匿名请求体大小限制缺失的问题
- [ ] 请求策略/敏感词/内容治理能力缺失的问题

### 日志、审计与用户数据

- [ ] `logs` 缺 `use_time`，无法统计延迟的问题
- [ ] `logs` 缺 `is_stream`，无法区分流式/非流式的问题
- [ ] `logs` 缺 `ip`，无法做来源审计的问题
- [ ] `logs` 缺 `username`，管理端关联用户需额外查询的问题
- [ ] `logs` 缺 `other` 明细 JSON，缓存/音频/图片等计费明细不完整的问题
- [ ] 日志自助搜索 `/api/log/self/search` 缺失的问题
- [ ] 渠道亲和用量缓存接口缺失的问题
- [ ] 用户自助审计 `/api/audit/self` 缺失的问题
- [ ] 令牌 `accessed_time` 缺失，无法判断闲置 Key 的问题
- [ ] 令牌 Key 找回接口 `/api/token/:id/key` 缺失的问题
- [ ] 令牌批量删除、批量 Key、`auto-groups`、`cross_group_retry` 缺失的问题
- [ ] 令牌 `model_limits_enabled` 开关缺失的问题
- [ ] 用户 `display_name`、`remark`、`setting`、`inviter_id`、`last_login_at`、`auth_version`、`deleted_at` 缺失的问题
- [ ] 用户自助删除账号接口缺失的问题
- [ ] `/api/user/aff` 邀请信息接口缺失的问题
- [ ] 用户 OAuth 身份字段（Discord/OIDC/WeChat/Telegram/LinuxDO）缺失的问题

### 模型、定价与系统 API

- [ ] 定价目录仅 40 个模型，远少于上游约 295 条倍率的问题
- [ ] 模型元数据（model_meta）表与 CRUD 缺失的问题
- [ ] 厂商元数据（vendor_meta）与厂商操作接口缺失的问题
- [ ] 上游倍率同步 `/api/ratio_sync/*` 缺失的问题
- [ ] 缺失模型检测（missing models）缺失的问题
- [ ] 定价预览、转换、问题检测、`ratio_config` 缺失的问题
- [ ] 阶梯计费/表达式计费（billingexpr/tiered）缺失的问题
- [ ] 违规扣费（violation fee）缺失的问题
- [ ] 任务计费、图片缓存计费缺失的问题
- [ ] 额度使用 JS Number、缺少 int64/饱和保护的问题
- [ ] `/api/system-task/*` 系统任务 API 缺失的问题
- [ ] `/api/system-info/*` 实例/节点同步 API 缺失的问题
- [ ] `/api/models/*`、`/api/vendors/*`、`/api/deployments/*` 缺失的问题
- [ ] `/api/plugin/task/*`、`/api/request_plugin/*`、`/api/task_plugin_options` 缺失的问题
- [ ] `/api/authz/catalog` 缺失的问题
- [ ] `/api/performance/*` 性能统计/磁盘缓存/GC 接口缺失的问题
- [ ] `/api/prefill_group/*` 预填分组缺失的问题
- [ ] `/api/option/` 仅支持少量白名单配置项、系统设置不可运营的问题
- [ ] `/api/option/request_policy`、`payment_compliance`、`channel_affinity_cache` 缺失的问题
- [ ] `/api/setup`、`/api/status/test`、`/api/uptime/status`、`/api/models` 缺失的问题
- [ ] 公告/协议/隐私/关于/首页内容 API 缺失的问题
- [ ] Rankings、性能指标、`/api/data/perf-metrics/summary` 缺失的问题

## P2：性能、可扩展性与体验

- [ ] 热路径无用户/令牌/渠道/配置缓存，每请求多次查 D1 的问题
- [ ] 无 Redis/内存缓存，限流与配置读取吞吐受限的问题
- [ ] 无多节点 master/slave 与节点同步的问题
- [ ] 无任务队列/Durable Objects，长任务无法异步执行的问题
- [ ] 定时任务仅每日清理限流/锁表，缺渠道巡检/余额刷新/模型同步/任务轮询/订阅重置的问题
- [ ] 日志直接聚合，缺 `quota_data`/`usedata` 预聚合的问题
- [ ] 缺 `perf_metrics` 与结构化指标/告警的问题
- [ ] 单文件 `src/index.js` 5,014 行，路由/业务/协议耦合、可维护性差的问题
- [ ] 前端无 i18n（上游 7 种语言）的问题
- [ ] 前端无主题/布局定制的问题
- [ ] 看板仍以非流式请求为主、未利用后端 SSE 的问题
- [ ] 无 Playground、Rankings、性能面板前端的问题
- [ ] 无请求/响应插件与高级自定义渠道的问题
- [ ] 无渠道亲和导致缓存命中率与上游账单稳定性较差的问题
- [ ] 无信任额度/负余额，业务模式受限的问题（需产品决策）
- [ ] 无 Turnstile/邮箱验证限流导致注册与找回可被滥用的问题
- [ ] 无日志搜索限流，管理端大查询可能拖垮 D1 的问题
- [ ] 无数据库备份/恢复与迁移演练的问题
- [ ] 无上游版本差异回归清单，后续迭代易漏项的问题

## 建议的首批迭代顺序

- [x] 迭代 A：适配器抽象 + OpenAI/Claude 双向转换 + 修渠道类型误选问题
- [x] 迭代 B：Gemini/Responses 转换 + `/v1/models/{model}` + `/v1/responses/compact`
- [ ] 迭代 C：Azure/AWS/Vertex/Ollama/Cohere 五类原生渠道
- [ ] 迭代 D：任务表 + `/v1/tasks/*` + 视频端点 + 轮询 cron
- [ ] 迭代 E：订阅计划 + 余额支付 + 充值订单
- [ ] 迭代 F：渠道/用户/兑换码/系统设置四个管理页
- [ ] 迭代 G：Passkey + 会话管理 + 访问令牌 + RBAC
- [ ] 迭代 H：CORS/Cookie/SSRF/请求体限制安全加固
