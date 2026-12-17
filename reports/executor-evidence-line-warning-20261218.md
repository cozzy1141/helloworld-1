# evidence.line 写失败告警回归（2026-12-18）

Marker: `EVIDENCE-LINE-WARNING-DONE`

## 结论

main（base `aefb18c`）已包含修复 `f12fb4b fix(executor): warn on evidence.line persist failure`
（`EVIDENCE-LINE-WARN-1948`）。本 lane **不重写实现**，只补一条不 monkeypatch
写入函数的真实 OS 失败回归测试并复核既有测试。

- 唯一写入方：`harness/executor_loader.py` `_persist_evidence_line`（约 :817），
  调用点 `install()` 约 :1214。
- 失败语义：发一条 `__EXECUTOR_EVIDENCE__ {"ok": false, "path": ..., "file":
  "evidence.line", "error": ...}`，不阻断 bootstrap；成功路径不发 line 告警。
  `state.json` 同步留 `evidence_line_ok` / `evidence_line_error`。

## FAIL_TO_PASS（修前）

在 `f12fb4b^` 的隔离 worktree 上运行新增测试（同一测试文件）：

```
$ python3 -m pytest -q tests/test_executor_evidence_line_warning_20261218.py
...
    warns = _line_warns(lines)
>   assert len(warns) == 1
E   assert 0 == 1
E    +  where 0 = len([])
tests/test_executor_evidence_line_warning_20261218.py:103: AssertionError
FAILED tests/test_executor_evidence_line_warning_20261218.py::test_real_os_error_on_evidence_line_is_warned_not_silent
1 failed, 1 passed in 0.24s
```

修前 `evidence.line` 落盘失败时 stdout 零告警（静默），仅 state 里事后可见；
成功路径测试修前修后都通过（PASS_TO_PASS）。

## 修后测试

夹具：`evidence.line` 位置预先放一个目录，原子提交 `os.replace` 触发真实
`EISDIR`/`ENOTEMPTY`，不 patch `_atomic_write_text`。

```
$ python3 -m pytest -q tests/test_executor_evidence_line_warning_20261218.py
2 passed in 0.18s

$ python3 -m pytest -q tests/test_executor_evidence_line_warn_20261215.py tests/test_executor_units_line_20261215.py
11 passed in 0.42s
```

断言覆盖：恰一条 line 告警且含 errno/路径、告警不含原始证据行内容、原始
`__EXECUTOR_UNITS__` 行照常输出、`evidence.json` 与原始行同源、`state.json`
留痕、成功路径零噪音。

## 改动文件

- `tests/test_executor_evidence_line_warning_20261218.py`（新增回归测试）
- `reports/executor-evidence-line-warning-20261218.md`（本报告）

## 边界 / 新问题

未部署、未改实现、未删分支。无新问题。根因若在现网复现，优先核查租约镜像
里的 loader 是否为含 `f12fb4b` 的版本（本仓库无部署权限，未动现网）。
