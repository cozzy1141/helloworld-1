# 场景矩阵（v36 · 9 类）

- 端点：`https://jpn.cdn.moxuna.com/v1` / `deepseek-flash`
- 结果：**15/15 PASS**

| # | 场景 | 结果 | 证据 |
|---|---|---|---|
| | 1 基础对话 | ✅ | `HTTP 200 1.39s {'role': 'assistant', 'content': '收到'}` |
| | 2 流式 SSE | ✅ | `HTTP 200 chunks=11 done=True text='1\n2\n3\n4\n5' 1.81s` |
| | 3 工具调用带 offset/limit | ✅ | `HTTP 200 tool_calls=1 args={"path": "/workspace/big.txt", "offset": 4900, "limit": 11}` |
| | 4 长上下文检索 | ✅ | `HTTP 200 prompt_tokens=5225 content='NEEDLE-7f3a9c'` |
| | 5a 401 无效 Key | ✅ | `HTTP 401 {"error":{"code":"","message":"Invalid token (request id: 202611180040269939688768268d9d66Wm18B1J)","type":"new_api_erro` |
| | 5b 400 非法 JSON 请求体 | ✅ | `HTTP 400 {"error":{"code":"","message":"无效的请求，无效的请求，invalid JSON request body (request id: 202611180040275254155898268d9d6eTqk8Ts` |
| | 5c 未知模型明确报错 | ✅ | `HTTP 503 {"error":{"code":"model_not_found","message":"分组 国模渠道 下模型 no-such-model-v36 无可用渠道（distributor） (request id: 202611180040279841302088268d9d6O4Wvz53g)","` |
| | 6 并发 3 路 | ✅ | `[(200, 2.68), (200, 3.55), (200, 1.7)] wall=3.55s` |
| | 7 多步任务回灌 | ✅ | `HTTP 200 content='zz9'` |
| | 9 usage 字段齐全 | ✅ | `usage={"prompt_tokens": 433, "completion_tokens": 2, "total_tokens": 435, "prompt_tokens_details": {"cached_tokens": 256}, "prompt_cache_hit_tokens": 256, "prom` |
| | 8 M1 429 后重试成功 | ✅ | `{"text":"ok-after-retry","req":2,"errors":[]}` |
| | 8 M2 连续 500 重试上限 | ✅ | `{"req":3,"errors":["[object Object]"],"dt":70}` |
| | 8 M3 非 JSON 响应体归一化错误 | ✅ | `{"errors":["[object Object]"],"dt":4}` |
| | 8 M4 首字节前静默快速失败 | ✅ | `{"errors":["[object Object]"],"dt":604}` |
| | 8 M5 mock 正常响应可解析 | ✅ | `{"text":"ok-local","errors":[]}` |
