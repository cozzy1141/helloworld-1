# v46 真实端点对照（基线 vs v46）

- 端点：`https://jpn.cdn.moxuna.com/v1/chat/completions` · 模型 `deepseek-flash` · 请求数 **10**
- 新产物：`public/assets/index-69e5b409b3.js`
- 基线：`public/assets/index-10b4d2a6ac.js`
- 结果：**16/16 PASS**

| 用例 | 侧 | HTTP | 耗时 | 说明 |
|---|---|---|---|---|
| L1_missing | base | 400 | 1146ms | An assistant message with 'tool_calls' must be followed by tool messages responding to eac |
| L1_missing | new | 200 | 1763ms |  |
| L2_zero | base | 400 | 1109ms | An assistant message with 'tool_calls' must be followed by tool messages responding to eac |
| L2_zero | new | 200 | 1980ms |  |
| L3_orphan | base | 400 | 1086ms | Messages with role 'tool' must be a response to a preceding message with 'tool_calls' (req |
| L3_orphan | new | 200 | 2512ms |  |
| L4_dup | base | 400 | 1273ms | Messages with role 'tool' must be a response to a preceding message with 'tool_calls' (req |
| L4_dup | new | 200 | 2070ms |  |
| C_valid | base | 200 | 1627ms |  |
| C_valid | new | 200 | 1644ms |  |

## 检查项

1. PASS — S1 v46 产物含 __piToolPairV46
2. PASS — S2 基线无配对修复（负对照）
3. PASS — S3 5 组 payload 均由真实 ss() 构造
4. PASS — C1 基线[L1_missing] 端点 400（会话卡死形态） http=400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. (i
5. PASS — C2 v46[L1_missing] 端点 200（可继续对话） http=200
6. PASS — C1 基线[L2_zero] 端点 400（会话卡死形态） http=400 An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. (i
7. PASS — C2 v46[L2_zero] 端点 200（可继续对话） http=200
8. PASS — C1 基线[L3_orphan] 端点 400（会话卡死形态） http=400 Messages with role 'tool' must be a response to a preceding message with 'tool_calls' (request_id: 61edb28b-e3
9. PASS — C2 v46[L3_orphan] 端点 200（可继续对话） http=200
10. PASS — C1 基线[L4_dup] 端点 400（会话卡死形态） http=400 Messages with role 'tool' must be a response to a preceding message with 'tool_calls' (request_id: 974fa72a-a4
11. PASS — C2 v46[L4_dup] 端点 200（可继续对话） http=200
12. PASS — C2 v46[C_valid] 端点 200（可继续对话） http=200
13. PASS — C2 v46[C_valid] 端点 200（可继续对话） http=200
14. PASS — C4 v46 合成结果如实：说明 b/c 未被读取，且不编造 b/c 内容 读取结果如下：

- **a.txt**：内容为 `ALPHA-11`，已成功读取。
- **b.txt**：**未成功读取**。工具返回说明该调用在本轮返回结果前被中止或中断，因此没有输出，我无法得知其内容。
- **c.txt**：**
15. PASS — C3 合法历史对照：三份内容都答出（ALPHA/BETA/GAMMA） 三个文件都成功读取了，内容如下：

- **a.txt**：`ALPHA-11`
- **b.txt**：`BETA-22`
- **c.txt**：`GAMMA-33`

没有读取失败的文件，以上内容均来自工具返回结果。
16. PASS — C5 可观测：出站合成计数 > 0 {"runs": 5, "synthesized": 4, "orphaned": 1, "duplicated": 1}
