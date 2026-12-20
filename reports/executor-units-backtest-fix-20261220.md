# executor units backtest 断言修复（2026-12-20）

- marker：`EXECUTOR-UNITS-BACKTEST-FIX-DONE`
- 分支：`fix/executor-units-backtest-fix-20261220`（基于 beta `2a84da1`，只推本分支）
- 隔离目录：`/work/colab-unitsfix-1433`（唯一后缀 1433）
- 关联：`fix/executor-units-backtest-20261215`（7000 merge-BW 冒烟 FAIL，未合）

## Gate0

| 项 | 实测 | 结论 |
|---|---|---|
| hostname | `93eb765a9e6e`（12 位 hex，不能单独证明沙箱） | 需正面核 |
| `/work` | 存在 | PASS |
| 隔离 clone | `git clone ... /work/colab-unitsfix-1433` rc=0 | PASS（正面核） |
| 磁盘 | overlay 108G，可用 106G | PASS（>20G） |
| insteadOf | GitHub / cnb → `code.stickland.top` broker rewrite 已在 | PASS |

## 根因

beta `f12fb4b` 起 `_persist_evidence_line` 返回 `tuple[bool, str]`（`(ok, error)`），
调用方按 `evidence_line_ok, evidence_line_error = ...` 解包并分别写入返回值与
`state.json`。旧支测试仍对返回值直接断言 `is True` / `is False`：

- `(True, "") is True` → False
- `(False, error) is False` → False（非空 tuple 恒真）

## 改动

只改测试，不动生产语义（`harness/executor_loader.py` 零改动）：

- 直调断言改为解包并断言 `(ok, error) == (True, "")`；失败路径断言
  `ok is False and error`（仍验证不抛异常）。
- install 级失败用例补断言 `result["evidence_line_error"]` 非空，且
  `state["evidence_line_error"] == result["evidence_line_error"]`（核调用方语义：
  bool 状态与错误原因同源落盘）。
- 旧支独有内容经 merge-base `21f5519` + `git diff --stat` 核实仅
  `tests/test_executor_units_backtest_20261215.py` 与一份旧报告；旧报告未整支带入
  （其中“无 stdout 告警”的新问题已被 beta 的 `test_executor_evidence_line_warn_20261215.py`
  覆盖修复，原样带入会失真）。

## 定向 pytest

```
$ python -m pytest tests/test_executor_units_backtest_20261215.py -q
6 passed

$ python -m pytest tests/test_executor_units_backtest_20261215.py \
    tests/test_executor_units_line_20261215.py \
    tests/test_executor_evidence_line_warn_20261215.py \
    tests/test_executor_evidence_line_warning_20261218.py \
    tests/test_executor_evidence_persist_20261214.py \
    tests/test_executor_units_phase5_20261212.py -q
55 passed
```

## 冒烟（真调用）

模块：`harness/executor_telemetry.py`（executor CLI）。会话专属目录
`/tmp/lane-1433-unitsfix/`，真写 JSONL store，非 unit/build。

```
$ python3 harness/executor_telemetry.py --store-path /tmp/lane-1433-unitsfix/telemetry.jsonl \
    emit --backend colab --now 1766000000
{"acp_sessions": null, "backend": "colab", ..., "source": "missing", "synthetic": false, "version": 1}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-1433-unitsfix/telemetry.jsonl show --validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/lane-1433-unitsfix/telemetry.jsonl", "valid": true}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-1433-unitsfix/telemetry.jsonl validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/lane-1433-unitsfix/telemetry.jsonl", "valid": true}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-1433-unitsfix/missing.jsonl validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/lane-1433-unitsfix/missing.jsonl", "records": [], "valid": true}
rc=0
```

## 新问题

无。
