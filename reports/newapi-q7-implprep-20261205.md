# NewAPI Q7 实施预备任务书（刷新）

- 目标分支：`migration/q7-implprep-20261205`（只写本分支）
- 基线：`migration/colab-20261126` @ `23c94b98e98eb748a50a823519629ca744183eac`
- 显式远端：`https://github.com/stickland1101/newapi.git`
- 上游基准：`QuantumNous/new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855`
- 既有候选证据树：承 3279 Q7 预备材料；本刷新确认当前基线仍缺 `src/relay_exhaustion.js` 与 Q7 专用测试。
- 边界：只写任务书与证据判据；不写实现代码，不改 `package.json` 链位，不写主头。

## 块一：上游对比与复用裁决

### 上游可复用事实（185e1e5）

1. `service/channel_select.go:374-393` 的三类选渠失败均返回 `503 ServiceUnavailable`；无可用渠道与 filter 拒绝带 `ErrorCodeModelNotFound`，并标记 `NoAvailableChannel`。
2. `middleware/distributor.go:118-131` 将选择错误交给统一错误壳；`middleware/utils.go:14-36` 的 OpenAI 壳为 `error.message/type/code`，不含 `param`。
3. `i18n/locales/en.yaml:25-27` 的无候选文案包含 model、group 与 `(distributor)`；取渠异常另带异常文本。
4. 上游分发器测试 `middleware/distributor_test.go:386-392` 固定验证 `503`、`type:new_api_error`、`code:model_not_found`；该断言是 Q7 OpenAI 主契约。
5. Claude 通过 `ToClaudeError` 只保留 message/type；Gemini 走 `code` 数字、`status:UNAVAILABLE` 的协议壳。因此三协议不能共用一个 JSON 外壳。
6. 上游 F2（已选渠但 key 池空）使用 `channel:no_available_key`；上游 F3（relay 重试耗尽）使用 `get_channel_failed`，二者属于后续切片边界。

### 本地对照（23c94b9）与采用裁决

| 上游构件 | 本地证据/差距 | 裁决 |
|---|---|---|
| F1 分发耗尽：503 + model_not_found | 选渠失败当前可落到离线 echo；缺 `src/relay_exhaustion.js` | **采用**契约，新增本地等价模块 |
| OpenAI 错误壳 | `relayErrorEnvelope` 已存在；现有 404/502/400 type 受 GAP-035=A 保护 | **采用**字段，不改既有保护面 |
| Claude 错误壳 | `src/anthropic.js` 的 `anthropicError` 已无 code 字段 | **复用**现有壳，保持上游丢 code |
| Gemini 错误壳 | `src/index.js` 已有 `geminiError`/状态名 | **复用**现有壳，使用 503/UNAVAILABLE |
| F2 `channel:no_available_key` | `src/relay/pipeline.js` 已有 pool exhausted 分支但无 Q7 code | **采用**附加 code；status/type 保持本地现状 |
| F3 retry 终态 | `src/relay_retry.js` 已给出 `failed/noChannel` | **不纳入本刀**，登记 Q7b |
| Go middleware/i18n/task-plugin | 运行时与本地结构不同，Q6 已占插件面 | **不搬结构**，不采用 task-plugin 变体 |
| `MaskSensitiveInfo` | 本地无统一等价物；Q7 文案只允许 model/group/安全异常 | **不扩范围**，登记残余风险 |

本块结论：Q7 实施只移植“渠道耗尽”的可观察契约，复用本地协议错误渲染与失败清理路径；不移植 Go 目录结构、不翻案 GAP-035=A、不触碰 package.json 链位。

## 块二：实施切片与串行前置

### 实施切片（按顺序执行）

1. **模块切片**：新增 `src/relay_exhaustion.js`，集中常量、model/group 文案、OpenAI/Claude/Gemini 三协议渲染；无 schema 变更。
2. **chat 切片**：在 `src/index.js` 的 Q6 `pluginRouteFace` 与 `baseUrlRejected` 之后、unknown-model/echo 之前插入耗尽门；失败先 release reservation/rate lease，再返回 503，禁止进入 `bill()`。
3. **统一 relay 切片**：在 `src/relay/pipeline.js` 的 pool 检查和无 upstream 分支按同一谓词接入；保留 `requireUpstream`、离线 echo 与既有 503 本地面语义。
4. **协议切片**：Anthropic 保持无 `code` 的 `type:error` 壳；Gemini 保持 `503/UNAVAILABLE` 壳；OpenAI 仅新增 `new_api_error/model_not_found` F1 面。
5. **测试切片**：新增 `tests/test_q7_distributor_model_not_found.mjs`，覆盖渠道为空、全部禁用、未知模型、Anthropic、Gemini、completions 六面，并断言无计费/无日志副作用。
6. **回归切片**：先独跑 `test_gap035_type_field.mjs`、`test_gap054_relay_pipeline.mjs`、Q7 测试，再按完整 unit 链串行接入；package.json 只允许在 verdict 后追加 1 条，链位 `152→153`。

### 唯一触发谓词与边界

`rr.noChannel === true && channelsConfigured(env) === true` 才把“有配置但耗尽”转为 Q7 503；零渠道且无 `UPSTREAM_BASE_URL` 继续 echo，保留现有离线演示/CI。池无 key 使用附加 `channel:no_available_key` 的切片另行验证；retry 耗尽、脱敏与 GAP-035=A 既有 404/502/400 面不在本刀。

### Q1 关闭裁定的串行衔接

Q1 当前证据已证明 V1/V2/V3/V4；V3 的逐段对账为 152 对命令 rc 对称，另登记 sparse 物化级联与双侧同源 stale chain assertion。V5/V6/V7 尚未闭合，因此 Q1 关闭状态按 `PARTIAL` 处理。Q7 只承接 Q1 已关闭的锚点/链面，不把 Q1 的环境阻断或 stale 断言改写为 Q7 回归；若 Q1 关闭裁定改变，先重取主头与链位，再重跑 Q7 预演。

## 块三：1004 对称差判据

- 两侧固定为 `BASE=M^1=523ffcd...` 与 `HEAD=M=23c94b9...`，同一 sparse 面、同一 runner、同一 timeout；不从租约文件推断远端。
- 1004 项按稳定用例 ID 配对，逐项记录 `rc`、失败用例名集合、HTTP status/error 字段和计费/日志副作用；缺项、重复项、超时都算不对称或阻断，不能静默删项。
- `rc` 对称差：`D_rc={i | rc_BASE(i) != rc_HEAD(i)}`，要求 `|D_rc|=0`；失败名对称差：`D_fail=(F_BASE\F_HEAD)∪(F_HEAD\F_BASE)`，要求 `|D_fail|=0`。
- 对称通过后再判产品回归：Q7 新增测试必须在 HEAD 命中 503 契约，BASE 仅作既有行为对照；环境级失败须以独立复跑证明并单列，不能折入 PASS。
- 1004 回测需在 Q1 V6 的 local D1/wrangler 前置满足后执行；长测 detached，轮询 exit 文件，禁止前台挂长命令。缺依赖固定标为 `BLOCKED-ENV`，不伪造 DONE。

## 块四：verdict 后实施门与回滚判据

- 实施排位：等待实施排 `3317` 的 verdict；verdict 未落地前只保留本任务书，不创建实现提交、不宣称 Q7 已实施。
- verdict 通过后，实施分支必须从已确认的 Q1→Q5→Q4→Q6 串行链后重锚；若主头漂移，重做 Gate0、主头、merge-base 与 `ls-tree` 有界核验。
- `package.json` 链行是唯一允许顺序追加的敏感面：实施时只在既有 152 段末尾追加 Q7 测试成为 153；不得重排、替换、修正旧段，也不得在本预备分支提前写入链位。
- 必过条件：Q7 六面契约测试通过；GAP-035 type 回归通过；失败路径 reservation/rate lease 释放且 quota/log 不变；1004 的 `D_rc` 与 `D_fail` 均为空；远端提交头与本地提交头一致。
- 任一契约、对称差或链位条件失败即停在 `PARTIAL`；实现回滚使用单提交 revert，并复算回滚树等于实施前链后树，不使用 force-push。

NEWAPI-Q7-IMPLPREP-DONE
