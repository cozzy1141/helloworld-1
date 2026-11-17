# v33 工具循环熔断：侦察、选点与验收

日期：2026-11-18  
仓库：`stickland1101/one-agent`  
分支：`feat/loop-guard-20261119`  
基线：`origin/main` @ `6f2e719`（v29 已合并；v32 已合并；v30/v31 仍为 open PR，本轮未触碰）

## 1. 结论先行

本轮只做一个功能：**工具调用循环/停滞检测（结果感知的连续重复熔断）**。

旧产物在“同工具 + 同参数 + 同结果”场景下会连续执行 6 次、发 7 次上游请求；连续 30 轮则执行 30 次、发 31 次请求。产物内唯一的兜底是 `requestCount >= 80` 的总轮数上限，没有连续重复检测。新产物在第 4 次重复时跳过、第 5 次带 `terminate` 结束，6 轮场景降到 5 次请求，30 轮场景也降到 5 次请求。

真实 `deepseek-flash` 复跑证明没有误杀：顺序 3 次 `read`（4 请求 / 3 执行 / 0 熔断）和单轮并行 2 次 `read`（2 请求 / 2 执行 / 0 熔断）都正常完成。

## 2. 上游能力对照（3–5 个项目）

| 项目 | 机制 | 关键参数/行为 | 证据 |
| --- | --- | --- | --- |
| OpenHands（software-agent-sdk） | 内置 `StuckDetector`，默认开启 | 同一 action-observation 重复 **4+**；同一 action-error **3+**；agent monologue **3+**；两种 action-observation 交替 **6+**；context window 错误重复；命中后停止或纠正 | [Stuck Detector 文档](https://docs.openhands.dev/sdk/guides/agent-stuck-detector.md)：明确列出 5 类模式，并说明按语义内容比较、忽略 ID/时间戳 |
| Aider | 反思轮数硬上限 | `max_reflections = 3`；达到后 warning “Only 3 reflections allowed, stopping.” 并停止 | `aider/coders/base_coder.py` L100–101、L939–943 |
| SWE-agent | 重复错误退出 | 连续格式/blocklist/bash 语法错误达到上限后 `exit_format`，不再继续烧 step | `sweagent/agent/agents.py` L1212–1218 |
| Cline | API 错误重试上限 | 429/5xx 指数退避，`max_retries=3`；这是“错误重试”，不是循环检测 | [Cline Errors 文档](https://docs.cline.bot/api/errors.md) Retry Strategies |
| **one-agent（改前）** | **只有总轮数上限** | `requestCount >= 80` 才终止；无 `stuck` / `consecutive` / `identical` / `alternating` 逻辑 | `public/assets/index-b6279fe4db.js` 静态检索；本机 harness 实测 |

对照结论：成熟 Agent 普遍把“重复动作/重复结果”作为一等公民，而不是只靠总步数。one-agent 的 80 轮上限能防无限循环，但太晚：一次循环仍可能产生几十次上游请求和工具副作用。

## 3. 候选方向评分

评分 1–5，越高越好；`风险` 表示引入回归/误杀的风险，分数越高越安全。

| 候选 | 用户影响 | 证据强度 | 实现成本 | 风险可控 | 可回测性 | 总分 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **工具循环/停滞熔断（本轮）** | 5 | 5 | 2（小） | 2（中，需防误杀） | 5 | **19/25** |
| 真实成本/计价（cost 全零） | 3 | 2 | 3 | 3 | 3 | 14/25 |
| HookBus 未接线 Hook 点 | 2 | 3 | 4 | 4 | 5 | 18/25（但用户价值低） |
| MCP 客户端 | 4 | 2 | 1 | 2 | 2 | 11/25 |
| 跨会话 memory/resume | 4 | 1 | 1 | 2 | 2 | 10/25 |

选点理由：循环熔断是唯一同时满足“证据确定、用户可感知、回归面小、可确定性回测”的 P0；成本计价需要外部价格表且容易过期，MCP/memory 超出单轮时间盒。

## 4. 改前证据（可复现）

### 4.1 静态

- `public/assets/index-b6279fe4db.js`（v32 最新产物）中 `requestCount >= 80` 存在；`stuck`、`consecutive`、`identical`、`maxSteps` 均无命中。
- 主循环 `Gl()` 只在 `stopReason === "error" || "aborted"` 时 `finishTurn` + `agent_end`；工具结果里的 `terminate` 由 `Vl()` 汇总，但没有任何地方为重复调用设置它。

### 4.2 动态（本机 Node vm + 真实产物 + 本机 SSE）

旧产物：

| 用例 | 上游请求 | 工具执行 | 熔断 |
| --- | ---: | ---: | ---: |
| 同参同结果 6 轮 | 7 | 6 | 0 |
| 同参同结果 30 轮 | 31 | 30 | 0 |
| 参数交替 a/b | 7 | 6 | 0 |
| 单次调用 | 2 | 1 | 0 |
| 单轮并行 3 个相同调用 | 2 | 3 | 0 |

同参同结果 6 轮时，工具结果尾部为 `same-content` × 6，`terminate:false`，无 error；模型继续被请求。

## 5. 方案设计

### P0（本轮已实现）

1. 在工具执行前 `Yl()` 检查：同一“工具名 + 规范化参数”已连续 3 次得到同一“结果摘要 + isError”时，第 4 次直接跳过并返回可读错误；第 5 次再重复则 `terminate=true`，结束本轮。
2. 在工具执行后 `Xl()` 记录签名：工具名 + 参数稳定序列化 + 结果摘要哈希 + isError。
3. 结果变化立即重置计数，因此“改代码 → 重跑测试（输出变化）”不会被误杀。
4. 只做连续判定，不做窗口/交替判定，避免把 `read(a) → read(b) → read(a)` 误判为循环。
5. 阈值 `window.__piLoopGuardCfg = { maxSame, maxBlocks }` 可覆盖并夹取：`maxSame ∈ [2,10]`，`maxBlocks ∈ [1,5]`；默认 3 / 2。
6. 观测：`window.__piLoopGuardStats` 暴露最近一次工具、连续次数、是否拦截、拦截次数、是否终止；不写日志、不带参数内容，避免泄露文件内容。

### P1（下一轮候选，不在本轮改）

- 交替 ping-pong 检测（OpenHands 的 6+ 交替模式）：用滑动窗口 + 语义签名，默认关闭或高阈值，避免误杀。
- 并行批次终止语义：当前第二轮并行 3 个相同调用中只有 2 个带 `terminate`，因为 `Yl()` 顺序检查、`Vl()` 要求所有结果都 terminate；若模型继续，第三轮才会整体终止。可在批次层增加“本批已判定循环”的标记，让同批全部 terminate。
- monologue / 无工具空转检测：连续 assistant 文本且无工具、无用户输入时提示或终止。
- 用户可见提示：在任务面板显示“检测到循环，已跳过 N 次”，而不是只把错误塞回模型。

### P2（明确不做）

- 语义级“不同参数但同一效果”检测（如相对/绝对路径、`cat` vs `read`）；需要工具语义层，误杀风险高。
- 跨会话 memory/resume、MCP 客户端、真实计价；均超出本轮单功能范围。
- 替换 80 轮总上限；本轮保留作为最后一道兜底。

## 6. 实现与锚点

补丁：`scripts/patch_loop_guard_v33.py`（确定性，3 个唯一锚点，重复执行幂等）

- 锚点 A：`Yl()` 内 `const l = Mm(o, n), a = Am(o, l);` 之后、`beforeToolCall` 之前插入检查。
- 锚点 B：`Xl()` 的 `return { toolCall: n.toolCall, ... }` 之前插入结果观察。
- 锚点 C：`async function Yl(...)` 之前插入结果感知状态机（WeakMap 按 Agent context 隔离，避免多会话互相污染）。

产物：`public/assets/index-a00c660365.js`（849643 bytes，sha256 `a00c660365b418d6ecdfbf251b04abac66fc52f7ff963e4bf729da764d393171`）
入口：`public/index.html` 引用同步更新。

未改：`src/index.js`、`src/logger.js`、`src/log-api.js`、代理超时/限流、流式解析/看门狗、依赖版本。

## 7. 验收结果

### 7.1 确定性回测（32/32 PASS）

命令：

```bash
python3 tests/loop_guard_backtest.py \
  --js public/assets/index-a00c660365.js \
  --baseline-js public/assets/index-b6279fe4db.js \
  --out reports/loop-guard-v33
```

关键结果：

| 用例 | 新产物 | 旧产物 |
| --- | --- | --- |
| 同参同结果 6 轮 | 5 请求 / 3 真实执行 / 2 拦截 / 1 terminate | 7 请求 / 6 执行 / 0 拦截 |
| 同参同结果 30 轮 | 5 请求 / 3 真实执行 / 2 拦截 | 31 请求 / 30 执行 |
| 结果持续变化 6 轮 | 7 请求 / 6 执行 / 0 拦截 | 7 / 6 / 0 |
| 参数交替 a/b | 7 请求 / 6 执行 / 0 拦截 | 7 / 6 / 0 |
| 换工具后重置 | 8 请求 / 7 执行 / 0 拦截 | 8 / 7 / 0 |
| 单轮并行 3 个相同调用 | 2 请求 / 3 执行 / 0 拦截 | 2 / 3 / 0 |
| 并行重复两轮 | 3 请求 / 3 真实执行 / 3 拦截 | 3 / 6 / 0 |
| 连续相同错误 | 5 请求 / 3 真实执行 / 2 拦截 | 7 / 6 / 0 |
| 参数键顺序不同 | 5 请求 / 3 真实执行 / 1 拦截 | 7 / 6 / 0 |
| 阈值夹取（1/0 → 2/1） | 3 请求 / 2 真实执行 / 1 拦截+terminate | — |

静态检查：版本标记、检查位置在 `beforeToolCall` 之前、观察位置在 `Xl` 返回之前、`isError` 参与摘要、参数键排序、80 轮总上限保留、代理/流式函数仍在，全部 PASS。

完整机器报告：`reports/loop-guard-v33/report.json` / `report.md`。

### 7.2 真实 API 复跑（moxuna `deepseek-flash`）

命令：

```bash
MOX_API_KEY=... node scripts/live_loop_guard_check.js public/assets/index-a00c660365.js
```

| 场景 | 上游请求 | 工具执行 | 熔断 | 结果 |
| --- | ---: | ---: | ---: | --- |
| 顺序 3 次 `read`（step1→step2→step3） | 4 | 3 | 0 | 正确输出 `ANSWER=triangle-7319` |
| 单轮并行 2 次 `read`（a.txt/b.txt） | 2 | 2 | 0 | 正确输出 `alpha` / `beta` |

原始记录（已脱敏，不含 Key）：`reports/loop-guard-v33/live-api.json`。

### 7.3 既有回归

- 13 套 CI 回测全绿：hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、proxy-timeout 32/32、stream-idle 26/26。
- `wrangler deploy --dry-run` 通过；catalog 2311 个模型；主 JS 与 `index.html` 引用一致。
- `tests/backtest.py` 需要本地 `wrangler dev :8787`，不在本轮 CI 清单内，未运行；不是本功能引入的失败。

## 8. 风险与遗留

- **误杀边界**：结果摘要取 `result.content` 文本 + 图片长度/首尾片段 + isError；若工具返回时间戳/随机 ID，摘要每次都变，不会熔断（宁可漏杀，不误杀）。
- **并行批次**：第二轮并行相同调用需要第三轮才整体 terminate；本轮测试覆盖“拦截”但不宣称“首轮并行批次一次终止”。已列入 P1。
- **结果被截断/空内容**：摘要基于模型实际看到的工具结果，空内容相同也会计数；这是有意的（空结果循环同样无进展）。
- **生产部署**：`main` push 即部署；本轮只推 feature 分支 / 开 PR，不直接触发生产部署。
- **PR 去重**：v29 #3、v32 #6 已合并；v30 #4、v31 #5 仍 open。本轮 v33 只改 `Yl/Xl` 工具内核，不触碰代理限流、流式截断、body 空闲看门狗，文件与逻辑均无重叠。

## 9. 复现命令

```bash
# 1) 生成产物
python3 scripts/patch_loop_guard_v33.py \
  --src public/assets/index-b6279fe4db.js \
  --out public/assets --html public/index.html

# 2) 确定性回测（含旧产物基线）
python3 tests/loop_guard_backtest.py \
  --js public/assets/index-a00c660365.js \
  --baseline-js public/assets/index-b6279fe4db.js \
  --out reports/loop-guard-v33

# 3) 构建
npx wrangler deploy --dry-run --outdir /tmp/dryrun
```
