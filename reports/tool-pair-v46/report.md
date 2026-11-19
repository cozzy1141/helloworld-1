# v46 工具消息配对回测

- 新产物：`public/assets/index-69e5b409b3.js`
- 基线：`public/assets/index-10b4d2a6ac.js`
- 结果：**61/61 PASS**

| # | 检查 | 结果 | 说明 |
|---|---|---|---|
| 1 | S1 新产物含 __piToolPairV46 | PASS |  |
| 2 | S1b ss() 入口调用一次 | PASS | count=1 |
| 3 | S1c helper 在顶层（文件末尾） | PASS |  |
| 4 | S1d 运行时导出 helper | PASS |  |
| 5 | S2 基线无配对修复（负对照） | PASS |  |
| 6 | E1[zero] 构造成功 | PASS |  |
| 7 | E1[zero] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 8 | E1[zero] tool 响应数 = 2 | PASS | 实际 2 |
| 9 | E1[zero] 输入未被改写 | PASS |  |
| 10 | E1[partial] 构造成功 | PASS |  |
| 11 | E1[partial] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 12 | E1[partial] tool 响应数 = 3 | PASS | 实际 3 |
| 13 | E1[partial] 输入未被改写 | PASS |  |
| 14 | E1[orphan] 构造成功 | PASS |  |
| 15 | E1[orphan] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 16 | E1[orphan] tool 响应数 = 0 | PASS | 实际 0 |
| 17 | E1[orphan] 输入未被改写 | PASS |  |
| 18 | E1[dup] 构造成功 | PASS |  |
| 19 | E1[dup] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 20 | E1[dup] tool 响应数 = 1 | PASS | 实际 1 |
| 21 | E1[dup] 输入未被改写 | PASS |  |
| 22 | E1[interleaved] 构造成功 | PASS |  |
| 23 | E1[interleaved] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 24 | E1[interleaved] tool 响应数 = 3 | PASS | 实际 3 |
| 25 | E1[interleaved] 输入未被改写 | PASS |  |
| 26 | E1[noid] 构造成功 | PASS |  |
| 27 | E1[noid] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 28 | E1[noid] tool 响应数 = 0 | PASS | 实际 0 |
| 29 | E1[noid] 输入未被改写 | PASS |  |
| 30 | E1[valid] 构造成功 | PASS |  |
| 31 | E1[valid] 配对约束成立 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 32 | E1[valid] tool 响应数 = 2 | PASS | 实际 2 |
| 33 | E1[valid] 输入未被改写 | PASS |  |
| 34 | E1b 合成结果 isError 语义/文案如实 | PASS | [{'role': 'tool', 'tool_call_id': 'c1', 'content': '[v46] `read` 未执行：该工具调用在本轮返回结果前被中止或中断（用户停止 / 网络中断 / 响应被截断），因此没有输出。如需结 |
| 35 | E1c 合成结果紧跟 assistant | PASS | ['system', 'user', 'assistant', 'tool', 'tool', 'user'] |
| 36 | E3 孤立结果内容逐字保留（降级为 user） | PASS |  |
| 37 | E4 重复结果只留一条 tool，第二条内容保留 | PASS | [{"role": "system", "content": "you are an agent"}, {"role": "user", "content": "hi"}, {"role": "assistant", "content":  |
| 38 | E11 缺 toolCallId 时不产出 undefined 字段 | PASS |  |
| 39 | E10 交错块：c3 合成结果插在 user 之前（序列 assistant,tool(c2),tool(c3),user） | PASS | [('system', None), ('user', None), ('assistant', None), ('tool', 'c1'), ('assistant', None), ('tool', 'c2'), ('tool', 'c |
| 40 | E5 零回归[validFull] 与基线逐字节一致 | PASS | 新/旧 payload 不同 |
| 41 | E5 零回归[validPrompt] 与基线逐字节一致 | PASS | 新/旧 payload 不同 |
| 42 | E5 零回归[validAnthropic] 与基线逐字节一致 | PASS | 新/旧 payload 不同 |
| 43 | E5b 零回归[valid] wire 摘要一致 | PASS |  |
| 44 | B1 基线[zero] 缺结果 | PASS |  |
| 45 | B2 基线[partial] 缺 2 条 | PASS |  |
| 46 | B3 基线[orphan] 孤儿 tool 未被降级 | PASS |  |
| 47 | B4 基线[dup] 重复 tool 未被去重 | PASS |  |
| 48 | B5 基线[interleaved] 缺 c3 | PASS |  |
| 49 | E6 幂等：两次构造 payload 相同 | PASS |  |
| 50 | E8[seq] 批次返回结果数 < 3（缺陷真实存在） | PASS | ['c1'] |
| 51 | E8[seq] 出站补齐后配对合法 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 52 | E8[seq] 出站 tool 响应数 = 3 | PASS |  |
| 53 | E8[par] 批次返回结果数 < 3（缺陷真实存在） | PASS | ['c1', 'c2'] |
| 54 | E8[par] 出站补齐后配对合法 | PASS | [{"role": "system", "id": null, "calls": [], "text": "you are an agent"}, {"role": "user", "id": null, "calls": [], "tex |
| 55 | E8[par] 出站 tool 响应数 = 3 | PASS |  |
| 56 | E12 prompt 协议模式：补齐 2 条 tool 响应 | PASS | {'ok': True, 'wire': [{'role': 'system', 'id': None, 'text': 'you are an agent\n\n## 工具调用协议\n本次对话支持以下工具（由'}, {'role': 'u |
| 57 | E13 anthropic：tool_use 与 tool_result 一一对应 | PASS | {'ok': True, 'uses': ['c1', 'c2'], 'results': ['c1', 'c2']} |
| 58 | E14 空消息不抛异常 | PASS |  |
| 59 | E14b 未知 role 不引入伪造工具消息（与基线同形） | PASS | [{'role': 'system', 'id': None, 'calls': [], 'text': 'you are an agent'}, {'role': 'user', 'id': None, 'calls': [], 'tex |
| 60 | E15 2000 条历史构造 < 150ms | PASS | {'ms': 10, 'count': 1501} |
| 61 | E16 统计可观测（synthesized > 0） | PASS | {'runs': 26, 'synthesized': 21, 'orphaned': 4, 'duplicated': 2} |
