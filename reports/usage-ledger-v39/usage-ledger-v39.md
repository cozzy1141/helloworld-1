# v39 用量会计回测 · index-481e4c4e49.js

- 通过：23/23

- ✅ S1 标记 __piUsageLedgerV39
- ✅ S2 终态结算挂在 finish 路径
- ✅ S3 终态结算挂在 error 路径
- ✅ S4 预扣统一在 Ps（Eg 不再重复）
- ✅ S5 2xx 打 accepted 标记
- ✅ S6 context-label 接回合/会话
- ✅ S7 基线产物无 v39 helper（负基线）
- ✅ T1 上游 usage 写入消息
- ✅ T9 OpenAI 口径不重复计缓存
- ✅ T2 会话求和幂等
- ✅ T3 回合切片=最后一条 user 之后
- ✅ T3b 多轮工具合并统计
- ✅ T4 label 本轮/会话/title/未配置单价
- ✅ T4b 空输入不产出 NaN/0 token
- ✅ T5 无 usage 时按估算回填
- ✅ T6 abort → 估算回填且不伪造 upstream
- ✅ T7 401 → source=none 且保持 0
- ✅ T8 Anthropic 加回缓存读写
- ✅ T10 分档单价计算
- ✅ T11 未配置单价不显示 $0
- ✅ T12 __piUsageBook 分类累计
- ✅ T13 JSON round-trip 后 totals 不变
- ✅ T14 结算函数可从产物导出
