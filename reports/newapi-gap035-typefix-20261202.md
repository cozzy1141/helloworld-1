# GAP-035 错误体 `type` 缺失窄修（分支-only · 不合主头 · 不动外壳值域）

| 项 | 值 |
|---|---|
| 任务 | 1744 决策包 §4.3「即便选 A，也建议单开一刀修 `type` 缺失（不涉及值域）」的**只补缺失字段**执行 |
| 基座 | `migration/colab-20261126 @ e43bcab1a10ff58e1e81d59b5e26d57dd2edf5ee`（`ls-remote` 复核一致；切点时主头如实登记，见 §7.1） |
| 本分支 | `migration/gap035-typefix-20261202`（从 `e43bcab` 切出） |
| 上游基准 | `QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`（短号 185e1e5）；**未 clone 上游大仓**，只按全 sha 只读取 1 个文件 + 1 次 commits API 复核 sha 主体 |
| 执行环境 | node v22.23.4；in-process Worker + `tests/fake_d1_node_sqlite.mjs`（node:sqlite，零外部依赖）+ stub `globalThis.fetch`；无真实上游、无真实 D1、无 live base |
| 变更面 | `src/index.js` +10/−2（两个实参 + 两段注释）；新增 `tests/test_gap035_type_field.mjs`（红→绿证据）；`reports/**` 报告与开工自证 |
| 未动 | `tests/backtest.py`（1451 系）**零改动**；`tests/backtest_gap035_*.py` 零改动；`src/{anthropic,gemini,relay/pipeline}.js` 零改动；外壳结构/`type` 值域/`code`/`request_id`/message 后缀**全部不变** |
| 结论 | 两个 `type` 缺失点已消（红→绿），取值全部来自**现行本地值域既有值**，无新值发明，无 PARTIAL |
| marker | `NEWAPI-GAP035-TYPEFIX-DONE`（报告末行） |

本刀**不做**：不裁定 A/B/暂缓（1744 §4.4 仍待用户勾选）；不碰 D3（配额 429 / chat 上游错误 200）；不改 `type` 值域（不含把本地 taxonomy 换成上游 `new_api_error`）；不给 C 家族补 `request_id`；不改 `retry-after`；不重开 GAP-035 e2e(1400)。

---

## 0. 速览

1. **1744 包定位的两处 `type` 缺失在 `e43bcab` 树上逐点在位**（§1），且是同一函数的两个 `undefined` 实参：`src/index.js:6678`（502 传输异常）、`src/index.js:6764`（404 未知路径）。`JSON.stringify` 会吞掉 `undefined` 值，故客户端拿到的 body **没有 `type` 键**（1744 §1.2 #10/#19，#20 与 #19 同一代码分支）。
2. **红证据可复现**：新增 `tests/test_gap035_type_field.mjs` 在改前 **2/6 passed、4 fail**（§2.1），失败输出即为"`type` 键缺失"的字面 body。
3. **上游 185e1e5 的 `type` 语义是"恒在"**：`middleware/utils.go:14-36` 的本地拒绝恒写 `"type": "new_api_error"`，`code` 恒在（可为 `""`）。本刀**只借"键恒在"这一条**；值域差异（上游单一 `new_api_error` vs 本地 OpenAI 式 taxonomy）属 1744 §2.3 D1，**本刀不动**（§3）。
4. **窄修取值不发明新值**：502 → `api_error`（同文件另两处 502 已用、`errorTypeForStatus(>=500)` 即此值）；404 → `not_found_error`（`errorTypeForStatus(404)`、Anthropic `ERR.NOT_FOUND`、azure/ollama 映射均为该值）。两值均在**现行本地值域**内且与状态码一一对应（§4）。
5. **后绿**：红测 6/6；`test:unit` 全量 141 段，改前/改后 **rc 逐段 diff 0 新增**（唯一非零段 `test_subscription_payment.mjs` 是需 live base 的环境性 FATAL，改前即失败）（§5）。
6. **未修但登记**：`src/index.js:6136` 用户封禁 403 写的是 `"type": ""`（空串，**键在**但值非法）——不是"缺失"，且改它=改值域，按本刀边界不修（§6.1）。

---

## 1. `type` 缺失点清单（1744 定位 → 本树核验）

生产点统一是 `src/index.js:2379-2385`：

```js
function relayErrorEnvelope(message, type, status, headers, code) {
  const requestId = relayRequestId(headers);
  const error = { message: messageWithRequestId(message, requestId), type };
  if (code) error.code = code;
  if (requestId) error.request_id = requestId;
  return json({ error }, status, headers);
}
```

`type` 无默认值 → 传 `undefined` 时键被 `JSON.stringify` 丢弃（1744 §1.3 F3）。全仓 19 处 `relayErrorEnvelope(` 出现（1 处定义 + 18 处调用，其中 `src/index.js:6104` 是 `relayErr` 的转发）中**只有 2 处**传字面 `undefined`（`grep -rn "relayErrorEnvelope(" src` 全量核对；其余调用点传字面量或 `relayErr()` 传入的已定义值）：

| # | 文件:行（改前 `e43bcab`） | 调用 | 触发路径 | 实测状态/body（改前） |
|---|---|---|---|---|
| P1 | `src/index.js:6678` | `relayErrorEnvelope(rr.errorText \|\| 'upstream error', undefined, 502, headers)` | **仅** `POST /v1/chat/completions`（位于 `if (path === '/v1/chat/completions' && method === 'POST')` 块内，`6375-6767`；Playground 的 `authOverride` 走同一路径）：渠道有 `base_url` → 上游 `fetch` reject（网络失败）或响应体不可解析 JSON → 分支 `rr.failed && !out.reply && !out.sse` | `502` `{"error":{"message":"upstream error: network down (request id: <rid>)","request_id":"<rid>"}}` **无 `type`** |
| P2 | `src/index.js:6764` | `relayErrorEnvelope('not found', undefined, 404, headers)` | `handleV1` 函数级兜底（不在 chat 块内，`6772`）：已鉴权通过但路径/方法没匹配任何 relay 分支。可达例：`POST /v1/no-such-endpoint`、`GET /v1/chat/completions`（方法不匹配）、`GET /v1/models/../nope`（实测三条均命中） | `404` `{"error":{"message":"not found (request id: <rid>)","request_id":"<rid>"}}` **无 `type`** |
| P1b | 同 P1 | 同上（同一行） | 上游返回非 2xx 且 body 非 JSON（1744 §1.2 #20） | `502` `{"error":{"message":"upstream error: upstream error: invalid json (request id: <rid>)","request_id":"<rid>"}}` **无 `type`** |

说明：P1b 不是独立缺陷，它与 P1 共用同一 `return`（`out.reply`/`out.sse` 均缺失即落到该行），修复一处即覆盖 1744 的 #19 与 #20。

**触发前置条件（实测确认）**：两处都在鉴权**之后**——匿名请求先吃 401（`src/index.js:6117-6120`），所以缺失只在"合法 key + 未知路径"或"合法 key + 渠道可解析但上游挂掉"时可见，这也是 1744 探针取这两条路径的原因。

---

## 2. 先红（红证据）

新增 `tests/test_gap035_type_field.mjs`（`node:sqlite` 假 D1 + `schema.sql` + 造 user/token/channel/ability + stub 上游），先按"应然"写断言：`error.type` 必须是**非空字符串**且等于 `errorTypeForStatus(status)`。

### 2.1 改前（`src/index.js` 未动）逐条输出

```
not ok 1 - 404 unknown relay path keeps error.type (was dropped as undefined)
  AssertionError: type key missing from body: {"error":{"message":"not found (request id: 20261201202523091913174937f27858466b3c7)","request_id":"20261201202523091913174937f27858466b3c7"}}
not ok 2 - 502 upstream transport failure keeps error.type (was dropped as undefined)
  AssertionError: type key missing from body: {"error":{"message":"upstream error: network down (request id: 20261201202523637004858937f27858d5b7691)","request_id":"20261201202523637004858937f27858d5b7691"}}
not ok 3 - 502 unparsable upstream body keeps error.type
  AssertionError: type key missing from body: {"error":{"message":"upstream error: upstream error: invalid json (request id: 20261201202524126586065937f2785bf48e2e2)","request_id":"20261201202524126586065937f2785bf48e2e2"}}
ok 4 - 401 missing key still carries invalid_request_error
ok 5 - 400 unknown model still carries invalid_request_error
not ok 6 - no relayErrorEnvelope call site passes undefined/empty type
  AssertionError: call sites with a missing type: ["undefined","undefined"]

2/6 passed
```

- 红点 1/2/3 = 1744 #10 / #19 / #20 的行为层复现（字面 body 与 1744 §1.2 表一致，仅 rid 不同）；
- 红点 6 = 静态守卫，直接指出全仓恰有 2 处 `undefined` 实参；
- 4/5 是**既有行为锚点**（401/400 本来就带 `type`），改前即绿，用来证明窄修不顺手改邻域。

---

## 3. 上游 185e1e5 的 `type` 语义（单文件取证）

取数（未 clone 上游大仓，只按全 sha 只读一个文件）：

```bash
timeout 60 curl -sSL \
  https://raw.githubusercontent.com/QuantumNous/new-api/185e1e51a0110b09098f466cebbdf4633cea2855/middleware/utils.go \
  -o /tmp/up185_utils.go        # 55 行，rc=0
timeout 60 curl -sS https://api.github.com/repos/QuantumNous/new-api/commits/185e1e51... \
  # -> sha 185e1e51a0110b09098f466cebbdf4633cea2855 / 2026-11-22T13:52:10Z
  #    "chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库"
```

上游本地拒绝的唯一生产点 `middleware/utils.go:14-36`：

```go
func abortWithOpenAiMessage(c *gin.Context, statusCode int, message string, code ...types.ErrorCode) {
	codeStr := ""
	if len(code) > 0 {
		codeStr = string(code[0])
	}
	...
	c.JSON(statusCode, gin.H{
		"error": gin.H{
			"message": common.MessageWithRequestId(message, c.GetString(common.RequestIdKey)),
			"type":    "new_api_error",
			"code":    codeStr,
		},
	})
```

可推出的**只与本刀相关**的语义：上游 `type` 是**无条件字面量**，任何本地拒绝都不可能缺该键；`code` 同样恒在（无 code 时为 `""`）。因此"`error.type` 键恒在"是与上游共同的契约，"键可缺失"是本地实现偏离（1744 §2.3 最后两行）。

**值域不在本刀范围**：上游是单一 `new_api_error` + `code` 承载码位，本地是 OpenAI 式细分 taxonomy。1744 §2.3 D1 把这条列为"须用户签字的偏离"，本刀**只补键、不迁移值域**（§6.2 登记）。

---

## 4. 窄修（只补 `type`，值取现行本地域）

### 4.1 取值依据（"无既有对应值则停报 PARTIAL"的核对过程）

| 点 | 候选值（现行本地域） | 证据 | 采纳 |
|---|---|---|---|
| P1（502 传输异常） | `api_error` | ① 同文件 `src/index.js:7407`（`handleCompletions`）与 `:7469`（`handleResponses`）对**同类** `fetch` 异常 502 已用 `'api_error'`；② `src/channels/common.js:312-321 errorTypeForStatus`：`s >= 500 → 'api_error'`；③ `src/relay/pipeline.js:65-93` 上游非 2xx 兜底体亦为 `type:'api_error'` | ✅ `api_error` |
| P2（404 未知路径） | `not_found_error` | ① `errorTypeForStatus(404) → 'not_found_error'`；② `src/anthropic.js:31 ERR.NOT_FOUND = 'not_found_error'`；③ `src/protocol_convert.js:1360` 404 映射、`src/channels/{azure,common,bedrock,ollama}.js` 404 映射均为该值；④ 1451 已在 `tests/backtest.py:2360` 断言 Anthropic 线未知模型 `type == 'not_found_error'` | ✅ `not_found_error` |

两值都是本地域内**已被多处生产点使用**的既有值，且与状态码一一对应 → **无需发明新值，不需要 PARTIAL**。

顺带说明形状事实（本刀**不改**）：P2 的兜底位于 `handleV1` 函数级，对任何已鉴权但未匹配分派的路径/方法返回 OpenAI 形 `{error:{…}}`——即便客户端用的是 Anthropic 头也一样（`isMessages` 仅在 `path === '/v1/messages'` 时为真）。这是既有的跨线形状不一致（1744 §2.3 "嵌套层级"），本刀只补 `type` 键；取 `not_found_error` 的好处是它同时是 Anthropic taxonomy 的合法值，将来若把该兜底改成 `anthropicError`，值不需要再变。

### 4.2 实际 diff（`src/index.js`，+10/−2，仅实参与注释）

```diff
@@ -6675,7 +6675,12 @@ async function handleV1(request, env, path, url, requestId = '', authOverride =
         error: out.errorText || rr.errorText || 'upstream error',
       });
-      return relayErrorEnvelope(rr.errorText || 'upstream error', undefined, 502, headers);
+      // GAP-035 type presence: a transport failure is a local 5xx fault, so it
+      // uses the same existing domain value as the other two `api_error` 502
+      // sites (handleCompletions/handleResponses) and as
+      // `errorTypeForStatus(>=500)` — never `undefined`, which JSON.stringify
+      // drops and leaves clients without an `error.type` key.
+      return relayErrorEnvelope(rr.errorText || 'upstream error', 'api_error', 502, headers);
@@ -6761,7 +6766,10 @@ async function handleV1(request, env, path, url, requestId = '', authOverride =
-  return relayErrorEnvelope('not found', undefined, 404, headers);
+  // GAP-035 type presence: unknown relay path. 404 already has a local domain
+  // value (`src/channels/common.js:errorTypeForStatus`), so reuse it instead of
+  // passing `undefined` (which JSON.stringify drops).
+  return relayErrorEnvelope('not found', 'not_found_error', 404, headers);
```

改后行号：`src/index.js:6683`（502）、`src/index.js:6772`（404）。

**未动项自证**（`git diff --name-only` = `src/index.js`）：`message`/`code`/`request_id`/message 后缀/状态码/headers/外壳层级全部原样；`relayErrorEnvelope` 本体未动；其余 16 处调用未动。

---

## 5. 后绿

### 5.1 红测转绿（同一文件、同一断言、零改动）

```
ok 1 - 404 unknown relay path keeps error.type (was dropped as undefined)
ok 2 - 502 upstream transport failure keeps error.type (was dropped as undefined)
ok 3 - 502 unparsable upstream body keeps error.type
ok 4 - 401 missing key still carries invalid_request_error
ok 5 - 400 unknown model still carries invalid_request_error
ok 6 - no relayErrorEnvelope call site passes undefined/empty type

6/6 passed
```

改后 404/502 实测 body（同探针，rid 折叠）：

```
404 {"error":{"message":"not found (request id: <rid>)","type":"not_found_error","request_id":"<rid>"}}
502 {"error":{"message":"upstream error: network down (request id: <rid>)","type":"api_error","request_id":"<rid>"}}
502 {"error":{"message":"upstream error: upstream error: invalid json (request id: <rid>)","type":"api_error","request_id":"<rid>"}}
```

### 5.2 既有错误体断言：全量 `test:unit` 改前/改后 rc 逐段对照

口径：把 `package.json` 的 `scripts['test:unit']`（141 个 `&&` 段，含 `node --test` 与 `python3 tests/test_gap057_route_diff.py`）逐段单跑，记录 rc，分别在我树枝（改前 = stash `src/index.js`）与改后各跑一遍。

| 运行 | 段数 | rc=0 | rc≠0 |
|---|---|---|---|
| 改前（`e43bcab` + 新测文件，src 未改） | 141 | 140 | 1（段 #115） |
| 改后（本树枝） | 141 | 140 | 1（段 #115） |

```
$ diff <(awk '{print $1,$2}' /tmp/unit_before.txt) <(awk '{print $1,$2}' /tmp/unit_after.txt)
（无输出）

段 #115 rc=2 :: node tests/test_subscription_payment.mjs
  FATAL :: TypeError: fetch failed
  at async http (file:///.../tests/test_subscription_payment.mjs:139:11)
  （== target http://127.0.0.1:8787 → 需 live base，改前即失败）
```

⟹ **FAIL 名单 diff 0 新增**；唯一非零段是环境性失败（需要 `http://127.0.0.1:8787` 的 `wrangler dev` + 种子），与 `type` 无关且改前改后同段同因。

### 5.3 链上相关步单跑 rc 对照（relay/错误体所在链）

| 套件 | 覆盖 | rc |
|---|---|---|
| `test_gap054_relay_pipeline.mjs` | relay 管线 / `relayJsonError` / 上游透传体 | 0（13/13） |
| `test_gap035_model_whitelist.mjs` | GAP-035 门禁（MJ/14 入口） | 0（47/47） |
| `test_completions.mjs` / `test_embeddings.mjs` / `test_moderations.mjs` / `test_rerank.mjs` / `test_audio.mjs` | 单协议壳 C（`relayJsonError`） | 0（35/22/26/22/26 passed） |
| `test_gemini.mjs` | E 家族 Gemini 壳 | 0（36 passed） |
| `test_sse.mjs` | GAP-035 流式终帧 `type/request_id` 契约 | 0（13 passed） |
| `test_playground.mjs` | `authOverride` 401 `authentication_error` | 0（18 passed） |
| `test_model_endpoint.mjs` | 模型目录 200 形（与上游一致的那条） | 0（15 passed） |
| `test_images.mjs` / `test_log_export.mjs` | C 家族 fail-closed / message 后缀格式 | 0（31 / 59 passed） |
| `test_channel_common.mjs` | `errorTypeForStatus` 映射（本刀取值的依据） | 0（17 passed） |
| `test_responses_compaction.mjs` | Responses 线 502 `api_error` 邻域 | 0（7 passed） |

### 5.4 1451 系（`tests/backtest.py`）状态 —— 诚实登记

- **未执行**：`--mode local` 需要本地 `wrangler dev` + 本地 D1 + 种子（`reports/newapi-gap035-shell-decisionpack-20261202.md:5.1` 同样未跑），本环境无 live base；`tests/backtest_gap035_whitelist_e2e.py` / `backtest_gap035_relay_realkey_e2e.py` 亦需 `BASE`，同样未跑。
- **可静态自证**：`git diff --name-only` 仅 `src/index.js`（+ 新增测试文件），1451 系断言 **0 行改动**；且本刀只改 404/502 两个此前**没有 `type` 键**的响应，1451 现有断言里没有任何一条断言这两个响应的 body 形状（`grep -n "'not found'" tests/backtest.py` 命中的是上游桩的响应体，不是本地壳断言）。
- 因此"FAIL 名单 diff 0 新增"在可执行范围内由 §5.2 的 141 段全量对照给出；1451 的结论受 live base 缺失限制，**不宣称**已跑绿。

---

## 6. 观测与跳过登记

### 6.1 观测到但**未修**：`"type": ""`（空串，键在值非法）

- 位置：`src/index.js:6136` `relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403)`（Anthropic 线取 `permission_error`，OpenAI 线取 `''`）。
- 实测（本刀探针，`users.status=2` + 合法 key）：`403 {"error":{"message":"user disabled (request id: <rid>)","type":"","request_id":"<rid>"}}`。
- 不修理由：**键存在**，不属于"缺失字段"；把它改成某个值即**改动 `type` 值域/取值**，超出本刀边界（本刀禁止"改 type 值域"）。它是 1744 未列出的**同族但不同类型**的缺陷（空串 vs 缺失），若要修需单独裁决取值（`permission_error`？`authentication_error`？）——属须用户/后续 lane 决定项。
- 建议：留在 1744 重开触发器清单里（"有付费方按 `error.type` 投诉"），或另开一刀；本刀不动。

### 6.2 1744 包内须用户决策 → 本刀跳过（不擅自决定）

| 决策项 | 出处 | 本刀动作 |
|---|---|---|
| A / B / 暂缓 | 1744 §4.4 三选框 | 跳过；本刀不预判、不勾选、不代写理由 |
| D1 `type` 值域（本地 taxonomy vs 上游 `new_api_error`） | §4.1.1 D1、§2.3 | 跳过：**只补键，不迁移值域**；本刀通篇没有把任何 `type` 改成 `new_api_error` |
| D2 body `request_id` | §4.1.1 D2 | 跳过：C 家族仍无 `request_id`，本刀未加 |
| D3 配额 429 / chat 上游错误 200 | §4.1.1 D3、§3.3 | 跳过：状态码策略一字节不动；本刀未改任何状态码（含 502 仍是 502、404 仍是 404） |
| B 的 L1-L6 / 计费口径 | §4.2、§3.3 | 跳过 |

---

## 7. 分支、切点与自证

### 7.1 切点复核（push 前的 `ls-remote`）

```
e43bcab1a10ff58e1e81d59b5e26d57dd2edf5ee	refs/heads/migration/colab-20261126
3705fdde81c7e158776239d48a16e0dd46d6c587	refs/heads/migration/gap035-shell-decisionpack-20261202
```

- 切点 = `e43bcab`（取树时主头，实测与 `ls-remote` 一致）。
- 1744 包基座是 `d9055f3`；`e43bcab` 已含 1744 之后的合并（含 GAP-030 自足化），1749 合并在跑属并行 lane，本刀**未触碰**其文件面。
- 本分支只推 `migration/gap035-typefix-20261202`，**不合主头**（合并串行 + 035 本体待用户 A/B）。

### 7.2 提交序列

1. `chore(gap035-typefix): 开工自证 ... base=e43bcab`（`reports/newapi-gap035-typefix-20261202-startup.md`）
2. 红测（`tests/test_gap035_type_field.mjs`，先红后绿同文件）
3. 窄修（`src/index.js` +10/−2）
4. 本报告

### 7.3 复现

```bash
git clone --depth 1 --filter=tree:0 --no-checkout --single-branch \
  --branch migration/colab-20261126 https://github.com/stickland1101/newapi.git gap035-typefix
cd gap035-typefix && git sparse-checkout set src tests reports public scripts && git checkout
git log -1 --format=%H            # e43bcab...

# 红（在未含窄修提交的树上）：
node tests/test_gap035_type_field.mjs     # 期望 4 fail / 2 pass
# 绿（本分支 HEAD）：
node tests/test_gap035_type_field.mjs     # 期望 6/6
# 全量单测（无需 live base，除 test_subscription_payment.mjs 需 BASE）
npm run test:unit 2>&1 | tail -40
```

上游单文件取证：

```bash
curl -sSL https://raw.githubusercontent.com/QuantumNous/new-api/185e1e51a0110b09098f466cebbdf4633cea2855/middleware/utils.go | sed -n '14,36p'
```

---

## 8. 覆盖边界（诚实清单）

| 项 | 状态 |
|---|---|
| `type` 缺失两点定位 | ✅ `e43bcab` 树 `grep` 全量核对 + in-process 实跑复现（非纸面推断） |
| 红 | ✅ 4 fail（#10/#19/#20 + 静态守卫），字面 body 贴出 |
| 绿 | ✅ 6/6；同文件同断言，零断言弱化 |
| 既有断言 | ✅ `test:unit` 141 段 rc 逐段 diff 0；⚠️ 1451 `backtest.py` **未跑**（需 live base），只做了"0 行改动"静态自证 |
| 上游 `type` 语义 | ✅ 单文件 `middleware/utils.go` @185e1e5（全 sha + commits API 复核主体）；**未** clone 上游仓、未在上游进程实跑 |
| 值域不变 | ✅ 未改任何既有 `type` 取值；仅两处新增取值，且取自本地既有映射 |
| D1/DB 一致性 | ❌ 不宣称：全部用 `tests/fake_d1_node_sqlite.mjs`（node:sqlite），与生产 D1 的差异不在本刀范围 |
| 真实上游 | ❌ 不宣称：`globalThis.fetch` 全部为桩 |
| 1744 A/B 裁定 | ❌ 不裁定（§6.2） |
| `type: ""` 空串点 | ❌ 未修，仅登记（§6.1） |
| 新测是否接入 `npm run test:unit` | ⚠️ **本刀未改 `package.json`**（保持变更面只含 `src/index.js` + `tests/` + `reports/`，避开 1749 并行合并对同一文件的冲突）。接入方式为一行追加：`... && node tests/test_gap035_type_field.mjs`；不接入时需手动跑（§7.3） |
| 分支/合并 | ✅ 只推分支；未合主头；1749 合并面未触碰 |

NEWAPI-GAP035-TYPEFIX-DONE
