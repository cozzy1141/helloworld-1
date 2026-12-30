# newapi · NQ-04 / G6a · Claude `output_tokens_details.thinking_tokens` 别名读取 · 2026-12-01

- lane id：**NQ-04-usage-alias**（A 表第 4 条，来源 1434 `reports/newapi-nextqueue-20261201.md` @ `migration/drift-nextqueue-20261201` `a581d40` §3 A 表 + §2 G6①(a)/⑥(a)）
- 分支：`migration/nq04-usage-alias-20261201`，从 `migration/colab-20261126` = **`2f29f2d`** 切出（未合 main、未动主头、未 force-push）
- 改动文件面：`src/billing_expr.js`（+33/−1）、`tests/test_usage_alias.mjs`（新，133 行）、本报告
- 报告末行 marker：`NEWAPI-NQ04-DONE`

---

## 0. 一句话结论

上游 `5f8525d83c` 的 Claude 推理 token 拆分（`output_tokens_details.thinking_tokens` → `reasoning_tokens`，并夹逼进 `output_tokens`）在我方**无人读取**（`grep -rn "thinking_tokens" src/ | wc -l` 由 **0** → 3，全部为本次新增读取/注释）。
本 lane 只补**别名读取**：字段缺失时行为逐字节不变（既有 detail 对象原样返回、不新增 key），字段存在时在规范键 `completion_tokens_details.reasoning_tokens` 下给出**同一个数**并夹逼到 completion 总量，二者**不相加**；计费金额不变（thinking tokens 本就在 `output_tokens` 内）。
新增 12 条断言全绿，两项指定回归全绿，完整本地回测 **1004/1004**（0 failed / 0 skipped，与 `2f29f2d` 基线同值）。**未改 `package.json:11`**，故新测试文件**尚未入链**（见 §7）。

---

## 1. 规格原文与上游事实（不臆断）

1434 §2 G6 第 ① 列原文（本 lane 的唯一规格来源）：

> 上游三条：(a) `5f8525d83c` Claude `output_tokens_details.thinking_tokens` → `reasoning_tokens` 并夹逼进 `output_tokens`（`relaykit/dto/claude.go:687-700`）…(b) `c53dcf3356` …(c) `3333fc6766` …

1434 §2 G6 第 ② 列（我方现状实测，本 lane 开工前复核一致）：

> (a) `grep -rn "thinking_tokens" src/ | wc -l` → **0**；`src/billing_expr.js:913-919` `detailObjects` 只读 `completion_tokens_details`/`output_tokens_details` 里的既有键（`reasoning_tokens` 在 `src/channels/common.js:246`、`src/gemini.js:485` 被**写出**），上游别名无人读。

1434 §3 A 表第 4 行（授权判据，原文）：

> `NQ-04-usage-alias` | G6a | `src/billing_expr.js` + `tests/**` | 2 | 只加**别名读取**（`thinking_tokens`），字段缺失时行为不变 → 不构成计费政策变更；回归面 `test_billing_expr_gap037.mjs`、`test_usage.mjs` 均在链。

本 lane 开工前对 `2f29f2d` 树的独立复核（原文）：

```text
$ grep -rn "thinking_tokens" src/ | wc -l
0
$ grep -n "reasoning" src/billing_expr.js      # 无任何命中：billing_expr 从不读 reasoning
(空)
$ grep -rn "reasoning_tokens" src/ | head -3
src/channels/common.js:246:    completion_tokens_details: { reasoning_tokens: num(reasoning) },
src/gemini.js:485:    completion_tokens_details: { reasoning_tokens: thoughts },
src/model_pricing.js:272:      reasoning: toTokens(u.completion_tokens_details?.reasoning_tokens),
```

即：**写出侧已有**（OpenAI 语义渠道、Gemini thoughts），**读取侧缺上游别名**，与 1434 判定一致。
范围严格限定 **G6a**：**未做** G6b（`cachedContentTokenCount`，已 PRESENT，仅归档）与 **G6c**（Gemini 音频按长度计费，MISSING 但属计费政策，需用户拍板）。

---

## 2. 改动文件面（diff 统计 = 唯一实现文件）

```text
$ git diff --stat
 src/billing_expr.js | 34 +++++++++++++++++++++++++++++++++-
 1 file changed, 33 insertions(+), 1 deletion(-)

$ git status --short        # 提交前（未跟踪的 .pi/ .commandcode/ tmp/ 等为环境产物，不入库）
 M src/billing_expr.js
?? tests/test_usage_alias.mjs
```

### 2.1 `src/billing_expr.js`

| 位置 | 改动 |
|---|---|
| `:913-932`（新增） | `completionDetailWithReasoningAlias(usage, completion)`：别名读取的唯一实现点 |
| `:934-939` | `detailObjects` 的 `completion` 改为经过别名函数（`prompt` 分支**未动**） |
| `:941-946`（新增） | `export function usageDetailObjects(usage)`：带别名后的规范 detail 视图（只读、不变异调用方对象） |
| `:972-976`、`:999-1001` | `extractTieredUsage` 两个分支各增 `reasoning` 字段（**信息性**，不参与任何计价维度） |

别名语义（逐条对应上游 `relaykit/dto/claude.go:687-700`）：

1. `completion_tokens_details.reasoning_tokens` **已存在** → 原样返回，**不做任何复制/改写**（规范键优先，上游 OpenAI dto 语义）；
2. 该键缺失但 `output_tokens_details.thinking_tokens` 存在 → 复制一份 completion detail 并写入 `reasoning_tokens = min(thinking_tokens, completion_tokens ?? output_tokens)`（夹逼进 `output_tokens`，故 `reasoning_tokens ≤ output_tokens` 恒成立；因为这两个数本就在 `output_tokens` 内，绝不会被重复计价）；
3. 两者都缺失 → **返回原始对象引用**，不新增 key、不克隆 → 行为逐字节不变（不存在"计费政策变更"）；
4. 两个 detail 对象各带其一（`completion_tokens_details.reasoning_tokens` + `output_tokens_details.thinking_tokens`）→ 取规范键、**不相加**；
5. 不改写调用方 usage（无原地 mutation），`null`/非对象/`0`/负数按既有 `toCount` 口径处理（`0` → 0，`null` → 视为缺失）。

静态证据（改动后）：

```text
$ grep -rn "thinking_tokens" src/
src/billing_expr.js:914:// output_tokens_details.thinking_tokens and clamps it into output_tokens
src/billing_expr.js:927:    ? usage.output_tokens_details.thinking_tokens : undefined;
src/billing_expr.js:941:// Canonical detail view with the upstream thinking_tokens alias applied.
```

范围外确认：**未**新增端点、**未**新增 option 键、**未**改价（§5 用 settle 前后同额证明）、**未**改错误体、**未**改 `src/gemini.js` / `src/anthropic.js` / `src/protocol_convert.js`（后者属并行 1457 NQ-03 lane 的文件面）、**未**改 `package.json`。

---

## 3. 新测试 `tests/test_usage_alias.mjs`（1434 §G6⑥(a) 逐条断言）

`node:test` 形式，`node --test tests/test_usage_alias.mjs` 与 `node tests/test_usage_alias.mjs` 均可跑（纯逻辑：无 Worker / D1 / 网络）。

```text
$ node --test tests/test_usage_alias.mjs
ok 1 - thinking_tokens 40 with output_tokens 100 -> completion_tokens_details.reasoning_tokens === 40
ok 2 - alias never inflates the priced completion count
ok 3 - alias is clamped into output_tokens when the upstream number overshoots
ok 4 - alias reads the output_tokens_details spelling only (no invented keys)
ok 5 - canonical reasoning_tokens wins over thinking_tokens across detail objects (not summed)
ok 6 - canonical reasoning_tokens wins inside one detail object (not summed)
ok 7 - both fields present keeps the existing tiered params unchanged
ok 8 - neither field present -> 0
ok 9 - missing alias adds no key and keeps the original detail object identity
ok 10 - a present-but-empty alias (0 / null) does not fabricate a nonzero split
ok 11 - alias read does not mutate the caller usage object
ok 12 - settlement quota is identical with and without the alias field
# tests 12
# pass 12
# fail 0
```

对 1434 三条指定断言的映射：

| 1434 ⑥ 原文断言 | 对应用例 | 判定依据 |
|---|---|---|
| `{output_tokens:100, output_tokens_details:{thinking_tokens:40}}` → `completion_tokens_details.reasoning_tokens === 40` 且 `reasoning_tokens ≤ output_tokens` | #1（另 #3 夹逼超量：140→100、`completion_tokens:30`+thinking 40→30） | `assert.equal(completion.reasoning_tokens, 40)`；`assert.ok(40 <= 100)` |
| 同时给 `reasoning_tokens` 与 `thinking_tokens` 时取上游优先级且不重复计 | #5（跨 detail 对象）、#6（同一 detail 对象）、#7（tiered params 与只给规范键完全等价） | `=== 50` 且 `assert.notEqual(..., 90)`（不相加）；`buildTieredTokenParams` 两者 `deepEqual` |
| 两者缺失 → 0 | #8、#9、#10 | detail 视图无 `reasoning_tokens` key（`?? 0` = 0）、`extractTieredUsage(...).reasoning === 0`、`thinking_tokens:0` → 0 / `null` → 缺失 |

补充的"不改价/不改形"证据：#2（`c` 不因 thinking tokens 变 140，tiered params 与空 details 逐字段相等）、#11（不改写调用方 usage）、#12（`tier("base", p*1 + c*2)` 下带/不带别名字段的 `actualQuotaAfterGroup` 完全相同）。

---

## 4. 回归实跑（必须项）

| # | 命令 | 结果 |
|---|---|---|
| 1 | `NODE_PATH=/work/newapi/node_modules node tests/test_billing_expr_gap037.mjs` | `billing_expr: 57 passed, 0 failed`（RC=0） |
| 2 | `node tests/test_usage.mjs` | `== RESULT: 29 passed, 0 failed ==`（RC=0） |

补充回归（同 usage/计费面，非必需但同批实跑，全部绿）：

| 命令 | 结果 |
|---|---|
| `node tests/test_settlement_tiered_gap037.mjs` | `10 passed, 0 failed` |
| `node tests/test_model_pricing.mjs` | `42 passed, 0 failed` |
| `node tests/test_billing.mjs` | `16 passed, 0 failed` |
| `node tests/test_usage_data.mjs` | `== RESULT: 43 passed, 0 failed ==` |
| `node tests/test_dashboard_billing.mjs` | `== RESULT: 22 passed, 0 failed, 1 skipped ==`（既有 skip，未变） |
| `node tests/test_model_pricing_admin_gap037.mjs` | `21 passed, 0 failed` |
| `node tests/test_ratio_sync_gap037.mjs` | `30 passed, 0 failed` |

---

## 5. 完整回测 1004/1004

隔离实例（**未**使用并发会话占用的 8787；**未**写 `.dev.vars`，全部 `--var` 字面量，`JWT_SECRET` 为仓库内既有 dev 默认值）：

```bash
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/nq04-state --file schema.sql -y
python3 -c "import sys;sys.path.insert(0,'scripts');import seed;open('/tmp/nq04-seed.sql','w').write(seed.build_sql('AdminPass123!'))" \
  && ./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/nq04-state --file /tmp/nq04-seed.sql -y
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8789 --inspector-port 8790 --persist-to /tmp/nq04-state \
  --var GITHUB_OAUTH_MOCK:1 --var OAUTH_MOCK:1 --var EMAIL_VERIFY_ENABLED:true --var EMAIL_MOCK:1 \
  --var JWT_SECRET:dev-only-insecure-secret-change-me --var COOKIE_SECURE:false \
  --var SSRF_PROTECTION_ENABLED:false --var SSRF_ALLOW_PRIVATE_IP:true          # Ready on http://127.0.0.1:8789
python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8789
```

尾行原文：

```text
==> 1004/1004 passed. reports: /work/newapi/reports/backtest-local.json
```

- `BACKTEST_RC=0`；`PASS` 计数 **1004**，`FAIL` 计数 **0**，`SKIP` 计数 **0** → 与 `2f29f2d` 基线**同值**（零新增回归）。
- 回测生成物 `reports/backtest-local.{json,md}` 已被改写，**未纳入提交**（已 `git checkout --` 还原到 HEAD）。
- 回测结束后已停止隔离实例（`pkill` 目标端口 8789 的 `wrangler dev`，实测 `curl http://127.0.0.1:8789/api/status` → 连接失败 `000/rc=7`，端口已释放），未触碰 8787 或其他会话实例。

---

## 6. 边界行为证据（字段缺失 → 完全不变）

同一脚本的实测输出（改动后 `src/billing_expr.js`，`usageDetailObjects` / `extractTieredUsage(…, true)`）：

```text
{"output_tokens":100,"output_tokens_details":{"thinking_tokens":40}}  -> {"thinking_tokens":40,"reasoning_tokens":40} | reasoning: 40
{"output_tokens":100,"output_tokens_details":{"thinking_tokens":140}} -> {"thinking_tokens":140,"reasoning_tokens":100} | reasoning: 100
{"output_tokens":100,"completion_tokens_details":{"reasoning_tokens":50},"output_tokens_details":{"thinking_tokens":40}}
                                                                      -> {"reasoning_tokens":50} | reasoning: 50
{"output_tokens":100}                                                 -> {} | reasoning: 0
```

读法：第 1/2 行是新增的别名读取与夹逼；第 3 行是"规范键优先、不相加"；**第 4 行（两者缺失）detail 对象仍是 `{}`**——没有新增 key、没有克隆、没有数值变化，因此对任何既有调用方行为逐字节不变。用例 #9 同时断言"缺失时返回的 completion 不再被改写"，用例 #12 直接证明**计费额度不变**（`thinking_tokens` 本就包含在 `output_tokens` 中）。

---

## 7. 未入链声明（A 表串行纪律）

- **未改 `package.json:11`**（`test:unit` 单行 `&&` 链）。`tests/test_usage_alias.mjs` **当前不在链上**，只按显式命令实跑：`node --test tests/test_usage_alias.mjs`。
- 入链需另开**专门的链 lane**（与 `migration/doconly-rollup-20261130` 的 ff、以及 NQ-03/NQ-05 的潜在入链串行互斥），本 lane 不代做。
- 已实跑证明入链不会带红：12/12 通过，纯逻辑无外部依赖（与链上现有 `node --test tests/test_option_registry.mjs`、`node --test tests/test_gap005_loader_hook.mjs` 形式一致）。

---

## 8. 边界与不包含项

- 未合 main；未动主头 `migration/colab-20261126`（仍 `2f29f2d`）；未 force-push；未部署。
- **未**碰 `src/protocol_convert.js`（并行 1457 NQ-03 的文件面）与分支 `migration/nq03-schema-flatten-20261201`（另一 worktree `/tmp/nq03-work`，未读写）。
- **未**做 G6b（PRESENT，仅归档）、**未**做 G6c（计费政策，需用户拍板：`src/gemini.js:320-327` 音频 `inlineData` 是否改按长度计费）。
- 无新端点 / 新 option / 改价 / 错误体变更；无新依赖；未改 `wrangler.toml`、`schema.sql`、`public/**`、`tests/backtest.py`、任何既有测试期望值。
- 未 `git clone` / 未全量 `git fetch` / 未用 `--filter=blob:none`；本 lane **未新增任何上游取数**（规格全部来自 1434 报告原文与本机 `2f29f2d` 树实测）。
- 报告与代码中**无任何 token/密钥内容**；回测实例的 `--var` 均为仓库内既有 dev 字面量，`--persist-to /tmp/nq04-state` 为本地临时状态目录（未入库）。
- 残余风险（未证明项，不宣称）：`thinking_tokens` 在生产链路上真正进入 `extractUsage`（`src/model_pricing.js:272/285`）仍需该读路径改用它；本 lane 受文件面授权限制只落 `billing_expr.js`，**未**改 `model_pricing.js`，该差异记为后续可评估项（不属 G6a 判据，1434 也未列）。

NEWAPI-NQ04-DONE
