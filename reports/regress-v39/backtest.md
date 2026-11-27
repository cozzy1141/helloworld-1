# pi-log 回测报告

- 目标：`http://127.0.0.1:8787`
- 模式：`local`
- 时间：2026-11-18T00:08:01.038000+00:00
- 用例：**6** 项，通过 **0**，失败 **6**
- 通过率：**0.0%**

| # | 检查项 | 结果 | 说明 |
|---|---|---|---|
| 1 | health 200 且 D1 可用 | ❌ | status=404 rows=None |
| 2 | health 反映查询密钥开关 | ❌ | query_key_required=None |
| 3 | 查询接口无 key 时拒绝 | ❌ | status=404 |
| 4 | 本地 D1 清空（仅 local 模式） | ❌ | [Errno 2] No such file or directory: '/workspace' |
| 5 | 回放批次全部被接受 | ❌ | batches=0 written=0 |
| 6 | 查询接口可分页取回全部历史事件 | ❌ | count=404 expected=400 total={"success":false,"message":"not found"} |
