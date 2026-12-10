# one-agent v35 · 流式实时渲染回调隔离回测报告

- 产物: `index-b0cf9ca4c3.js`
- 上游: 本机 HTTP/1.1 真实 SSE（文本流 / 工具调用流）
- 结果: **37/37 PASS**

| 用例 | 结果 | 明细 |
| --- | --- | --- |
| T1 无 hook → 文本完整 | PASS | text="hello world" |
| T1 无 hook → 只 1 次请求 | PASS | requests=1 |
| T1 无 hook → 无 error 事件 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T2 正常 hook → 文本完整 | PASS | text="hello world" |
| T2 正常 hook → 只 1 次请求 | PASS | delta=1 |
| T2 正常 hook → 逐事件回调 | PASS | calls=6 events=6 |
| T3 首事件抛错 → 仍 ok 且文本完整 | PASS | text="hello world" |
| T3 首事件抛错 → 不降级非流式（只 1 次请求） | PASS | delta=1 |
| T3 首事件抛错 → 无 error 事件 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T3 首事件抛错 → 无未捕获 rejection | PASS | [] |
| T4 全抛错 → 仍 ok 且文本完整 | PASS | text="hello world" |
| T4 全抛错 → 只 1 次请求 | PASS | delta=1 |
| T4 全抛错 → 事件数量不丢（与无 hook 一致） | PASS | throwAll=6 none=6 |
| T4 全抛错 → 有界重试（熔断） | PASS | hookCalls=3 |
| T4 全抛错 → 可观测计数 | PASS | {"dropped":4,"trips":1,"rounds":3,"lastError":"Cannot read properties of null (reading 'querySelector')"} |
| T4 全抛错 → 无未捕获 rejection | PASS | [] |
| T5 toolcall 事件抛错 → 仍产生 toolCall | PASS | start,toolcall_start,toolcall_delta,toolcall_delta,toolcall_end,done |
| T5 工具名/参数完整 | PASS | read {"path":"a.txt"} |
| T5 toolcall 抛错 → 只 1 次请求 | PASS | delta=1 |
| T6 hook 非函数 → 不抛且文本完整 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T6 hook 非函数 → 只 1 次请求 | PASS | delta=1 |
| T7 子代理路径（enabled=false）不调用 hook | PASS | calls=0 state=ok |
| T7 子代理路径仍只 1 次请求 | PASS | delta=1 |
| T8 抛错后仍有 done 事件 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T8 stopReason=stop | PASS | stop |
| T8 usage 未丢失 | PASS | {"input":11,"output":2,"totalTokens":13,"cost":0,"cacheRead":0,"cacheWrite":0,"reasoning":0} |
| T10 maxErrors=1 → 只尝试 1 次 | PASS | calls=1 |
| T10 maxErrors=0 被夹到 1 | PASS | calls=1 |
| T10 正常 hook 不被阈值限制 | PASS | calls=6 |
| T11 事件类型序列一致 | PASS | start,text_start,text_delta,text_delta,text_end,done vs start,text_start,text_delta,text_delta,text_end,done |
| S1 存在 v35 渲染回调隔离函数 | PASS | static |
| S2 push 不再内联直调 __piLive | PASS | static |
| S3 事件快照在 hook 之后无条件执行 | PASS | static |
| S4 try/catch 包裹 hook | PASS | static |
| S5 有界熔断 + 夹取配置 | PASS | static |
| S6 可观测导出 | PASS | static |
| S7 v35 版本标记 | PASS | static |

## 覆盖点

1. `window.__piLive` 抛错不再冒泡进 `kg()/Ps()`，不会把已流出的内容判成 error。
2. 不再触发 `Eg()` 的非流式降级：同一轮只发 1 次上游请求（旧产物 2 次）。
3. 事件快照 `l.push(__piSnapEvent(h))` 无条件执行，抛错不丢事件、不丢文本/工具参数。
4. 渲染回调失败有界熔断（默认 3 次，`window.__piLiveGuardCfg.maxErrors` 夹取 1..100），
   `window.__piLiveGuard` 暴露 dropped/trips/rounds/lastError 供线上排查。
5. `enabled=false` 的子代理路径完全不触碰渲染通道。
