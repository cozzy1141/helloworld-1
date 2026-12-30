# newapi · Cloudflare 版

NewAPI 的 **Cloudflare 原生实现**：单个 Worker（D1 + KV）+ NewAPI 静态看板，部署于
**https://newapi.stickland.top**。逐次对比上游设计并完善，每次提交前自动回测。

- 设计文档：[DESIGN.md](./DESIGN.md)
- 回测报告：[本地](./reports/backtest-local.md) · [线上](./reports/backtest-online.md)
- CI/CD：`.github/workflows/deploy.yml`（main=生产自动部署，beta=仅校验）

## 目录

```
src/index.js        Worker 路由：/config /api/* /v1/* + 静态资源回退
src/lib.js          响应封装 / PBKDF2 密码 / HMAC 会话 / CORS / 2FA 挑战 token
src/totp.js         RFC 6238 TOTP：base32 / HMAC-SHA1 / 备用码 / otpauth URI
src/sse.js          OpenAI 兼容流式：SSE 分帧 / [DONE] / usage / 上游透传 / 心跳保活 / 空闲超时 / 带类型终止帧（迭代 34）
src/anthropic.js    Anthropic 协议：错误信封 / 消息对象 / 事件流 / x-api-key 用量透传
src/responses.js    OpenAI Responses 协议：resp_ 对象 / output_text / 事件流 / 用量透传
src/images.js       图像生成：请求校验 / DALL·E 尺寸质量倍率 / 按次计价 / 离线 PNG 回显
src/audio.js        音频接口：TTS/STT 请求校验 / audio quota 计费 / 离线 WAV 与转写回显
src/rerank.js       Cohere/Jina 重排序：query/documents 校验 / 离线精排 / usage 提取（迭代 31）
src/groups.js       用户/令牌分组：group_ratio / group_group_ratio / 令牌级 using_group / 计费倍率解析
src/billing.js      额度预扣：原子预留 / 精确结算退款 / 并发防透支 / 流式中断结算
src/model_pricing.js 模型定价：ModelRatio/CompletionRatio/ModelPrice/CacheRatio/CreateCacheRatio + 缓存感知结算
src/pricing_sync.js 远程定价同步：URL/SSRF 校验 / new-api·OpenRouter·models.dev 解析 / 差异比对 / apply 计划（迭代 40）
src/model_rate_limit.js 模型请求限流：固定窗口 / 总请求数+成功数 / 分组覆盖 / D1 原子 UPSERT + 成功槽释放
src/ip_acl.js       令牌 IP 白名单：IP/CIDR 匹配（IPv4+IPv6）、CF-Connecting-IP、fail-closed
src/verification.js 邮箱验证码 / 找回 token：随机码生成 / 邮箱校验 / 邮件 webhook 投递
src/usage.js        令牌用量查询：parseBearer / modelLimitsMap / buildTokenUsage (纯函数)
src/log_query.js    日志审计护栏：分页上限 / 365 天时间窗 / 清理目标解析 / 批量大小
src/channel_health.js 渠道健康运维：连通性探测（openai/anthropic/responses）/ 失败判定 / 自动禁用策略 / 余额换算
src/channel_keys.js 渠道多密钥池：按行解析 Key / random|polling 选钥 / 单 Key 状态与游标 / 管理视图纯逻辑
src/channel_priority.js 渠道优先级重排：revision 乐观锁 / before·after·same 拖拽插入 / preview·undo / 等层位移（迭代 41）
src/rate_limit.js   登录/找回失败限流：D1 固定窗口 / 按 IP+标识计数 / Retry-After 纯逻辑
src/ip_acl.js       令牌 IP 白名单：IPv4/IPv6 CIDR 匹配、CF-Connecting-IP、fail-closed
src/db.js           D1 数据访问层
src/catalog.js      模型定价目录
public/             NewAPI 看板（静态）
schema.sql          D1 表结构
scripts/migrate.py  幂等 D1 列迁移（已存在的库补列）
tests/backtest.py   事件回放 + 独立 oracle 回测器
scripts/            seed / migrate / deploy / 绑定域名 / 线上校验
reports/            回测报告
```

## 本地开发

```bash
npm install
./node_modules/.bin/wrangler d1 execute newapi-db --local --file=schema.sql -y
python3 scripts/migrate.py --local   # 补 legacy 列/索引（幂等）
python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'
./node_modules/.bin/wrangler dev --local --port 8787 &
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
npm run test:unit    # 纯逻辑单测（无需 Worker）
```

默认账号：`admin / AdminPass123!`（role=10）、`demo / DemoPass123`。
兑换码：`WELCOME-2026`（+500000 配额，单次）。

## 部署

凭据走环境变量，不写入仓库：

```bash
export CLOUDFLARE_API_TOKEN='<token>'
export CLOUDFLARE_ACCOUNT_ID='<account>'
export JWT_SECRET="$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')"
export ADMIN_PASSWORD='<强密码>'

bash scripts/deploy.sh          # 迁移 + secret + Worker/Assets
bash scripts/bind-domain.sh     # 绑定 newapi.stickland.top（一次）
python3 scripts/seed.py --remote --admin-password "$ADMIN_PASSWORD"
bash scripts/verify_online.sh   # 线上回测
```

### 回测结果的三种状态

`tests/backtest.py` 的判定分 `PASS / FAIL / SKIP`，只有 `FAIL` 会让进程退出 1：

- **SKIP**：环境让断言无法成立，不是代码问题。典型例子是令牌 IP 白名单用例——
  它伪造 `CF-Connecting-IP` 来验证 CIDR 匹配，而生产域名在 Cloudflare 边缘可能
  直接被 WAF 以 1xxx 错误页拒绝（403），请求根本到不了 Worker。此时用例记 SKIP
  并写明原因，报告（`reports/backtest-*.json|md`）里完整保留，不会静默消失。
- 检测器自身也有断言（`edge detector: ...`），保证 Worker 返回的真实 403
  （JSON 错误信封）不会被误判成边缘拦截而“跳过”。
- 想让 CI 变红，只有真正的 FAIL 可以；已知环境限制不再污染部署状态。

### 共享数据库上的路由断言

线上回测跑在生产库上，库里既有真实渠道，也有并行测试新加的渠道。渠道路由
用例因此不能假设“只有我刚建的 3 个渠道在竞争”：fixture 会被提到优先级上限
（`1e6`），并从**实时渠道列表**重算期望档位（而不是用 fixture 硬编码），
这样断言既确定、又能抓到真实的选择逻辑回归。

## API 速查

```bash
B=https://newapi.stickland.top

curl "$B/config"                          # 品牌配置
curl "$B/api/status"                      # 健康检查
curl -c c.txt -X POST "$B/api/user/login" \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"AdminPass123!"}'
curl -b c.txt "$B/api/user/self"          # 当前用户
curl -b c.txt -X POST "$B/api/token/" \
  -H 'content-type: application/json' -d '{"name":"mykey","unlimited_quota":true}'
curl "$B/v1/models" -H 'Authorization: Bearer sk-...'
# 令牌 IP 白名单（对标上游 tokens.allow_ips）：换行/逗号分隔的 IP 或 CIDR，
# 配置后仅允许可信来源 CF-Connecting-IP（本地回退 x-forwarded-for）访问；
# IP 无法解析或不在名单内一律 403（fail closed）。留空 = 不限制。
curl -b c.txt -X POST "$B/api/token/" -H 'content-type: application/json' \
  -d '{"name":"ipkey","unlimited_quota":true,"allow_ips":"203.0.113.0/24,2001:db8::/32"}'
curl -b c.txt -X PUT "$B/api/token/<id>" -H 'content-type: application/json' \
  -d '{"status":1,"allow_ips":"203.0.113.9"}'   # 更新白名单
curl "$B/v1/chat/completions" -H 'Authorization: Bearer sk-...' \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# Anthropic Messages 协议（Claude Code / Anthropic SDK 默认模式）
curl "$B/v1/messages" -H 'x-api-key: sk-...' -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":128,"messages":[{"role":"user","content":"hi"}]}'
# 流式：SSE 事件流 message_start → content_block_delta* → message_delta → message_stop
curl -N "$B/v1/messages" -H 'x-api-key: sk-...' -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":128,"stream":true,"messages":[{"role":"user","content":"hi"}]}'
# /v1/messages 错误为 Anthropic 信封 {type:"error",error:{type,message}}；其余 /v1 沿用 {error}

# OpenAI Responses API（Agents SDK / Codex CLI 默认模式，Bearer 鉴权）
curl "$B/v1/responses" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","input":"hi"}'                         # {id:resp_*,object:response,output:[{type:message,content:[{type:output_text}]}],usage:{input_tokens,output_tokens}}
curl -N "$B/v1/responses" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","stream":true,"input":"hi"}'           # SSE: response.created → ... → response.completed（无 [DONE]）

# OpenAI 兼容文本补全（legacy /v1/completions，对标上游 RelayModeCompletions，v1.33 新增）
# 供旧版 SDK（client.completions.create）/ 代码补全插件 / CLI 使用；返回 object:text_completion。
# prompt 支持：字符串 | token 数组 | 字符串数组 | token 数组的数组（批量 ≤128，单条 ≤32768 字符）
# n ∈ 1..128，max_tokens ∈ 0..32768，支持 suffix / echo / stop / stream / stream_options.include_usage。
# 按 prompt + completion token 计费（legacy 模型倍率：gpt-3.5-turbo-instruct 0.75 / davinci 10 等）。
curl "$B/v1/completions" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"gpt-3.5-turbo-instruct","prompt":"Once upon a time","max_tokens":16}' \
  # => {"object":"text_completion","choices":[{"text":"...","index":0,"finish_reason":"length"}],"usage":{...}}
curl -N "$B/v1/completions" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"gpt-3.5-turbo-instruct","prompt":"Hi","stream":true,"stream_options":{"include_usage":true}}'
# 未配置渠道时返回确定性离线回显（照常计费）；配置渠道后透传上游 data/usage，soft-error 自动释放预扣。
# 响应头 x-newapi-completion-tokens 暴露 completion token 数（CORS 已暴露）。

# OpenAI 兼容向量接口（RAG / 知识库 / LlamaIndex / Dify 等）
# input 支持：字符串 | 字符串数组 | token 数组 | token 数组的数组（批量 ≤2048，单条 ≤8192 token）
# encoding_format=float|base64（base64 为 little-endian float32，每维 4 字节）
# dimensions 仅 text-embedding-3-* 支持（1..3072）；按 prompt token 计费，completion_tokens 恒为 0
curl "$B/v1/embeddings" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"text-embedding-3-small","input":["第一段","第二段"]}' \
  # => {"object":"list","data":[{"object":"embedding","index":0,"embedding":[...]}],"model":"...","usage":{"prompt_tokens":N,"total_tokens":N}}
curl "$B/v1/embeddings" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"text-embedding-3-small","input":"hi","dimensions":256,"encoding_format":"base64"}'
# 未配置可用渠道时返回确定性离线向量（仅演示/自测，最多 64 条）；配置渠道后严格透传上游 data/model/usage。

# Cohere/Jina 兼容重排序（RAG 精排，与 /v1/embeddings 组成"召回+精排"链路；Dify/RAGFlow/LlamaIndex）
# query 非空（≤8192 字符）；documents 为字符串或 {text}，总数 ≤1024；
# top_n 正整数（夹到文档数），return_documents 布尔默认 false。按 prompt token（query+documents）计费，
# completion_tokens 恒为 0。响应 Jina 兼容：{results:[{index,relevance_score,document?}],usage}。
curl "$B/v1/rerank" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"jina-reranker-v2-base-multilingual","query":"什么是云服务器","documents":["云服务器介绍","今日天气"],"top_n":2,"return_documents":true}'
# 未配置渠道时返回确定性离线精排（词项重叠打分，最多 64 条文档，照常计费）；配置渠道后透传上游结果/usage。
# 响应头带 x-newapi-rerank-{quota,tokens,results}。

# OpenAI 兼容图像生成（LobeChat / Dify / Cherry Studio / OpenAI SDK images.generate）
# 按次计价：ModelPrice(USD/张) × DALL·E 尺寸/质量倍率 × n × 分组倍率。仅支持显式
# 配置 ModelPrice 的图像模型（默认 dall-e-3 0.04、imagen-3.0-generate-002 0.03、
# flux-1.1-pro 0.04）；纯倍率模型 fail closed 返回 400 MODEL_PRICE_NOT_CONFIGURED。
# n ∈ 1..128（n=0 视为 1），response_format=url|b64_json；响应头带
# x-newapi-image-count / x-newapi-image-unit-quota / x-newapi-image-quota。
curl "$B/v1/images/generations" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"dall-e-3","prompt":"a red fox in snow","n":2,"size":"1024x1024"}'
curl "$B/v1/images/generations" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"dall-e-3","prompt":"logo","size":"1024x1792","quality":"hd","response_format":"b64_json"}'
# 未配置可用渠道时返回确定性 1x1 PNG 回显（照常计费）；/v1/images/edits 与
# /v1/images/variations 返回 501 NOT_IMPLEMENTED。

# OpenAI 兼容音频（TTS 语音合成 + Whisper 转写/翻译；OpenAI SDK audio.* / LobeChat 语音）
# 计费对标上游 calculateAudioQuota：输入 token × model_ratio × 分组倍率
# （whisper-1=15、tts-1=7.5、tts-1-hd=15、gpt-4o-mini-tts=0.3；provider 回传
# audio_tokens 时再按 audio_ratio/audio_completion_ratio 追加）。响应头带
# x-newapi-audio-kind / x-newapi-audio-quota / x-newapi-audio-tokens。
curl "$B/v1/audio/speech" -H 'Authorization: Bearer sk-...' -H 'content-type: application/json' \
  -d '{"model":"tts-1","input":"你好世界","voice":"alloy","response_format":"mp3","speed":1}'
curl "$B/v1/audio/transcriptions" -H 'Authorization: Bearer sk-...' \
  -F 'model=whisper-1' -F 'file=@voice.mp3' -F 'response_format=verbose_json'
curl "$B/v1/audio/translations" -H 'Authorization: Bearer sk-...' \
  -F 'model=whisper-1' -F 'file=@voice.mp3'
# response_format: TTS=mp3|opus|wav|flac|pcm|aac；STT=json|text|srt|verbose_json|vtt
# （verbose_json 仅 transcriptions）。speed ∈ [0.25,4]、temperature ∈ [0,1]，
# 非法值在动钱包前 400 拒绝。未配置渠道时 TTS 返回确定性静音 WAV、STT 返回
# 明确标注的离线回显文本（照常计费）；配置渠道后二进制音频/JSON 严格透传。

# 流式（OpenAI SDK / LobeChat 默认模式）：SSE 逐字返回，末尾含 [DONE]
curl -N "$B/v1/chat/completions" -H 'Authorization: Bearer sk-...' \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"hi"}]}'
# 上游静默时每 SSE_HEARTBEAT_MS（默认 15s）发一条 ": heartbeat" 注释帧保活；
# 超过 SSE_IDLE_TIMEOUT_MS（默认 120s）仍无数据则发带类型终止帧
# （finish_reason:error + error.type=upstream_timeout / retryable:false /
# suggested_action:switch_channel）并关闭，客户端不会永久冻结。两者可在
# wrangler vars 配置（下限 5s / 15s，设 0 关闭）。响应头 x-newapi-upstream /
# x-newapi-degraded 可供 BYOK agent 诊断（迭代 34，issue #42）。

# 模型请求限流（对标上游 ModelRequestRateLimit*；按用户+分组计数，D1 固定窗口）
curl -b c.txt "$B/api/option/model_rate_limit"        # 查看 effective 配置 + defaults
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRequestRateLimitEnabled","value":true}'
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRequestRateLimitDurationMinutes","value":1}'
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRequestRateLimitCount","value":60}'
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRequestRateLimitSuccessCount","value":50}'
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRequestRateLimitGroup","value":{"vip":[120,100]}}'
# 超限返回 429 + Retry-After + x-newapi-ratelimit-reason(total|success)；
# OpenAI/Responses 为 {error:{type:"rate_limit_error",code:"RATE_LIMIT_EXCEEDED"}}，
# Anthropic 为 {type:"error",error:{type:"rate_limit_error"}}。

# 转发重试 + 故障渠道熔断（对标上游 RetryTimes / ShouldDisableChannel，v1.32 新增）
# 通过环境变量配置（非 /api/option）：wrangler.toml 的 RETRY_TIMES=0 默认关闭。
# RETRY_TIMES=N：首次之外最多再试 N 次（0..5，CPU 上限保护）。重试会按优先级
#   重新选路：排除本轮已失败的渠道；小池全部失败时 fail-open 允许重试瞬时故障渠道
#   （相位冷却的渠道始终排除）。可重试：1xx/3xx/4xx(除400/408)/5xx(除504/524)；
#   2xx 与 504/524 永不重试。配额只在最终成功时结算，失败释放预扣，余额不会被扣。
# AUTO_DISABLE_CHANNEL=true 时，命中 401/欠费关键词/网络异常的渠道在 KV 冷却
#   CHANNEL_COOLDOWN_SEC（>=60）秒，到期自动恢复；默认 false 不动渠道状态。
# 响应头 x-newapi-attempts 暴露本次实际尝试次数（含首次）；单测/端到端：
#   node tests/test_retry.mjs 与 python3 tests/backtest_retry_e2e.py

# 管理员后台（需 role>=10 的会话，下方均用 admin 的 c.txt）
curl -b c.txt "$B/api/user/?page=1&page_size=20"       # 用户列表（分页/排序/过滤）
curl -b c.txt "$B/api/user/search?keyword=demo"         # 搜索用户
curl -b c.txt "$B/api/user/2"                           # 用户详情（不含密码哈希）
curl -b c.txt -X POST "$B/api/user/" -H 'content-type: application/json' \
  -d '{"username":"alice","password":"AlicePass123!","role":1,"quota":1000}'   # 建用户
curl -b c.txt -X POST "$B/api/user/manage" -H 'content-type: application/json' \
  -d '{"id":2,"action":"add_quota","mode":"add","value":5000}'   # 额度 add/subtract/override
curl -b c.txt -X POST "$B/api/user/manage" -H 'content-type: application/json' \
  -d '{"id":2,"action":"disable"}'                       # disable/enable/delete/promote/demote
curl -b c.txt -X PUT "$B/api/user/" -H 'content-type: application/json' \
  -d '{"id":2,"email":"x@y.z"}'                          # 更新用户
curl -b c.txt "$B/api/audit/"                            # 管理员操作审计流水

# 渠道管理（多上游中转，需 role>=10 的 admin；key 仅回传脱敏前缀）
curl -b c.txt "$B/api/channel/?page=1&page_size=20"      # 渠道列表（filter: keyword/status/group/sort_by）
curl -b c.txt "$B/api/channel/search?keyword=openai"     # 搜索渠道
curl -b c.txt "$B/api/channel/1"                          # 渠道详情
curl -b c.txt -X POST "$B/api/channel/" -H 'content-type: application/json' \
  -d '{"name":"openai-main","key":"sk-xxx","base_url":"https://api.openai.com","models":["gpt-4o","gpt-4o-mini"],"group":"default","weight":100,"priority":10,"status":1}'  # 建渠道
curl -b c.txt -X PUT "$B/api/channel/1" -H 'content-type: application/json' \
  -d '{"priority":20,"weight":50}'                       # 更新渠道（key 留空=保持原值）
curl -b c.txt -X POST "$B/api/channel/1/status" -H 'content-type: application/json' -d '{"status":0}'  # 禁用/启用单渠道
curl -b c.txt -X POST "$B/api/channel/status/batch" -H 'content-type: application/json' -d '{"ids":[1,2],"status":0}'  # 批量禁用
curl -b c.txt -X DELETE "$B/api/channel/1"               # 删除渠道

# 渠道优先级重排（迭代 41，对标上游 /priority/order + /priority/reorder）：
curl -b c.txt "$B/api/channel/priority/order"            # 取 {revision, items:[{id,priority}], changes:[]}
curl -b c.txt -X POST "$B/api/channel/priority/reorder" -H 'content-type: application/json' \
  -d '{"revision":"<上一步的 revision>","id":3,"target_id":1,"position":"before","preview":true}'  # 预览（不写入）
curl -b c.txt -X POST "$B/api/channel/priority/reorder" -H 'content-type: application/json' \
  -d '{"revision":"<上一步的 revision>","id":3,"target_id":1,"position":"before"}'  # 提交（写入 + 审计）
# position=before|after|same（按优先级降序理解）；返回新的 revision 与 changes。
# 撤销：POST 同一个端点，body={"revision":"<提交后的 revision>","restore":[{"id":3,"previous":<新>,"priority":<旧>},...]}
# 陈旧 revision 返回 409；数值越大越优先，等优先级渠道同层、层内按权重随机选。

# 选路：/v1/chat/completions 自动按模型白名单 + 分组 + 最高优先级层按权重随机选渠道；
# 响应头 x-newapi-channel（选中渠道）与 x-newapi-upstream-model（model_mapping 后的模型）可观测。
# 无匹配渠道时回退到 UPSTREAM_BASE_URL / 本地 echo。

# 渠道多密钥池（对齐上游 IsMultiKey / ManageMultiKeys）：key 一行一个
curl -b c.txt -X POST "$B/api/channel/" -H 'content-type: application/json' \
  -d '{"name":"openai-pool","key":"sk-a\nsk-b\nsk-c","base_url":"https://api.openai.com","models":["gpt-4o-mini"],"multi_key_mode":"polling"}'  # polling|random(默认)
# 响应头 x-newapi-key-index = 本次请求使用的 Key 下标（仅多密钥渠道）；日志同步记录 `密钥: #N`。
# 管理 Key 状态（需 admin；key 只回传前6…后4 的预览）：
curl -b c.txt -X POST "$B/api/channel/multi_key/manage" -H 'content-type: application/json' -d '{"channel_id":1,"action":"get_key_status","page":1,"page_size":50}'
curl -b c.txt -X POST "$B/api/channel/multi_key/manage" -H 'content-type: application/json' -d '{"channel_id":1,"action":"disable_key","key_index":1}'
# action: get_key_status | disable_key | enable_key | enable_all_keys | disable_all_keys | delete_key | delete_disabled_keys
# 池内 Key 全禁用时自动让位给低优先级渠道；若所有候选都耗尽则 relay 503（不预扣额度）。
# 更新 key 会重置 Key 状态与 polling 游标。
# 余额刷新会汇总最多 5 个启用 Key 的余额（上游多 Key 求和语义）。

# 渠道健康运维（对齐上游 controller/channel-test.go 与 controller/channel-billing.go）
curl -b c.txt "$B/api/channel/test/1"                # 单渠道连通性测试（协议按渠道类型自动选）
curl -b c.txt "$B/api/channel/test/1?model=gpt-4o-mini&endpoint=responses"  # endpoint=openai|anthropic|responses
curl -b c.txt "$B/api/channel/test?ids=1,2,3"        # 批量测试（上限 10 个/次，并发 4）
curl -b c.txt "$B/api/channel/update_balance/1"      # 余额 = hard_limit_usd - total_usage/100（仅 type=1）
curl -b c.txt "$B/api/channel/update_balance?ids=1,2"  # 批量刷新余额（上限 5 个/次，并发 2）
# 结果写回渠道：tested_at / response_time / test_model 与 balance / balance_updated_at / balance_error，
# 渠道列表与详情直接可见（key 仍脱敏）。默认只观测不改状态（对齐上游
# AutomaticDisableChannelEnabled=false）；需要时可显式指定：
#   ?disable=1  → 命中 401 区间或错误关键词时置 status=3（自动禁用，选路自动跳过）
#   ?enable=1   → 仅 status=3 的渠道被成功探测后恢复为 1
# env：AUTO_DISABLE_CHANNEL_ENABLED / AUTO_ENABLE_CHANNEL_ENABLED /
#      CHANNEL_AUTO_DISABLE_STATUS_CODES（默认 "401"）/ CHANNEL_AUTO_DISABLE_KEYWORDS
# 200 + {"error":...}（上游欠费）判为失败；本地网络失败不会自动禁用渠道。

# 兑换码运营（管理员 role>=10；状态码 1=启用/2=禁用/3=已用）
curl -b c.txt "$B/api/redemption/?page=1&page_size=20"           # 分页列表
curl -b c.txt "$B/api/redemption/search?keyword=welcome&status=1" # 搜索/过滤(status=1/2/3/expired)
curl -b c.txt "$B/api/redemption/123"                            # 详情
curl -b c.txt -X POST "$B/api/redemption/" -H 'content-type: application/json' \
  -d '{"name":"promo","count":10,"quota":500000,"expired_time":0}'  # 批量生成(expired_time=0 永不过期)
curl -b c.txt -X PUT "$B/api/redemption/" -H 'content-type: application/json' \
  -d '{"id":123,"name":"promo","quota":600000,"expired_time":0,"status":1}'  # 更新
curl -b c.txt -X PUT "$B/api/redemption/?status_only=1" -H 'content-type: application/json' \
  -d '{"id":123,"status":2}'                                     # 仅禁用/启用
curl -b c.txt -X POST "$B/api/redemption/batch" -H 'content-type: application/json' \
  -d '{"ids":[123,124]}'                                         # 批量删除
curl -b c.txt -X DELETE "$B/api/redemption/invalid"              # 清理已用/禁用/过期
curl -b c.txt -X DELETE "$B/api/redemption/123"                  # 删除单个

# 用量统计（对齐上游 /api/log/self/stat，供看板图表使用）
curl -b c.txt "$B/api/log/self/stat"                                   # {quota, rpm, tpm}：累计消耗额度 / 近 60s 请求数 / 近 60s tokens
curl -b c.txt "$B/api/log/self/stat?model_name=gpt-4o-mini"            # 按模型过滤；token_name / group 同理
curl -b c.txt "$B/api/log/self/stat?start_timestamp=1700000000"        # 时间边界只约束 quota，不影响滚动 rpm/tpm
# model_name 含 % 走 LIKE（如 model_name=gpt-4o%25）；只统计 consume 日志(type=2)，签到等系统日志不计入

# 仪表盘用量聚合（对标上游 /api/data*，v1.25 新增；管理员 role>=10 / 普通用户仅 self）
curl -b c.txt "$B/api/data"                                        # 全站按模型+小时聚合（管理员）
curl -b c.txt "$B/api/data?username=demo&start_timestamp=1700000000&end_timestamp=1700086400"  # 按用户过滤
curl -b c.txt "$B/api/data/users"                                  # 按用户+小时聚合（管理员）
curl -b c.txt "$B/api/data/self"                                   # 自己的按模型聚合（任意登录用户）
curl -b c.txt "$B/api/data/flow"                                   # 按令牌/分组/模型/渠道聚合（管理员）
curl -b c.txt "$B/api/data/flow/self"                              # 自己的消费流向（任意登录用户）
# 行字段对齐上游 quota_data：model_name/created_at(小时桶)/count/quota/token_used/cache_read_tokens/cache_creation_tokens；
# flow 额外含 user_id/username/token_id/token_name/use_group/channel_id/channel_name，按 quota 降序。
# 时间范围：缺省为近 1 天；显式 start>end 报错；窗口上限由 DATA_MAX_RANGE_DAYS 控制（默认 31，最大 365）。

# 管理端日志审计（role>=10）— 对标上游 GET /api/log/ 与 GET /api/log/stat
curl -b c.txt "$B/api/log/?page=1&page_size=20"                   # 跨用户日志（含 username / channel 字段）
curl -b c.txt "$B/api/log/?username=demo&model_name=gpt-4o-mini"  # 文本过滤：精确匹配；含 % 时按 LIKE
curl -b c.txt "$B/api/log/?channel=3&start_timestamp=1700000000"  # 按渠道/时间过滤；page_size 上限 100
curl -b c.txt "$B/api/log/stat?username=demo"                     # {quota,rpm,tpm}（仅 consume 日志）
curl "$B/api/log/token" -H 'Authorization: Bearer sk-...'         # 令牌自身最近 1000 条日志（只读鉴权，禁用令牌 401）
# 日志保留清理（对标上游 log-cleanup 系统任务）：按批删除，单次最多 20 批 × 1000 行
curl -b c.txt "$B/api/log/cleanup/preview?retention_days=30"      # {target_timestamp,count} 预览待删行数
curl -b c.txt -X POST "$B/api/log/cleanup" -H 'content-type: application/json' \
  -d '{"retention_days":30,"batch_size":500}'                     # {deleted,remaining,batches,done}
# 日志导出（对标上游 GET /api/log/export 与 /api/log/self/export，v1.26 新增）：
# 逐行 JSON（NDJSON，application/x-ndjson）流式返回，最新在前，最后一行是
# {"success":true,"data":{"count":N,"truncated":false}} 结算包；客户端中断即停止查询。
# 单次最多 20000 行（超出时 truncated=true），同一用户同时只允许一个导出（429）。
curl -b c.txt "$B/api/log/self/export" > logs.ndjson                     # 本人日志
curl -b c.txt "$B/api/log/export?username=demo&type=2" > all.ndjson      # 管理员跨用户导出
curl -b c.txt "$B/api/log/self/export?request_id=20251118083601..."      # 按请求 ID 精确导出
# 导出同样受 LOG_MAX_RANGE_DAYS（默认 365，最大 3650）约束；
# LOG_EXPORT_USER_ENABLED=false 可关闭普通用户的自助导出（管理员始终可用）。

# 请求追踪（对标上游 middleware/request-id.go，v1.26 新增）：
# 每个响应都带 x-oneapi-request-id（39 位：14 位时间戳 + 9 位亚秒 + 8 位实例 + 8 位随机）。
# 客户端自带的同名头会被忽略（防止伪造/复用他人的追踪号）；消费日志落库 request_id，
# 上游回显的 x-request-id / x-oneapi-request-id 落库 upstream_request_id，
# 可用 /api/log/?request_id=… 精确定位一次调用。
curl -si "$B/api/status" | grep -i x-oneapi-request-id
curl -b c.txt "$B/api/log/?request_id=<响应头里的 id>"
# 错误体同样带追踪号（对标上游 common.MessageWithRequestId，v1.38 新增）：
# 所有 /v1* 失败响应把 id 拼进错误消息 `… (request id: <id>)`，并额外给出机器可读的
# error.request_id；OpenAI / Anthropic / Gemini 三种信封一致。SDK 只回显解析后的
# body、丢掉未知响应头，用户粘贴报错即可定位日志行。
curl -s "$B/v1/chat/completions" -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[]}'      # {"error":{"message":"missing API key (request id: …)",…}}

# 非管理员的 /api/log/self 时间跨度上限 365 天（上游 log_setting.max_range_days）；
# 管理员不受限。channel_id 随每次消费日志落库（0=直连上游），可做渠道成本核算。

# 每日签到（每日一次，随机额度 1000-10000，UTC 日期）
curl -b c.txt "$B/api/user/checkin"                      # 签到状态 + 本月统计
curl -b c.txt -X POST "$B/api/user/checkin" -H 'content-type: application/json' -d '{}'  # 签到领额度

# 用户分组倍率计费（VIP 折扣，role>=10 管理分组倍率）
curl -b c.txt "$B/api/user/groups"                         # 当前用户可用分组及倍率 {group:{ratio,desc}}
curl -b c.txt "$B/api/group/"                              # 分组名列表（管理员）
curl -b c.txt "$B/api/group/ratio"                         # 读取 {group_ratio,group_group_ratio}（管理员）
curl -b c.txt -X PUT "$B/api/group/ratio" -H 'content-type: application/json' \
  -d '{"group_ratio":{"default":1,"vip":0.5,"svip":0.3},"group_group_ratio":{}}'  # 设置分组倍率
curl -b c.txt -X PUT "$B/api/user/" -H 'content-type: application/json' \
  -d '{"id":2,"group":"vip"}'                             # 把用户划入 vip 组（计费自动 ×0.5）
# /v1/chat/completions 响应头 x-newapi-group / x-newapi-group-ratio 暴露计费分组与倍率；
# /api/pricing 的 group_ratio_map / usable_group 对齐上游结构，group_ratio 保留数字兼容看板。

# 令牌级分组（对标上游 tokens.group / middleware 的 using_group）
curl -b c.txt -X POST "$B/api/token/" -H 'content-type: application/json' \
  -d '{"name":"vip-key","unlimited_quota":true,"group":"vip"}'  # 该令牌按 vip 选路+计费
curl -b c.txt -X PUT "$B/api/token/3" -H 'content-type: application/json' \
  -d '{"group":"svip"}'                                      # 改分组不影响令牌启停状态
# group 为空 = 跟随账号分组；旧看板发送的 "auto" 也按跟随处理
# （CF 版没有上游 AutoGroups/跨分组重试调度，不虚构自动切组）。
# 未知或已被管理员删除的分组会在创建、更新、每次 /v1 请求时 fail-closed（403），
# 令牌列表返回 group 字段，看板新建令牌可直接选择当前账号可用分组。

# 模型倍率与计费（对标上游 /api/option/ + service/text_quota.go）
curl -b c.txt "$B/api/option/"                             # 5 个倍率 map（JSON 字符串）
curl -b c.txt "$B/api/option/model_pricing"                # 生效定价行 + 默认值
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelRatio","value":{"gpt-4o":2,"gpt-4o-gizmo-*":1.5}}'
curl -b c.txt -X PUT "$B/api/option/" -H 'content-type: application/json' \
  -d '{"key":"ModelPrice","value":{"gpt-4o":0.01}}'        # 固定价（quota_type=1）
curl -b c.txt -X POST "$B/api/option/rest_model_ratio"     # 恢复 ModelRatio 默认值

# 远程定价同步（对标上游 ratio_sync.go；迭代 40，需管理员）
curl -b c.txt "$B/api/pricing/sync/sources"                # 可同步源：启用的 http(s) 渠道 + models.dev 预设
curl -b c.txt -X POST "$B/api/pricing/sync/fetch" -H 'content-type: application/json' \
  -d '{"upstreams":[{"name":"官方倍率","base_url":"https://pricing.example.com"}]}'
# 也可按渠道拉：-d '{"channel_ids":[3,7]}'；OpenRouter：endpoint:"openrouter"；models.dev：endpoint:"models.dev"
# 返回 {data:{differences,prices,test_results}}：differences 只列与本地不同的模型×字段
# （相等标 "same"），prices 给每个模型 current + 各源候选值供选择。fetch 结果缓存 KV 1h。
curl -b c.txt -X POST "$B/api/pricing/sync/apply" -H 'content-type: application/json' \
  -d '{"selections":{"gpt-4o":{"ModelRatio":1.25,"CompletionRatio":4,"CacheRatio":"same"}}}'
# selections 里 "same"/null 表示保留本地值；白名单字段 + 数值上限校验，合并写入不丢无关模型。
# 安全：仅 http(s)、禁 userinfo、单源 10s 超时、10MB 响应上限、≤8 源；fetch/apply 均写审计日志。
# 计费公式：ratio 模式 quota = (base + cached*cache_ratio
#   + cache_creation*create_cache_ratio + completion*completion_ratio)
#   * model_ratio * group_ratio；固定价模式 quota = model_price * 500000 * group_ratio。
# OpenAI prompt_tokens 含 cached_tokens（会从 base 扣除并 clamp 到 0），
# Anthropic input_tokens 不含缓存读/写（分别按 cache_ratio/create_cache_ratio 叠加）。
# /api/pricing 每行新增 cache_ratio / create_cache_ratio / quota_type / model_price。

# 双因素认证 TOTP（启用后登录需二次验证）
curl -b c.txt "$B/api/user/2fa/status"                    # 状态：enabled/剩余备用码/locked
curl -b c.txt -X POST "$B/api/user/2fa/setup" -H 'content-type: application/json' \
  -d '{"password":"<当前密码>"}'                          # 生成密钥+4个备用码（妥善保存）
# 用验证器 App 扫描返回的 otpauth_uri，取 6 位码确认激活：
curl -b c.txt -X POST "$B/api/user/2fa/enable" -H 'content-type: application/json' \
  -d '{"code":"123456"}'
curl -X POST "$B/api/user/login" -H 'content-type: application/json' \
  -d '{"username":"demo","password":"DemoPass123"}'      # 返回 twofa_required + challenge
curl -X POST "$B/api/user/login/2fa" -H 'content-type: application/json' \
  -d '{"challenge":"<上一步返回>","code":"123456"}'       # 兑换会话（也可用备用码）
curl -b c.txt -X POST "$B/api/user/2fa/backup_codes" -H 'content-type: application/json' \
  -d '{"password":"<当前密码>"}'                          # 重新生成备用码
curl -b c.txt -X POST "$B/api/user/2fa/disable" -H 'content-type: application/json' \
  -d '{"password":"<当前密码>"}'                          # 关闭 2FA

# 邮箱验证码注册 + 密码找回（需配置 MAIL_WEBHOOK_URL 或 EMAIL_VERIFY_ENABLED=true）
curl "$B/api/verification?email=me@example.com"            # 发 6 位注册验证码（邮件 webhook 投递）
curl -X POST "$B/api/user/register" -H 'content-type: application/json' \
  -d '{"username":"alice","password":"AlicePass123!","password2":"AlicePass123!","email":"me@example.com","verification_code":"123456"}'
curl "$B/api/reset_password?email=me@example.com"          # 发 32-hex 找回 token（反枚举：未注册也 200）
curl -X POST "$B/api/user/reset" -H 'content-type: application/json' \
  -d '{"email":"me@example.com","token":"<32-hex>"}'        # 返回 {data:"<12位新密码>"}；token 一次性

# 登录 / 找回失败限流（对标上游 middleware.CriticalRateLimit，20 次 / 20 分钟）
# 按 (客户端 IP, 用户名或邮箱) 计数，只统计失败；成功登录/找回会清零。
# 超限返回 HTTP 429 + Retry-After，响应体仍是 {success:false,message} 信封；
# 命中窗口内即使密码正确也会先被拒绝。NAT 后的不同账号互不影响。
for i in $(seq 1 20); do
  curl -s -o /dev/null -X POST "$B/api/user/login" -H 'content-type: application/json' \
    -d '{"username":"alice","password":"wrong"}'
done
curl -i -X POST "$B/api/user/login" -H 'content-type: application/json' \
  -d '{"username":"alice","password":"AlicePass123!"}'     # 429 + retry-after: <=1200
# 调参：AUTH_RATE_LIMIT_MAX / AUTH_RATE_LIMIT_WINDOW（秒）；
# AUTH_RATE_LIMIT_ENABLED=false 完全关闭。过期窗口由每日 cron 清理。

# 令牌用量查询（API Key 持有者自查额度；对标上游 GET /api/usage/token/）
curl "$B/api/usage/token/" -H 'Authorization: Bearer sk-...'
# 返回 {code:true,message:"ok",data:{object:"token_usage",name,total_granted,
#   total_used,total_available,unlimited_quota,model_limits:{model:true},
#   model_limits_enabled,expires_at,user_quota?:{total_available,total_used}}}
# user_quota 仅在令牌 allow_user_quota_query=true 时附带（新令牌默认开启）；
# 只读鉴权：仅显式禁用令牌返回 401，过期令牌仍可查询；复用令牌 IP 白名单。
curl -b c.txt -X POST "$B/api/token/" -H 'content-type: application/json' \
  -d '{"name":"k","unlimited_quota":true,"allow_user_quota_query":false}'  # 建令牌时关闭用户额度查询
curl -b c.txt -X PUT "$B/api/token/1" -H 'content-type: application/json' \
  -d '{"allow_user_quota_query":true}'                      # 动态开启

# GitHub OAuth 登录（前端「GitHub 登录」按钮自动走完整流程）
curl "$B/api/oauth/state?aff=ADMINXXX"                     # 返回 {data:"<签名 state>"}（携带邀请码）
# 前端拿 state 跳 github.com/login/oauth/authorize?client_id=...&state=...&scope=user:email
# GitHub 回跳 /oauth/callback?code=...&state=...，前端再调：
curl -c oauth.txt "$B/api/oauth/github?code=<code>&state=<state>"  # 验签+换token+建/找用户+下发会话Cookie
# github_id 为身份键：重复登录不重复建号；state 中的 aff 触发邀请返利（邀请人 aff_quota +100000）
```

## 环境变量

| 变量 | 用途 | 位置 |
|---|---|---|
| `JWT_SECRET` | 会话/2FA/令牌封装的 HMAC 密钥（唯一读取点 `src/jwt_secret.js`） | Worker secret |
| `ADMIN_PASSWORD` | 初始管理员密码 | seed 脚本 / Actions secret |
| `UPSTREAM_BASE_URL` / `UPSTREAM_API_KEY` | 可选真实 LLM 上游 | Worker secret（未设置则本地 echo 补全） |
| `API_NAME` / `GITHUB_CLIENT_ID` | 品牌 / OAuth Client ID | wrangler.toml vars |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth Client Secret（真实登录必需；未设置则回调返回错误） | Worker secret |
| `GITHUB_TOKEN_URL` / `GITHUB_API_BASE` | 可选：覆盖 GitHub token/API 地址（回测注入 mock 用） | Worker vars |
| `EMAIL_VERIFY_ENABLED` | 开启后邮箱注册必须校验验证码（默认关闭，开放注册） | Worker var |
| `MAIL_WEBHOOK_URL` | 邮件投递 webhook（POST `{to,subject,code,purpose,ttl}`）；配置后自动开启邮箱验证 | Worker secret |
| `EMAIL_CODE_TTL` | 验证码/找回 token 有效期秒数（默认 600） | Worker var |
| `EMAIL_MOCK` | 仅回测用：在响应中回显验证码/token（生产务必不设） | Worker var |
| `AUTH_RATE_LIMIT_ENABLED` | 登录/找回失败限流开关（默认 true） | wrangler.toml vars |
| `AUTH_RATE_LIMIT_MAX` | 窗口内允许的失败次数（默认 20，对齐上游） | Worker var |
| `AUTH_RATE_LIMIT_WINDOW` | 固定窗口秒数（默认 1200，对齐上游） | Worker var |
| `LOG_MAX_RANGE_DAYS` | 日志导出/搜索可回溯的最大天数（默认 365，范围 1-3650，对齐上游 log_setting.max_range_days） | Worker var |
| `LOG_EXPORT_USER_ENABLED` | 普通用户自助日志导出开关（默认 true；管理员不受此限制） | Worker var |

`JWT_SECRET` 是必须项，两层守卫同时生效：部署前 `scripts/deploy_preflight.sh` 拦「未注入/空/纯空白」，
运行时 `src/jwt_secret.js` 在 `ENVIRONMENT=production` 下缺值直接报错（不再静默降级到仓库里的 dev 字面量）。
本地 `wrangler dev` 用 `--var ENVIRONMENT:local` 走 dev 兜底，生产永不覆写该变量。
| `AUTO_DISABLE_KEY` | 多密钥池按密钥自动禁用（默认 false；D1 选项 `AutomaticDisableKeyEnabled` 优先） | wrangler.toml vars |
| `SSRF_ALLOW_PRIVATE_IP` | 是否允许渠道 base_url 指向私网/保留地址（回环、RFC1918、链路本地元数据）。**默认 false，禁止在模板中开启** | wrangler.toml vars |
| `SSRF_DNS_POST_RESOLVE` | 渠道域名解析后是否复查全部 A/AAAA 答案（DoH）。**默认 true，禁止在模板中关闭** | wrangler.toml vars |

### SSRF 逃生门（R2 / R3）

GAP-020 的 SSRF 过滤有两道逃生门，均为**全局、静默**的旁路：任一开启即等于去掉一半校验
（`SSRF_DNS_POST_RESOLVE` 关掉 DNS 解析后复查，`SSRF_ALLOW_PRIVATE_IP` 关掉私网 IP 拒止）。
本仓的做法：

- `wrangler.toml` **显式钉死加固值**（`SSRF_DNS_POST_RESOLVE = "true"`、
  `SSRF_ALLOW_PRIVATE_IP = "false"`），模板默认不可能开着逃生门。
- Worker 在实例首个请求时打印姿态日志（既有 console 通道，`observability` 已开启）：
  逃生门开启 → 每门一行 `WARN`，含门名与后果（`[ssrf] WARN escape hatch open: <门名> — …`）；
  两门关闭 → 一行 `INFO`：`[ssrf] post-resolve validation active …`。日志不含任何 env 取值、
  密钥或渠道 URL。
- 需要临时放行时**不要改 wrangler.toml**：用 `wrangler secret put` / 控制台覆盖，并留下变更单；
  放行期间 Workers Logs 每次实例启动都会有对应 WARN，审计可据此定位。

> R2 关联：`SSRF_DNS_POST_RESOLVE` 生效时 DoH 成为域名渠道的可用性依赖（DoH 故障 → 域名渠道
> 全部 400，fail-closed 属有意行为）。这是可用性与安全性的显式取舍，不是缺陷。

### Gemini 原生协议（`/v1beta`，v1.36.0）

Google 官方 SDK（`@google/genai`、`google-generativeai`、Gemini CLI）使用 `/v1beta` 路径、
`x-goog-api-key` 鉴权与 Google 的 `{error:{code,message,status}}` 错误信封。

```bash
B=https://newapi.stickland.top
# 模型目录（Gemini wire format: {models:[{name,displayName}], nextPageToken:null}）
curl "$B/v1beta/models" -H 'x-goog-api-key: sk-...'
# 生成（body 原样转发给 type=24 渠道 / UPSTREAM_BASE_URL；无渠道时离线回显）
curl -X POST "$B/v1beta/models/gemini-2.5-pro:generateContent" \
  -H 'x-goog-api-key: sk-...' -H 'content-type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'
# 流式（SSE）
curl -N -X POST "$B/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse" \
  -H 'x-goog-api-key: sk-...' -H 'content-type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'
```

- `?key=` 查询参数同样可用于鉴权（Gemini SDK 的两种惯例都支持）。
- `/v1/models`（OpenAI 兼容基址 + Gemini 凭证）会返回 Gemini 形状的目录，方便 SDK 探测。
- `countTokens` 与上游一致返回 404；`embedContent` / 其它未实现 action 返回 501 `UNIMPLEMENTED`。
- 计费按上游 `usageMetadata`：`prompt = promptTokenCount + toolUsePromptTokenCount`、
  `completion = candidatesTokenCount + thoughtsTokenCount`、`cached = cachedContentTokenCount`，
  思考 token 另记入日志 `思考: N`。
- 只有 `type=24` 的渠道参与 `/v1beta` 选路；反过来说，新增 Gemini 渠道不会被
  OpenAI/Anthropic/Responses 请求选中（本版无 adaptor 转译层）。
