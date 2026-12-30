# newapi · NQ-05 / G9 · DeepSeek 渠道声明端点集元数据 · 2026-12-01

- lane id：**NQ-05-endpoint-types**（A 表第 5 条 = 最后一条；来源 1429/1434 `reports/newapi-nextqueue-20261201.md` @ `migration/drift-nextqueue-20261201` `a581d40` §2 G9 + §3 A 表）
- 分支：`migration/nq05-deepseek-endpoints-20261201`，从 `migration/colab-20261126` = **`2f29f2d`** 切出（`git rev-parse HEAD` 实测 `2f29f2d6e080853d21a456a1d92c50a9d7b36461`）
- 未合 main、未 push `migration/colab-20261126`、未 force-push；未触碰 NQ-02/03/04 分支及其文件面
- 报告末行 marker：`NEWAPI-NQ05-DONE`

---

## 0. 一句话结论

按 G9 原文只做**纯元数据表**：`src/channel_types.js` 新增 `endpointTypesForChannelType()` / `defaultEndpointTypeForChannelType()` 与 DeepSeek（type 43 → `['openai','responses','anthropic']`）条目；`src/index.js` 的 `TestChannel` 在**未显式传** `endpoint_type`/`endpoint` 时改用该表推导的**首个**端点，显式参数永远优先。不改路由、计费、错误体、鉴权，不加新端点，不改 `package.json:11`。
新增测试 **10/10** 全绿；指定回归 `test_channel_types` **12/12**、`test_channel_health` **43/43**；隔离 Worker 实测 `GET /api/channel/test/1` 无参 → `endpoint=openai`（= 推断首项）、`?endpoint_type=anthropic|responses` → 参数优先；完整回测 **1004/1004**（RC=0，与 `2f29f2d` 基线同值）。

---

## 1. 规格原文（逐字回读，不凭记忆）

来源：`git show a581d40:reports/newapi-nextqueue-20261201.md`，§2 G9 六列表格原文：

> ### G9 ·（可立）DeepSeek 渠道声明端点集 `{openai, responses, anthropic}`
>
> | 列 | 内容 |
> |---|---|
> | ① | 上游 `51a1ceeaec`：`common/endpoint_type.go:38-44` 新增 `case constant.ChannelTypeDeepSeek` 返回三类端点，供渠道测试/前端按渠道类型推导可选端点。 |
> | ② | **MISSING**。实测：`grep -rn "EndpointType" src/ \| wc -l` → **0**；`grep -rn "endpoint_type" src/` → 仅 `src/index.js:3142,3146`（`TestChannel` 镜像只把 `?endpoint_type=` 当**入参**透传，无按渠道类型推导的表）；`grep -rn "deepseek" src/channel_types.js` → 0（`src/channel_types.js` 只有 `CHANNEL_TYPE_OPENAI=1/ANTHROPIC=14/GEMINI=24/VERTEX=41`，`:39-45`）。 |
> | ③ | **本 PLAN 授权内**。判据：纯**元数据表**增量（渠道类型的可选端点声明），不改路由、不改计费、不改错误体；与上游 `endpoint_type.go` 一一对应，属"对齐上游"最窄形态。 |
> | ④ | 允许 `src/channel_types.js`（新增 `endpointTypesForChannelType()` 纯函数 + DeepSeek 条目）、`src/index.js:3140-3150`（TestChannel 缺参时用推导值，**保持显式 `endpoint_type` 优先**）、`tests/**`；**必须不碰** `src/channel_adapter.js`（转换注册）、`package.json:11`。预估 **2-3 个文件**。 |
> | ⑤ | 无依赖；须排在 G4/G5 之后（G4/G5 验证协议面，G9 只加元数据，避免混淆失败归因）。 |
> | ⑥ | `node --test tests/test_endpoint_types.mjs`（断言：`endpointTypesForChannelType(deepseekId)` 深等于 `['openai','responses','anthropic']`；未知类型 → `[]`；`GET /api/channel/test/:id?model=x` 不带 `endpoint_type` 时行为与推断值一致，带参时以参数为准）；回归 `node tests/test_channel_types.mjs`（现头在链）。 |

§3 A 表第 5 行 + 串行纪律原文：

> | 5 | `NQ-05-endpoint-types` | G9 | `src/channel_types.js` + `src/index.js`(3140-3150) + `tests/**` | 2-3 | 纯元数据表（渠道类型→可选端点），不改路由/计费/错误体；与上游 `endpoint_type.go:38-44` 一一对应。 |
>
> **A 表串行纪律**：`NQ-03`/`NQ-04`/`NQ-05` 均**不得**改 `package.json:11`；若需把新测试文件入链，另开一条**专门的链 lane**（因该行是全仓单行 `&&` 链，必须串行）。`NQ-01`/`NQ-02` 与新链 lane 无冲突，可并行。

### 1.1 上游基线口径（含 prompt 与条文的已知差异）

| 事实 | 取证 |
|---|---|
| 漂移报告钉死上游 `04dfcbb`；本 lane 任务书写"上游钉死基线 `185e1e5`" | 两 ref 均 `raw.githubusercontent.com/QuantumNous/new-api/<ref>/common/endpoint_type.go` 200 实读 |
| `185e1e5` 的 `common/endpoint_type.go`（69 行）**没有** DeepSeek case：`grep -c ChannelTypeDeepSeek` → **0** | 文件已取，逐行读 |
| `04dfcbb`（75 行）与 `51a1ceeaec`（75 行）**逐字相同**（3314 bytes），DeepSeek case 位于 `:38-44`：`OpenAI / OpenAIResponse / Anthropic` | `diff -u` 185e1e5 vs 04dfcbb 仅此 6 行新增；`grep -n` 51a1ceeaec 同行号 |
| DeepSeek 渠道类型 id = **43**（`constant/channel.go:43`，`:184` 名称 "DeepSeek"） | `constant/channel.go` @ `04dfcbb` 实读 |

**结论**：G9 的能力**不在** pinned `185e1e5` 内，而在 `51a1ceeaec`（= `04dfcbb` 已含）内。本 lane 以**报告条文 ①（`51a1ceeaec` / `04dfcbb`）**为准实现；报告里显式标注：prompt 的"钉死 `185e1e5`"指的是漂移审计的对照基线，不是 G9 的引入 ref，二者不冲突，但**不能**据 `185e1e5` 断言"上游已有一一对应表"。未使用 GitHub API（0 次），仅 raw 单文件 + 本机 `git ls-remote`。

### 1.2 开工前现状复核（`2f29f2d` 树，原文）

```text
$ git grep -n "EndpointType" 2f29f2d -- src/ | wc -l
0
$ git grep -n "endpoint_type" 2f29f2d -- src/
2f29f2d:src/index.js:3142:      // Same query surface as upstream TestChannel: ?model=&endpoint_type=
2f29f2d:src/index.js:3146:        || url.searchParams.get('endpoint_type') || '').trim();
$ git grep -in "deepseek" 2f29f2d -- src/channel_types.js | wc -l
0
```

与报告 ② 完全一致 → G9 确为 MISSING，本 lane 是纯增量。

---

## 2. 改动面（`git diff --name-only` 全列）

```text
$ git diff --stat 2f29f2d
 src/channel_types.js | 36 ++++++++++++++++++++++++++++++++++++
 src/index.js         | 11 +++++++++--
 2 files changed, 45 insertions(+), 2 deletions(-)

$ git diff --name-only 2f29f2d      # 含报告提交后
reports/nq05-deepseek-endpoints-20261201.md
src/channel_types.js
src/index.js
tests/test_endpoint_types.mjs
```

### 2.1 `src/channel_types.js`（+36）

| 位置 | 改动 |
|---|---|
| `:38`（新增常量） | `CHANNEL_TYPE_DEEPSEEK = 43`（对齐上游 `constant/channel.go:43`） |
| `:89-103`（新增） | `ENDPOINT_TYPES_BY_CHANNEL_TYPE`（**只含** `43 → ['openai','responses','anthropic']`，双层 `Object.freeze`） |
| `:105-116`（新增） | `endpointTypesForChannelType(type)`：未知/畸形 → `[]`；命中 → **新数组**（调用方不能污染表） |
| `:118-122`（新增） | `defaultEndpointTypeForChannelType(type)`：首项，未声明 → `''`（调用方保留旧默认） |

语义边界（逐条对应上游 `GetEndpointTypesByChannelType` 的 DeepSeek 分支）：

1. 表是**声明**，不是选路：`channelSelectOptions`/`channelSelectPlan`/`isOpenAICompatibleChannelType` **一行未动**；
2. 端点名用上游 wire 名（`openai`/`responses`/`anthropic`），不是 UI 标签；
3. 顺序有语义：首项 = 探针缺省端点，与上游 slice 顺序一致；
4. 表里**没有**的渠道类型一律 `[]`，不猜测、不铺开上游其余 case（G9 边界仅 DeepSeek）；
5. 未加 `deepseek` 模型名分支（上游的 `DeepSeekSearch/Fetch` 工具端点）——不在 G9 条文内，见 §5。

### 2.2 `src/index.js`（+9/−2，均落在 `TestChannel` 段 `:3159-3183`）

| 位置 | 改动 |
|---|---|
| `:54`（import） | 只加 `defaultEndpointTypeForChannelType` |
| `:3162-3167`（单渠道） | `const probeEndpoint = endpoint \|\| defaultEndpointTypeForChannelType(ch.type)`；显式 `?endpoint_type=`/`?endpoint=` **优先** |
| `:3183-3184`（批量） | 每个渠道各自推导（同一 Worker 批次内混合类型也正确） |

`probeChannel()`、`persistChannelTestOutcome()`、错误外壳、状态机、审计、响应字段**全部未改**。对未声明类型推导值为 `''`，`resolveTestEndpoint()` 仍按原逻辑回落 `anthropic/gemini/openai` → **旧行为逐字节不变**（DeepSeek 的首项恰好也是 `openai`，故线上行为同样是零变化；变化的是"这张表存在且可被查询/推导"）。

### 2.3 `tests/test_endpoint_types.mjs`（新增，10 个 `node:test` 用例）

覆盖：type=43 与 `'43'` 深等于三端点且顺序一致；未声明/畸形（`1/14/24/41/999/null/undefined/''/1.5/'abc'/NaN`）→ `[]`；表只有 `'43'` 键；返回副本不可污染；`default…`=首项且未声明为 `''`；缺参 → 推断首项（`resolveTestEndpoint` 三种空值形态）；显式 `openai/responses/anthropic/claude` 全部优先；三个声明端点都能被探针接受（无本地拒绝）；14/24/1/{} 的旧行为不变。

---

## 3. 测试与回测证据

### 3.1 新增测试（实跑）

```text
$ node --test tests/test_endpoint_types.mjs
# tests 10
# pass 10
# fail 0
# cancelled 0
# skipped 0
```

### 3.2 指定回归 + 相邻面

| 命令 | 结果 |
|---|---|
| `node tests/test_channel_types.mjs` | `== RESULT: 12 passed, 0 failed ==` |
| `node tests/test_channel_health.mjs` | `43 passed, 0 failed` |
| `node tests/test_channel_adapter.mjs` | `== RESULT: 16 passed, 0 failed ==` |
| `node tests/test_channel_common.mjs` | `== RESULT: 17 passed, 0 failed ==` |
| `node tests/test_native_channel_adapters.mjs` | `17 passed, 4 failed` —— **既有失败**：同一命令在 `git stash` 掉本 lane 两个 `src/**` 改动后仍为 `17 passed, 4 failed`（失败项为 Bedrock/AWS 凭据与既有 adapter 期望，与本改动无关） |

`npm run test:unit`（134 步 `&&` 链）在 `tests/test_gap023_pat_wiring.mjs` 处中止：`connect ECONNREFUSED 127.0.0.1:8787`——该测试硬编码外部会话的 8787 实例，**本 lane 按纪律不得占用 8787**，且基线同样无法在无 8787 的环境跑完整链。故以"目标测试 + 相邻纯单元 + 完整 1004 回测（覆盖 HTTP 面）"为证据面，见 §5 局限。

### 3.3 隔离 Worker e2e（`TestChannel` 实测，端口 9411/9412）

建一条临时 DeepSeek 渠道（`type:43`，`base_url` 指向本机 Worker，探针 401 是预期：`/v1/chat/completions` 需 API key；本项只验证端点推导与优先级），随后删除：

```text
$ curl -s 'http://127.0.0.1:9411/api/channel/test/1?model=deepseek-chat'                 # 无参
{"ok": false, "endpoint": "openai", "model": "deepseek-chat", "http_status": 401, "local_error": false}
$ curl -s '.../api/channel/test/1?model=deepseek-chat&endpoint_type=anthropic'
{"ok": false, "endpoint": "anthropic", "model": "deepseek-chat", "http_status": 401, "local_error": false}
$ curl -s '.../api/channel/test/1?model=deepseek-chat&endpoint_type=responses'
{"ok": false, "endpoint": "responses", "model": "deepseek-chat", "http_status": 401, "local_error": false}
```

→ 缺参 = 推断首项 `openai`；带参 = 参数优先（`anthropic`/`responses` 均生效）。临时渠道已 `DELETE`（`GET /api/channel/` 复核 `total:0`）后才跑回测，避免污染基线。

### 3.4 完整回测

隔离实例（全新 D1 `/tmp/nq05-state`，`schema.sql` + `scripts/seed.py`；**未**使用 8787/8990/8991/8992，仅 9411/9412）：

```text
$ python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:9411
==> 1004/1004 passed. reports: /work/nq05/repo/reports/backtest-local.json
BACKTEST_RC=0
```

- `PASS` **1004** / `FAIL` **0** / `SKIP` **0** → 与 `2f29f2d` 基线 **1004/1004 同值**，零新增回归。
- 回测生成物 `reports/backtest-local.{json,md}` 已 `git checkout --` 还原，**未纳入提交**。
- 收尾：`kill` wrangler 父/子进程 + `fuser -k 9411/tcp`；实测 `curl http://127.0.0.1:9411/api/status` → `RC=000`，`ss -ltnp | grep 9411` 空 → 端口已释放，`/tmp/nq05-state` 为本 lane 私有。

---

## 4. 未做 / 省略项及原因

| 项 | 状态 | 原因 |
|---|---|---|
| `package.json:11` 入链 | **未做** | 条文 ④ 明令不得改；新测试 `tests/test_endpoint_types.mjs` 目前**未在链**，需另开**专门链 lane** 串行追加（A 表串行纪律原文）。 |
| 上游其余 `endpoint_type.go` case（Anthropic/Gemini/xAI/Sub2API/Codex…） | **未做** | G9 边界只有 DeepSeek 一条；铺开其余类型会改变既有探针缺省行为，超出"最窄形态"授权。 |
| DeepSeek 工具模型名分支（`DeepSeekSearch/Fetch` → tools 端点） | **未做** | 属上游 `GetEndpointTypesByChannelType` 的**模型名**维度，G9 条文只要求按**渠道类型**推导；我方也无对应 tools 探针端点，硬加等于凭空发明端点（禁止项）。 |
| 把端点集暴露到 API 响应/前端 | **未做** | 条文只要求"供渠道测试/前端推导"的**元数据能力**；改响应体属面扩张，且 `tests/backtest.py` 对 `TestChannel` 响应有既有断言，留待前端 lane。 |
| 图片模型前置 `image_generation` | **未做** | 同上，非 G9 条文。 |
| `src/protocol_convert.js` / `src/billing_expr.js` / `src/channel_adapter.js` / 鉴权面 / 错误体 | **未碰** | 本 lane 禁止项与 NQ-02/03/04 文件面。 |

---

## 5. 局限

1. **e2e 只验证 `endpoint` 字段与优先级**：临时渠道 `base_url` 指向本机 Worker（SSRF 关闭的隔离实例），探针返回 401，未证明 DeepSeek 上游真实可用；这不是本 lane 的目标（纯元数据），但也不构成上游连通性证据。
2. **`npm run test:unit` 全链未跑绿**：链中 `test_gap023_pat_wiring.mjs` 等硬编码 8787 外部实例，按取数纪律不能占用；本 lane 用目标测试 + 相邻纯单元 + 1004 完整回测替代，已在 §3.2 写明。
3. **表只覆盖 DeepSeek**：`endpointTypesForChannelType()` 对 14/24 等返回 `[]`，探针仍然按 `resolveTestEndpoint()` 的旧逻辑（anthropic/gemini）工作；这是**刻意**保持旧行为，不是遗漏（见 §4）。若后续 lane 要统一所有类型，需要逐类型对账并回归 `test_channel_health`。
4. **上游对照以 raw 单文件为限**：只取了 `common/endpoint_type.go`、`constant/channel.go`、`common/endpoint_type.go`@`51a1ceeaec`；未 clone 上游、未调 GitHub API，`GetAdvancedCustomPreset` 等被调用函数未展开。
5. **`04dfcbb` 与 `51a1ceeaec` 的 `endpoint_type.go` 逐字相同**，故本 lane 无法区分"G9 由哪一个 commit 首次引入"；按报告的 ① 记 `51a1ceeaec`，并注明 `04dfcbb` 已含。

NEWAPI-NQ05-DONE
