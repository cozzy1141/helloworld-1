# v33 工具循环熔断回测

- 产物：`public/assets/index-a00c660365.js`
- 基线：`public/assets/index-b6279fe4db.js`
- 结果：**36/36 PASS**

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| S1 v33 版本标记存在 | PASS | `` |
| S2 结果感知的状态机存在 | PASS | `` |
| S3 默认 maxSame=3 | PASS | `` |
| S4 默认 maxBlocks=2 | PASS | `` |
| S5 熔断检查位于 beforeToolCall 之前 | PASS | `check=403011 hook=403115` |
| S6 结果观察位于 Xl 返回之前 | PASS | `obs=405569 ret=405622` |
| S7 结果摘要包含 isError | PASS | `` |
| S8 参数键排序（稳定签名） | PASS | `` |
| S9 保留 80 轮总熔断 | PASS | `` |
| S10 代理/限流/流式关键函数仍在 | PASS | `` |
| T1 只真实执行 3 次 | PASS | `{'elapsed': 73, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检` |
| T1 拦截 2 次（第 4 次跳过、第 5 次终止） | PASS | `{'elapsed': 73, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检` |
| T1 最后一次带 terminate | PASS | `{'elapsed': 73, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检` |
| T1 请求数从 7 降到 5 | PASS | `{'elapsed': 73, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检` |
| T1 触发 agent_end | PASS | `{'elapsed': 73, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检` |
| T1 熔断文案可读 | PASS | `检测到循环：read 连续 3 次返回相同结果且参数未变，已阻止第 2 次重复调用并结束本轮，避免继续消耗 token。请更换参数/工具，或直接基于已有结果回答。` |
| T2 不误熔断（6 次全执行） | PASS | `{'elapsed': 21, 'requests': 7, 'execStart': 6, 'execEnd': 6, 'realExec': 6, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'F` |
| T2 正常拿到终答 | PASS | `FINAL` |
| T3 交替参数不误熔断 | PASS | `{'elapsed': 10, 'requests': 7, 'execStart': 6, 'execEnd': 6, 'realExec': 6, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'F` |
| T4 换工具后计数重置（6 read + 1 write 全执行） | PASS | `{'elapsed': 16, 'requests': 8, 'execStart': 7, 'execEnd': 7, 'realExec': 7, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'F` |
| T5 单轮并行全部执行，不误杀 | PASS | `{'elapsed': 4, 'requests': 2, 'execStart': 3, 'execEnd': 3, 'realExec': 3, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'FI` |
| T6 第二轮相同并行被拦截 | PASS | `{'elapsed': 5, 'requests': 3, 'execStart': 6, 'execEnd': 6, 'realExec': 3, 'blocked': 3, 'blockedTerminate': 2, 'toolErrors': 3, 'agentEnd': 1, 'harnessError': [], 'finalText': 'FI` |
| T7 连续相同错误也会熔断 | PASS | `{'elapsed': 7, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 5, 'agentEnd': 1, 'harnessError': [], 'finalText': '检测` |
| T8 键顺序不同仍识别为同一调用 | PASS | `{'elapsed': 8, 'requests': 5, 'execStart': 4, 'execEnd': 4, 'realExec': 3, 'blocked': 1, 'blockedTerminate': 0, 'toolErrors': 1, 'agentEnd': 1, 'harnessError': [], 'finalText': 'FI` |
| T9 maxSame=1 被夹到 2，maxBlocks=0 被夹到 1 | PASS | `{'elapsed': 4, 'requests': 3, 'execStart': 3, 'execEnd': 3, 'realExec': 2, 'blocked': 1, 'blockedTerminate': 1, 'toolErrors': 1, 'agentEnd': 1, 'harnessError': [], 'finalText': '检测` |
| T10 30 轮重复只跑 5 次请求（不是 31 次） | PASS | `{'elapsed': 7, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检测` |
| T11 第一轮同参同结果仍熔断（5 请求 / 3 执行 / 2 拦截） | PASS | `{'first': {'requests': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'agentEnd': 1}, 'second': {'requests': 3, 'execEnd': 2, 'realExec': 2, 'blocked': 0, 'agentEnd': 1}, 'harnessEr` |
| T11 第二轮同参同结果不被误熔断（3 请求 / 2 执行 / 0 拦截） | PASS | `{'first': {'requests': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'agentEnd': 1}, 'second': {'requests': 3, 'execEnd': 2, 'realExec': 2, 'blocked': 0, 'agentEnd': 1}, 'harnessEr` |
| T12 并行内核路径同样熔断（5 请求 / 3 执行 / 2 拦截 / 1 terminate） | PASS | `{'elapsed': 9, 'requests': 5, 'execStart': 5, 'execEnd': 5, 'realExec': 3, 'blocked': 2, 'blockedTerminate': 1, 'toolErrors': 2, 'agentEnd': 1, 'harnessError': [], 'finalText': '检测` |
| T13 并行单轮 4 个相同调用首轮全执行（不误杀），第二轮全拦截并结束 | PASS | `{'elapsed': 7, 'requests': 3, 'execStart': 8, 'execEnd': 8, 'realExec': 4, 'blocked': 4, 'blockedTerminate': 3, 'toolErrors': 4, 'agentEnd': 1, 'harnessError': [], 'finalText': 'FI` |
| B1 基线确实执行 6 次 | PASS | `{'elapsed': 92, 'requests': 7, 'execStart': 6, 'execEnd': 6, 'realExec': 6, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'F` |
| B2 基线确实请求 7 次 | PASS | `{'elapsed': 92, 'requests': 7, 'execStart': 6, 'execEnd': 6, 'realExec': 6, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText': 'F` |
| B3 基线没有熔断统计 | PASS | `None` |
| B4 新产物比基线少 2 次请求 | PASS | `5 < 7` |
| B5 30 轮基线确实请求 31 次 | PASS | `{'elapsed': 52, 'requests': 31, 'execStart': 30, 'execEnd': 30, 'realExec': 30, 'blocked': 0, 'blockedTerminate': 0, 'toolErrors': 0, 'agentEnd': 1, 'harnessError': [], 'finalText'` |
| B6 30 轮新产物省 26 次请求 | PASS | `5 vs 31` |
