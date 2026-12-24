# U2 §0:38 trace span 闭合校验器

- `trace_gate.py`：输入 span 行 JSON（trace_id/span_id/parent_span_id/stage/ts_start/ts_end/status），校验根 span 唯一、parent 链闭合（孤儿=断链）、必需 stage 齐全（默认 dispatch/spawn/settle，`--required` 参数化）、时间序（end≥start、子在父区间内）。
- 五指标：trace_complete_rate、broken_chain_count、missing_stage_count、stage_duration_p50/p95、unknown_ratio（缺字段行占比，缺字段禁填 0，无有效 trace 时 complete_rate=null）。
- rc：PASS=0 / FAIL=1 / UNKNOWN=3（空输入或全缺字段）。
- fail-first：red.log rc1 → green.log 10/10 rc0。

未做（owner 主会话，截止 2026-12-26 18:00）：trace_id 生产接线（dispatch→enable 全段 span 落行）、dash 漏斗消费本校验器、双端不断链真行。
