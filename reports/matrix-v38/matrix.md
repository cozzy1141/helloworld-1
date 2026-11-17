# 场景矩阵（v36 · 9 类）

- 端点：`https://jpn.cdn.moxuna.com/v1` / `deepseek-flash`
- 结果：**15/15 PASS**

| # | 场景 | 结果 | 证据 |
|---|---|---|---|
| | 1 基础对话 | ✅ | `HTTP 200 1.19s {'role': 'assistant', 'content': '收到'}` |
| | 2 流式 SSE | ✅ | `HTTP 200 chunks=11 done=True text='1\n2\n3\n4\n5' 1.58s` |
| | 3 工具调用带 offset/limit | ✅ | `HTTP 200 tool_calls=1 args={"path": "/workspace/big.txt", "offset": 4900, "limit": 11}` |
| | 4 长上下文检索 | ✅ | `HTTP 200 prompt_tokens=5225 content='NEEDLE-7f3a9c'` |
| | 5a 401 无效 Key | ✅ | `HTTP 401 {"error":{"code":"","message":"Invalid token (request id: 202611172349027301940068268d9d68YwA4Yfl)","type":"new_api_erro` |
| | 5b 400 非法 JSON 请求体 | ✅ | `HTTP 400 {"error":{"code":"","message":"无效的请求，无效的请求，invalid JSON request body (request id: 202611172349031526188138268d9d67pTcQsc` |
| | 5c 未知模型明确报错 | ✅ | `HTTP 503 {"error":{"code":"model_not_found","message":"分组 国模渠道 下模型 no-such-model-v36 无可用渠道（distributor） (request id: 202611172349036547940368268d9d65z65ye1v)","` |
| | 6 并发 3 路 | ✅ | `[(200, 1.3), (200, 1.36), (200, 1.35)] wall=1.36s` |
| | 7 多步任务回灌 | ✅ | `HTTP 200 content='zz9'` |
| | 9 usage 字段齐全 | ✅ | `usage={"prompt_tokens": 433, "completion_tokens": 2, "total_tokens": 435, "prompt_tokens_details": {"cached_tokens": 0}, "prompt_cache_hit_tokens": 0, "prompt_c` |
| | 8 M1 429 后重试成功 | ✅ | `{"text":"ok-after-retry","req":2,"errors":[]}` |
| | 8 M2 连续 500 重试上限 | ✅ | `{"req":3,"errors":["[object Object]"],"dt":93}` |
| | 8 M3 非 JSON 响应体归一化错误 | ✅ | `{"errors":["[object Object]"],"dt":5}` |
| | 8 M4 首字节前静默快速失败 | ✅ | `{"errors":["[object Object]"],"dt":604}` |
| | 8 M5 mock 正常响应可解析 | ✅ | `{"text":"ok-local","errors":[]}` |
