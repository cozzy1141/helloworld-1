# U2 §0:35 三率 + intake 机器门

- `three_rates_gate.py`：输入 session 结算行（session_id/settled_ts/grade/merged/true_row/claimed_done/intake_fields/unknown_since_ts 可选）+ now。
- 三率：合并率 merged/settled、真行率 true_row/merged、假 DONE 率 claimed_done 未 merged 占比；附 intake 完整率。
- 判定：合并率<0.5 或假 DONE 率>0.1 → FAIL rc1；UNKNOWN 超 TTL（默认 24h）逐项报警 → ALERT rc2；样本<10 率报 null、UNKNOWN rc3（不报 0%）。阈值全参数化。
- CLI：stdin JSON `{rows, now}` → JSON 输出，rc 同判定。
- fail-first：red.log rc1（实现前）→ green.log 7/7 rc0。

未做（owner 主会话）：真结算数据喂入、intake 字段接线、S0 截止重定（原截止 12-24 12:00 已逾期）。
