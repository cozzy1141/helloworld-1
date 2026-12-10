# v34 工具执行超时与取消传播回测

- 产物：`public/assets/index-8dc28d19dc.js`
- 基线：`public/assets/index-a00c660365.js`
- 结果：**43/43 PASS**

| 检查项 | 结果 | 细节 |
|---|---|---|
| S1 v34 版本标记存在 | PASS |  |
| S2 存在超时阈值读取函数 | PASS |  |
| S3 默认阈值 300s | PASS |  |
| S4 Ql 存在 | PASS |  |
| S5 Ql 用竞争包装真实执行（不再直接 await execute） | PASS | race=408180 |
| S6 传给工具的是合并信号 | PASS |  |
| S7 迟到拒绝被吞掉 | PASS |  |
| S8 逐工具 timeouts 覆盖 | PASS |  |
| S9 允许 0 表示关闭（不夹取） | PASS |  |
| S10 关键函数未被破坏 | PASS |  |
| T1 不再挂死（harness 未触发上限） | PASS | False |
| T1 超时收尾 1 次 | PASS | {'elapsed': 489, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 1, 'timeoutEnds': 1, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 1, 'hung': False, 'finalT |
| T1 结果为错误 | PASS | 1 |
| T1 错误文案含「执行超时」 | PASS | 工具 "read" 执行超时（1s），已放弃等待。请缩小单次任务规模后重试；长任务工具可声明自己的 timeoutMs。 |
| T1 不设 terminate（允许自我纠正） | PASS | 0 |
| T1 超时后继续请求（2 次） | PASS | 2 |
| T1 在 2s 内结束 | PASS | 489 |
| T1 统计可观测 | PASS | {'count': 1, 'aborted': 0, 'lastTool': 'read', 'lastMs': 400} |
| T2 中止后 1.5s 内收尾 | PASS | 302 |
| T2 结果为「已中止」 | PASS | {'elapsed': 302, 'requests': 1, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 1, 'timeoutEnds': 0, 'abortEnds': 1, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 1, 'hung': False, 'finalT |
| T2 中止信号传播到工具 | PASS | True |
| T2 不产生超时误报 | PASS | 0 |
| T3 快工具正常成功 | PASS | {'elapsed': 12, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalTe |
| T3 正常拿到终答 | PASS | FINAL |
| T3 未误记超时 | PASS | None |
| T4 慢工具按阈值超时 | PASS | {'elapsed': 407, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 1, 'timeoutEnds': 1, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 1, 'hung': False, 'finalT |
| T4 超时生效时间接近阈值（<1.2s） | PASS | 407 |
| T4 工具侧收到 abort 信号 | PASS | 404 |
| T4 记录实际阈值 | PASS | {'count': 1, 'aborted': 0, 'lastTool': 'read', 'lastMs': 400} |
| T5 逐工具 timeoutMs 生效（不被误杀） | PASS | {'elapsed': 811, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalT |
| T6 并行批次完整收尾（3 个结果） | PASS | {'elapsed': 407, 'requests': 2, 'toolCalls': 3, 'execStart': 3, 'execEnd': 3, 'toolErrors': 1, 'timeoutEnds': 1, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 2, 'agentEnd': 1, 'hung': False, 'finalT |
| T6 只有挂死那个超时 | PASS | {'elapsed': 407, 'requests': 2, 'toolCalls': 3, 'execStart': 3, 'execEnd': 3, 'toolErrors': 1, 'timeoutEnds': 1, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 2, 'agentEnd': 1, 'hung': False, 'finalT |
| T6 批次不挂死 | PASS | 407 |
| T7 错误结果回填给模型（请求 2 次） | PASS | 2 |
| T7 模型仍能给出终答 | PASS | FINAL |
| T8 过小阈值被抬到下限(100ms) | PASS | {'elapsed': 64, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalTe |
| T9 迟到抛错不产生 unhandledRejection | PASS | [] |
| T9 超时结果仍然只报一次 | PASS | {'elapsed': 405, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 1, 'timeoutEnds': 1, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 1, 'hung': False, 'finalT |
| T10 timeoutMs=0 关闭超时 | PASS | {'elapsed': 714, 'requests': 2, 'toolCalls': 1, 'execStart': 1, 'execEnd': 1, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 1, 'agentEnd': 1, 'hung': False, 'finalT |
| B1 基线 T1 确实挂死 | PASS | {'elapsed': 3002, 'requests': 1, 'toolCalls': 1, 'execStart': 1, 'execEnd': 0, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 0, 'hung': True, 'finalT |
| B2 基线 T2 中止无效 | PASS | {'elapsed': 3001, 'requests': 1, 'toolCalls': 1, 'execStart': 1, 'execEnd': 0, 'toolErrors': 0, 'timeoutEnds': 0, 'abortEnds': 0, 'terminateFlags': 0, 'okEnds': 0, 'agentEnd': 0, 'hung': True, 'finalT |
| B3 基线 T4 无视阈值、等满 1.5s | PASS | 1509 |
| B4 基线 T6 并行批次被挂死拖住 | PASS | 2 |
