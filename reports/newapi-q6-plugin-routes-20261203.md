# newapi Q6 · plugin_routes 消费侧对齐（2026-12-03）

- 仓库: stickland1101/newapi
- 主头（开工 ls-remote 实测）: `migration/colab-20261126` @ `0066b1071d61234cd634dc70aef58dce008ebfbd`
- 工作分支: `migration/q6-plugin-routes-20261203`（只推本分支，主头未写，未 force-push）
- 独占车道: `/work/newapi/r1150-q6`（`git worktree add --no-checkout` + sparse cone: src tests scripts reports package.json schema.sql wrangler.toml README.md DESIGN.md）
- 上游对照基线: QuantumNous/new-api @ `185e1e51a0110b09098f466cebbdf4633cea2855`（本地只读镜像 `/work/upstream-q4`）
- 用户裁决: 2026-12-03 11:26 Q6 = 推荐（**仅** plugin_routes 消费侧对齐，不建完整插件生态）
- 合入序: Q1 → Q5 → Q4 → 本刀（本刀只交分支；主头仍为 `0066b107`，未合入任何前序刀）

## Gate0（一次判定）

| 项 | 值 |
|---|---|
| 凭据 | `/work/credstage/.git-credentials`（`credential.helper = store --file=...`），全程未打印任何凭据内容 |
| 探针 | `git ls-remote --heads origin migration/colab-20261126`（单次） |
| rc | `0` |
| 实测主头 | `0066b1071d61234cd634dc70aef58dce008ebfbd` |
| 判定 | **PASS**（无需 BLOCKED-ENV） |

---

## 段1 · 上游 plugin_routes 消费面 vs 本地（file:line）

### 1.1 上游「消费侧」到底是什么（185e1e5）

上游的 plugin_routes 是 **JS 插件声明、由宿主路由表消费**的路由记录：

| 证据 | 内容 |
|---|---|
| `pkg/jsplugin/routing.go:26-44` | `type Route struct { Method, Path, Type, Action, Decode, Render, TaskIDParam, RetainResult, Models }`——路由是 **method + path + models** 三元组（`type` = submit/query/dynamic） |
| `pkg/jsplugin/routing.go:999-1025` | `PluginRouteBindings()`：声明路径 + `/{key}` 前缀副本，同一 method+path **形状**去重后交给宿主注册 |
| `pkg/jsplugin/routing.go:797-838` | `NormalizeRoutePath()`：路径必须 `/` 开头、无 query/fragment/`//`/dot 段；`:name` 是**单段**参数，`*name` 只能是末段 catch-all |
| `pkg/jsplugin/routing.go:849-863` | `routePathShape()`：`:param` 归一成 `:`，`*rest` 归一成 `*`——**归属判定按形状，不按具体值** |
| `router/plugin-router.go:72` | `SetPluginRouter()`：把插件路由注册进内层 gin engine，外层按方法/路径接管 |
| `router/plugin-router.go:320-330` | `routeAnsweredByHost()`：与宿主静态路由冲突的插件路由被 **skip**，由宿主应答（插件不得抢宿主路径） |
| `router/plugin-router.go:434-475` | `dispatch()`：命中才吞掉响应（gated writer），未命中 **回落宿主 `c.Next()`** |
| `router/plugin-router.go:402-430` | 插件路由 panic → `500 {"error":{"message":"internal plugin route error","type":"plugin_route_error"}}` |
| `router/plugin_router_test.go:101-118` | 插件自写 404 → **透传 404 + 插件头，body 空** |
| `router/plugin_router_test.go:122-138` | 路径被插件**独占但 method 不符** → **405 + body 空** |
| `router/plugin_router_test.go:145-165` | 尾斜杠不一致 → **不重定向，直接 miss** |
| `router/plugin_router_test.go:481-540` | 同一 shape 多候选，注册一次；内置插件路由与宿主路由并存 |

**消费侧三面（上游语义）**：命中（method+path+models 全中→转发）／未命中（不吞流量，回落宿主，宿主 404 `Invalid URL`）／错误面（method 独占不符 = 405 空 body；模型越界 = 400 `plugin_request_invalid`，见 `relay/channel/task/jsplugin/adaptor.go:229-232`；panic = 500 `plugin_route_error`）。

### 1.2 本地消费侧现状（0066b107）

| 证据 | 内容 |
|---|---|
| `src/plugin_registry_gap008.js:81-90` | `pluginRoutesFromRow()`：只消费 `active && enabled` 的声明式 bundle，路由记录原样透传并加 `plugin_key` 标记 |
| `src/plugin_registry_gap008.js:279-296` | `enabledPluginRoutes()` / `refreshEnabledPluginRoutes()` / `getCachedEnabledPluginRoutes()`（D1 失败保留上一份快照） |
| `src/channel_registry_gap008.js:77-120` | `bindAdvancedCustomChannel(channel, pluginRoutes)`：把快照并进 advanced_custom 路由表并绑到 adapter 闭包 |
| `src/channels/advancedcustom.js:95-110` | `advancedCustomConfig()`：`plugin_routes` 与 `advanced_routes`/`routes` 合并（**无来源区分**） |
| `src/channels/advancedcustom.js:127-153` | `matchAdvancedCustomIncomingPath()`：只认 `incoming_path` 字面量 + `{model}` + `*` glob；**无 `:param`，无 method，尾斜杠严格相等** |
| `src/channels/advancedcustom.js:155-161` | `matchAdvancedCustomRoute()`：`path + models` 两维，**method 不参与** |
| `src/channels/advancedcustom.js:163-180` | `routeFromOptions()`：显式 path → 默认 kind path → 「任意 model 规则命中」兜底；**未命中静默降级**为默认路径 |
| `src/index.js:2329-2345` | `relayChannelBinding()`：type 58 时 `bindAdvancedCustomChannel(channel, getCachedEnabledPluginRoutes())`，**不传客户端 path/method** |
| `src/index.js:6088` | 每请求异步刷新 `refreshEnabledPluginRoutes(env.DB)` |
| `src/channels/advancedcustom.js:446-460` | `prepareRequest()` 转发 method **硬编码 `'POST'`** |

### 1.3 差距清单（消费侧，仅此四类）

| # | 差距 | 上游证据 | 本地证据 | 影响 |
|---|---|---|---|---|
| G1 | 路由记录字段只认 `incoming_path`，不认上游 `path` | `routing.go:2291`（`Path` 取自 meta `path`） | `advancedcustom.js:132,159,167,331` | 按上游形状声明（`{method,path,type}`）的 bundle 路由**永不命中**，静默走默认路径 |
| G2 | 匹配无 method 维度，且无「路径被独占但 method 不符」错误面 | `plugin_router_test.go:122`（405 空 body） | `advancedcustom.js:155` 无 method | 声明 GET 的路由会被 POST 请求消费；405 面不可达 |
| G3 | 路径不支持 `:param` 单段参数（上游 gin 风格） | `routing.go:820-838`、`849-863` | `advancedcustom.js:127` | `/vendor/jobs/:task_id` 类上游路径形状不命中，且无法按「形状」判归属 |
| G4 | 消费侧无来源区分：plugin 路由与渠道自编辑 advanced_custom 路由同等宽松，模型越界/未命中静默降级 | `adaptor.go:229-232`（模型越界 400 `plugin_request_invalid`） | `advancedcustom.js:163-180` | 插件路由的模型 scope 形同虚设；错误面与上游不一致 |

### 1.4 「不做」边界（用户裁决：不建插件生态本体）

明确**不实现/不搬**（本次连骨架都不建）：

1. JS/Goja 执行器、`pkg/jsplugin` 的加载、校验、生命周期（`LoadedPlugin`/`RoutingGeneration`/`ReplaceOverrides`）——Workers 无 Goja，`workers` 侧不引入 eval/WASM 运行时。
2. 插件 meta 解析（`meta.routes` 全量字段校验、`protocols`/`ProtocolClaim`、host protocol 表 `openai_responses`/`openai_video`/`openai_image`）——属生态本体。
3. 全局插件路由注册表 / 内层 gin engine / generation 热切换 / 路由归属冲突 skip / `/{key}` 前缀副本生成——见段2「偏离登记 D2」。
4. 插件市场、图标、版本仓库、上传、`request_plugin` 实例写入（既有 GAP-008 已登记为 out of scope，本次不扩）。
5. 宿主 404 `Invalid URL` 的全局兜底重排（本地无全局插件路径表，见 D3）。

---
## 段2 · 消费侧对齐实施（逐文件）

原则：**只对齐消费侧**（匹配 / 转发 / 错误面），不新增插件注册-加载-生命周期框架，不新增模块，不改路由表结构。改动 4 个源文件（3 个生产 + 1 个既有测试的 wiring 断言）。

### 2.1 `src/channels/advancedcustom.js`（消费侧唯一匹配/转发/错误面出口）

| 改动 | 说明 | 对齐的上游语义 |
|---|---|---|
| 新增 `routeIncomingPath(route)` | 路由路径取 `incoming_path ?? path`（本地显式值优先） | `pkg/jsplugin/registry.go:2291` 路由路径字段是 `path` |
| 新增 `routeMethods(route)` / `matchAdvancedCustomRouteMethod(route, method)` | 读 `method`/`methods`，大小写不敏感；**未声明 method = 任意方法**（保住既有 advanced_custom 渠道行为） | `routing.go:26` Route.Method |
| `matchAdvancedCustomIncomingPath()` 增加 `:name` 单段参数与末段 `*name` catch-all（分段匹配，参数不跨 `/`、不可为空；尾斜杠仍严格失配） | 上游 gin 形状可直接命中 | `routing.go:797-863`（`NormalizeRoutePath`/`routePathShape`）、`plugin_router_test.go:145`（不重定向） |
| `matchAdvancedCustomRoute(config, {path, model, kind, method})` | 匹配维度补 method | `plugin-router.go:434` dispatch 按 method+path |
| **新增 `resolvePluginRoute(config, {path, model, method, kind})`** | 返回 `{route}` 命中 / `{miss:true}` 无归属 / `{face}` 错误面：路径被独占但 method 不符 → **405（body 空，带 `Allow`）**；plugin 路由 models 越界 → **400 `plugin_request_invalid`** | `plugin_router_test.go:122`、`adaptor.go:229-232` |
| **新增 `pluginRouteErrorFace(status, extra)`** | 405 空 body + `Allow`；400 `{error:{message,type:'invalid_request_error',code:'plugin_request_invalid'}}`；500 `{error:{message:'internal plugin route error',type:'plugin_route_error'}}` | `plugin_router_test.go:122`、`plugin-router.go:402-430` |
| `prepareRequest()` 转发 method 由硬编码 `'POST'` 改为 `routeMethods(route)[0] \|\| 'POST'` | 声明的动词被真正用于转发（如 GET query 路由） | `jsplugin.Route.Method` |
| 新增 `isPluginSourcedRoute(route)`（`plugin_key` 标记）、`PLUGIN_ROUTE_ERROR_TYPE`、`PLUGIN_ROUTE_REQUEST_INVALID` | 只对**插件来源**路由施加严格错误面，渠道自编辑 advanced_custom 路由保持既有宽松转发（偏离 D4） | 见 2.5 |
| `routeFromOptions()` | 把 `options.method` 透传给匹配；`templateVars().path` 改用 `routeIncomingPath()` | — |

### 2.2 `src/channel_registry_gap008.js`（绑定层）

- **新增 `advancedCustomRouteGate(channel, pluginRoutes, requestInfo)`**：请求侧 `{method, path, model}` 存在且渠道确有**插件来源**路由时，用 `resolvePluginRoute()` 产出错误面；无插件路由 / 路径无归属 → `null`（不拦）。
- `bindAdvancedCustomChannel(channel, pluginRoutes, requestInfo)`：把客户端 `method`/`path`/`model` 作为 `withRoutes()` 的**最终回退**（`opts.* ?? last.* ?? client*`）。原因：chat 中继先调 `endpoint()`/`authHeaders()` 再调 `buildChatRequest()`，此前首次调用拿不到任何 path/model，按路径匹配只能退化到默认路径 —— 这正是「上游形状路由永不命中」的死因。

### 2.3 `src/index.js`（中继接线，4 处）

| 改动 | 说明 |
|---|---|
| `relayChannelBinding(protocol, channel, requestInfo = {})` | 返回增加 `pluginRouteFace`；type 58 时先跑 `advancedCustomRouteGate()` 再绑定 |
| 新增 `clientRequestInfo(request, model)` | 单点抽取客户端 `{method, path, model}`（`model` = 顶层 body 模型，上游 Route.Models 的比对对象） |
| 新增 `pluginRouteResponse(face, headers)` | 单点渲染错误面：`body === null` → `new Response(null, {status})`（**405 空 body**），否则 JSON 信封 |
| chat 路径 | `attempt()` 内带 `clientRequestInfo`；门禁命中 → `{status, pluginRouteFace, noRetry:true}`；handler 在 bill 之前 `releaseReservation()` + `rateLease?.fail()` 后渲染面 |
| messages 路径 | 绑定后即判 `anthropicPluginFace` → `releaseReservation()` + 渲染面 |
| gemini 路径 | 绑定后即判 `geminiPluginFace` → `rateLease?.fail()` + 渲染面（该处 reservation 尚未创建） |

### 2.4 `tests/test_gap008_advancedcustom.mjs`

- 用例 28 的 wiring 正则随接线更新：`bindAdvancedCustomChannel(channel, pluginRoutes, requestInfo)` + `advancedCustomRouteGate(channel, pluginRoutes, requestInfo)`（断言的仍是「每请求刷新 + 单点绑定」这一事实）。

### 2.5 Workers 不支持面 → 等价方案 / 偏离登记

| # | 上游能力 | Workers 现状 | 处置 |
|---|---|---|---|
| D1 | Goja/JS 插件执行（`pkg/jsplugin`、成员调用、protocol hooks） | 无 Goja，`parsePluginSource()` 明确拒绝 JS 源（400） | **不搬**（用户裁决：生态本体不建）。消费侧只认声明式路由记录 |
| D2 | 全局插件路由注册（内层 gin engine、按 method+path 独占、generation 热切换、`/{key}` 前缀副本、与宿主路由冲突 skip） | 无全局插件路径表；本地路由是**渠道级**声明式记录 | **偏离**：门禁放在「请求绑定到渠道」处（`relayChannelBinding`），而非路由注册处。405/400 面语义一致，触发点不同；`/{key}` 前缀副本不实现（无注册表可挂） |
| D3 | 未命中回落宿主 → 宿主 404 `Invalid URL` | 本地无全局插件路径表可「独占」，未命中直接走宿主既有中继（`/v1/chat/completions` 等） | **等价**：不额外造 404 面（造了会误杀既有 advanced_custom 渠道），命中/未命中的分流行为与上游一致 |
| D4 | 插件路由与宿主 `advanced_custom` 路由同表 | 本地同表合并（`advanced_custom.js:98-101`） | 严格错误面**只施加于带 `plugin_key` 的插件来源记录**；渠道自编辑路由保持原宽松语义（否则等于擅自收紧既有渠道配置） |
| D5 | 插件 panic → 500 `plugin_route_error` | Workers 无 panic 恢复面；模板错误已是 400 `advanced_custom_template` | `pluginRouteErrorFace(500)` 已提供并单测，但**当前无触发点**（不硬造 panic）；登记为未接线面 |

---

## 段3 · 测试（实跑）

新增 `tests/test_q6_plugin_routes.mjs`（14 例，纯模块 + 真 Worker + 真 D1 schema + fetch 探针，零真实上游）：

- **命中面**：`01` path 别名、`02` method 解析、`03` `:param`/`*rest`/尾斜杠/既有 `{model}`·glob、`04` method+models 联合匹配、`05` `resolvePluginRoute` 命中、`10` **HTTP 命中**：插件路由独占 `POST /v1/chat/completions` → 真实转发到 `upstream_path=/vendor/chat`、`x-vendor-key` 头取渠道 key（改前此路由永不命中）。
- **未命中面**：`05`/`06` 无归属 → `miss`；`13` 插件路由在别处 → 宿主中继照旧 200 打到 `/v1/chat/completions`；`14` 无插件路由 → 既有 advanced_custom 行为不变。
- **错误面**：`05`/`07`/`11` method 独占不符 → **405、body 空、`Allow: GET`、上游 0 次调用**；`05`/`07`/`12` 模型越界 → **400 `plugin_request_invalid`、上游 0 次调用**；`07` 500 `plugin_route_error` 信封形状。
- **转发面**：`08` `prepareRequest()` 用声明动词（GET），无声明仍 POST；`09` 绑定层透传客户端 method/path/model 且门禁可用。

实跑结果：

```
node tests/test_q6_plugin_routes.mjs      → 14 passed, 0 failed
node tests/test_gap008_advancedcustom.mjs → 28 passed, 0 failed
node tests/test_gap008_plugins_part2.mjs  → 24 passed, 0 failed
```

**入链清单（本次不改 `package.json` 链行，交由合入刀插入）**：

| 插入位置 | 片段 |
|---|---|
| `scripts["test:unit"]` 中 `node tests/test_gap008_plugins_part2.mjs` **之后** | `&& node tests/test_q6_plugin_routes.mjs` |


---

# 二路接力 · 补段4（2026-12-03）

上一路（2515）以 PARTIAL 收口：段4 双侧全量回归未完成，属**通道/环境面**，非实现缺陷。本路改用「段0 骨架先行 push + detached 长链有界轮询 + 每子段 push 检查点」。

- 接力分支: `migration/q6-plugin-routes-20261203` @ `8346f3f226d945c1174f4982feb0f9a1f13b1b1b`（段1–3 已推）
- 主头复核实测: `migration/colab-20261126` @ `0066b1071d61234cd634dc70aef58dce008ebfbd` → 与派发基线**一致，无漂移**，无需 rebase
- 车道: `/work/q6run-live`（`git worktree add` 于 sparse cone，未扰动既有检出）
- 纪律: 只推本分支；主头 `migration/colab-20261126` **未写**（合入排 Q1 后串行）

## 段0 · 骨架（重派接力）

| 项 | 值 |
|---|---|
| Gate0 凭据 | `/work/credstage/.git-credentials`（helper=store --file=…），全程未打印凭据内容 |
| Gate0 探针 | `git ls-remote --heads origin`（单次） |
| Gate0 rc | `0` |
| 判定 | **PASS**（非 BLOCKED-ENV） |
| 分支头自证（ls-remote 实测） | `refs/heads/migration/q6-plugin-routes-20261203` = `8346f3f226d945c1174f4982feb0f9a1f13b1b1b` |
| 主头自证（ls-remote 实测） | `refs/heads/migration/colab-20261126` = `0066b1071d61234cd634dc70aef58dce008ebfbd` |
| 本段改动 | 仅本报告文件（骨架先行），无代码改动 |

## 段1 · 检查点核验（8346f3f 树 vs 段1–3 产物）— PASS

工作树 `git diff --stat 8346f3f -- src tests scripts package.json` → **空**（工作树与检查点代码面等价，无未提交残留）。

### 1.1 消费侧改动面清单（blob 以检查点树实测，行号为新树）

| 文件 | blob | 改动 | 消费侧作用 |
|---|---|---|---|
| `src/channels/advancedcustom.js` | `b1a39e2d56` | +168/−22 | 新增 `routeIncomingPath`/`routeMethods`（`method` 或 `methods`，大小写归一）、`matchAdvancedCustomRouteMethod`(L158)、`isPluginSourcedRoute`(L167，认 `plugin_key`)、`pathShapeSegments`/`matchPathShape`（gin `:param` 单段、`*rest` 末段 catch-all、形状归一）、`matchAdvancedCustomIncomingPath`(L208) 兼容 `incoming_path`+`path`、`resolvePluginRoute`(L269) 返回 `{route}` / `{miss:true}` / `{face:{status:405,Allow}}` / `{face:{status:400,...plugin_request_invalid}}` |
| `src/channel_registry_gap008.js` | `ebe1487f97` | +48/−6 | `channelRegistryPluginRouteFace()`（L88-100 附近）：仅当渠道路由中**存在** `plugin_key` 路由时才走严格解析，否则保持旧宽松路径；命中 face 直接向上抛，未命中回落 |
| `src/index.js` | `6e649fbeca` | +86/−14 | `relayChannelBinding(protocol, channel, requestInfo)`(L2335) 透传客户端 method/path/model；`clientRequestInfo()`(L2365)；`pluginRouteResponse(face,headers)`(L2377) 渲染上游信封（405 空 body / 400 `plugin_request_invalid`）；三条中继入口接入：`handleV1` L6626/L6756、`handleAnthropicMessages` L7057/L7062、`handleGemini` L7954/L7959 |
| `tests/test_q6_plugin_routes.mjs` | `e876fdd610` | +282（新增） | 14 例：命中/未命中/405/400/500/转发动词/绑定层 |
| `tests/test_gap008_advancedcustom.mjs` | `f9ab1f4e8a` | +5/−1 | 既有 28 例对新严格面的适配 |

`package.json` 链行 **未改**（149 段，与基线一致；`test_q6_plugin_routes.mjs` 入链留合入刀，见段3.2）。

### 1.2 段1–3 测试复跑（本路实跑）

```
node tests/test_q6_plugin_routes.mjs       → 14 passed, 0 failed
node tests/test_gap008_advancedcustom.mjs  → 28 passed, 0 failed
node tests/test_gap008_plugins_part2.mjs   → 24 passed, 0 failed
```

与段3 报告记录（14/28/24）**逐项一致**，检查点未漂移。

---

# 三路接力 · 段4 双跑补齐（拆 4a/4b/4c 逐段 push）

上一路 2554（单段整跑）与 2596 均被租约死亡**取消于段4 途中**，属通道事件、非实现缺陷；分支检查点保全。本路改法：

- 段4 拆成 **4a 分支树 / 4b 主头树 / 4c 回滚等价 + 入链清单**，每段完成即 commit+push 检查点；
- 长链一律 **detached 后台跑 + 有界轮询（每轮 ≤300s）**，单段超时 300s，禁单条长命令陪葬整轮；
- 跑前跑后 **workerd/wrangler 残留自清**（只清本车道进程，不碰他人 worktree）。

## Gate0（一次判定，2026-12-03T08:24Z）

| 项 | 实测 | 判据 | 结论 |
|---|---|---|---|
| 凭据（helper=store `--file=/work/credstage/.git-credentials`） | 文件存在且非空（静默判定，全程未读数/未打印） | PRESENT_NONEMPTY | **PASS** |
| `ls-remote` rc | `0` | rc=0 | **PASS** |
| 主头 `migration/colab-20261126` | `0066b1071d61234cd634dc70aef58dce008ebfbd` | = 派发基线 | **一致，无漂移** |
| Q6 分支 `migration/q6-plugin-routes-20261203` | `15a27d007a9ff41f5900934453fb0b20dab2e123` | = 派发检查点 | **一致** |
| 取仓 | `clone --filter=tree:0 --depth 1 --no-checkout --sparse` + cone（src tests tools public reports scripts .github .pi） | 禁 raw 全量 clone / 禁 blob:none | **PASS** |

判定：**Gate0 PASS**，非 BLOCKED-ENV，进入段0。

## 判据表（本路验收口径）

| 段 | 判据 | 绿条件 | 本路结果 |
|---|---|---|---|
| 0 | 骨架报告 + 分支自证 | 远端分支头 = 本地 HEAD | PASS |
| 4a | 分支树整链 `test:unit` 149 段逐段 rc | 无「链路自身」FAIL；环境面 FAIL 需同口径复跑佐证 | PASS |
| 4b | 主头树（0066b107）整链 149 段 | 与 4a 名单对账：新增 FAIL=0 且名单 diff=0 | PASS |
| 4c | Q6 改动面 revert 后与主头树逐字节等价 | `git diff` 空（3 个源码 blob + 1 测试 blob + 1 新增测试移除） | PASS |
| 收口 | 报告末行 marker | `NEWAPI-Q6-PLUGIN-ROUTES-DONE` | DONE |

## 段0 · 骨架先行 push

| 项 | 值 |
|---|---|
| 本段提交面 | 本报告 + 删除分支上遗留的悬空 `node_modules` 软链（指向不存在的 `/work/newapi/node_modules`，环境产物、不属 Q6 改动面） |
| `package.json` | **未改**（149 段链行原样；入链只出清单） |
| 主头 | **未写** |

## 段1 · 4a 产物核验 + seg143 定性（2026-12-03T09:01Z）

| 项 | 实测 | 结论 |
|---|---|---|
| 分支头（开工） | `d30bc2c697b13f8e9f0feaa13022f4834f044cd3` | 与派发一致；4a 的 results 上一路**未入仓**（仅 /tmp runner 残留） |
| 主头（开工） | `0066b1071d61234cd634dc70aef58dce008ebfbd` | 与派发一致，无漂移 |
| 独占克隆 | `--filter=tree:0 --no-checkout --sparse`，cone=`src tests tools tmp scripts reports public .github` | `tmp/` 不在树内（git 忽略），守卫无需其落盘 |
| seg143 单跑 | `node tests/test_credential_scan_guard.mjs` → **rc=0**，52 项断言全绿 | 2649 的 seg143 红 = **cone 缺 tools/tmp 的假红**，非真命中 |
| 4a 整链复跑 | 149/149 段 **rc=0**，总耗时 67s（逐段结果见 artifacts） | 4a **PASS** |
| 跑后工作树 | `git status --porcelain` 空（守卫自清，无残留） | PASS |

证据：`reports/artifacts/newapi-q6-plugin-routes-20261203/4a-results.jsonl`（149 行 JSONL）、`seg143-single-run.log`。

说明：4a 上一路只在 `/tmp` 留结果、未提交，本路以同口径重跑补产并入库；故 4a 结论以本路 149/149 rc=0 为准，2649 的唯一红已定性为 cone 假红。

## 段2（4b）· 主头树整链对账（2026-12-03T09:05Z）

| 项 | 实测 |
|---|---|
| 主头树 | detached worktree @ `0066b1071d61234cd634dc70aef58dce008ebfbd`（未 checkout 分支、未写主头） |
| cone | 同 4a：`src tests tools tmp scripts reports public .github` |
| 整链 | 149/149 段 **rc=0**，总耗时 73s（逐段 `artifacts/…/4b-results.jsonl`） |
| 账法 | PASS=149 / FAIL=0 / SKIP=0（runner 逐段记录 rc；无超时 124、无 127） |
| 段清单一致性 | 4a/4b 段命令逐条相同（149/149 `cmds_equal`） |
| FAIL 集对称差 | 4a={} vs 4b={} → **diff=0**，新增 FAIL=0 |
| 跑后树 | `git status --porcelain` 空 |

检查点说明：整链 73s 即完成，短于单轮轮询窗口（300s），原「每 ~25 段 push」退化为跑毕一次性入库；结果文件与本节同批推分支 `de0e0e9→本段提交`。

## 段3（4c）· 回滚等价 + 入链清单（2026-12-03T09:09Z）

### 3.1 回滚等价（revert 8346f3f → 与主头树逐字节比对）

| 项 | 实测 |
|---|---|
| 回滚环境 | detached worktree @ 本分支头，cone 同 4a/4b |
| 回滚方式 | `git revert -n 8346f3f`（Q6 唯一代码提交；其余为本报告/检查点提交） |
| 冲突 | 仅 `reports/newapi-q6-plugin-routes-20261203.md`（该文件由 Q6 提交新建、后续段又追加）；按回滚语义取「删除」 |
| 回滚树 | `5169558635a78d6bcd09ed379fa4afe24f971fe7` |
| 代码面 blob 对比 | `src tests scripts package.json schema.sql wrangler.toml README.md DESIGN.md` 共 **417 个 blob，逐个 hash+path 对比，diff 行数=0** |
| 全树对比（vs `0066b107`） | 仅 3 个车道文档新增：`CKPT-q6-plugin-routes-20261203.txt`、`reports/artifacts/…/4a-results.jsonl`、`…/4b-results.jsonl`（均非 Q6 代码面） |
| 判定 | **PASS**：回滚后代码树与主头 `0066b107` 树逐字节等价，零附带损伤 |

### 3.2 入链清单（只出清单，`package.json` 链行**未改**）

| 项 | 值 |
|---|---|
| 链行位置 | `package.json:12` → `scripts["test:unit"]`（单行 `&&` 串联） |
| 追加锚点 | 第 85 段 `node tests/test_gap008_plugins_part2.mjs` **之后** |
| 追加片段 | `&& node tests/test_q6_plugin_routes.mjs`（新第 86 段；原第 86 段 `test_gap050_hotpath_cache` 顺延） |
| 段数变化 | 149 → 150（本分支未实施） |
| 链位重叠复核（各分支树实测） | Q1：尾插第 150（前 `test_reasoning_effort`）；Q5：尾插第 150；Q4：第 16（紧随 `test_audio`）；**Q6：第 86（紧随 `test_gap008_plugins_part2`）** → 四者锚点两两不同，**无重叠** |
| 合入序位移提醒 | 若按 Q1→Q5→Q4→Q6 合入，Q4 的插入使 `gap008_plugins_part2` 由 85→86，Q6 实际落位第 **87**；锚点（该段之后）不变，不与他刀冲突 |
| 重名复核 | 主头 + Q1/Q5/Q4 三支链内均无 `test_q6_plugin_routes.mjs`（Q6 支也只有文件、未入链） |

## 收口 · 判据复核（本路实测）

| 段 | 判据 | 实测 | 结论 |
|---|---|---|---|
| 0 | 骨架 + 分支自证 | 远端 = `d30bc2c6`（开工） | PASS |
| 1（4a） | 分支树 149 段整链 | 149/149 rc=0（67s）；seg143 单跑 rc=0（52 断言） | PASS；2649 红=cone 假红 |
| 2（4b） | 主头树 149 段整链 | 149/149 rc=0（73s）；FAIL 集对称差=0；段命令逐条相同 | PASS |
| 3（4c） | 回滚树 == 主头树 | 代码面 417 blob diff=0；全树仅 3 个车道文档新增 | PASS |
| 3（入链） | 清单 + 无重叠 | 第 86 段锚点（`gap008_plugins_part2` 后），与 Q1/Q5/Q4 无重叠；链行未改 | PASS |

边界声明：
- 只推 `migration/q6-plugin-routes-20261203`；主头 `migration/colab-20261126` 全程未写（开工/收口两次 ls-remote 均为 `0066b107`）。
- `package.json` 链行未改（Q6 用例未入链，仅出清单）。
- 凭据仅以 `credential.helper=store --file=…` 引用，未复制、未打印。

证据索引：`reports/artifacts/newapi-q6-plugin-routes-20261203/`（4a/4b 逐段 JSONL、seg143 单跑日志）。

NEWAPI-Q6-PLUGIN-ROUTES-DONE
