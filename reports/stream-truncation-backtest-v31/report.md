# one-agent v31 · 流式截断/中断终态回测报告

- 产物: `index-5e8df10b1b.js`
- 上游: `deepseek-flash` @ `jpn.cdn.moxuna.com`（真实 SSE 字节夹具，见 `tests/fixtures/v31/`）
- 结果: **33/33 PASS**

| 用例 | 结果 | 明细 |
| --- | --- | --- |
| T1 完整流 state=ok | PASS | {"state":"ok","content":true,"usedMaxTokens":8192} |
| T1 完整流无截断标记 | PASS | truncated=undefined |
| T1 完整流产出 done 事件 | PASS | start,text_start,text_delta,text_delta,text_delta,text_delta,text_end,done |
| T1 完整流只请求 1 次 | PASS | calls=1 |
| T2 无 [DONE] 但有 finish_reason → ok | PASS | {"state":"ok","content":true,"usedMaxTokens":8192} |
| T2 不误报截断 | PASS | truncated=undefined |
| T2b finish_reason=length → ok | PASS | {"state":"ok","content":true,"usedMaxTokens":8192} |
| T2b length 不误报截断 | PASS | truncated=undefined |
| T3 截断 state=error | PASS | {"state":"error","content":true,"truncated":true,"terminal":true} |
| T3 截断标记 truncated | PASS | truncated=true |
| T3 terminal=true（不退化非流式） | PASS | terminal=true |
| T3 只请求 1 次（不重复计费） | PASS | calls=1 |
| T3 有 error 事件 | PASS | errors=1 |
| T3 error 文案说明中断 | PASS | 响应流在完成前中断：上游未发送结束标记，内容可能不完整，请重试。 |
| T3 部分消息 stopReason=error | PASS | error |
| T3 不产出 done 事件 | PASS | has done |
| T3 已流出的内容保留 | PASS | content |
| T4 夹具含工具参数结束分片 | PASS | cut=17 |
| T4 工具截断 state=error | PASS | {"state":"error","content":true,"truncated":true,"terminal":true} |
| T4 不产生 toolcall_end（禁止执行残缺参数） | PASS | toolcall_end |
| T4 只请求 1 次 | PASS | calls=1 |
| T5 读流抛错 state=error | PASS | {"state":"error","content":true,"interrupted":true,"terminal":true} |
| T5 已收到内容 → terminal | PASS | terminal=true |
| T5 不退化非流式（1 次请求） | PASS | calls=1 |
| T6 首字节前失败仍重试（max=1 → 2 次） | PASS | calls=2 |
| T6 重试耗尽后 state=error | PASS | {"state":"error","content":false,"interrupted":false,"terminal":false} |
| T7 空流仍为 empty | PASS | {"state":"empty","content":false} |
| S1 旧的无条件 finish 已移除 | PASS | static |
| S2 k g 返回 truncated 标记 | PASS | static |
| S3 Ps 先判 truncated | PASS | static |
| S4 截断走 terminal error | PASS | static |
| S5 中断 catch 标记 terminal | PASS | static |
| S6 v31 版本标记 | PASS | static |

## 修复前后对照

| 产物 | 结果 | 说明 |
| --- | --- | --- |
| `index-104b65a7f1.js`（修复前） | 17/33 | 内容后 EOF 被当成 `ok`；工具参数中途 EOF 仍产生 `toolcall_end`；读流中断无 `terminal` |
| `index-5e8df10b1b.js`（修复后） | 33/33 | 截断 → `error+truncated+terminal`；不执行残缺工具；不退化非流式 |

同一套回测可直接复现：`python3 tests/stream_truncation_backtest.py --js public/assets/index-104b65a7f1.js`

## 覆盖点

1. 完整流（含 `[DONE]`）不误报；有 `finish_reason` 无 `[DONE]`、`finish_reason=length` 均按正常完成。
2. 内容后 EOF（无结束标记）→ `error` + `truncated` + `terminal`，只请求 1 次，保留已流出内容。
3. 工具参数中途 EOF → `error`，**不产生 `toolcall_end`**，禁止带残缺参数执行工具。
4. 读流抛错且已有内容 → `terminal`，不退化非流式重复请求（避免重复计费）。
5. 首字节前失败仍走既有退避重试；空流仍为 `empty`（语义不变）。
