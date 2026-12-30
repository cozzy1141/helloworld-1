# newapi · NQ-02 ⑥ · `reasoning.effort` → Anthropic `thinking.budget_tokens`（请求侧落地）· 2026-12-01

- lane id：**NQ02-REASONING-EFFORT**（实施 lane，跑在 Colab 租约内；只推分支，不合主头）
- 分支：`migration/nq02-reasoning-effort-20261201`，从主头 `migration/colab-20261126 @ a807c0ae22e474f18d6dbde7580e7e621dd8d42f` 切出
- 用户拍板：**2026-12-01 12:57 CST 主 chat** —— 「NQ02-⑥ `reasoning.effort`：放 think budget」（请求侧 `reasoning.effort` → `thinking.budget_tokens`）。本 lane 只按这一条拍板实施，不代拍其它事项
- 改动文件面：`src/protocol_convert.js`（+53/−0）、`tests/test_reasoning_effort.mjs`（新，24 断言）、本报告
- 报告末行 marker：`NEWAPI-NQ02-REASONING-EFFORT-PARTIAL`（PARTIAL 的两个待确认项见 §10，均为**映射/请求体口径**，非代码缺口；代码与门禁已完成）

---

## 0. 一句话结论

canonical chat 现在解析 `reasoning.effort`，Anthropic 渲染侧把它落成 `thinking: {type:"enabled", budget_tokens:N}`；映射**不是自造**——上游 `QuantumNous/new-api @185e1e51a011` 的 `relaykit/relayconvert/reasoning/claude.go` 没有固定 token 表，而是按 `effort → 百分比 × max_tokens`（minimal 5 / low 20 / medium 50 / high 80 / xhigh|max 95），再夹 `≥1024`、`<max_tokens`，`max_tokens ≤ 1024` 时抬到 1280；本 lane 逐值照抄该函数并注明行号。
未传 / `none` / 未知 effort 一律**不引入 thinking**，请求体逐字节与改动前一致（实测 `anthropic keys` 仍为 `["max_tokens","messages","model"]`）。
新测试 24/24 绿；`test:unit` 链上与基线 `a807c0ae` 的**失败项完全一致**（30/30，全部为既有环境依赖，见 §5）；完整回测 **1004/1004**（与基线同值）。

### 0.1 改动前后实测（同一脚本，两棵树）

```text
### /work/nq02e-baseline  (a807c0ae, 改动前)
  canonical chat.reasoning = undefined
  anthropic.thinking       = undefined
  anthropic.max_tokens     = 4096
  anthropic keys           = ["max_tokens","messages","model"]
  usageToChat(claude w/ thinking_tokens 40, output 100) = {"reasoning_tokens":0} completion= 100
  usageFromChat(->claude)  = {"input_tokens":10,"output_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}

### /work/nq02-effort-20261201  (本 lane)
  canonical chat.reasoning = {"effort":"high"}
  anthropic.thinking       = {"type":"enabled","budget_tokens":3276}
  anthropic.max_tokens     = 4096
  anthropic keys           = ["max_tokens","messages","model","thinking"]
  usageToChat(claude w/ thinking_tokens 40, output 100) = {"reasoning_tokens":0} completion= 100
  usageFromChat(->claude)  = {"input_tokens":10,"output_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}
```

输入都是 `toChatRequest(WIRE_RESPONSES, {input:'hi', max_output_tokens:4096, reasoning:{effort:'high'}})` → `fromChatRequest(WIRE_ANTHROPIC, …)`，即 `src/index.js:7331` 与注册表 `converterFor()` 走的同一条链路。
读法：只有 **reasoning / thinking 两行变**；usage 两行逐字节相同（请求侧改动不触碰用量与结算）。

---

## 1. 事实基础回读（先读报告，不凭记忆）

### 1.1 1495（`migration/nq02-fail-triage-20261201 @ 2977a4dd`）§3.2-2.4 原文

（原文 `reports/nq02-fail-triage-20261201.md:226`，表 2.4 行）

> | 2.4 | `reasoning:{effort}` | **FAIL** | `:67` `ApplyReasoning(..., crossProtocol=true)` 写 `req.Thinking` | 直接丢弃（`protocol_convert.js` 无 `reasoning` 输入字段，`grep -c reasoning` 仅命中 usage 计数） | 需要推理的请求拿不到 thinking（能力缺口，非格式错） |

（原文 `:245`）

> → 不仅是「没有落到 Claude」，而是**canonical chat 层就丢弃**，且没有任何 `effort → budget_tokens` 映射。**裁决 USER-DECISION**：需用户先拍板三件事，才能立实施 lane——(a) 是否引入 `thinking`（请求体新增协议可见字段）；(b) `effort` 等级 → `budget_tokens` 的映射表；(c) 由此产生的 thinking token 计费口径（现在 `output_tokens` 已含推理 token，见 NQ-04 §0/§6，改动会影响结算断言）。本 lane 不代拍。

三件事的处置：**(a)** 已拍板（放 think budget）；**(b)** 本 lane 取上游派生表（§3），并把「百分比派生 vs 固定 token 数」标为待确认（§10 M1）；**(c)** 不涉及——本 lane 不改任何结算代码/口径，核对清单见 §7。

### 1.2 防错配复核（1495 已明确）

NQ-04（`351c5a88`）是**响应/用量读取侧**（`output_tokens_details.thinking_tokens → reasoning_tokens`）；本条是**请求侧** `reasoning.effort → thinking`。本 lane **未改** `src/billing_expr.js`（`git diff` 里只有 `src/protocol_convert.js`），NQ-04 的 12 条断言照旧全绿（§7）。

### 1.3 上游无覆盖关系

`grep -rn "reasoning" src/protocol_convert.js` 在 `a807c0ae` 上只命中 usage 读数（`:96/:98/:104/:120/:139/:155/:169/:192/:201`），**没有任何 `reasoning` 输入字段**；`grep -rn "effort" src/` 只命中 `src/model_limit.js:57`（模型白名单关键字），与协议转换无关 —— 与 1495 一致。

---

## 2. 上游对照（`QuantumNous/new-api @185e1e51a011`，只取对应文件）

### 2.1 取数方式（未用 `--filter=blob:none`，未 clone 全仓，未 `fetch --all`）

```text
$ git clone --depth 1 --filter=tree:0 --sparse --no-checkout --single-branch --branch main \
    https://github.com/QuantumNous/new-api.git /work/upstream-nq02-effort
$ git fetch --depth 1 --filter=tree:0 origin 185e1e51a0110b09098f466cebbdf4633cea2855
  # 短 sha 185e1e5 不能直接 want（fatal: couldn't find remote ref 185e1e5），
  # 经 GitHub API 解析出全 sha 后再单 commit 取，仍然 depth 1 + tree:0
$ git switch --detach 185e1e51a0110b09098f466cebbdf4633cea2855
$ git sparse-checkout set relay relaykit        # 只落这两棵子树
$ git log --oneline -1
185e1e5 chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库
$ du -sh /work/upstream-nq02-effort
7.9M
```

### 2.2 结论：上游**没有** `effort → 固定 budget_tokens` 映射表，只有「百分比 × max_tokens」派生

```text
$ grep -rn "EffortToBudget\|BudgetFromEffort\|effortBudget" --include=*.go . | wc -l
0
$ grep -rn "budget_tokens\|BudgetTokens" --include=*.go . | wc -l
133      # 全部是读写 thinking.budget_tokens 的字段/配置/测试，无 effort 数值表
$ grep -rn "func EffortFromBudget" --include=*.go . | wc -l
1        # 反向映射 budget → effort（不是本 lane 需要的方向）
```

上游实际口径（逐行原文）：

| 位置（@185e1e5） | 事实 |
|---|---|
| `relaykit/relayconvert/reasoning/claude.go:476-497` `effortPercentage()` | `minimal 5` / `low 20` / `medium 50` / `high 80` / `xhigh, max 95`；空 effort 走 fallback：`adapterBudgetPercentage*100`（`<=0 → 80`，`>=100 → 99`） |
| `claude.go:345-349`（manual 分支，无显式 budget 时） | `budget = max(int(max_tokens)*percentage/100, 1024)`；`if budget >= max_tokens → budget = max_tokens-1` |
| `claude.go:303-322` | `max_tokens == nil || *max_tokens <= 1024` → 抬到 `1280`（有显式 budget 时取 `max(1280, budget+1)`），并出 `claude_max_tokens_raised` 诊断 |
| `claude.go:326-331` | 有显式 `budget_tokens` 时 `budget = max(requested,1024)` 且 `< max_tokens`（本 lane 无显式 budget，不适用） |
| `claude.go:388-391` | 渲染 `&dto.Thinking{Type:"enabled", BudgetTokens:&budget}` —— 与我方落点同形 |
| `relaykit/dto/claude.go:529` | `BudgetTokens *int \`json:"budget_tokens,omitempty"\`` |
| `intent.go:674-687` `EffortFromBudget()` | 反向：`0→none`、`<0→high`、`≤1024→low`、`≤8192→medium`、`else high`（记录备查，本 lane 未用） |

### 2.3 上游还有 adaptive / between_tools 等 thinking 形态

`claude.go` 的 `ClaudeRender` 依模型能力表在 `enabled`（manual budget）/ `adaptive` / `disabled` / `between_tools` 之间选择，并对采样参数做 `strictSampling` 清理。**本 lane 只实现 manual `enabled + budget_tokens`**（用户拍板的就是「放 think budget」），不引入 adaptive/between_tools、不改 temperature/top_p 行为 —— 列入不含项（§9）。

---

## 3. 映射表全文 + 每值来源

实现位置：`src/protocol_convert.js` 新块 `THINKING_EFFORT_PERCENT` / `THINKING_MIN_BUDGET_TOKENS` / `THINKING_RAISED_MAX_TOKENS` + `anthropicThinkingForEffort()`。**每个数字都不是本 lane 编的**：百分比来自 `claude.go:476-497`，`1024` 来自 `claude.go:347`（Anthropic 官方最小 budget，上游注释亦如此写），`1280` 来自 `claude.go:306`，`budget < max_tokens` 来自 `claude.go:348`。

| `reasoning.effort` | 上游百分比（出处 `claude.go:478-489`） | `max_tokens=4096` 时 `budget_tokens` | `max_tokens=8192` 时 | 在本条范围内？ |
|---|---|---|---|---|
| `minimal` | 5% | **1024**（204 → 1024 下限） | 1024（409 → 下限） | 范围外，但上游表内有 → 顺带支持 |
| `low` | 20% | **1024**（819 → 1024 下限） | **1638** | 是（三档之一） |
| `medium` | 50% | **2048** | **4096** | 是（三档之一） |
| `high` | 80% | **3276** | **6553** | 是（三档之一） |
| `xhigh` | 95% | **3891** | **7782** | 范围外，上游表内有 → 顺带支持 |
| `max` | 95% | **3891** | **7782** | 范围外，上游表内有 → 顺带支持 |
| `none` | — | **不引入 thinking**（用户拍板「另有 none 时不引入 thinking」；上游 `ModeDisabled`/`effort none` 同理） | 同左 | 是 |
| 未传 `reasoning` / `reasoning` 无 `effort` / 非字符串 / 未知值（如 `extreme`） | — | **不引入 thinking**，请求体与改动前逐字节相同（不 4xx、不猜值） | 同左 | 是 |

夹逼规则（照抄 `claude.go:303-349`）：

```text
cap    = max_tokens（缺省时 fromChatRequest 已补 4096）
if cap <= 1024            → cap = 1280                    # claude.go:306
budget = max(trunc(cap * pct / 100), 1024)                # claude.go:347
if budget >= cap          → budget = cap - 1              # claude.go:348
输出的 out.max_tokens = cap；out.thinking = {type:"enabled", budget_tokens: budget}
```

逐值来源（不谎称来自上游的部分，这里没有）：

- 百分比 5/20/50/80/95：**上游值**，`claude.go:478-489`。
- 1024 下限：**上游值**，`claude.go:347`（同时是 Anthropic `budget_tokens` 的最小值）。
- 1280 抬升：**上游值**，`claude.go:306`。
- `budget < max_tokens`：**上游值**，`claude.go:348`。
- **唯一与上游不同的一处**：上游在「effort 为空」时用 `adapterBudgetPercentage`（默认 0.8 → 80%）兜底；我方**不兜底**（空 = 不开 thinking），因为 chat 层没有这个 adapter 配置项，擅自加 80% 会改变「没请求推理」的既有行为 → 记为待确认 M1。

---

## 4. 改动文件清单

```text
$ git diff --stat
 src/protocol_convert.js | 53 +++++++++++++++++++++++++++++++++++++++++++++++++
 1 file changed, 53 insertions(+)
$ git status --short
 M src/protocol_convert.js
?? tests/test_reasoning_effort.mjs
```

| 文件 | 改动 |
|---|---|
| `src/protocol_convert.js` | ① 新增 `reasoning.effort → budget_tokens` 表与两个内部函数（53 行，含出处注释）；② `toChatRequest(WIRE_RESPONSES)` 保留 `reasoning.effort` 到 canonical chat（+5 行）；③ `fromChatRequest(WIRE_ANTHROPIC)` 渲染 `out.thinking` 并在需要时抬 `out.max_tokens`（+6 行） |
| `tests/test_reasoning_effort.mjs` | 新增 24 条断言（三档 + `none` + 未传 + 未知值 + 大小写 + 完整上游表 + max_tokens 夹逼/抬升 + 不改变 caller body + Responses/OpenAI 两条链路 + 注册表 `conversionFor()` 实走链路 + Gemini/OpenAI 目标不受影响） |
| `reports/nq02-reasoning-effort-20261201.md` | 本报告 |

未改：`package.json`（`:11` 一字未动）、`wrangler.toml`、`schema.sql`、`src/billing_expr.js`、`src/model_pricing.js`、`src/channels/**`、`src/index.js`、任何既有测试的期望值。
未碰：NQ02-③（`parallel_tool_calls`，1553 在跑）、④（`input_file`）、⑤（首条 assistant 前补 user）的代码面；`tests/test_protocol_convert.mjs` 未改。

---

## 5. 测试结果

### 5.1 新测试（不入链，显式实跑）

```text
$ node tests/test_reasoning_effort.mjs
24 passed, 0 failed        (RC=0)
```

覆盖点：`low/medium/high` 三档各自的 budget 值；`none`；未传 effort（`anthropic keys` 仍为 `["max_tokens","messages","model"]`）；`reasoning` 无 effort；未知值 / 非字符串 / `''`；大小写与空白；`minimal/xhigh/max`（上游表内）；`max_tokens=2000/1025/1280/500/max_completion_tokens=8192` 的夹逼与抬升；caller body 不被改写；`toChatRequest(RESPONSES)` 保留 effort；Responses→Anthropic 与 OpenAI→Anthropic 两条链路；`conversionFor(openai, 14)` 注册表实走链路；Gemini/OpenAI 目标不新增任何 thinking 字段。

### 5.2 受影响既有套件

```text
$ node tests/test_protocol_convert.mjs
== RESULT: 35 passed, 0 failed ==
```

### 5.3 `test:unit` 全链与**基线同跑对照**

环境：仓库既有 `node_modules` 只读复用（`NODE_PATH=/work/newapi/node_modules` + 软链，未改 `package-lock.json`）；隔离实例 `127.0.0.1:8791`（未占用 8787 或其他会话端口），`--persist-to /tmp/nq02e-state`，全部 `--var` 为仓库内既有 dev 字面量，**未写 `.dev.vars`**。
基线对照：同一 commit `a807c0ae` 的干净 worktree `/work/nq02e-baseline`（`git worktree add --detach a807c0ae`，同一 `.git`，**非**第二个 clone、无 fetch），独立实例 `8793` + 独立状态目录 `/tmp/nq02e-bstate`，同一组环境变量。

```text
失败项（去重、排序后）对照：
$ diff baseline.fails mine.fails
(空)                       → 30/30 完全一致
```

| 项 | 本 lane（`8791`） | 基线 `a807c0ae`（`8793`） |
|---|---|---|
| `NOT OK` 总数 | **30** | **30** |
| 失败项集合 | 完全相同（`diff` 空） | — |
| 失败来源 | 仅 `tests/test_subscription_payment.mjs`（`41/71 passed, 2 skipped`） | 同左 |
| 失败原因 | 纯环境：`Stripe 未配置或密钥无效` / `Creem 未配置` / `Waffo 未配置` / `WAFFO_PRIVATE_KEY is required (the verifier generates it)` / `PaymentComplianceConfirmedAt` 被前序用例清空 —— 该套件的受支持入口是 `tests/verify_subscription_payment.mjs`（自建假支付 API + 自签密钥 + 独立端口），链上直跑需要一个配好支付凭据的常驻 dev 实例 | 同左（逐条同文） |

补充说明（不掩盖）：

- 链在 `test_subscription_payment.mjs`（`package.json:11` 单行链的第 **113**/139 项）处因 `&&` 短路，其后的 **26** 个脚本链**未**自动执行；本 lane 逐个显式补跑，结果：`test_gap013_reaudit`(7) / `test_gap032_route_matrix`(9) / `test_gap032` / `test_gap032_route_matrix_e2e`（见下条）/ `test_gap033_topup_matrix` / `test_gap033_topup_matrix_e2e` / `test_security` / `test_webauthn` / `test_passkey_core` / `test_passkey_domains`(20) / `test_passkey_flow`(21) / `test_passkey_login_verification`(19) / `test_passkey_settings_audit`(15) / `test_gap022_wiring`(4) / `test_gap030_user_fields`(16) / `test_gap056_data_ops`(12) / `test_gap038_option` / `test_option_registry` / `test_safe_quota` / `test_gap056_preagg` / `test_gap033_oauth_subset` / `test_responses_claude_first_user` / `test_schema_flatten` / `test_usage_alias`(12) / `test_endpoint_types` —— 除 `test_gap032_route_matrix_e2e` 的 1 条（两树同失败，见下条）外**全绿**（RC=0）。
- 其中 `test_gap030_user_fields.mjs` 首跑失败于环境缺 `external/tools` 的 `sql.js`（`tests/auth_fake_db.mjs:22` 明确要求 `npm install sql.js --prefix external/tools --no-save`），基线树报同一条错误；装完依赖后两棵树逻辑一致，本 lane 树全绿。
- 补跑段里 `tests/test_gap032_route_matrix_e2e.mjs` 的 `/api/audit/self works for a plain user` 在本 lane 与基线树**同样失败**（`seed demo has no audited operations`，前置用例已给 demo 写入审计行）；两树 `9 passed, 1 failed` 逐条同文 → 既有状态依赖，与本 lane 无关。
- 结论：`test:unit` 在本环境**不可能整链全绿**（缺支付凭据 + 缺 `external/tools`），但**失败项与基线逐条一致**，没有一条新增失败。

---

## 6. 完整回测

隔离实例（`127.0.0.1:8791`，`--persist-to /tmp/nq02e-state`；**未**占用 8787/8848/8850 等既有会话端口）：

```bash
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/nq02e-state --file schema.sql -y
python3 -c "import sys;sys.path.insert(0,'scripts');import seed;open('/tmp/nq02e-seed.sql','w').write(seed.build_sql('AdminPass123!'))"
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/nq02e-state --file /tmp/nq02e-seed.sql -y
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8791 --inspector-port 8792 --persist-to /tmp/nq02e-state \
  --var GITHUB_OAUTH_MOCK:1 --var OAUTH_MOCK:1 --var EMAIL_VERIFY_ENABLED:true --var EMAIL_MOCK:1 \
  --var JWT_SECRET:dev-only-insecure-secret-change-me --var COOKIE_SECURE:false \
  --var SSRF_PROTECTION_ENABLED:false --var SSRF_ALLOW_PRIVATE_IP:true
python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8791
```

尾行原文：

```text
==> 1004/1004 passed. reports: /work/nq02-effort-20261201/reports/backtest-local.json
$ echo $?          # BACKTEST_RC
0
```

- 与基线 1004/1004 同值（`PASS=1004 FAIL=0`，RC=0）。链跑与回测**分两次独立跑**：每次先 `rm -rf /tmp/nq02e-state` → 重建 schema + seed → 重启实例，两者状态互不污染。
- 回测生成物 `reports/backtest-local.{json,md}` 已被改写，**未纳入提交**（已 `git checkout --` 还原到 HEAD，`git status` 只剩 `src/protocol_convert.js` + 新测试）。
- 回测/链跑结束后停止隔离实例（`kill` 目标端口的 `wrangler dev`，`curl` → `000`），未触碰其他会话实例。

---

## 7. 计费断言影响清单（逐条核对，结论：**0 条需要改**）

口径事实（NQ-04 §0/§6 原文）：`output_tokens` **已含** thinking token；`src/billing_expr.js:913-930` 的 `thinking_tokens` 只是**别名读取**并夹逼进 `output_tokens`，`extractTieredUsage()` 把它标为 `reasoning` 且注释写死 `Informational only: reasoning tokens are already part of completion`（`billing_expr.js:973-977 / 999-1001`）。本 lane 只改**请求体**，不读也不写任何 usage 字段。

实测（本 lane 树，`node /tmp/ev2.mjs`）：

```text
extractTieredUsage(claude semantic) = {"prompt":10,"completion":100,"reasoning":40}
buildTieredTokenParams            = {"p":10,"c":100,"len":10,"cr":0,"cc":0,"cc1h":0,"cc12h":0,"img":0,"imgCr":0,"imgO":0,"ai":0,"ao":0}
no thinking_tokens (unchanged)    = {... ,"reasoning":0}
```

即 `p=10 / c=100`（思考 40 已在 c 内，未相加、未另立维度）→ 计费额度不变。

逐条核对（全部实跑，全绿；**未修改任何期望值**）：

| # | 断言所在 | 与本条的接触面 | 结果 |
|---|---|---|---|
| 1 | `tests/test_usage_alias.mjs`（NQ-04 别名读取 12 条，含 #12「计费额度不变」） | `output_tokens_details.thinking_tokens` 读取侧 | `node --test` → `pass 12 / fail 0` |
| 2 | `tests/test_billing_expr_gap037.mjs` | `extractTieredUsage` / `buildTieredTokenParams` | `57 passed, 0 failed` |
| 3 | `tests/test_settlement_tiered_gap037.mjs` | 分档结算 | `10 passed, 0 failed` |
| 4 | `tests/test_usage.mjs` | usage 归一/夹逼 | `29 passed, 0 failed` |
| 5 | `tests/test_billing.mjs` | 结算主体 | `16 passed, 0 failed` |
| 6 | `tests/test_model_pricing.mjs` | `reasoning_tokens` 读价 | `42 passed, 0 failed` |
| 7 | `tests/test_usage_data.mjs` | 日志/看板用量 | `43 passed, 0 failed` |

另有一处**已存在、本条未改**的差异，按实记录（不属本条判据）：`usageToChat(WIRE_ANTHROPIC)` 把 `completion_tokens_details.reasoning_tokens` 恒写 `0`（`src/protocol_convert.js:120`），因此跨协议（Claude 上游 → OpenAI 客户端）时客户端看到的 reasoning 明细仍是 0；这是**响应/用量读取侧**（NQ-04 方向）的既有现状，本 lane 未动，`grep` 前后一致。

---

## 8. 未入链声明（链 lane 后置）

- **未改 `package.json:11`**（`test:unit` 单行 `&&` 链，逐字节未变）。`tests/test_reasoning_effort.mjs` 当前**不在链上**，只按显式命令实跑（24/24 绿、无外部依赖、`process.exit(fail?1:0)`），入链不会带红。
- 入链需另开**链 lane**（与 NQ02-③/④/⑤ 落地后的入链串行互斥），本 lane 不代做。

---

## 9. 边界与不包含项

- 未合 main；未动主头 `migration/colab-20261126`（仍 `a807c0ae`）；未 force-push；未部署；未写生产 D1。
- **未**碰 NQ02-③（`parallel_tool_calls` → `disable_parallel_tool_use`，1553 在跑）／④（`input_file` → `document`）／⑤（首条 assistant 前补 user）的代码面（`chatToolChoiceToAnthropic`、`openAIMessagesToAnthropic`、Responses part 读取均未改）；本 lane 也不改 `tests/test_protocol_convert.mjs`。
- **未**引入 adaptive / between_tools thinking，不做上游的 `strictSampling`（改 temperature/top_p）清理；这些是上游有、本条未授权的能力。
- **未**支持 OpenAI 旧式顶层 `reasoning_effort`（只认 `reasoning.effort`，与 1495 的现象字段一致），也未支持 `reasoning.summary` / `include_thoughts`；跨协议流里 Claude 的 `thinking_delta` 仍按既有行为丢弃（`makeAnthropicReader` 对非 text/tool 的 delta 返回 `[]`），未新增 `reasoning_content` 输出面。
- 未改计费口径、未改价格、未加 option/端点/依赖。
- 无真实上游调用（本环境仍无 `UPSTREAM_API_KEY`/`ANTHROPIC_API_KEY`，且无 `.dev.vars`）→ 「真实 Claude 端点是否接受我方生成的 `thinking` 组合」仍属**待核实**（与 1495 §3 的两条 BLOCKED 同因）。
- 报告与代码中**无任何 token/密钥内容**；凭据仅从 `/tmp/.ghtok` 读入 shell 变量一次性使用。

---

## 10. 待用户确认（本报告 marker 为 `-PARTIAL` 的原因）

代码、测试、回测均已落地并通过；以下两项是**映射/请求体口径**的选择题，我按上游实现并在开关处留了单点常量，确认后改一行即可：

- **M1（是否接受「百分比派生」而不是固定 token 数）**：上游就是这样派生（`claude.go:345-349`），因此 `low` 在 `max_tokens ≤ 5120` 时会被 1024 下限压平，`low` 与 `minimal` 在常见 4096 下**同为 1024**。若用户要「固定 token 数」（例如 low=1024/medium=4096/high=8192），需给一张显式表——那张表上游没有，得由用户拍板，我不会自造。
- **M2（是否接受 `max_tokens ≤ 1024` 时抬到 1280 的副作用）**：照抄 `claude.go:303-322`。它会**改大**出站 `max_tokens`（思考必须 `budget_tokens < max_tokens` 且 `≥1024`，否则请求非法）。若不接受，替代方案是「此场景不发送 thinking」（能力缺口）或「以 400 拒掉」（行为变更），二者都需拍板。

另记一条口径差异（非阻断）：上游「effort 为空」时用 `adapterBudgetPercentage`（默认 80%）兜底；本 lane 选择**不兜底**（空 = 不开 thinking），以免改变既有请求体。若用户希望与上游一致（空 effort 也开 80% thinking），这是一行开关（§3 末）。

---

## 11. 纪律自证

```text
$ df -h /work /tmp      # 开工先自检
overlay  108G  52G  57G  48% /        → 可用 57G ≥ 10G，继续

$ git clone --depth 1 --single-branch --branch migration/colab-20261126 \
    --filter=tree:0 --sparse https://github.com/stickland1101/newapi.git /work/nq02-effort-20261201
$ git log --oneline -1
a807c0a report: add verbatim self-verification section (merge-testchain-r2-20261201)
$ git rev-parse HEAD
a807c0ae22e474f18d6dbde7580e7e621dd8d42f        # = 主头

# 未使用 --filter=blob:none；未 git fetch --all；未复用 /work/newapi/repo（不存在，亦未用）
# 基线对照用同一 .git 的 worktree（git worktree add --detach a807c0ae），非第二个 clone
```

`ls-remote` 自证（push 之后，见 §12）。

---

## 12. 分支与自证

```text
$ git ls-remote --heads origin migration/nq02-reasoning-effort-20261201
b96eda4f83bba8bb891c593a31b9dd569b9e80b0	refs/heads/migration/nq02-reasoning-effort-20261201
```

- 上行的 SHA 是**代码 + 测试**提交（`b96eda4`）；紧随其后的提交只含本报告文件本身（自引用哈希无法写进自身，故末次自证由主 chat 的 `ls-remote` 输出给出）。
- 主头 `migration/colab-20261126` 仍为 `a807c0ae22e474f18d6dbde7580e7e621dd8d42f`（未动）；本 lane 未合 main、未 force-push、未部署。
- 推送凭据只从 `/tmp/.ghtok` 读入一次性 shell 变量；clone 里 `remote.origin.url` 已改回无凭据的 `https://github.com/stickland1101/newapi.git`（`grep github_pat_ .git/config` 无命中），提交与报告内无任何凭据。

NEWAPI-NQ02-REASONING-EFFORT-PARTIAL
