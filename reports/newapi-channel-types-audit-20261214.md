# 渠道类型 12 型「前端错标 unsupported」复核与锁死（2026-12-14）

> 分支：`fix/newapi-channel-types-20261214`（基于 `origin/beta` @ `2047934`）
> 隔离目录：`/work/newapi-channel-types-20261214-193727-156329`
> 中间产物：`/tmp/lane-newapi-channel-types/`
> 范围：只改前端类型表注释与前端一致性测试；**不改后端行为**，不合 main、不部署。

## 0. 结论

1. 差距报告 §4 点名的 12 型 = **3 Azure / 4 Ollama / 15 百度千帆 / 18 讯飞星火 / 23 腾讯混元 /
   33 AWS Bedrock / 34 Cohere / 37 Dify / 39 Cloudflare AI / 41 Vertex AI / 46 百度千帆 V2 / 49 Coze**。
2. 这 12 型在 **current beta 上已经是 `native`**：修复commit `7bec748`
   （`fix(admin): align channel type table with backend adapters (P1-5)`，2026-12-13 17:10 UTC）
   已把 `CHANNEL_TYPES` 重建为后端真值，并加入 `tests/test_channel_type_frontend_lock.mjs`。
   报告 §4 的「前端仅标 3 个 native」是对 `7bec748^` 的描述，**当前头已不成立**（报告按当时头写，
   属过期而不是新的缺陷）。因此本轮**不需要也不能再"修"一次表值**——照抄一版修改只会造出
   「无实质 diff 的假修复」。
3. 但原有锁测试只比对 `NATIVE_ADAPTERS` 这个**对象表**，没有比对 `src/index.js` 的**生产解析链**。
   反方向漂移（适配器对象存在、注册表没注册、relay 选不到）会让控制台继续显示假的 `native`。
   本轮把锁升级成**双向**：`native ⇒ 生产解析链可达且 OpenAI relay 可选`，
   `非 native ⇒ 后端不得解析出适配器`，并逐型复核 12 型。
4. 逐型复核结果：**12 型全部一致**（见 §2）；对 0–63 全量扫描，前端 `support` 与后端真值
   **无一例外一致**（见 §3）。本轮无产品代码行为变更。

## 1. Gate0

| 项 | 结果 | 证据 |
|---|---|---|
| 租约宿主 | 通过 | `hostname` = `756510241fd7`（12 hex 不单独判沙箱，见下） |
| `/work` 存在 | 通过 | `ls -d /work` → `/work`；隔离目录 `/work/newapi-channel-types-20261214-193727-156329` |
| staged 凭据 | 通过 | `/work/gitcred-stage/.git-credentials`（`-rw------- root`，仅用于 `credential.helper=store --file=...`） |
| 非控制面 | 通过 | 控制面主机名 `hcss-ecs-47d5` ≠ 本机；本机有 `/work` |
| 磁盘 | 通过 | `/work` 可用 94G（> 20G 门槛，`overlay 108G 15G used`） |

## 2. 12 型逐型：修复前后状态 + 后端证据

`before` = `7bec748^`（报告审计时的表值，取自 `git show 7bec748^:public/js/admin-logic.js`）；
`after` = 本轮分支 `HEAD` 的表值（= `7bec748` 起即为该值，本轮只补注释与测试）。
`生产解析` = `src/index.js` 的 `adapterForChannelType(id)` 返回的适配器 id（直接 `import` 实测）；
`OpenAI relay` = `adapterForRelay('openai', id)` 返回的适配器 id。

| 型 | 名称 | before | after | 后端适配器实现 | 注册表（生产选路） | 生产解析 / OpenAI relay |
|---|---|---|---|---|---|---|
| 3 | Azure OpenAI | unsupported | **native** | `src/channels/azure.js` → `native_adapters.js:822` | GAP-005 `channel_registry_gap005.js:61` | `azure` / `azure` |
| 4 | Ollama | unsupported | **native** | `src/channels/ollama.js` → `:823` | GAP-005 `:61` | `ollama` / `ollama` |
| 15 | 百度文心千帆 | unsupported | **native** | `src/channels/baidu.js` → `:831` | GAP-007 `gap007_registry.js:19-21` + `index.js:143` | `baidu` / `baidu` |
| 18 | 讯飞星火 | unsupported | **native** | `src/channels/xunfei.js` → `:834` | GAP-007 `:19-21` | `xunfei` / `xunfei` |
| 23 | 腾讯混元 | unsupported | **native** | `src/channels/tencent.js` → `:830` | GAP-007 `:19-21` | `tencent` / `tencent` |
| 33 | AWS Bedrock | unsupported | **native** | `src/channels/bedrock.js` → `:825` | GAP-005 `:61` | `bedrock` / `bedrock` |
| 34 | Cohere | unsupported | **native** | `src/channels/cohere.js` → `:826` | GAP-005 `:61` | `cohere` / `cohere` |
| 37 | Dify | unsupported | **native** | `src/channels/dify.js` → `:829` | GAP-007 `:19-21` | `dify` / `dify` |
| 39 | Cloudflare AI | unsupported | **native** | `src/channels/cloudflare.js` → `:831` | GAP-007 `:19-21` | `cloudflare` / `cloudflare` |
| 41 | Vertex AI | unsupported | **native** | `src/channels/vertex.js` → `:824`（+`vertex_gap006.js`） | GAP-006 `channel_registry_vertex.js:30` + `index.js:141` | `vertex` / `vertex` |
| 46 | 百度千帆 V2 | unsupported | **native** | `src/channels/baidu_v2.js` → `:832` | GAP-007 `:19-21` | `baidu_v2` / `baidu_v2` |
| 49 | Coze | unsupported | **native** | `src/channels/coze.js` → `:833` | GAP-007 `:19-21` | `coze` / `coze` |

补充（同批被报告列为"兼容透传"但实际有原生适配器，`7bec748` 一并纠正）：
17 阿里通义、44 MokaAI、47 Xinference 由 `compatible` → `native`；
58 AdvancedCustom 由 `unsupported` → `native`（`channel_registry_gap008.js`，`index.js:146`）。

`native` 在本表的定义（写进代码注释与测试）：**index.js 的生产解析链真的能选到它的适配器**，
不只是 `NATIVE_ADAPTERS` 里有对象。

## 3. 全量 0–63 扫描（前端 support vs 后端真值）

以 `src/index.js` 的两个生产解析器 + `channel_types.js` 的不兼容表为后端真值，逐型扫描结果：

- `native` 19 型：1、3、4、14、15、17、18、23、24、33、34、37、39、41、44、46、47、49、58 ——
  生产解析器全部返回适配器（1/14/24 是线格式基座 `openai`/`anthropic`/`gemini`，
  其余 16 型返回 `channels/*.js` 适配器）。
- `unsupported` 13 型：2、5、11、36、38、50、51、52、54、55、56、57、61 ——
  生产解析器全部返回 `null`，且都在 `channel_types.js` 的 `OPENAI_INCOMPATIBLE_CHANNEL_TYPES` 里。
- `compatible` 13 型：8、16、20、25、26、27、31、35、40、42、43、45、48 —— 全部落到 `openai` 透传适配器。
- 没有「前端漏表」：后端结论非 compatible 的类型号 0–63 全部在前端表里有条目。
- **无一例不一致**（旧锁测试 11 项 + 本轮新增 4 项全绿）。

### 3.1 "unsupported" 的语义（本轮写进注释与测试，避免二次误读）

`unsupported` 只表示**聊天选路不可用**，不等于渠道完全无效：

| 类型 | 真实端点 | 证据 |
|---|---|---|
| 2 / 5 Midjourney Proxy / Plus | `/mj/*` 端点选中 | `src/relay/mjproxy.js:33` `MJ_CHANNEL_TYPES = [2,5]`、`:178` `selectChannel(..., { types: MJ_CHANNEL_TYPES })` |
| 50 / 51 / 52 / 54 / 55 / 56 Kling/Jimeng/Vidu/Doubao/Sora/Replicate | 任务/视频插件路由 | `gap007_registry.js:29-34` `GAP007_VIDEO_TASK_TYPES` |
| 36 Suno / 57 Codex / 61 TaskPlugin | 无适配器且无聊天/视频任务选路 | 生产解析 `null`、`isOpenAICompatibleChannelType` 为 false |
| 11 PaLM / 38 Jina | 无聊天适配器（38 有重排面 Jina 线格式、有 base URL） | `channel_types.js:56,66` 不兼容表、`channel_ops_gap026.js:83` 38 的 base URL |

## 4. 改动清单（本分支）

| 文件 | 改动 | 行为影响 |
|---|---|---|
| `tests/test_channel_type_frontend_lock.mjs` | 新增 4 项：①前端 `native` ↔ 生产解析链双向一致；②12 型逐型复核（support/适配器/relay/config）；③MJ 2/5 与任务类 unsupported 有各自端点；④11/38 保持 unsupported。表头补后端事实来源 | 无（测试） |
| `public/js/admin-logic.js` | 仅注释：`native` 的定义（生产解析链可达）、`unsupported` 的语义、12 型历史修复指向、2/5/11/36/38/50–57/61 逐行证据注释 | 无（注释，`node --check` 通过） |
| `reports/newapi-gap-frontend-backend-20261214.md` | 加"状态更新"注记，指向 `7bec748` + 本报告，避免读者按过期结论再派一遍同样任务 | 无（文档） |
| `reports/newapi-channel-types-audit-20261214.md` | 本报告 | 无（文档） |

## 5. 回测证据

环境：`node v22`（仓库无 TS 工程，类型检查口径 = `node --check` + 全部 `test:unit` 的 JS 用例）。

```
$ node --check public/js/admin-logic.js                                # 语法/类型面
$ node tests/test_channel_type_frontend_lock.mjs      == RESULT: 15 passed, 0 failed ==   (原 11 项 + 新增 4 项)
$ node tests/test_admin_frontend.mjs                  == RESULT: 41 passed, 0 failed ==
$ node tests/test_admin_settings_frontend.mjs         == RESULT: 25 passed, 0 failed ==
$ node tests/test_subscription_frontend.mjs           == RESULT: 35 passed, 0 failed ==
$ node tests/test_fe_2fa_security.mjs                 == RESULT: 7 passed, 0 failed ==
$ node tests/test_channel_types.mjs                   == RESULT: 12 passed, 0 failed ==
$ node tests/test_endpoint_types.mjs                  # fail 0
$ node tests/test_gap007_remediation_wiring.mjs       == RESULT: 7 passed, 0 failed ==
$ node tests/test_channel_ops_gap026.mjs              channel_ops_gap026: 27 passed, 0 failed
```

**变异验证（证明新测试真的会拦住回归，而不是恒绿）**：

| 变异 | 结果 |
|---|---|
| 把 3 改回 `unsupported` | 5 项失败，含 `type 3 前端标 unsupported，但 index.js 仍解析出适配器 azure` |
| 把 38 改成 `native` | 4 项失败，含 `type 38 前端标 native，但 index.js 解析不到适配器` |

两项变异均已还原（`git status` 干净后才提交）。

## 6. 未覆盖项 / 后续

1. 前端表仍是**静态表**：报告建议的"动态来源"（由 `GET /api/channel/default_base_urls`
   或新增只读类型接口驱动下拉）需要改后端契约，超出本 lane「不改后端行为」的边界，
   未做。现状由锁测试兜底：后端变而前端没跟 → CI 红。
2. `44 MokaAI` / `34 Cohere` 的适配器内置默认 base URL 与 `CHANNEL_BASE_URLS` 历史取值不同，
   锁测试以适配器为准并已在旧报告"未覆盖项"记录；本轮未改（前端取适配器值，与运行期一致）。
3. `cnb-trigger` 分支与 `key-simtest` 分支未触碰；未合入任何目标分支。
