# NQ-03 · Claude `input_schema` 顶层 `oneOf/anyOf/allOf` 扁平化（G5 / A 表第 3 条）

- 分支：`migration/nq03-schema-flatten-20261201`（从基线 `migration/colab-20261126` = **`2f29f2d`** 切出，只推分支）
- 来源规格：`migration/drift-nextqueue-20261201 @ a581d40` → `reports/newapi-nextqueue-20261201.md` §2 **G5**（本报告按该行 ①–⑥ 逐列交付；不含 `endpoint_type.go` 类改动，本条只做 `input_schema`）
- 上游对齐目标：`QuantumNous/new-api` 钉死 `04dfcbb`，变更 commit **`5ff8157dd2`** = `relaykit/relayconvert/internal/shared/claude/schema.go`（+164/−10）与 `schema_test.go`（+63）
- 改动面：`src/protocol_convert.js`（+113/−1）+ 新增 `tests/test_schema_flatten.mjs`（新文件，未入链）
- **未**改 `package.json:11`（证明见 §6）、未改 `src/anthropic.js` / `src/gemini.js`、无新端点、无新 option、无改价、无错误体变更
- marker 见文末

---

## 1. 上游规格取数（只读、无 clone）

| # | 手段 | 实测 |
|---|---|---|
| 1 | `curl raw.githubusercontent.com/QuantumNous/new-api/5ff8157dd2/relaykit/relayconvert/internal/shared/claude/schema.go` | HTTP **200**，6276 B；实读 `FunctionParametersToInputSchema` 与 `flattenTopLevelUnion` |
| 2 | 同 commit `.../claude/schema_test.go` | HTTP **200**，2825 B；5 条表驱动用例即为语义金标准 |
| 3 | 本机基线静态盘点（`2f29f2d`） | `grep -rn "oneOf" src/ \| wc -l` → **0**；`anyOf`/`allOf` 同 0；`grep -rn "input_schema" src/` → 仅 `src/protocol_convert.js:289`（写出）与 `:317`（回读）两处**直传** |

- 未 clone 上游仓库，未新增第二个 clone；仅上述 2 个 raw 单文件 GET（与漂移审计同口径）。
- 我方仓库只用一个工作树 `/tmp/nq03-work`（`git worktree add` 复用同一 `.git` 对象库，**不是**第二个 clone、无 fetch），因为 `/work/newapi` 当时被并行 lane `migration/nq02-responses-anthropic-20261201` 占用检出。

## 2. 上游语义（逐条落到实现）

`flattenTopLevelUnion` 只在 **顶层** 出现 `oneOf/anyOf/allOf` 时改写；嵌套层原样保留。规则：

1. `properties` 合并顺序：顶层先，然后按 `oneOf → anyOf → allOf` 的存在顺序，逐分支按数组序；同名属性若 schema 深度不等 → 变成 `{anyOf:[…distinct…]}`，等价 schema 去重（**与键序/空白无关**，比较的是解码后结构）。
2. `required` = 顶层 `required` ∪ 逐关键字：`oneOf`/`anyOf` 取**分支交集**，`allOf` 取**分支并集**（保持出现顺序、去重）。
3. 删除三个复合关键字，`type` 强制 `"object"`，`properties` 置为合并结果；`required` 合并后为空则整键删除；其余顶层关键字（`description`/`additionalProperties`/…）原样保留。
4. 无复合关键字时**不改写**输入，只补 `type:"object"` / `properties:{}`（缺失或 `null` 时）；非对象入参 → 空对象 schema `{"type":"object","properties":{}}`。

## 3. 实现（唯一生产代码改动点）

`src/protocol_convert.js`：

- 新增纯函数 `flattenTopLevelSchema(parameters)`（`:330`）+ 常量 `SCHEMA_UNION_KEYS`（`:284`）+ 3 个内部小助手（结构比较 `schemaDeepEqual`/`stableStringify`、`required` 归一化）。入参**先深拷贝**再改写，调用方请求体永不被原地修改。
- 调用点替换（`:401`）：

```diff
-      input_schema: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
+      input_schema: flattenTopLevelSchema(fn.parameters),
```

`flattenTopLevelSchema` 自身承担非对象入参 → 空 schema 的分支，故原 `isObj(...)` 三元不再需要。

边界口径（与 1434 报告 ④ 一致）：

- 只改 **chat → Claude 渲染方向**（`chatToolsToAnthropic`，被 `fromChatRequest(WIRE_ANTHROPIC)` 调用，含 Responses→chat→Claude 组合路径）。Claude → chat 反向（`:317` 一带，`anthropicToolsToChat`）**保持直传**，与本条「只做 input_schema 写出侧扁平化」范围一致。
- 未触碰 `src/anthropic.js`（独立 usage/错误体路径）、`src/gemini.js`（Gemini 侧 schema 语义不同）、任何端点/option/计费/错误体代码。

## 4. 逐项扁平化前后对照

对照口径：前 = `2f29f2d` 的直传行为（`input_schema` = 客户端原文）；后 = 本分支 `flattenTopLevelSchema` 输出。表中 1–5 行即上游 `schema_test.go` 的 5 条表驱动用例，6–10 行为本次补充的边界用例。

| # | 输入（`parameters`） | 前（直传） | 后（扁平化） |
|---|---|---|---|
| 1 | `{type:object, properties:{z,a}, required:[z]}`（无复合关键字） | 原样 | **逐字节语义不变**（`properties` 顺序保留，不重排） |
| 2 | 顶层 `oneOf:[{id,name,required:[id,name]},{id,enabled,required:[id,enabled]}]` + `description` + `additionalProperties:false` | `oneOf` 原样进入 Claude 请求 → Claude 400 | `{description, additionalProperties:false, type:"object", properties:{id,name,enabled}, required:["id"]}` |
| 3 | 顶层 `anyOf:[{when:string},{when:integer},{when:"string" 不同拼写}]` | `anyOf` 原样 | `{type:"object", properties:{when:{anyOf:[{type:string},{type:integer}]}}}`（第 3 支等价 → 去重，不成第 3 臂） |
| 4 | 顶层 `required:[mode]` + `allOf:[{a,req:[a]},{b,req:[b,a]}]` | `allOf` 原样 | `required:["mode","a","b"]`，`properties:{mode,a,b}`，`allOf` 删除 |
| 5 | `oneOf` 三分支：`{id,req:[id]}` / `{req:[id]}` / `{type:object}` | `oneOf` 原样 | `{type:"object", properties:{id}}`；`required` 交集为空 → **整键删除** |
| 6 | 顶层 `anyOf`：分支 required `[a,b]` 与 `[a]` | `anyOf` 原样 | `required:["a"]`（交集），两分支属性都保留 |
| 7 | 顶层同时有 `oneOf` 与 `allOf` | 两者原样（Claude 拒绝） | 两者都扁平化并删除；属性 `a,b,c`；`required = [a] ∩ [a,b] ∪ [c] = ["a","c"]` |
| 8 | 嵌套：`properties.value.anyOf`、`items.oneOf`、分支内 `properties.v.oneOf` | 原样 | **原样**（只顶层改写，嵌套一字不动） |
| 9 | `{}` / `{type:null,properties:null}` / `{description:'d'}` / `{properties:'weird'}` | `{}` 等原样 | `{type:"object",properties:{}}` / 同左 / `{description,type,properties:{}}` / `{properties:'weird', type:"object"}`（非空非对象的 `properties` 不臆改） |
| 10 | 非对象：`null` / `undefined` / `[]` / `'x'` / `7` / `true`；以及 `oneOf:[]`、`anyOf:'nope'`、`allOf:[null,3]` | `{type:"object",properties:{}}`（仅 `isObj` 兜底） | 同左空 schema；畸形分支被忽略且不抛异常 |
| 11 | 原地修改检查：深拷贝后改输出 `out.properties.id.type` | —（原样引用客户端对象） | 输入对象与分支对象**均不受影响**（`assert.notEqual` 引用 + 内容回读断言） |

静态证据：`grep -c "oneOf" src/protocol_convert.js` 由基线 **0** → 现 **6**；`grep -rn "oneOf" src/ | wc -l` = **6**（全部落在 `protocol_convert.js`，未扩散到别的模块）。

## 5. 测试结果

### 5.1 新增独立套件 `tests/test_schema_flatten.mjs`（未入链，按边界不开链）

- `node --test tests/test_schema_flatten.mjs` → **17 tests / 17 pass / 0 fail**（含上游 5 条表驱动用例、嵌套不扁平、深拷贝不改原对象、非对象/畸形输入、`fromChatRequest(ANTHROPIC)` 端到端、`Responses → chat → Claude` 组合路径、反向直传不变、静态证据）。
- `node tests/test_schema_flatten.mjs`（非 `--test` 调用）同样全绿，便于后续链 lane 以任一方式接入。

### 5.2 已在链上的回归

- `NODE_PATH=/work/newapi/node_modules node tests/test_protocol_convert.mjs` → `== RESULT: 35 passed, 0 failed ==`（未改任何既有断言）。

### 5.3 全量 `npm run test:unit`（`package.json:11` 原链，一字未改）

环境：本分支工作树起独立 Worker `:8848`（`--persist-to /tmp/nq03/state-8848`，`schema.sql` + `scripts/seed.py(reset=True)` 重新播种）；支付侧用本仓库 `SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs --server`（`RUN_FROM_REPO=1`，即 verifier 也跑本分支代码）现生成的一次性 stub/密钥/独立 D1；`GAP_E2E_BASE=http://127.0.0.1:8848`。

| 运行 | RC | `ok` 条数 | `skip` | `NOT OK` |
|---|---|---|---|---|
| 本分支（终态干净环境） | **0** | **2236** | 3 | **0** |
| 基线 `2f29f2d`（同步重跑，`/tmp/gap035-merge` 工作树 + 独立 `:8850` Worker + 独立 verifier） | **0** | **2236** | 3 | **0** |

- 失败项对照：两轮 `NOT OK` 均为 **0 条**，对称差 **∅**；`ok` 总数 2236 与基线逐数相同。
- 3 条 `skip` 为套件内既有环境跳项（epay 回调 2 条 + `BILLING_E2E_BASE` 未设 1 条），两轮一致，非本轮删/跳套件。
- 关键 suite 原文：`== 71/71 passed, 2 skipped`（订阅/支付）、`== 35/35 passed`（protocol_convert）、`GAP-013 re-audit: 7 passed, 0 failed`、`9 passed, 0 failed`、`== RESULT: 8 passed, 0 failed ==`、`44/44 passed`。
- 过程说明（**环境侧**纠正，未改代码/未改测试/未删断言）：前两轮分别为「stale `PAYMENT_API_BASE`（指向已停止的 stub）→ 支付套件 23 红」与「`:8848` D1 残留 `admin_audit`（上一轮中止留下的 72 行）→ `test_gap032_route_matrix_e2e` 的 `seed demo has no audited operations` 断言失败；`&&` 链因此提前截断」；均以「新 verifier + 重新 `schema.sql`+seed 的干净 `:8848`」重跑消除。终态日志 `/tmp/nq03/chain-final2.log`（RC=0、`ok` 2236、`skip` 3、`NOT OK` 0），基线日志 `/tmp/nq03/chain-base.log`（RC=0、`ok` 2236、`skip` 3、`NOT OK` 0）。

## 6. 未改 `package.json:11` 的证明

```
$ git diff --name-only 2f29f2d -- .        # 分支相对基线的全部落盘改动
reports/newapi-nq03-schema-flatten-20261201.md
src/protocol_convert.js
tests/test_schema_flatten.mjs

$ git diff --name-only 2f29f2d -- package.json | wc -l
0
$ git diff 2f29f2d -- package.json | wc -l
0
$ git show 2f29f2d:package.json | sed -n '11p' | sha256sum
b6e1e6460b18d9e157dd216b447a8666a3eb3a1c44a0fd76fb0955f7a75069f3  -
$ sed -n '11p' package.json | sha256sum
b6e1e6460b18d9e157dd216b447a8666a3eb3a1c44a0fd76fb0955f7a75069f3  -
```

- 新测试文件**未**串入 `test:unit` 单行 `&&` 链（该行一字未动），按 1434 报告要求登记为后续「专门的链 lane」（见 §9）。

## 7. 完整回测（local，基线 1004/1004）

- 命令：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8849`（本分支工作树、独立 Worker `:8849`、独立 `--persist-to /tmp/nq03/state-8849`，`schema.sql` + `seed.py(reset=True)` 播种后 `--no-reseed`）
- 结果：**`==> 1004/1004 passed.`**，RC=**0**，`failed=0 / skipped=0`；JSON `total=1004, passed=1004`（`/tmp/nq03/backtest-mine.json`）。
- 与基线口径一致：基线 `2f29f2d` 的既定回测结果同为 **1004/1004**；本分支 `failed=0`，失败项集合与基线失败项集合均为空集（对称差 ∅），未改 `tests/backtest.py` 任何期望值。
- 逐项对照（未新开基线回测，直接与既有基线产物比对 `pass[].name` 序列）：本分支 `/tmp/nq03/backtest-mine.json` 与 `2f29f2d` 两份既有产物 —— `/tmp/gap035-merge/reports/backtest-local.json`（HEAD=`2f29f2d`）、`/tmp/newapi-postmerge-audit/reports/backtest-local.json`（`2f29f2d` 之上的 doc-only audit 提交 `22dc12d`）—— 三者 `total/passed/failed/skipped` 均为 `1004/1004/0/0`，`pass[].name` **同序逐项完全一致**（`same_names=True`，对称差 0，各 1004 条）。
- 工作树内 `reports/backtest-local.json|.md` 为回测副产物，提交前已还原为基线版本（见 §10）。

## 8. 边界与并行

- 改动面严格锁定 `src/protocol_convert.js` + `tests/**`（新增 1 文件）+ 本报告；无新端点、无新 option 键、无计费/价格改动、无错误体改动、无 `web/**`/`public/**` 改动。
- 并行 lane `conv 1445 / NQ-02`（分支 `migration/nq02-responses-anthropic-20261201`，只动 `tests/`）：**未检出、未提交、未 rebase 该分支**，也未编辑其可能自持的 `tests/test_responses_claude_equiv.mjs` 或任何既有测试文件；本轮唯一新增测试为独立文件 `tests/test_schema_flatten.mjs`，与 NQ-02 无文件重叠。
- 未 force-push、未合 main、未动主迁移分支头；只推 `migration/nq03-schema-flatten-20261201`。
- 未写任何真实密钥/token 到仓库文件、prompt 或本报告；支付 stub 密钥仅存在于进程内环境变量与 verifier 自建的 `/tmp/ie-verify/*` 临时配置，工作树内临时 `.dev.vars` 与 `node_modules` 软链在提交前已删除。

## 9. 后续「专门的链 lane」登记（不在本 lane 做）

- 待办：把 `node --test tests/test_schema_flatten.mjs` 串入 `package.json:11` 的 `test:unit` 链。
- 原因：该行是单行 `&&` 链，改链必须串行单开 lane（与 NQ-02 等并行 lane 会冲突）；本 lane 按边界只登记、不改链。
- 建议插入位置：`node tests/test_protocol_convert.mjs` 之后（同属协议转换面）。

## 10. 提交内容与自检

- 提交仅含 3 个文件：`src/protocol_convert.js`、`tests/test_schema_flatten.mjs`、`reports/newapi-nq03-schema-flatten-20261201.md`。
- 已清理：工作树临时 `.dev.vars`、`node_modules` 软链、回测副产物（`reports/backtest-local.json|.md` 已还原）、`tmp/**` 未纳入提交；测试用 Worker/verifier 进程在提交前停止。

NEWAPI-NQ03-DONE
