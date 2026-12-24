# U2 §0:19 token-missing + bytes 归因报表判定器

- 切片：PLAN §0:19 放大器第4处计量面（token-missing deny 曾 2359/h、bytes_out 覆盖率原 1322/6718，per-session/repo 归因未证）。纯本地判定器，不接线、不 SSH。
- 用法：`python3 cred_bytes_report.py [--input rows.json] [--token-missing-alert-per-hour 100] < rows.json`，输出 JSON 报表；rc ok=0 / alert=2 / unknown=3。
- 输入行形状假设（推时按真表对齐字段名）：`op` / `bytes_out` / `session_id` / `repo` / `ts`（epoch 秒）/ `deny_reason`。
- 口径：分类 deny（deny_reason 非空）> empty_op > fetch/push/other；bytes 覆盖率分母含 deny+空op+缺 bytes 行（missing_bytes_rows 单列）；无 session/repo 的 bytes 进 unattributed_bytes 不丢弃；空输入 coverage=UNKNOWN、无 ts 跨度速率=UNKNOWN，禁填 0。
- fail-first：red.log ModuleNotFound rc1 → green.log 9/9 OK rc0（分类、覆盖率分母含 deny、missing 单列、per-session/repo top+unattributed、速率告警/未超、无 ts unknown、空输入 unknown、CLI rc2+JSON）。
- 未做（owner 主会话）：真表 cred_events 导出一窗跑报表、与 eth0/broker 60m 对账、token-missing 现速率真数、告警消费者接线（keeper 暂停中）。
