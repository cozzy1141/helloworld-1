# v40 会话预算护栏回测 · index-bf013bef6d.js

- 通过：21/21

- ✅ B1 默认 0 = 不限且不改 maxTokens
- ✅ B1b 默认预算不改变真实请求
- ✅ B2 token 预算压缩输出额度
- ✅ B2b 真实请求 max_tokens 被压缩且不超预算
- ✅ B3 预算不足直接拦截（helper）
- ✅ B3b 真实请求零网络 + error 文案
- ✅ B4 历史已用尽阻断下一轮
- ✅ B4b 真实请求零网络
- ✅ B5 USD 预算压缩输出额度
- ✅ B5b 真实请求按 USD 压缩 max_tokens
- ✅ B6 USD 不足拦截
- ✅ B6b 真实请求零网络
- ✅ B7 未配置单价不误杀
- ✅ B8 label 预算进度/明细
- ✅ B8b 超预算标记
- ✅ B9 Ps/Cg 均在构造请求前接 guard
- ✅ B9b 拦截分支 terminal=true
- ✅ B9c 设置字段与持久化收集存在
- ✅ B10 Cg 预算不足抛错（Fg 可本地摘要兜底）
- ✅ B11 剩余额度恰好等于预计输入视为用尽
- ✅ B12 默认 prefs 含 0 预算字段
