# u2-parked-cli（§0:36 PARKED 补 CLI）

原包 `u2-parked-20261225-0410/parked.py` 纯库无 CLI，总门标 NO_CLI。本包复制其 `parked.py` 只追加 CLI 段，状态机逻辑未改，原包未动。

## CLI 约定（与 gate-suite stdin 门一致）
stdin JSON：`{"events": [{"action": "start|park|resume|resume_from|expire|done", ...}]}`（也接受裸 list）。
- start/done/resume：`task_id`
- park：`checkpoint{task_id,epoch,branch,head,progress}` + 可选 `parked_at`/`ttl_s`
- resume_from：`checkpoint`（外部副本，fencing 适用）
- expire：`task_id` + `now` + 可选 `decision`

stdout 一行 JSON：`{verdict, violations[], states{}, successors[]}`；rc PASS=0 / FAIL=1（任一违规：fencing、过期无决策、非法迁移、缺字段）/ UNKNOWN=3（空/坏输入，禁判 PASS）。

## gate_suite 注册表补丁
`u2-gate-suite-20261225-0555/gate_suite.py` 注册表一行改：
```python
_g("parked", "u2-parked-cli-20261225-0610", "parked.py", "stdin"),
```
（原 `_g("parked", "u2-parked-20261225-0410", "parked.py", "none")`），证据文件 `parked.json` 放事件流。

## 验证
fail-first：red.log 5 测红（无 CLI）→ green.log 5/5 OK（park→resume 全链、fencing rc1、过期无决策 rc1、空 UNKNOWN rc3、坏输入 stdout JSON）。

未做：bridge 接线（池塌检测→park、恢复→successor 派发、checkpoint 落 DB）+ pool-kill 演练，owner 主会话，截止今日 18:00。
