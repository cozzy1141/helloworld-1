# newapi NEXT-2 · POST /v1/edits 实施（fix/newapi-edits-20261206）

分支-only：只推 `fix/newapi-edits-20261206`，禁写主头（`main` 与
`migration/colab-20261126` 均不写）；合入排切片2 串行序后，终稿后第6步复验另派。

## seg0 · Gate0 与取仓

- Gate0（双路径口径）：`mkdir -p ~/.config/git`；凭据源先试
  `/work/credstage/.config/git/credentials`，本执行器该文件不存在，改用
  `/work/credstage/.git-credentials`（fallback 命中），复制到
  `~/.config/git/credentials`（0600）并设 `credential.helper=store`；
  凭据值未打印、未写入任何文件/报告。
- 对显式远端 `https://github.com/stickland1101/newapi.git` 做
  `git ls-remote`，rc=0 通过：`HEAD`/`refs/heads/main` =
  `5ede693ac72af1ea59cf9bb0943f86ec382e1b87`，
  `refs/heads/migration/colab-20261126` =
  `aceacd72eeb6a07f4eb25011c3899b437a5a6985`，
  `fix/newapi-edits-20261206` 尚不存在。
- 取仓：独占目录 `/work/newapi/next2-edits-20261206/repo`，
  `git clone --filter=tree:0 --no-checkout --sparse --single-branch
  --branch migration/colab-20261126 <显式远端>` +
  `git config gc.auto=0` + cone sparse
  （`src tests scripts reports public tools tmp .github .pi`）后 checkout；
  `remote.origin.partialclonefilter=tree:0`、`promisor=true` 已回读。
  未用 raw 全量 clone/fetch，未用 `blob:none`。
- 基线裁决：活跃集成头为 `migration/colab-20261126 @aceacd7`
  （`test:unit` 154 段、`reports/backtest-local.md` 为 1004/1004 口径），
  而 `main @5ede693` 是 2026-11-24 旧快照（33 段、回测 979 例口径），
  后者无法承载「双侧 1004」门禁。故实施分支自 `aceacd7` 切出，
  与切片2 同基线、串行合入。
- 上游对照仓：独占 `/work/upstream-next2-185e1e5/repo`，同样
  `--filter=tree:0 --no-checkout --sparse` +
  `git fetch --depth 1 --filter=tree:0 origin
  185e1e51a0110b09098f466cebbdf4633cea2855` 后 checkout FETCH_HEAD，
  `git log -1` = `185e1e5` 已回读；上游只读，不写入。

## seg0 · 上游对照与本地差距表

上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`。

| # | 面 | 上游证据（185e1e5） | 本地证据（aceacd7） | 判定 |
| --- | --- | --- | --- | --- |
| 1 | 路由挂载 | `router/relay-router.go:130-132`：`/v1` 组内 `POST /edits` → `controller.Relay(c, types.RelayFormatOpenAIImage)`，前置 TokenAuth / ModelRequestRateLimit / Distribute | `reports/route-diff.md:135` 记 P2 待办；`src/index.js` 有 `isCompletions/isImages/isImageEdits` 而无 `/v1/edits` 分派，全仓 grep 无该路径（仅 `/v1/images/edits`） | **真缺口**：上游有 / 本地无 |
| 2 | 模式识别 | `relay/constant/relay_mode.go:15,71-74`：`RelayModeEdits`，`Path2RelayMode` 对 `/v1/edits` 前缀命中 | 本地无对应枚举/分流 | 缺口（随 #1 一并补） |
| 3 | 请求校验（文本面） | `relay/helper/valid_request.go:391-394`：文本校验分支 `RelayModeEdits` 要求 `field instruction is required`；`relaykit/dto/openai_request.go:47` `Instruction` 字段 | 本地无 edits 校验；客户端发 `{model,instruction,input}` 时无面可达 | 缺口：须要求非空 `instruction` |
| 4 | 请求校验（图像面） | 路由格式为 `OpenAIImage`，故实际走 `GetAndValidOpenAIImageRequest`（`valid_request.go:208` 起默认分支）：JSON 解 `ImageRequest`，`model is required`、size 含 `×` 拒、`N > MaxImageN(128)` 拒、DALL·E legacy 归一、`gpt-image-1` quality 默认、N 缺省/0 → 1，`prompt` 要求被注释掉 | 本地 `src/images.js:normalizeImageRequest` 要求非空 `prompt`，与 edits 文本面不合 | 上游两面不一致（见下「裁决」） |
| 5 | 字段透传 | `relaykit/dto/openai_image.go:79-128`：`ImageRequest` 未知字段进 `Extra`，但 `MarshalJSON` 合并 Extra 的代码被注释 → OpenAI 适配器 `ConvertImageRequest` 默认 `return request`（`relay/channel/openai/adaptor.go:522` 仅 ImagesEdits 特判）会**丢弃 instruction/input/temperature**（PassThroughBody 通道例外，走原始 body） | 本地 relay 管线（completions/images）均为 `{...body, model: upstreamModel}` 全量透传 | 不照抄丢字段：透传全量 body（透传语义） |
| 6 | 上游 URL | OpenAI 适配器默认 `GetFullRequestURL(base, info.RequestURLPath)` → 原路径 `/v1/edits` | 本地 images/completions 硬编码各自上游路径 | 须：`${upstream}/v1/edits` |
| 7 | 计费入口 | `controller/relay.go:40` 按格式分派 `relay.ImageHelper`；`relay/helper/price.go:181-190` 以 `ImageCount` 作 other-ratio `n` 预扣；`relay/image_handler.go` 以 `PostTextConsumeQuota` 结账，usage 为 0 时 total/prompt 强制为 1 | 本地 images 为按次固定价管线（`planImageCharge`，无 ModelPrice 则 400）；completions 为 token 管线 | 见裁决：走 token 管线 |
| 8 | 响应处理 | OpenAI 适配器 `DoResponse` 无 `RelayModeEdits` 分支 → default `OpenaiHandler`/`OaiStreamHandler`（token usage 面），非图像面 b64/url | 本地 completions 响应为 `text_completion` + usage，images 为图像对象 | 文本 edits 响应应为 OpenAI legacy `object:"edit"` + `choices[].text` + usage（与 default token 面一致） |
| 9 | 离线回显 | 上游无离线面（无渠道时报错） | 本地各协议均有确定性离线回显（completions/images 等） | 新增确定性 edit 回显，对象 `edit` |

### 裁决（seg0 定版，随后段不推翻）

上游 `/v1/edits` 是**混合体**：路由/校验走图像面（#4/#7），响应走文本面（#8），
且默认适配器会丢文本字段（#5）。OpenAI 官方 legacy Edits 契约是文本面：
`{model, input?, instruction, n?, temperature?, top_p?}` →
`{object:"edit", choices:[{text,index}], usage}`。

本刀按「文本 edits 语义 + 本地 completions 管线」实施，理由：

1. 客户端契约正确：legacy SDK（`client.edits.create`）只认 `choices[].text`/`object:"edit"`；
   走图像固定价管线会让按 token 计价的编辑模型误报 `MODEL_PRICE_NOT_CONFIGURED`，
   离线回显 PNG 也会直接解析失败。
2. 与上游响应/校验文本面一致：`instruction` 必填（#3）、token usage 结账（#8）、
   全量透传含 `instruction/input`（#5 的 PassThrough 例路面）。
3. 与本地既有面同构：复用 `runRelayPipeline`（渠道选择/模型映射/多 key 池/预扣/
   软错误/消费日志/限流租约），未知模型 400、词表外 403 与 completions 一致。
4. 图像面兼容吸收：接受可选 `prompt` 作为 `instruction` 别名（上游图像面客户端），
   `n` 上限 128、`n=0` 按 legacy 默认 1；`size` 若出现按图像面规则拒绝 `×`
   并原样透传其余字段。不吸收项：按次图像计费、PNG 离线回显、
   ImageRequest 丢字段的 MarshalJSON 行为。

## seg0 · 可复用开源方案搜索与采用/不采用

搜索方式：GitHub API 仓库搜索（共享 IP 已限流，如实登记）、
上游 QuantumNous/new-api 的 tree:0 稀疏克隆（权威一手源，见上表逐行证据）、
本地 aceacd7 既有管线对照。未引入任何新依赖。

| 候选 | 内容 | 采用/不采用 | 理由 |
| --- | --- | --- | --- |
| QuantumNous/new-api @185e1e5（主源） | 路由/模式/校验/计费/响应分派（上表 #1–#9） | **部分采用** | 路由存在性、RelayModeEdits、`instruction` 必填、N≤128、默认 token 响应面采用；图像固定价计费与 ImageRequest 丢字段行为不采用（理由见裁决 1–2） |
| songquanpeng/one-api（new-api 上游前身，RelayModeEdits 原始出处） | 文本 edits：GeneralOpenAIRequest + instruction 校验 + `/v1/edits` 透传 + token 计费 | **采用语义** | 与裁决一致；Go 代码不引入（本地为 Worker/JS 栈，只抄契约） |
| 本地 GAP-054 relay 管线（`src/relay/completions.js`、`src/relay/pipeline.js`） | 渠道/词表/预扣/软错误/日志/离线回显骨架 | **采用（代码复用）** | 新增 `src/edits.js`（纯归一化+回显+usage）与 `src/relay/edits.js`（协议体），不复制骨架 |
| OpenAI 官方 legacy Edits API 契约（SDK `edits.create` 参数/响应形状） | 文本编辑参数与 `object:"edit"` 响应 | **采用为契约源** | 响应形状与字段名以此为准；官方 SDK 本身不引入为运行时依赖（本地零 SDK 依赖既有纪律） |
| LiteLLM 等 Python 代理的 edits 支持 | Python 栈的透传/转换实现 | **不采用** | 栈不符、引入新运行时；其透传语义已在本地管线中等价实现 |
| 按上游图像面整套移植（ImageRequest/固定价/PNG 回显） | `GetAndValidOpenAIImageRequest` + ImageHelper | **不采用** | 文本客户端必然解析失败且误伤 token 计价模型；仅吸收 valid_request 的 N/size/model 规则（见裁决 4） |

## seg0 · 实施切片计划

| 段 | 内容 | 产出 |
| --- | --- | --- |
| seg0 | 本检查点：差距表 + 选型 + push 回读 | 本文件 |
| seg1 | 纯模块 `src/edits.js`：`normalizeEditRequest`（model/instruction 必填、input 可选字符串、n 1..128 且 0→1、temperature/top_p 范围、prompt 别名、size `×` 拒、stream 仅布尔）、`buildLocalEditResponse`（object `edit`，确定性回显）、`editUsageFromUpstream`、`editResponseError`、`buildEditStreamChunks` | 新文件 |
| seg2 | 协议体 `src/relay/edits.js`：仿 completions 的校验→已知模型→词表→`runRelayPipeline(label:'edit')`→上游全量透传 `/v1/edits`→软错误释放→usage 结账（流式透传+估算结账）→离线 SSE/JSON 回显 | 新文件 |
| seg3 | 路由接线 `src/index.js`：`isEdits` 标志、纳入限流 POST 集合、分派于 completions 之后、router 层 `handleEdits` 包装（词表谓词留路由边界） | 改 1 文件 |
| seg4 | 专测 `tests/test_edits.mjs`（归一化/回显/usage/流式帧）+ 接线静态断言；`package.json` test:unit 末尾追加第 155 段（不重排） | 新测试 + 链位 |
| seg5 | 路由差异登记：`scripts/route_diff.py` MANUAL_BASELINE 加 POST /v1/edits (match)、`reports/route-diff.md` 移行并更计数 | 改 2 文件 |
| seg6 | 定向测试 + `test:unit` 全链逐段 + 完整 1004 回测双侧对称差门禁；失败就修再跑 | 本文件终稿回填 |

不纳入范围：multipart、图像文件、`/v1/images/variations`（上游 deprecated 面，本地已有 501）、
按次图像计费、渠道适配器改造、admin/pricing 配置面。

## seg0 · 门禁口径（后续段执行）

- 定向：新测全绿 + 受影响面回归（completions/images 既有套件）。
- `test:unit`：双侧（基线 `aceacd7` vs 本分支终稿）逐段按命令文本对齐，
  新增第 155 段仅候选侧存在；共同段 rc 向量逐段一致（对称差 0），
  `GAP_E2E_BASE` 未设时 e2e 段自门控 skip 双侧一致。
- 1004 回测：基线/候选同配方 fresh D1 双跑，
  `python3 tests/backtest.py --mode local --base <隔离端口> --no-reseed`，
  逐项状态对账：失败集对称差 0（不宣称历史绝对数之外的结论，如实记双侧计数）。
- 逐段 push 后 `git ls-remote` 回读分支头一致；不写任何主头。

## seg6 · 终稿：提交、定向、双侧 unit 与双侧 1004 回测

### 提交链（每段 push 后均 ls-remote 回读一致，主头未动）

| 段 | commit | 内容 | 远端回读 |
| --- | --- | --- | --- |
| seg0 | `c588140` | 本文件差距表 + 方案选型 | `fix/newapi-edits-20261206` = 提交哈希 |
| seg1–3 | `70255ca` | `src/edits.js` + `src/relay/edits.js` + `src/index.js` 接线 | 同上 |
| seg4 | `6456da8` | `tests/test_edits.mjs`（29 项）+ `package.json` 链 154→155 末尾追加（旧 154 段逐字未改已脚本验） | 同上 |
| seg5 | `7724f91` | `scripts/route_diff.py` MANUAL_BASELINE 加 POST /v1/edits(match) + `reports/route-diff.md` 移行（上游缺 119→118、已实现 231→232） | 同上 |
| seg6 修复 | `8f068c1` | gap035/gap054 注册 edits 为第 8 个简单 relay（见下「首轮失败与修复」） | 同上；`main`=`5ede693…`、`migration/colab-20261126`=`aceacd7…` 全程未写 |
| seg6 终稿 | （本提交） | 本节回填 | push 后回读见交付回复（本报告内不自引用本提交哈希） |

总 diff（`aceacd7..8f068c1`，不含本终稿 docs 提交）：10 文件，+691/−13。

### 定向测试

- `tests/test_edits.mjs`：**29/29**（归一化 16、离线回显 5、usage/软错误 3、流式帧 1、计费 oracle 1、接线静态 3）。
- 首轮实现时计费 oracle 一例期望写错（误把 catalog 外模型当已配 ModelRatio），
  改用与 `test_completions` 同款 catalog 模型后全绿——测试期望修正，非代码问题。

### 首轮失败与修复（失败就修、再跑）

全链首轮：候选侧第 54 段 `test_gap035_model_whitelist` 与第 56 段
`test_gap054_relay_pipeline` 各 1 例失败，两例同因——均硬编码「7 个简单 relay 模块」
并计数 index.js 中 `deniesModel` 注入点，新增 edits 后应为 **8**。
修复（`8f068c1`，纯测试登记、无 src 改动）：gap035 计数 7→8 且文件面列表加 `edits.js`；
gap054 命名处理器列表加 `handleEdits`、无第二份 select/reserve/log 清单加 `edits`、
导入清单加 `edits`、计数 7→8。复跑两套件：gap035 **47/47**、gap054 **13/13**。

### 门禁 B：test:unit 双侧逐段对账（修复后同配方复跑）

独立 runner 逐段独立执行命令文本（段后 `git checkout -- .` 复原 guard 类副作用，
`GAP_E2E_BASE` 未设、e2e 段自门控双侧一致），结果存 lane 目录 `unit-results/`：

- 基线 `aceacd7`：154 段，总耗时 99.2s，非零仅第 153 段。
- 候选终稿（`8f068c1`）：155 段，总耗时 95.5s，非零仅第 153 段；
  新增第 155 段 `tests/test_edits.mjs` rc=0（仅候选侧）。
- 按命令文本对其余 154 个共同段：**rc 向量逐段一致，对称差 0**（逐段脚本机器对账，非人工抄数）。
- 双侧唯一非零为既存 stale 断言：第 153 段 `test_q5_groups_anon` 的
  `D2 wiring: dispatch sits before the auth gate; exports and chain registered`
  双侧同名失败（期望链长 151，基线实长 154、候选实长 155——数字差正是本刀新增段），
  与 Q7 终稿披露同型；该 stale 断言的自适应修复属独立 `fix/q5-chainpin` lane，本刀不越界。

### 门禁 A：完整 1004 回测双侧对称差（增强口径同配方）

配方（双侧同法，参照 slice1/Q7 增强口径）：`npm ci --ignore-scripts` 于基线侧
（wrangler **4.162.0**），候选侧软链同一 `node_modules`；两侧各自生成并执行合并迁移
SQL（由该侧 `scripts/migrate.py` 常量导出：阶段一 TABLES 16 + INDEXES 43 = **59** 条；
阶段二 **7** 条 = 缺失列 `task.poll_failures` ALTER 1 + DATA_MIGRATIONS 2 + 标记插入 2 +
`DELETE FROM abilities` + abilities 标记 1，合计 **66** 条，与既有 66 条口径一致）；
`schema.sql` 先行 → `seed.py --local --reset` → `wrangler dev --local`
（基线 `:18891`/inspector `:19891`，候选 `:18892`/`:19892`）。
两侧 `.dev.vars` 逐键相同：`JWT_SECRET`（dummy，与 backtest oracle 默认值对齐）、
`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`（伪值）、`GITHUB_OAUTH_MOCK=1`、`OAUTH_MOCK=1`、
`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`COOKIE_SECURE=false`、
`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空）；凭据均为本地假值 fixture，不入仓。
回测命令两侧同为 `JWT_SECRET=<dummy> python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`。

结果（两侧 `backtest-local.json` 机器对账，结果副本存 lane 目录 `bt-results/`）：

| 侧 | 树 | 端口 | total | PASS | FAIL | SKIP | rc | 端口关闭 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 基线 | `aceacd7` | 18891 | 1004 | 1004 | 0 | 0 | 0 | 是（curl rc=7 复核） |
| 候选 | `8f068c1` | 18892 | 1004 | 1004 | 0 | 0 | 0 | 是（curl rc=7 复核） |

PASS 名集对称差=0 且逐序一致（1004=1004），**FAIL 集对称差=0**（空=空），SKIP 对称差=0。
（PASS 的 detail 字段含时间戳/session/随机用户名等动态值，双侧 290 例 detail 不同，
门禁按名集/序对账，与既有 lane 口径一致。）
两测/worker 已关；`reports/backtest-local.{md,json}` 生成物已复原/清理，未入提交。

### route-diff 解析复验（seg5 补强）

以 tree:0 稀疏上游树（`router/*` + `pkg/jsplugin/*` 等，`185e1e5`）重跑
`scripts/route_diff.py --upstream-dir <上游> --output /tmp/...`（输出不覆写在案报告）：
**manual baseline 35/35 OK**，其中 `POST /v1/edits` 行 = match/match/OK。
（在案 `reports/route-diff.md` 为 seg5 最小移行版，未整表重生成。）

### 范围与回滚

- 只推 `fix/newapi-edits-20261206`；`main`=`5ede693…` 与
  `migration/colab-20261126`=`aceacd7…` 全程回读未变，未合主头、未部署。
- 改动面：新增 `src/edits.js`、`src/relay/edits.js`、`tests/test_edits.mjs`；
  改 `src/index.js`（标志/限流集/分派/包装）、`package.json`（链尾 +1 段）、
  `tests/test_gap035_model_whitelist.mjs`、`tests/test_gap054_relay_pipeline.mjs`（7→8 登记）、
  `scripts/route_diff.py`、`reports/route-diff.md`、本报告。零新依赖。
- 回滚：删除远端+本地分支 `fix/newapi-edits-20261206`，或 revert
  `aceacd7..8f068c1` 五个提交；主头无需任何处置。
- 后续不在本 lane：合并（排切片2 串行序后）、第6步独立复验另派、
  按次图像计费面与 multipart 面（按 seg0 裁决不纳入）、q5-chainpin stale 断言（独立 lane）。

NEWAPI-NEXT2-EDITS-DONE
