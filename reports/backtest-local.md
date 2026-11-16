# pi-log 回测报告

- 目标：`http://127.0.0.1:8787`
- 模式：`local`
- 时间：2026-11-15T16:49:15.798000+00:00
- 用例：**54** 项，通过 **54**，失败 **0**
- 通过率：**100.0%**

| # | 检查项 | 结果 | 说明 |
|---|---|---|---|
| 1 | health 200 且 D1 可用 | ✅ | status=200 rows=415 |
| 2 | health 反映查询密钥开关 | ✅ | query_key_required=True |
| 3 | 查询接口无 key 时拒绝 | ✅ | status=401 |
| 4 | 本地 D1 清空（仅 local 模式） | ✅ |  |
| 5 | 回放批次全部被接受 | ✅ | batches=8 written=400 |
| 6 | 查询接口可分页取回全部历史事件 | ✅ | count=400 expected=400 total=400 |
| 7 | 事件不重不丢（trace+span 唯一） | ✅ | unique=400 |
| 8 | 全部事件 ingest_src 正确 | ✅ |  |
| 9 | 零敏感明文泄露（含 attrs/msg/err） | ✅ | 注入 108 条含密事件，泄露 0 处；样本=[] |
| 10 | 脱敏占位符确实生效 | ✅ | redaction markers=648 |
| 11 | level 全在白名单 | ✅ |  |
| 12 | kind 收敛到客户端白名单 | ✅ | kinds={'access': 319, 'client': 68, 'system': 13} |
| 13 | ts_ms 落在回放窗口内 | ✅ |  |
| 14 | level 分布与 oracle 一致 | ✅ | got={'info': 253, 'warn': 69, 'error': 78} oracle={'error': 78, 'info': 253, 'warn': 69} |
| 15 | kind 分布与 oracle 一致 | ✅ | got={'access': 319, 'client': 68, 'system': 13} oracle={'client': 68, 'access': 319, 'system': 13} |
| 16 | stats 200 | ✅ |  |
| 17 | stats.total 与回放量一致 | ✅ | stats=400 oracle=400 |
| 18 | stats.by_level 与 oracle 一致 | ✅ | stats={'error': 78, 'info': 253, 'warn': 69} oracle={'error': 78, 'info': 253, 'warn': 69} |
| 19 | stats P50/P95/P99 与 oracle 一致 | ✅ | stats=(299,1312,6781) oracle=(299,1312,6781) |
| 20 | stats 5xx/4xx 与 oracle 一致 | ✅ | stats=(53,48) oracle=(53,48) |
| 21 | 告警规则触发集合与 oracle 一致 | ✅ | got=['client_error_burst', 'error_rate_high', 'log_pipeline_issue'] oracle=['client_error_burst', 'error_rate_high', 'log_pipeline_issue'] |
| 22 | level=error 过滤与 oracle 一致 | ✅ | got=78 oracle=78 |
| 23 | level=warn 过滤与 oracle 一致 | ✅ | got=69 oracle=69 |
| 24 | 全文 q 过滤与 oracle 一致 | ✅ | got=319 oracle=319 |
| 25 | 多 span 链路可完整聚合 | ✅ | verified=5/5 traces |
| 26 | 首页 / → 200 | ✅ | actual=200 bytes=3336 |
| 27 | 主 JS /assets/index-eadbd69592.js → 200 | ✅ | actual=200 bytes=792511 |
| 28 | 主 CSS /assets/index-7282b95bd7.css → 200 | ✅ | actual=200 bytes=54040 |
| 29 | 日志 SDK /assets/pi-logger.js → 200 | ✅ | actual=200 bytes=6006 |
| 30 | tiktoken /assets/pi-tiktoken.js → 200 | ✅ | actual=200 bytes=3421373 |
| 31 | favicon /favicon.1e6bda1f.ico → 200 | ✅ | actual=200 bytes=139538 |
| 32 | robots /robots.txt → 200 | ✅ | actual=200 bytes=1248 |
| 33 | Pyodide 沙箱 /sandbox → 200 | ✅ | actual=200 bytes=20694 |
| 34 | 预览页 /preview → 200 | ✅ | actual=200 bytes=1488 |
| 35 | WebContainer 页 /container → 200 | ✅ | actual=200 bytes=11749 |
| 36 | 未知 API /api/unknown → 404 | ✅ | actual=404 bytes=33 |
| 37 | 响应回写 X-Trace-Id 且可透传自定义 trace | ✅ | got=067ce0444d03ada6 |
| 38 | 首页 CSP 头保持原样 | ✅ | default-src 'none'; script-src 'self' 'sha256-wzQpQEujdNwn9d |
| 39 | 首页引用 pi-logger.js | ✅ |  |
| 40 | /api/proxy 缺 url → 400 | ✅ | actual=400 |
| 41 | /api/proxy 非法 JSON → 400 | ✅ | actual=400 |
| 42 | /api/proxy SSRF 私网拦截 → 400 | ✅ | actual=400 |
| 43 | /api/proxy URL 携带密钥拦截 → 400 | ✅ | actual=400 |
| 44 | /api/proxy 跨源拒绝 → 403 | ✅ | actual=403 |
| 45 | /api/github 非白名单拒绝 | ✅ | actual=400 |
| 46 | 同一 traceId 的请求流聚合成链路 | ✅ | events=19 |
| 47 | 链路含 access/proxy 埋点事件 | ✅ | kinds={'access': 13, 'client': 3, 'proxy': 2, 'github': 1} |
| 48 | 拒绝类日志不含密钥明文 | ✅ | SSRF/密钥参数场景已被脱敏或仅记录原因 |
| 49 | 跨源上报被拒绝 | ✅ | status=403 |
| 50 | 非法 JSON 被拒绝 | ✅ | status=400 |
| 51 | 超批量上限被拒绝 | ✅ | status=400 |
| 52 | 非法 traceId 被拒绝（SQL 参数化） | ✅ | status=400 |
| 53 | 注入参数不破坏查询 | ✅ | status=200 total=0 |
| 54 | 日志表未被注入破坏 | ✅ | rows=415 |
