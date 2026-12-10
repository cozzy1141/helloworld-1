# v34 · 工具执行超时与取消传播（对标 OpenHands/Aider 系生态的工具运行时）

> 本轮只做一个点：**工具执行的生命周期边界（超时 / 取消 / 迟到失败）**。
> 分支 `feat/tool-timeout-20261119`（stacked on `feat/loop-guard-20261119`，即 v33 PR #7）。

## 1. 选点评分

| 候选功能 | 用户价值 | 缺口程度 | 实现成本（低=5） | 回归风险（低=5） | Runtime 适配 | 合计 |
|---|---|---|---|---|---|---|
| **A. 工具执行超时 + 取消传播** | 5 | 5 | 4 | 4 | 5 | **23** |
| B. 流式 UI 回调异常隔离（v32 遗留） | 3 | 4 | 5 | 4 | 5 | 21 |
| C. 并行批次整体 terminate（v33 遗留） | 2 | 3 | 4 | 4 | 5 | 18 |
| D. 工具结果上下文预算 | 3 | 3 | 4 | 3 | 4 | 17 |
| E. 多模型路由与降级 | 3 | 2 | 2 | 3 | 4 | 14 |

A 未出现在进度文件中（v29 是 Worker 代理 TTFB、v32 是流式 body 空闲、v33 是循环熔断，
都不覆盖「工具自身不返回」）。与 open PR #4/#5/#7 无重叠。

## 2. 能力对照表（上游源码 vs one-agent）

| 维度 | 上游做法（源码级） | one-agent v33 现状 |
|---|---|---|
| 逐工具超时 | Vercel AI SDK `packages/ai/src/prompt/request-options.ts`：`timeout: { toolMs, tools: { <name>Ms } }` | 无（`Ql()` 直接 await） |
| 取消传播 | 同仓 `util/merge-abort-signals.ts`：`AbortSignal.timeout(toolMs)` + `AbortSignal.any([...])`，作为 `abortSignal` 传进每个的工具 execute | 只传 run signal；内核不参与竞争，abort 对执行中的工具无效 |
| 超时结果语义 | OpenAI Agents SDK `src/agents/tool.py`：`asyncio.wait_for` 竞争，默认 `"Tool 'x' timed out after N seconds."` 作为工具结果回填（`timeout_behavior=error_as_result`） | 无 |
| 默认阈值 | MCP TS SDK `DEFAULT_REQUEST_TIMEOUT_MSEC = 60_000`（+ signal 取消） | 无 |
| 命令级超时 | SWE-agent `sweagent/environment/swe_env.py`：`BashAction(timeout=...)`，默认 25s/命令 | `shell` 工具有自己的 timeout（1s–180s），但**挂在自己实现里**，内核无兜底 |
| 迟到失败 | Vercel/OpenAI SDK 均由竞争者持有并吞掉落败分支 | 无（潜在 unhandledRejection） |

结论：one-agent 的工具运行时缺少**统一的生命周期边界**——超时只能由每个工具自己实现（目前只有 `shell`），
而 `execute` 里任何一处 Promise 泄漏都会让整轮 run 永久挂住。

## 3. 真实测试矩阵（端点 `jpn.cdn.moxuna.com/v1`，模型 `deepseek-flash`）

完整原始数据：`reports/tool-timeout-v34/live-matrix.json`（16 条，约 18 次请求）。

| 场景 | 结果 | 证据 |
|---|---|---|
| R1 基础对话 | 200 / 1.04s | usage 9→6（15），有 content |
| R2 多轮记忆 | 200 / 1.21s | 记住 41 → 回答 `42` |
| R3 流式 | 200 / 1.16s | 12 chunks、9 deltas、`[DONE]`、usage 12→9 |
| R4 并行工具声明 | 200 / 1.30s | `tool_calls=2`，`read`+`search` |
| R5 工具结果回填 | 200 / 1.10s | 二次请求复用结果，回答 `hello-world` |
| R6 伪造 `tool_call_id` | **400** | 协议错误可区分 |
| R7 长上下文 | 200 / 2.20s | prompt 18 609 tokens（35 289 字符） |
| R8 错误 Key | **401** | `Invalid token` |
| R9 空 messages | **500**（上游行为） | 框架侧需前置校验，不属本轮 |
| R10 非法 JSON | **400** | — |
| R11 未知模型 | **503** | 前端 `__piRetryable` 会重试，已被 v32 静态覆盖 |
| R12 emoji/非 ASCII | 200 / 1.36s | 回显 `🙂→✅` |
| R13 3 并发 | 3×200 / 1.34s | 无串扰 |
| R14 端点前置 Cloudflare | 403 `error code: 1010` | 默认 `Python-urllib` UA 被拦；探针脚本已显式声明 UA |
| 未验证 | 真实 429 / 真实 5xx 风暴 | 预算内不压测，避免触发风控与放大流量 |

工具生命周期端到端（`scripts/live_tool_timeout_check.js`，真实 API + 永不返回的工具）：

| 用例 | v33 基线 | v34 |
|---|---|---|
| 调用永不返回的工具（超时 2.5s） | **挂死 6s 无结果**，exec_end=0，烧 342 tokens 无产出 | 5.8s 收尾：超时错误回填 → 二次请求 → 终答「slow_probe 调用超时…」 |
| 执行中点停止 | 无效（仍挂死） | 1.5s 收尾，结果 `Operation aborted`，`stats.aborted=1` |
| 正常工具闭环 | 通过 | 通过，`finalText=hello-v34`，cacheRead=128 |

## 4. 差距清单

1. **工具永不返回 → 整轮挂死**（P0）。现象：`exec_start=1`、`exec_end=0`、无 `agent_end`，
   harness 3s/6s 上限触发仍无结果。根因：`Ql()` 无超时。影响：用户侧功能不可用、成本白烧（342 tokens/次）。
2. **停止按钮对执行中的工具无效**（P1）。现象：`abort()` 后 `sigAborted=true` 但工具仍不结束，
   run 不结束。根因：内核不参与取消竞争。影响：交互失控、资源泄漏。
3. **迟到失败无主**（P1）。现象：放弃等待后工具 reject → unhandledRejection。
4. **阈值不可配**（P2）。现象：无 `tool.timeoutMs`、无全局开关，长任务工具只能各自造轮子。
5. **可观测缺失**（P2）。现象：`window.__piLoopGuardStats` 有，但工具超时无任何统计。

主动提问（附证据）：

1. 工具挂死后再次发消息会发生什么？——`prompt()` 抛 `Agent is already processing`，用户只能刷新。
2. 停止后是否残留连接/会话？——v34 前工具 Promise 仍在跑，只置了 signal；Worker/子代理仍持有引用。
3. 超时会不会导致重复副作用？——不会：超时只回填错误结果，工具不重放；重复调用由模型决定，v33 熔断兜底。
4. 超时后界面看到什么？——工具卡片显示错误文本（`isError=true`），且有 `details.__piToolTimeout`。
5. 会不会误杀长任务？——`crawl` 900s、`subagent` 1800s、`deploy` 显式关闭，`shell` 自身上限 180s < 300s。
6. 密钥会不会进日志？——本轮改动不碰日志/网络；`live_api_matrix_v34.py` 只读 env，不打印 Key。

## 5. 方案与验收

- P0：`Ql()` 加「真实执行 vs 超时 vs 用户中止」竞争；超时/中止立即收尾并释放监听。
- P1：合并信号传播到工具；落败分支 `.catch(()=>{})` 吞掉迟到失败；超时结果不设 `terminate`。
- P2：`tool.timeoutMs` 逐工具覆盖 + `0` 关闭；`window.__piToolTimeoutMs`（夹取 100ms–1h）；
  `window.__piToolTimeoutStats`。

验收（全部可执行）：

```bash
python3 tests/tool_timeout_backtest.py --js public/assets/index-5285dcbc10.js \
  --baseline-js public/assets/index-a00c660365.js --out reports/tool-timeout-v34   # 46/46 PASS（含 S7b / T11）
python3 scripts/patch_tool_timeout_v34.py --src public/assets/index-a00c660365.js --out /tmp/v34check  # 幂等、sha256 一致
npx wrangler deploy --dry-run --outdir /tmp/dryrun-v34                                # 通过
```

不做清单：

- 不做「整轮 run 总时长上限」（`stepMs/totalMs`）——需要与 80 轮兜底、多会话并发一起设计；
- 不改 `shell`/`crawl`/`deploy` 的内部实现，只声明它们的 `timeoutMs`；
- 不引入 `AbortSignal.any/timeout`（Safari 17.4 之前无），用 `AbortController` 手工转发；
- 不做「超时自动重试工具」（副作用不可控，交由模型与 v33 熔断处理）。
