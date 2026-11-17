# v34 工具执行超时与取消传播回测

- 产物：`public/assets/index-a00c660365.js`
- 基线：`(未提供)`
- 结果：**16/39 PASS**

| 检查项 | 结果 | 细节 |
|---|---|---|
| S1 v34 版本标记存在 | FAIL |  |
| S2 存在超时阈值读取函数 | FAIL |  |
| S3 默认阈值 300s | PASS |  |
| S4 Ql 存在 | PASS |  |
| S5 超时/中止竞争包住真实 execute | FAIL | race=-1 exec=404252 |
| S6 信号合并在 execute 调用内 | PASS |  |
| S7 迟到拒绝被吞掉 | FAIL |  |
| S8 逐工具 timeouts 覆盖 | PASS |  |
| S9 允许 0 表示关闭（不夹取） | PASS |  |
| S10 关键函数未被破坏 | PASS |  |
| T1 不再挂死（harness 未触发上限） | FAIL | True |
| T1 超时收尾 1 次 | FAIL | {'elapsed': 3001, 'requests': 1, 'toolCalls': 1, 'execStart': 1, 'execEnd': 0, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 0, 'hung': True, 'finalT |
| T1 结果为错误 | FAIL | 0 |
| T1 错误文案含「执行超时」 | FAIL |  |
| T1 不设 terminate（允许自我纠正） | PASS | 0 |
| T1 超时后继续请求（2 次） | FAIL | 1 |
| T1 在 2s 内结束 | FAIL | 3001 |
| T1 统计可观测 | FAIL | None |
| T2 中止后 1.5s 内收尾 | FAIL | 3003 |
| T2 结果为「已中止」 | FAIL | {'elapsed': 3003, 'requests': 1, 'toolCalls': 1, 'execStart': 1, 'execEnd': 0, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 0, 'hung': True, 'finalT |
| T2 中止信号传播到工具 | PASS | True |
| T2 不产生超时误报 | PASS | 0 |
| T3 快工具正常成功 | PASS | {'elapsed': 14, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalTe |
| T3 正常拿到终答 | PASS | FINAL |
| T3 未误记超时 | PASS | None |
| T4 慢工具按阈值超时 | FAIL | {'elapsed': 1508, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'final |
| T4 超时生效时间接近阈值（<1.2s） | FAIL | 1508 |
| T4 工具侧收到 abort 信号 | FAIL | 0 |
| T4 记录实际阈值 | FAIL | None |
| T5 逐工具 timeoutMs 生效（不被误杀） | PASS | {'elapsed': 810, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalT |
| T6 并行批次完整收尾（3 个结果） | FAIL | {'elapsed': 3001, 'requests': 1, 'toolCalls': 3, 'execStart': 3, 'execEnd': 2, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 2, 'agentEnd': 0, 'hung': True, 'finalT |
| T6 只有挂死那个超时 | FAIL | {'elapsed': 3001, 'requests': 1, 'toolCalls': 3, 'execStart': 3, 'execEnd': 2, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 2, 'agentEnd': 0, 'hung': True, 'finalT |
| T6 批次不挂死 | FAIL | 3001 |
| T7 错误结果回填给模型（请求 2 次） | FAIL | 1 |
| T7 模型仍能给出终答 | FAIL |  |
| T8 过小阈值被抬到下限(1s) | PASS | {'elapsed': 606, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalT |
| T9 迟到抛错不产生 unhandledRejection | PASS | [] |
| T9 超时结果仍然只报一次 | FAIL | {'elapsed': 905, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 1, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 1, 'hung': False, 'finalT |
| T10 timeoutMs=0 关闭超时 | PASS | {'elapsed': 706, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalT |
