# v48 阶段化降级提示 · 真实端点小样

- 端点：`https://jpn.cdn.moxuna.com/v1/chat/completions` · 模型：`deepseek-flash`
- 结果：**2/2 PASS**（传输层断言：HTTP 200 / usage / 非空回答）

| 用例 | HTTP | total_tokens | 模型回答（原文） |
|---|---|---|---|
| 旧文案（v47 基线） | 200 | 312 | 能立刻重试，代码不用改，只需给 shell 加大 timeout（如 120 秒），因为首次 `import matplotlib` 在 Pyodide 里初始化较慢，超时是环境加载导致的。 |
| 新文案（v48） | 200 | 279 | 现在可以先等几秒再重试；代码不用改，沙箱只是还在安装依赖，重试会复用已加载的运行时。 |
