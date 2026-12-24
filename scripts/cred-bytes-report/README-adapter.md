# cred_events 适配层（§0:19 计量接线）

真列名（bridge internal/credevents/schema.go 核实）：v1 id,event_id,ts,actor,event,entry,kind,capability_id,trace,session_id,lane_id,lease_id,backend,repo,ref,op,scope,grant_type,target_ref,decision,code,result,reason,detail,metadata_json；v4 +bytes_in,bytes_out。ts=UnixMilli；deny=decision='deny' 或 result='denied'，码在 code（token-missing）。

- `cred_events_adapter.py --db <bridge.db> --hours 1` 只读导出窗内行并映射到 0355 报表形状（ts 毫秒→秒、deny_reason=code、空 session/repo→None）；缺列/表不存在 SchemaError rc3，不静默填 0。
- 管道：`adapter | cred_bytes_report.py`（0355 包）出 verdict。端到端测试已证 token-missing 200/h→alert。
- 口径 caveat：bytes_out 表默认 0，旧行 0 可能=未计量，覆盖率是下界。
- 未做：生产 db 导出一窗与 eth0/broker 60m 对账、token-missing 现速率真数，owner 主会话。
