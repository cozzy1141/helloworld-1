# one-agent v32 · 流式空闲看门狗回测报告

- 产物: `index-b6279fe4db.js`
- 上游: 本机 HTTP/1.1 真实 socket（正常/分片/半开静默/工具参数静默/首字节前静默）
- 结果: **26/26 PASS**

| 用例 | 结果 | 明细 |
| --- | --- | --- |
| T1 完整流不误报 | PASS | ["start","text_start","text_delta","text_end","done"] |
| T1 只请求 1 次 | PASS | requests=1 |
| T2 分片间隔小于阈值 → 正常完成 | PASS | ["start","text_start","text_delta","text_delta","text_delta","text_delta","text_delta","text_end","done"] |
| T2 只请求 1 次 | PASS | requests=1 |
| T3 静默 → error 事件 | PASS | types=start,text_start,text_delta,error |
| T3 文案为「空闲超时」 | PASS | ["响应流空闲超时：1 秒未收到上游数据，内容可能不完整，请重试。"] |
| T3 保留已流出文本 | PASS | text=partial |
| T3 不产生 done | PASS | has done |
| T3 不降级非流式（只 1 次请求） | PASS | requests=1 |
| T3 在阈值附近结束（<4s） | PASS | elapsed=710 |
| T4 工具参数静默 → error | PASS | types=start,toolcall_start,toolcall_delta,error |
| T4 不产生 toolcall_end（禁止执行残缺参数） | PASS | start,toolcall_start,toolcall_delta,error |
| T4 只请求 1 次 | PASS | requests=1 |
| T5 首字节前静默 → error | PASS | types=start,error |
| T5 文案为「响应超时」 | PASS | ["响应超时：1 秒内未收到上游数据，请重试。"] |
| T5 不降级非流式（只 1 次请求） | PASS | requests=1 |
| T6 用户 abort 仍为 aborted | PASS | [["aborted","已中止"]] |
| T7 阈值 100ms 被夹到 250ms 后仍超时 | PASS | elapsed=251 types=start,error |
| S1 存在空闲阈值函数 | PASS | static |
| S2 默认仍为 45s | PASS | static |
| S3 进度回调改为重新计时（不再 clearTimeout） | PASS | static |
| S4 ha 返回同一个 ni() 的 emitError | PASS | static |
| S5 超时显式 error 终态 | PASS | static |
| S6 超时不再进入非流式降级（分支内 return） | PASS | static |
| S7 v32 版本标记 | PASS | static |
| S8 旧的一次性 TTFB 回调已移除 | PASS | static |

## 覆盖点

1. 完整流与正常分片流不误报；每个 chunk 都会重置空闲计时。
2. 首字节后上游静默（socket 保持打开）→ `error`，文案含「空闲超时」，保留已流出文本，只请求 1 次。
3. 工具参数中途静默 → `error`，不产生 `toolcall_end`，禁止带残缺参数执行工具。
4. 首字节前静默 → `error`，文案含「响应超时」，不再降级非流式重复请求。
5. 用户主动 abort 仍为 `aborted`，不误报超时；阈值下限 250ms 夹取生效。

## 真实 API 对照（moxuna deepseek-flash，thinking disabled）

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| 基础流式 | PASS | 47 chunk / 31124 B，TTFB 1730ms，最大 chunk 间隔 68ms，`finish` 正常 |
| emoji + 中文 | PASS | `🐼🚀 中文 café — test` 原样返回 |
| 并行工具调用 | PASS | 4 个 `read` tool_calls，id `call_00..call_03`，参数分别指向 a/b/c/d |
| 长上下文 | PASS | prompt 28019 tokens，正确返回 `0123` |
| 两步工具闭环 | PASS | 第一步 `read(/workspace/a.txt)`，第二步基于 tool 结果回答 `hello-from-a.txt` |
| usage 统计 | PASS | prompt 274 / completion 40；第二步 cache hit 128 tokens |
| 401 / 400 / 503 | PASS | 无效 key→401；坏 JSON→400；坏模型→503，均有可读错误 |

**负向基线（旧产物 `index-104b65a7f1.js`）**：T1/T2 通过；T3 首字节后半开静默时 harness 4s 超时仍未结束，
证明旧实现会无限等待；静态检查 8 项全部失败（无空闲阈值、仍为一次性 `clearTimeout`）。
