# one-agent v35 · 流式实时渲染回调隔离回测报告

- 产物: `index-8dc28d19dc.js`
- 上游: 本机 HTTP/1.1 真实 SSE（文本流 / 工具调用流）
- 结果: **17/37 PASS**

| 用例 | 结果 | 明细 |
| --- | --- | --- |
| T1 无 hook → 文本完整 | PASS | text="hello world" |
| T1 无 hook → 只 1 次请求 | PASS | requests=1 |
| T1 无 hook → 无 error 事件 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T2 正常 hook → 文本完整 | PASS | text="hello world" |
| T2 正常 hook → 只 1 次请求 | PASS | delta=1 |
| T2 正常 hook → 逐事件回调 | PASS | calls=6 events=6 |
| T3 首事件抛错 → 仍 ok 且文本完整 | PASS | text="hello world" |
| T3 首事件抛错 → 不降级非流式（只 1 次请求） | FAIL | delta=2 |
| T3 首事件抛错 → 无 error 事件 | PASS | start,text_start,text_delta,text_delta,text_end,done |
| T3 首事件抛错 → 无未捕获 rejection | PASS | [] |
| T4 全抛错 → 仍 ok 且文本完整 | FAIL | text="" |
| T4 全抛错 → 只 1 次请求 | PASS | delta=1 |
| T4 全抛错 → 事件数量不丢（与无 hook 一致） | FAIL | throwAll=0 none=6 |
| T4 全抛错 → 有界重试（熔断） | PASS | hookCalls=2 |
| T4 全抛错 → 可观测计数 | FAIL | {"dropped":0,"trips":0,"rounds":0,"lastError":""} |
| T4 全抛错 → 无未捕获 rejection | FAIL | ["Cannot read properties of null (reading 'querySelector')"] |
| T5 toolcall 事件抛错 → 仍产生 toolCall | PASS | start,toolcall_start,toolcall_delta,toolcall_delta,toolcall_end,done |
| T5 工具名/参数完整 | PASS | read {"path":"a.txt"} |
| T5 toolcall 抛错 → 只 1 次请求 | FAIL | delta=2 |
| T6 hook 非函数 → 不抛且文本完整 | FAIL |  |
| T6 hook 非函数 → 只 1 次请求 | PASS | delta=1 |
| T7 子代理路径（enabled=false）不调用 hook | PASS | calls=0 state=ok |
| T7 子代理路径仍只 1 次请求 | PASS | delta=1 |
| T8 抛错后仍有 done 事件 | FAIL |  |
| T8 stopReason=stop | FAIL |  |
| T8 usage 未丢失 | FAIL |  |
| T10 maxErrors=1 → 只尝试 1 次 | FAIL | calls=2 |
| T10 maxErrors=0 被夹到 1 | FAIL | calls=2 |
| T10 正常 hook 不被阈值限制 | PASS | calls=6 |
| T11 事件类型序列一致 | FAIL | start,text_start,text_delta,text_delta,text_end,done vs  |
| S1 存在 v35 渲染回调隔离函数 | FAIL | static |
| S2 push 不再内联直调 __piLive | FAIL | static |
| S3 事件快照在 hook 之后无条件执行 | FAIL | static |
| S4 try/catch 包裹 hook | FAIL | static |
| S5 有界熔断 + 夹取配置 | FAIL | static |
| S6 可观测导出 | FAIL | static |
| S7 v35 版本标记 | FAIL | static |

## 覆盖点

1. `window.__piLive` 抛错不再冒泡进 `kg()/Ps()`，不会把已流出的内容判成 error。
2. 不再触发 `Eg()` 的非流式降级：同一轮只发 1 次上游请求（旧产物 2 次）。
3. 事件快照 `l.push(__piSnapEvent(h))` 无条件执行，抛错不丢事件、不丢文本/工具参数。
4. 渲染回调失败有界熔断（默认 3 次，`window.__piLiveGuardCfg.maxErrors` 夹取 1..100），
   `window.__piLiveGuard` 暴露 dropped/trips/rounds/lastError 供线上排查。
5. `enabled=false` 的子代理路径完全不触碰渲染通道。
