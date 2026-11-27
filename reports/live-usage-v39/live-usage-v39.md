# v39 真实端点用量会计 E2E · index-481e4c4e49.js

- 通过：8/8

- ✅ L0 端点 SSE 直连可用
- ✅ L1 消息 usage = 上游 usage
- ✅ L1b 本轮/会话 label 有数值
- ✅ L2 两会话求和 = 上游之和
- ✅ L2b label 输出本轮+会话
- ✅ L3 401 → source=none 且 0 计费
- ✅ L4 真实端点缓存字段（信息项）
- ✅ L5 真实缓存命中写回 cacheRead
