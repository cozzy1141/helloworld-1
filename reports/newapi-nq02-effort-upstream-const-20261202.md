# NQ02-⑥ reasoning.effort 上游常数修复（分支-only）

- 分支：`migration/nq02-effort-upstream-const-20261202`
- 基线（开工主头）：`migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`
- 上游对照：`QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`
- 独立克隆：`/work/newapi/lane-nq02effortconst-20261202T0603Z`
  （`git clone --filter=tree:0 --no-checkout --sparse`，sparse=`/*`，15M；未使用 `/work/newapi` 脏树）
- 上游克隆：`/work/upstream-nq02-effort-0612`（tree:0+sparse `relay relaykit setting`）
- 本刀 commits：`179199b`（开工自证）→ `a3847d7`（F1 常数口径 + F2 套件）→ `0954f8a`（Responses 携带面非字符串 effort 口径对齐 + 断言）
- 裁决依据：用户 2026-12-02 13:51 #15 —— NQ02-⑥ 按**上游常数**落地：M1 百分比派生映射、M2 上限/抬升 1280、空 effort 80% 兜底**开**。

## 0. 结论

| 项 | 结果 |
| --- | --- |
| F1 常数单点修复 | PASS —— 三个常数与上游逐字对齐（M1 表 / 1024 下限 / 1280 抬升 / <max_tokens 夹逼 / 空 effort 80%） |
| F1 仅在 `anthropicThinkingForEffort` 一族内生效 | PASS —— 未新增协议字段、未改签名对外面、未触碰 relay/SSRF/凭证面 |
| F2 新套件 | PASS —— `tests/test_reasoning_effort_upstream_const.mjs` **25 断言全绿**（空/最小/最大/超限截断/抬升边界/双链/双目标无污染） |
| F2 消融 | PASS —— 4 组退回旧口径全部变红（9/6/6/6 fail） |
| F2 整链 | PASS —— 双侧 144 段，FAIL 集 `{115}`，**对称差空**（不支持 dev server 的空跑：双侧 `{115,119,121}`，亦同） |
| F2 回测 | PASS —— 双侧各 **1004/1004**，逐用例名单 **diff = 0 行** |
| F3 package.json | 判定：**不在本刀入链**（段序列仍 144；登记口径见 §9，入链归 R4 串行刀） |
| 6136 值域 | 未触碰 —— `src/index.js` 与基线**整文件相同**，禁区行 sha256 双侧一致（§10） |
| 交付面 | 只推分支；主头未并由本刀推进（§11 主头漂移说明） |

末行标记：`NEWAPI-NQ02-EFFORT-CONST-DONE`

## 1. 上游对照（逐行号取原文）

上游 `relaykit/relayconvert/reasoning/claude.go`：

| 上游行 | 原文（节选） | 本仓对应 |
| --- | --- | --- |
| `claude.go:303-306` | `if maxTokens == nil \|\| *maxTokens <= 1024 {` … `raised := uint(1280)` | `THINKING_MIN_BUDGET_TOKENS=1024` / `THINKING_RAISED_MAX_TOKENS=1280`，`if (cap <= 1024) cap = 1280` |
| `claude.go:306-307` | `if intent.BudgetTokens != nil … raised = max(raised, uint(*intent.BudgetTokens)+1)` | 不适用（本仓只做 effort→manual budget，不透传用户 budget_tokens；见 §8） |
| `claude.go:345-350` | `percentage := effortPercentage(intent.Effort, adapterBudgetPercentage)`<br>`budget = max(int(*maxTokens)*percentage/100, 1024)`<br>`if uint(budget) >= *maxTokens { budget = int(*maxTokens) - 1 }` | `budget = Math.max(Math.trunc(cap*pct/100), 1024)`；`if (budget >= cap) budget = cap-1` |
| `claude.go:476-495` | `func effortPercentage(...)`：`EffortMinimal→5`、`EffortLow→20`、`EffortMedium→50`、`EffortHigh→80`、`EffortXHigh,EffortMax→95`；其余 `percentage := int(math.Round(adapterBudgetPercentage*100))`，`<=0→80`，`>=100→99` | `THINKING_EFFORT_PERCENT = {minimal:5, low:20, medium:50, high:80, xhigh:95, max:95}`；`THINKING_DEFAULT_EFFORT_PERCENT = 80` |
| `setting/model_setting/claude.go:33` | `ThinkingAdapterBudgetTokensPercentage: 0.8,` | 同上，80% 即 `round(0.8*100)`；`<=0→80` 的兜底同样落在 80 |
| `intent.go:86-88` | `func (i Intent) HasStrength() bool { return i.Mode != ModeUnset \|\| i.Effort != "" \|\| i.BudgetTokens != nil }` | 本仓等价物 `{requested, effort}`（§4 复用判定） |
| `claude.go:135-137` | `if !intent.HasStrength() { … }` → 非 adaptive 模型**直接不开 thinking** | 无 `reasoning` 对象 → 不产出 `thinking`（字节不变） |
| `claude.go:288-296` | `if intent.Mode == ModeUnset { … return ClaudeRender{OutputEffort: effort …} }`（不产 thinking） | 同上 |
| `claude.go:313-315` | `intent.Mode = ModeEnabled; if intent.Effort == "" { intent.Effort = capabilities.defaultEffort }` | 本仓不建模 per-model defaultEffort（§8） |
| `intent.go:513-538` | `FromOpenAIResponses`：`if req.Reasoning != nil { … if req.Reasoning.Effort != "" { … Mode = ModeEnabled } ; if Summary != "" { IncludeThoughts = &true } }` | Responses 面：`reasoning` 存在且 effort 空 → 只带 `{}` 标记（§3.2 触发面差异） |
| `intent.go:561-586` | `FromClaude`：`thinking.type` 为 `""`/`"enabled"` → `Mode = ModeEnabled`，`BudgetTokens = req.Thinking.BudgetTokens`（可为 nil） | 上游 80% 兜底桶的**真实可达路径**：请求了 thinking 但没有 budget/effort → 落到 `effortPercentage("")` |

`effortPercentage` 的空桶口径细节（逐位对齐）：`minimal 5 / low 20 / medium 50 / high 80 / xhigh|max 95`，其余档位（空、未知、`none` 之外的字符串）走 `round(adapterBudgetPercentage*100)`，`<=0 → 80`，`>=100 → 99`。本仓 `none` 是 opt-out（上游 `EffortNone` 走 ModeDisabled 分支，`claude.go:156-158`），因此**不会**落进 80% 桶——与上游一致。

## 2. 复用判定（迁移工作流必守 ②）

| 判定项 | 结论 | 依据 |
| --- | --- | --- |
| 是否新造映射表 | **复用**既有 `THINKING_EFFORT_PERCENT`，只补 `THINKING_DEFAULT_EFFORT_PERCENT=80` 一个常数 | 表内容上游 `claude.go:476-495` 逐档相同（§5 矩阵） |
| 是否新造函数 | **复用** `anthropicThinkingForEffort`，仅把入参从 `effort: string` 改为 `request: {requested, effort}`；夹逼逻辑一行未改 | diff 仅 `if (!effort) return null` → `if (!request.requested) return null` + `pct` 选择 |
| 是否新增协议字段/透传 | **否** —— 未引入 `adaptive`/`between_tools`/`display`/`budget_tokens` 透传/`output_config` 等上游概念 | §8 不含项 |
| 是否改动 relay/HTTP 面 | **否** —— `src/index.js`、`src/relay_*.js`、channel/adapter 注册表零改动 | `git diff --stat`：仅 3 文件（src 1 + tests 2） |
| 是否重写既有测试期望 | 是，且仅 3 处：旧期望「空 effort → 无 thinking」= 上游**未裁决前**的保守口径，按 13:51 #15 改为「→ 80%」 | `tests/test_reasoning_effort.mjs` diff |

## 3. 口径落地

### 3.1 常数（`src/protocol_convert.js`）

```js
const THINKING_EFFORT_PERCENT = Object.freeze({ minimal: 5, low: 20, medium: 50, high: 80, xhigh: 95, max: 95 });
const THINKING_DEFAULT_EFFORT_PERCENT = 80;   // 上游 setting/model_setting/claude.go:33 (0.8)
const THINKING_MIN_BUDGET_TOKENS = 1024;      // 上游 claude.go:346 括号内 1024
const THINKING_RAISED_MAX_TOKENS = 1280;      // 上游 claude.go:306
```

派生与夹逼（`anthropicThinkingForEffort`）：

```js
if (!request.requested) return null;
const pct = request.effort ? THINKING_EFFORT_PERCENT[request.effort] : THINKING_DEFAULT_EFFORT_PERCENT;
let cap = num(maxTokens, 0);
if (cap <= THINKING_MIN_BUDGET_TOKENS) cap = THINKING_RAISED_MAX_TOKENS;   // 上游 303-306
let budget = Math.max(Math.trunc((cap * pct) / 100), THINKING_MIN_BUDGET_TOKENS); // 上游 346（trunc 对应 Go int 截断）
if (budget >= cap) budget = cap - 1;                                       // 上游 347-349
```

### 3.2 「空 effort 80%」的触发面（与上游的**唯一**语义扩张，属裁决项）

上游三条入径的实际口径：

1. 无 `reasoning`/无 thinking → `!HasStrength()` → 不产 thinking（`claude.go:135-137`）。
2. **Anthropic 原生** `thinking:{type:'enabled'}` 无 `budget_tokens` → `Mode=ModeEnabled`、`Effort=""` → 走 `effortPercentage("")` → **80%**（`intent.go:570-586`）。
3. **OpenAI Responses** `reasoning:{summary:'auto'}`（effort 空）→ `Mode` 保持 `ModeUnset`，只有 `IncludeThoughts` → `!HasStrength()` → **不产 thinking**（`intent.go:513-534`）。

本仓是 OpenAI/Responses→Anthropic 的 canonical chat 通道，`reasoning` 对象一旦存在即表示「请求了 thinking」（等价于上游的 1/2 之间）。按 13:51 #15 裁决，对第 3 类形态（`reasoning:{}`、`effort:""`、`summary`-only、`enabled:true`）**取 80% 兜底**，即把上游第 2 类口径扩展到第 3 类。这是**有意的、已裁决的**扩张，不是常数抄错；常数本身（表 / 1024 / 1280 / 80）与上游逐位相同。

同时保留两条严格保守面，避免把「没请求」误判成「请求了」：

- `enabled:false`、`effort:"none"` → opt-out，不产 thinking（对齐上游 ModeDisabled）。
- 非字符串 `effort`（`3`/`true`/`{}`/`[]`） → 忽略，**不**降级成 80%（不猜档位）；Responses 携带面同口径（commit `0954f8a`）。

### 3.3 行为矩阵（本分支实测，`max_tokens=4096`）

| 请求形态 | 输出的 `thinking` | 输出的 `max_tokens` |
| --- | --- | --- |
| 无 `reasoning` | 无 | 4096（不变） |
| `reasoning:{}` / `effort:""` / `{summary:'auto'}` / `{enabled:true}` | `{type:'enabled',budget_tokens:3276}` | 4096 |
| `enabled:false` / `effort:"none"` / `effort:"extreme"` / `effort:3` | 无 | 4096 |
| `minimal` | 1024（5% = 204 → 1024 下限） | 4096 |
| `low` | 1024（20% = 819.2 → 1024） | 4096 |
| `medium` | 2048 | 4096 |
| `high` | 3276（80% = 3276.8，截断） | 4096 |
| `xhigh` / `max` | 3891（95% = 3891.2） | 4096 |
| 空 effort + `max_tokens` 500 / 1024 | 1024 | **1280**（抬升） |
| 空 effort + 1025 | 1024（820 → 下限） | 1025 |
| 空 effort + 2000 / 8192 | 1600 / 6553 | 不变 |
| `high` + 1025 | 1024 | 1025 |
| Responses `{}` → Anthropic | 3276 | 4096 |
| Responses `{}` → OpenAI | 不产 `reasoning`/`thinking`（本仓内部空标记不外泄） | — |
| chat `{}` → OpenAI / Gemini | 无空 `reasoning` / 无 `thinking` 字段 | — |

关键边界：`budget < cap` 恒成立（1025→1024、1280→1024、2000→1600、4096→3276/3891），抬升只发生在 `cap <= 1024` 且**仅**对请求了 thinking 的请求（无 `reasoning` 的请求 `max_tokens` 不变——上游同理，抬升只发生在 manual 分支前）。

## 4. 改动文件清单

```
 src/protocol_convert.js                        |  76 +++++++---
 tests/test_reasoning_effort.mjs                |  23 +++-
 tests/test_reasoning_effort_upstream_const.mjs | 241 +++++++++++++++++++++++++
 3 files changed, 311 insertions(+), 29 deletions(-)
```

- `src/protocol_convert.js`
  - 注释块补齐上游行号（`claude.go:476-495` / `489-492` / `303-306` / `setting/model_setting/claude.go:33`）。
  - `reasoningEffortOf(chat)` → `reasoningRequestOf(chat)`（返回 `{requested, effort}`）。
  - `anthropicThinkingForEffort(request, maxTokens)`：`pct` 选择 + 原夹逼逻辑不变。
  - `toChatRequest`（Responses/OpenAI→chat 携带面）：`reasoning` 无 effort → `{}` 空标记；字符串 effort → `{effort}`；非字符串 → 不带（`0954f8a`）。
  - identity 分支（chat→OpenAI 形上游）：删除内部空标记 `reasoning:{}`，避免向 OpenAI 上游外泄本仓内部语义。
- `tests/test_reasoning_effort.mjs`：3 处旧期望按裁决更新 + 新增空 effort 80% 用例。
- `tests/test_reasoning_effort_upstream_const.mjs`（新）：25 断言，覆盖 M1 全档 @4096/@8192、trunc 语义、M2 抬升边界（500/1024/1025）、`budget<cap` 全档全 cap、空 effort 80% 派生（非固定 3276）、opt-out/非字符串忽略、Responses 与 OpenAI chat 双链、OpenAI/Gemini 目标不受污染、注册转换器（channel 14）端到端。

## 5. 测试与回测证据

### 5.1 单套件（本分支树）

| 套件 | 结果 |
| --- | --- |
| `tests/test_reasoning_effort_upstream_const.mjs` | **25 passed, 0 failed** |
| `tests/test_reasoning_effort.mjs` | **25 passed, 0 failed** |
| `tests/test_protocol_convert.mjs` | **35 passed, 0 failed** |
| `tests/test_usage_alias.mjs` | 12 passed, 0 failed |
| `tests/test_billing_expr_gap037.mjs` | 57 passed, 0 failed |
| `node --check src/protocol_convert.js` | OK |

### 5.2 整链（`package.json` 的 `test:unit`，144 段，未改段序列）

四份日志（`/work/chain-*.log`）：

| 运行 | 树 | 服务 | 段数 | FAIL |
| --- | --- | --- | --- | --- |
| base314 | `314bb5c` | 无 | 144 | `{115,119,121}` |
| mine-nq02c | `a3847d7` | 无 | 144 | `{115,119,121}` |
| base-srv | `314bb5c` | 8787-替身 `:8911` | 144 | `{115}` |
| mine-srv2 | `a3847d7` + 未提交改动（≡`0954f8a`） | `:8921` | 144 | `{115}` |

- 双侧 FAIL 集**对称差为空**（有/无 dev server 两种跑法均如此）。
- `{115}` = `test_subscription_payment.mjs`，需要支付凭据/dev server 侧配置，属**既有**环境性 FAIL（基线同样红，非本刀引入）。
- `{119,121}` 仅出现在无服务空跑（`GAP_E2E_BASE` 未设置，脚本 `unbound variable`），有服务即绿。

### 5.3 回测（`tests/backtest.py --mode local --no-reseed`）

| 侧 | 树 | 结果 |
| --- | --- | --- |
| base | `314bb5c` | **1004/1004 passed**（fail 0 / skip 0） |
| mine | `a3847d7` + 未提交改动（≡`0954f8a`） | **1004/1004 passed**（fail 0 / skip 0） |

逐用例名单（`PASS/FAIL/SKIP + name`，各 1004 行）`diff` → **0 行**。
两侧均为：独立 state 目录 → `schema.sql` + `scripts/seed.py::build_sql` → 重启实例 → 回测（避免链路测试污染回测状态）。

## 6. 消融（改回旧常数必红）

均对**新套件**（25 断言）施加单点回退：

| 消融 | 改法 | 结果 |
| --- | --- | --- |
| A1 旧语义：空 effort = 不开 thinking | `if (!request.requested \|\| !request.effort) return null;` | **16 passed / 9 failed** |
| A2 兜底桶 80 → 50 | `THINKING_DEFAULT_EFFORT_PERCENT = 50` | **19 passed / 6 failed** |
| A3 抬升 1280 → 2048 | `THINKING_RAISED_MAX_TOKENS = 2048` | **19 passed / 6 failed** |
| A4 M1 表 high 80 → 70 | `high: 70` | **19 passed / 6 failed** |

A1 同时使**既有**套件变红（`test_reasoning_effort.mjs`：22 passed / 3 failed），证明两侧断言互不替代。

## 7. 复现命令

```bash
# 单套件
node tests/test_reasoning_effort_upstream_const.mjs
node tests/test_reasoning_effort.mjs
node --check src/protocol_convert.js

# 整链（需 dev server 时设置 BASE/GAP_E2E_BASE 指向实例）
BASE=http://127.0.0.1:8921 GAP_E2E_BASE=http://127.0.0.1:8921 bash /work/run_chain.sh "$PWD" mine /tmp/chain.log

# 回测（state 先 schema+seed，再起 wrangler dev）
python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8921
```

消融复现：拷贝 `src/`+`tests/` 到临时目录，按上表单点改 `src/protocol_convert.js`，跑新套件即变红。

## 8. 不含项（明确边界）

- 不建模上游 per-model 能力面：`ClaudeEffort()` 的档位夹逼（如 xhigh→high，`claude.go:458-472`）、`capabilities.defaultEffort`、`adaptive`/`between_tools`/`display`/`supportsDisable` 等。这些在基线树同样未建模，本刀不扩张协议面。
- 不透传用户 `budget_tokens`（上游 `claude.go:326-340` 分支）；本仓无该输入面。
- 不改 `package.json` 段序列、不改 relay/SSRF/凭证/计费面。
- Gemini/OpenAI 目标的 reasoning 输出面保持不变（仅删除本仓内部空标记）。

## 9. F3 登记判定

`tests/test_reasoning_effort_upstream_const.mjs` **本刀不入链**：`package.json` 的 `test:unit` 仍为 144 段（与基线逐段相同，見 §5.2 四份日志 `segs=144`）。理由：入链即改段序列，按任务书归 **R4 串行刀**统一登记，避免与其他 lane 的段序竞争。

R4 登记口径（供后续刀直接引用）：

```json
"test:unit": "... && node tests/test_reasoning_effort.mjs && node tests/test_reasoning_effort_upstream_const.mjs && ..."
```

即紧随既有 `test_reasoning_effort.mjs` 插入；登记后预期段数 145，且该段必须 rc=0。

## 10. 纪律与禁区

- **6136 值域未触碰**：`src/index.js` 与基线**整文件逐字节相同**（`diff -q` 无输出）；禁区行（历史 `:6136`，当前漂移至 `:6189`）
  `      return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);`
  sha256 = `2ff3c18049e826d99a9773fc928105513bb904ca63e0675e6a74835207396351`，**双侧一致**。
- 未使用 `/work/newapi` 脏树作业（所有测试/回测在独立克隆内）；`blob:none` 未使用（tree:0+sparse）。
- 无凭据输出：本报告与日志均为本地 `AdminPass123!` 种子口令与 dev-only 假 JWT，不涉及真实令牌；`reports/backtest-local.json` 未入仓（`.gitignore` 既有规则），`reports/backtest-local.md` 已 `checkout` 复原。
- 未改 GAP-035 A/B 签字项，未修 R6、未碰 flaky 名单。

## 11. 推送与主头

- 分支推送：`git ls-remote origin refs/heads/migration/nq02-effort-upstream-const-20261202`
  = `0954f8a6c5162478100825c2a4954cebd55e7058`（= 本地 HEAD，双端一致）。
- 主头：开工时 `314bb5c`；本刀作业期间其他 lane 已推进至 `743530e`（cred-guard r2 合入）。
  本刀**未**推进/未合入主头；基线对照仍按开工主头 `314bb5c` 双侧跑。
- 合入前置检查（非本刀职责，仅提供数据）：`git merge-tree --write-tree 743530e 0954f8a` → 树 `5534ffd4d1c65b086f2eabe45f9c1d01938f3d69`，**无冲突**（无文件列表输出）。
  合入顺序按任务书：守卫 / R2R3 / flaky 之后。

## 12. 风险与提示

1. **触发面扩张（已裁决）**：canonical chat `reasoning` 存在即视为「请求了 thinking」，含 `summary`-only 与 `enabled:true`；上游 Responses 归一化对这两类保持 `ModeUnset`（不产 thinking）。若后续要与上游**逐形态**对齐，这是唯一需要再签字的分叉点（§3.2）。
2. `budget_tokens` 只由 `max_tokens` 派生；调用方若显式传 `max_tokens` 极小（≤1024）又请求 thinking，会被抬到 1280（上游同口径，但属**请求体被改写**，上游以 diagnostic `claude_max_tokens_raised` 告知，本仓无 diagnostic 面）。
3. 新套件未入链（§9），在 R4 登记前不会拦截回归——本报告即为登记依据。

NEWAPI-NQ02-EFFORT-CONST-DONE
