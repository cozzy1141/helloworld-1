# HookBus v18 证据化自检 · 回测报告

- 产物: `index-6799a4b4b1.js`
- 结果: **14/14 PASS**

| 用例 | 结果 | 明细 |
| --- | --- | --- |
| tool_round_skip | PASS | [PASS] tool_round_skip: action=None(exp None), msgs_delta=0(exp 0) |
| all_done_no_expect | PASS | [PASS] all_done_no_expect: action=None(exp None), msgs_delta=0(exp 0) |
| undone_continue | PASS | [PASS] undone_continue: action=continue(exp continue), msgs_delta=1(exp 1) |
| evidence_hit | PASS | [PASS] evidence_hit: action=None(exp None), msgs_delta=0(exp 0) |
| evidence_missing | PASS | [PASS] evidence_missing: action=continue(exp continue), msgs_delta=1(exp 1) |
| retry_circuit_break | PASS | [PASS] retry_circuit_break: action=None(exp None), msgs_delta=0(exp 0) |
| counter_increment | PASS | [PASS] counter_increment: action=None(exp None), msgs_delta=0(exp 0), evidenceChecks=1 |
| empty_todo | PASS | [PASS] empty_todo: action=None(exp None), msgs_delta=0(exp 0) |
| string_content_evidence | PASS | [PASS] string_content_evidence: action=None(exp None), msgs_delta=0(exp 0) |
| static::handler 唯一 | PASS | handler 唯一 |
| static::USE 注册表完整 | PASS | USE 注册表完整 |
| static::内核循环未改 | PASS | 内核循环未改 |
| static::零扩展快返回锚点 | PASS | 零扩展快返回锚点 |
| static::chain original 优先 | PASS | chain original 优先 |
