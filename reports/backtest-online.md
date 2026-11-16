# pi-log 回测报告

- 目标：`https://agent.stickland.top`
- 模式：`online`
- 时间：2026-11-15T16:39:10.384000+00:00
- 用例：**33** 项，通过 **33**，失败 **0**
- 通过率：**100.0%**

| # | 检查项 | 结果 | 说明 |
|---|---|---|---|
| 1 | health 200 且 D1 可用 | ✅ | status=200 rows=17 |
| 2 | health 反映查询密钥开关 | ✅ | query_key_required=True |
| 3 | 查询接口无 key 时拒绝 | ✅ | status=401 |
| 4 | online 模式仅做冒烟回放 | ✅ | 见 B/C 段 |
| 5 | 首页 / → 200 | ✅ | actual=200 bytes=3336 |
| 6 | 主 JS /assets/index-eadbd69592.js → 200 | ✅ | actual=200 bytes=792511 |
| 7 | 主 CSS /assets/index-7282b95bd7.css → 200 | ✅ | actual=200 bytes=54040 |
| 8 | 日志 SDK /assets/pi-logger.js → 200 | ✅ | actual=200 bytes=6006 |
| 9 | tiktoken /assets/pi-tiktoken.js → 200 | ✅ | actual=200 bytes=3421373 |
| 10 | favicon /favicon.1e6bda1f.ico → 200 | ✅ | actual=200 bytes=139538 |
| 11 | robots /robots.txt → 200 | ✅ | actual=200 bytes=1248 |
| 12 | Pyodide 沙箱 /sandbox → 200 | ✅ | actual=200 bytes=20694 |
| 13 | 预览页 /preview → 200 | ✅ | actual=200 bytes=1488 |
| 14 | WebContainer 页 /container → 200 | ✅ | actual=200 bytes=11749 |
| 15 | 未知 API /api/unknown → 404 | ✅ | actual=404 bytes=33 |
| 16 | 响应回写 X-Trace-Id 且可透传自定义 trace | ✅ | got=067ce0444d03ada6 |
| 17 | 首页 CSP 头保持原样 | ✅ | default-src 'none'; script-src 'self' 'sha256-wzQpQEujdNwn9d |
| 18 | 首页引用 pi-logger.js | ✅ |  |
| 19 | /api/proxy 缺 url → 400 | ✅ | actual=400 |
| 20 | /api/proxy 非法 JSON → 400 | ✅ | actual=400 |
| 21 | /api/proxy SSRF 私网拦截 → 400 | ✅ | actual=400 |
| 22 | /api/proxy URL 携带密钥拦截 → 400 | ✅ | actual=400 |
| 23 | /api/proxy 跨源拒绝 → 403 | ✅ | actual=403 |
| 24 | /api/github 非白名单拒绝 | ✅ | actual=400 |
| 25 | 同一 traceId 的请求流聚合成链路 | ✅ | events=15 |
| 26 | 链路含 access/proxy 埋点事件 | ✅ | kinds={'access': 12, 'proxy': 2, 'github': 1} |
| 27 | 拒绝类日志不含密钥明文 | ✅ | SSRF/密钥参数场景已被脱敏或仅记录原因 |
| 28 | 跨源上报被拒绝 | ✅ | status=403 |
| 29 | 非法 JSON 被拒绝 | ✅ | status=400 |
| 30 | 超批量上限被拒绝 | ✅ | status=400 |
| 31 | 非法 traceId 被拒绝（SQL 参数化） | ✅ | status=400 |
| 32 | 注入参数不破坏查询 | ✅ | status=200 total=0 |
| 33 | 日志表未被注入破坏 | ✅ | rows=32 |
