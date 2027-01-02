"""db-hub-p2-tasktable 红测: task-table DB 真相 + epoch 栅栏 + 快照降级契约.

change_kind=infra. 场景 S1-S8 与
scenarios/db-hub-p2-tasktable.scenarios.json trace 绑定; 本文件只冻结契约,
不包含实现.

红线:
- epoch 栅栏拒旧写 (reason 含 epoch_fence);
- 降级读快照标 DB=UNKNOWN, 不得假 0 冒充无数据;
- 冲突写进 conflict_queue 三方值, 不自动裁决;
- 对账零差才恢复 DB 真相;
- 真行关键词: tasktable_db_truth / tasktable_epoch_fence / snapshot_degraded.
"""
import copy
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    from tasktable_db import TaskTableTruth  # noqa: E402
    IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - 红阶段预期走到这里
    TaskTableTruth = None
    IMPORT_ERROR = exc


TRUE_ROW_KEYWORDS = (
    "tasktable_db_truth",
    "tasktable_epoch_fence",
    "snapshot_degraded",
)


class _HybridResult(dict):
    """同时支持 dict 下标和属性读取, 避免红测绑定单一返回形态."""

    def __getattr__(self, name):
        if name in self:
            return self[name]
        raise AttributeError(name)


def _get(obj, key, default=None):
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _blob(obj, _depth=0):
    if _depth > 6:
        return repr(obj)
    if obj is None:
        return ""
    if isinstance(obj, str):
        return obj
    if isinstance(obj, (int, float, bool)):
        return str(obj)
    if isinstance(obj, dict):
        return " ".join(
            "%s:%s" % (k, _blob(v, _depth + 1)) for k, v in obj.items()
        )
    if isinstance(obj, (list, tuple, set)):
        return " ".join(_blob(v, _depth + 1) for v in obj)
    if hasattr(obj, "__dict__"):
        return _blob(vars(obj), _depth + 1)
    return repr(obj)


def _call_or_value(obj, name, default=None):
    if not hasattr(obj, name):
        return default
    val = getattr(obj, name)
    if callable(val):
        try:
            return val()
        except TypeError:
            return default
    return val


def _truth_source(truth):
    val = _call_or_value(truth, "truth_source", None)
    if val is None:
        val = _get(truth, "source", "")
    return str(val)


def _extract_rows(obj):
    if isinstance(obj, dict):
        for key in ("rows", "data", "table", "row_map"):
            if key in obj and isinstance(obj[key], dict):
                return obj[key]
        return obj
    for name in ("rows", "data", "table", "row_map"):
        val = _get(obj, name)
        if isinstance(val, dict):
            return val
    return obj


def _db_rows_raw(truth):
    return _call_or_value(truth, "db_rows", None)


def _db_rows(truth):
    return _extract_rows(_db_rows_raw(truth))


def _file_rows(truth):
    for name in ("file_rows", "file_truth", "rows", "snapshot_rows"):
        val = _call_or_value(truth, name, None)
        if val is not None:
            return _extract_rows(val)
    return {}


def _snapshot_rows(truth):
    return _extract_rows(truth.export_snapshot())


def _reconcile_diffs(truth, result=None):
    rec = truth.reconcile() if result is None else result
    if isinstance(rec, list):
        return rec
    if isinstance(rec, dict):
        if "diffs" in rec:
            return rec["diffs"]
        for key in ("mismatches", "mismatch", "diff"):
            if key in rec:
                return rec[key]
    val = _get(rec, "diffs", None)
    if val is not None:
        return val
    for key in ("mismatches", "mismatch", "diff"):
        val = _get(rec, key, None)
        if val is not None:
            return val
    return rec if isinstance(rec, dict) else []


def _events(truth, extra=None):
    found = []
    candidates = []
    if extra is not None:
        candidates.append(extra)
    for name in ("events", "evidence_events", "event_log"):
        val = _call_or_value(truth, name, None)
        if val is not None:
            candidates.append(val)
    try:
        for key, val in vars(truth).items():
            if "event" in key.lower() or "evidence" in key.lower():
                candidates.append(val)
    except TypeError:
        pass
    for val in candidates:
        if isinstance(val, dict):
            found.append(val)
        elif isinstance(val, (list, tuple, set)):
            found.extend(val)
    return found


def _event_for_keyword(truth, keyword, extra=None):
    for event in _events(truth, extra):
        if keyword in _blob(event):
            return event
    return None


def _evidence_text(truth, extra=None):
    return _blob(_events(truth, extra)) + " " + _blob(getattr(truth, "__dict__", {}))


def _accepted(result):
    val = _get(result, "accepted", None)
    if val is None:
        val = _get(result, "ok", None)
    if val is None and isinstance(result, bool):
        val = result
    return bool(val)


def _result_text(result):
    return _blob(result)


def _alert(result):
    for key in ("alert", "triggered", "overlimit", "is_alert"):
        val = _get(result, key, None)
        if val is not None:
            return bool(val)
    if isinstance(result, bool):
        return result
    return False


def _read_result(truth, row_id):
    try:
        return truth.read(row_id)
    except TypeError:
        return truth.read()


def _line_text(result):
    if isinstance(result, str):
        return result
    parts = []
    for name in ("line", "text", "message", "render_line"):
        val = _get(result, name, None)
        if callable(val):
            try:
                val = val()
            except TypeError:
                val = None
        if isinstance(val, str):
            parts.append(val)
    parts.append(_blob(result))
    return " ".join(p for p in parts if p)


def _conflict_queue(truth):
    for name in ("conflict_queue", "conflicts", "conflict_rows"):
        val = _call_or_value(truth, name, None)
        if val is not None:
            return val
    return []


def _has_stale_marker(truth):
    for name in (
        "db_stale",
        "stale",
        "db_status",
        "stale_db",
        "db_side_stale",
        "db_state",
    ):
        val = _call_or_value(truth, name, None)
        if isinstance(val, bool) and val:
            return True
        if isinstance(val, str) and "stale" in val.lower():
            return True
        if isinstance(val, dict) and "stale" in _blob(val).lower():
            return True
    text = _blob(_db_rows_raw(truth)).lower() + " " + _blob(
        getattr(truth, "__dict__", {})
    ).lower()
    return "stale" in text


def _field_any(record, truth, key):
    for src in (record, truth):
        if src is None:
            continue
        if isinstance(src, dict) and key in src:
            return src[key]
        val = getattr(src, key, None)
        if val is not None:
            return val
    return None


class TestTaskTableDB(unittest.TestCase):
    def _require_impl(self):
        if TaskTableTruth is None:
            self.fail("tasktable_db not implemented: %r" % (IMPORT_ERROR,))

    def test_S1_happy_epoch_switch_db_truth_snapshot_zero_diff(self):
        self._require_impl()
        rows = {"row-1": {"status": "todo", "version": 1}}
        truth = TaskTableTruth(copy.deepcopy(rows), 1)
        self.assertEqual(_truth_source(truth), "file")

        switch_result = truth.switch_to_db(2)
        self.assertEqual(_truth_source(truth), "db")

        fence_event = _event_for_keyword(
            truth, "tasktable_epoch_fence", extra=switch_result
        )
        self.assertIsNotNone(
            fence_event,
            "switch_to_db 后 events 须含 tasktable_epoch_fence",
        )
        epoch_val = _get(fence_event, "epoch", None)
        if epoch_val is None:
            epoch_val = _get(fence_event, "new_epoch", None)
        self.assertEqual(epoch_val, 2, "epoch_fence 事件字段须含 epoch=2")
        self.assertIn(
            "tasktable_db_truth",
            _evidence_text(truth, extra=switch_result),
            "切换后持久证据须含 tasktable_db_truth",
        )

        write_res = truth.write(
            "row-1", {"status": "db-done", "version": 2}, epoch=2
        )
        self.assertTrue(_accepted(write_res))
        self.assertEqual(_db_rows(truth)["row-1"]["status"], "db-done")
        self.assertEqual(
            _snapshot_rows(truth)["row-1"]["status"],
            "db-done",
            "export_snapshot 须导出 DB 真相当前内容",
        )
        self.assertEqual(
            _reconcile_diffs(truth),
            [],
            "snapshot 与 DB 对账须零差",
        )

    def test_S2_boundary_old_epoch_write_rejected_overlimit_machine_judged(self):
        self._require_impl()
        rows = {"row-1": {"status": "base", "version": 1}}
        truth = TaskTableTruth(copy.deepcopy(rows), 5)
        truth.switch_to_db(5)

        ok_res = truth.write(
            "row-1", {"status": "current-epoch", "version": 2}, epoch=5
        )
        self.assertTrue(_accepted(ok_res), "当前 epoch 写须 accepted")

        before_old = copy.deepcopy(_db_rows(truth)["row-1"])
        old_res = truth.write(
            "row-1", {"status": "stale-write", "version": 3}, epoch=4
        )
        self.assertFalse(_accepted(old_res), "旧 epoch 写须被拒")
        self.assertIn(
            "epoch_fence",
            _result_text(old_res).lower(),
            "旧写拒绝 reason 须含 epoch_fence",
        )
        self.assertEqual(
            _db_rows(truth)["row-1"],
            before_old,
            "旧 epoch 写不得改动行",
        )

        at_limit = truth.overlimit(2_000_000_000, 70)
        self.assertFalse(_alert(at_limit), "恰等于 2G 与 70% 不得误报超限")

        over_size = truth.overlimit(2_000_000_001, 70)
        self.assertTrue(_alert(over_size), "db_bytes>2G 须触发 alert")
        size_text = re.sub(r"[\s,_]", "", _result_text(over_size))
        self.assertIn(
            "2000000001",
            size_text,
            "超限触发结果须含超限数值",
        )

        over_df = truth.overlimit(2_000_000_000, 70.1)
        self.assertTrue(_alert(over_df), "df_pct>70 须触发 alert")
        df_text = re.sub(r"[\s,_]", "", _result_text(over_df))
        self.assertIn(
            "70.1",
            df_text,
            "df 超限触发结果须含超限百分比数值",
        )

    def test_S3_error_broker_down_snapshot_unknown_conflict_queue_recover_zero_diff(self):
        self._require_impl()
        rows = {"row-1": {"status": "cached-row", "version": 2}}
        truth = TaskTableTruth(copy.deepcopy(rows), 2)
        truth.switch_to_db(2)

        conflict_res = truth.write(
            "row-1",
            {"status": "incoming-row", "version": 3, "base_version": 1},
            epoch=2,
        )
        self.assertFalse(
            _accepted(conflict_res),
            "base 版本不一致的冲突写不得自动应用",
        )
        queue = _conflict_queue(truth)
        self.assertTrue(queue, "冲突写须进入 conflict_queue")
        entry = queue[-1] if isinstance(queue, (list, tuple)) else queue
        entry_blob = _blob(entry)
        self.assertIn("row-1", entry_blob)
        self.assertIn("incoming-row", entry_blob)
        self.assertIn("cached-row", entry_blob)
        self.assertIn("1", entry_blob, "冲突条目须含 base 三方值")
        self.assertEqual(
            _db_rows(truth)["row-1"]["status"],
            "cached-row",
            "冲突写不得自动裁决, 行须保持原值",
        )

        tick_res = truth.tick(broker_down=True)
        read_res = _read_result(truth, "row-1")
        status_blob = " ".join(
            [
                _blob(tick_res),
                _blob(read_res),
                _blob(_call_or_value(truth, "status", None)),
                _blob(_call_or_value(truth, "db_status", None)),
                _blob(_call_or_value(truth, "state", None)),
                _blob(getattr(truth, "__dict__", {})),
            ]
        )
        self.assertIn(
            "UNKNOWN",
            status_blob,
            "断 broker 降级 read 须标 DB=UNKNOWN",
        )
        self.assertIn(
            "cached-row",
            _blob(read_res) + " " + _blob(vars(truth)),
            "降级须读快照真实行, 不得返回 0/空冒充无数据",
        )
        self.assertNotEqual(read_res, None)
        self.assertNotEqual(read_res, 0)
        self.assertNotEqual(read_res, [])

        degrade_evidence = _evidence_text(truth) + " " + status_blob
        self.assertTrue(
            "snapshot_degraded" in degrade_evidence
            or (
                "snapshot" in degrade_evidence.lower()
                and "degrad" in degrade_evidence.lower()
            ),
            "降级证据须可指认 snapshot_degraded",
        )

        # 对账有差时 recover 不得把真相源切回 db.
        orig_reconcile = truth.reconcile
        fake_diff = _HybridResult(
            diffs=[{"row_id": "row-1", "reason": "mismatch"}],
            mismatches=1,
        )
        truth.reconcile = lambda: fake_diff
        try:
            truth.recover()
            self.assertNotEqual(
                _truth_source(truth),
                "db",
                "对账有差时不得回 DB 真相",
            )
        finally:
            truth.reconcile = orig_reconcile

        truth.recover()
        self.assertEqual(_truth_source(truth), "db")
        self.assertEqual(
            _reconcile_diffs(truth),
            [],
            "恢复后对账零差才回 DB 真相",
        )

    def test_S4_wiring_keeper_tick_db_truth_snapshot_readback_epoch_line(self):
        self._require_impl()
        rows = {"row-1": {"status": "todo", "version": 1}}
        truth = TaskTableTruth(copy.deepcopy(rows), 4)
        truth.switch_to_db(4)

        write_res = truth.write(
            "row-1", {"status": "db-written", "version": 2}, epoch=4
        )
        self.assertTrue(_accepted(write_res))

        tick_result = truth.keeper_tick()
        self.assertEqual(
            _db_rows(truth)["row-1"]["status"],
            "db-written",
            "keeper_tick 读写走 DB 真相, 写后 db_rows 可见",
        )
        self.assertEqual(
            _snapshot_rows(truth)["row-1"]["status"],
            "db-written",
            "keeper_tick 后 export_snapshot 可回读 DB 写入",
        )
        self.assertEqual(
            _reconcile_diffs(truth),
            [],
            "keeper_tick 后 snapshot 与 DB 须零差",
        )
        line = _line_text(tick_result)
        self.assertIn("4", line, "keeper 一行须含 epoch 数值")
        self.assertIn(
            "db",
            line.lower(),
            "keeper 一行须可指认 truth_source=db",
        )

    def test_S5_regression_rollback_file_truth_zero_diff_no_dual_write(self):
        self._require_impl()
        rows = {
            "row-1": {"status": "file-base", "version": 1},
            "row-2": {"status": "file-keep", "version": 1},
        }
        rollback_point = copy.deepcopy(rows)
        truth = TaskTableTruth(copy.deepcopy(rows), 1)
        truth.switch_to_db(2)
        truth.write("row-1", {"status": "db-only", "version": 2}, epoch=2)

        rollback_res = truth.rollback(1)
        self.assertEqual(_truth_source(truth), "file")
        self.assertEqual(
            _file_rows(truth),
            rollback_point,
            "回滚 epoch 后文件真相须与回滚点零差",
        )

        db_before_file_write = copy.deepcopy(_db_rows(truth))
        after_write = truth.write(
            "row-1", {"status": "file-after-rollback", "version": 3}, epoch=1
        )
        self.assertTrue(_accepted(after_write))
        self.assertEqual(
            _file_rows(truth)["row-1"]["status"],
            "file-after-rollback",
            "回滚后 write 只落文件侧",
        )
        self.assertEqual(
            _db_rows(truth),
            db_before_file_write,
            "回滚后文件写不得改动 db_rows, 禁双写分叉",
        )
        self.assertTrue(
            _has_stale_marker(truth) or "stale" in _blob(rollback_res).lower(),
            "回滚后 DB 侧须标 stale",
        )

    def test_S6_behavior_render_line_epoch_source_reconcile_counts(self):
        self._require_impl()
        rows = {"row-1": {"status": "todo", "version": 1}}
        truth = TaskTableTruth(copy.deepcopy(rows), 7)
        truth.switch_to_db(7)
        truth.write("row-1", {"status": "done", "version": 2}, epoch=7)

        line = truth.render_line()
        self.assertIsInstance(line, str)
        self.assertIn("7", line, "render_line 须含 epoch 数值")
        lower = line.lower()
        self.assertIn("db", lower, "render_line 须含真相源 db 字样")

        five_groups = (
            ("candidate", "candidates", "cand", "候选"),
            ("applied", "apply", "应用"),
            ("unknown", "未知"),
            ("skipped", "skip", "跳过"),
            ("mismatch", "mismatches", "diff", "不匹配"),
        )
        for group in five_groups:
            self.assertTrue(
                any(tok in lower for tok in group),
                "render_line 须含对账五数之一: %r (line=%r)" % (group, line),
            )
        self.assertNotIn("error", lower, "render_line 不得含 Error")

        truth.tick(broker_down=True)
        degraded_line = truth.render_line()
        degraded_lower = degraded_line.lower()
        self.assertTrue(
            "snapshot" in degraded_lower or "snapshot_degraded" in degraded_lower,
            "快照降级态 render_line 须可指认 snapshot 来源",
        )
        self.assertNotIn("error", degraded_lower, "降级 render_line 不得含 Error")

    def test_S7_lifecycle_register_remove_snapshot_degraded_recover_epoch(self):
        self._require_impl()
        rows = {"row-1": {"status": "todo", "version": 1}}
        truth = TaskTableTruth(copy.deepcopy(rows), 1)
        truth.switch_to_db(1)

        reg = truth.register_writer("keeper")
        registered_by = _field_any(reg, truth, "registered_by")
        self.assertEqual(
            str(registered_by),
            "keeper",
            "register_writer 返回/记录须含 registered_by=keeper",
        )

        unreg = truth.unregister_writer("main")
        removed_by = _field_any(unreg, truth, "removed_by")
        self.assertIn(
            "main",
            str(removed_by),
            "unregister_writer 返回/记录须含 removed_by",
        )
        degraded_pres = _field_any(unreg, truth, "degraded_presentation")
        self.assertTrue(
            degraded_pres,
            "unregister_writer 须记录 degraded_presentation",
        )
        resume_path = _field_any(unreg, truth, "resume_path")
        self.assertTrue(
            str(resume_path or "").strip(),
            "unregister_writer 须给出非空 resume_path",
        )
        lifecycle_blob = _blob(reg) + " " + _blob(unreg) + " " + _blob(vars(truth))
        self.assertTrue(
            "snapshot_degraded" in lifecycle_blob
            or "snapshot" in lifecycle_blob.lower(),
            "degraded_presentation 须指向快照降级 (snapshot_degraded)",
        )

        degraded_line = truth.render_line()
        self.assertNotIn("error", degraded_line.lower())
        self.assertTrue(
            "UNKNOWN" in degraded_line
            or "snapshot" in degraded_line.lower()
            or "degraded" in degraded_line.lower(),
            "移除后 render_line 须中性降级呈现",
        )

        truth.recover(2)
        self.assertEqual(_truth_source(truth), "db")
        after_recover = truth.write(
            "row-1", {"status": "resumed", "version": 2}, epoch=2
        )
        self.assertTrue(_accepted(after_recover), "recover(epoch) 后续写须 accepted")
        self.assertEqual(
            _db_rows(truth)["row-1"]["status"],
            "resumed",
            "恢复 epoch 续写后 DB 真相可见",
        )
        self.assertEqual(
            _reconcile_diffs(truth),
            [],
            "recover(epoch) 续写后 reconcile 须零差",
        )

    def test_S8_presentation_unknown_neutral_conflict_overlimit_red(self):
        self._require_impl()
        rows = {
            "row-1": {"status": "cached-a", "version": 1},
            "row-2": {"status": "cached-b", "version": 1},
        }
        degraded = TaskTableTruth(copy.deepcopy(rows), 3)
        degraded.switch_to_db(3)
        degraded.tick(broker_down=True)
        neutral_line = degraded.render_line()

        self.assertIn(
            "UNKNOWN",
            neutral_line,
            "DB=UNKNOWN 降级态须中性标注 UNKNOWN",
        )
        self.assertNotIn("error", neutral_line.lower(), "降级态禁 Error 红字")
        self.assertNotRegex(
            neutral_line,
            r"(?i)(rows?|row_count|count)\s*[=:]\s*0\b",
            "降级态不得假 0 冒充行数",
        )
        self.assertNotRegex(
            neutral_line,
            r"(?i)\b0\s*rows?\b",
            "降级态不得假 0 冒充行数",
        )
        self.assertIn(
            "2",
            neutral_line,
            "降级态应保留真实行数可见而非假 0",
        )

        conflict = TaskTableTruth(copy.deepcopy(rows), 6)
        conflict.switch_to_db(6)
        conflict.write(
            "row-1",
            {"status": "incoming", "version": 2, "base_version": 0},
            epoch=6,
        )
        conflict_line = conflict.render_line()
        conflict_lower = conflict_line.lower()
        self.assertTrue(
            "red" in conflict_lower or "alert" in conflict_lower,
            "冲突>0 时 render_line 须带 red/alert 标记",
        )
        self.assertTrue(
            "conflict" in conflict_lower or "冲突" in conflict_line,
            "冲突呈现须可指认 conflict",
        )
        self.assertIn("1", conflict_line, "冲突呈现须含冲突数值")

        over = TaskTableTruth(copy.deepcopy(rows), 6)
        over.switch_to_db(6)
        over_limit_res = over.overlimit(2_000_000_500, 70)
        self.assertTrue(_alert(over_limit_res))
        over_line = over.render_line()
        over_lower = over_line.lower()
        self.assertTrue(
            "red" in over_lower or "alert" in over_lower,
            "超限时 render_line 须带 red/alert 标记",
        )
        normalized = re.sub(r"[\s,_]", "", over_line)
        self.assertIn(
            "2000000500",
            normalized,
            "超限呈现须含超限数值",
        )


if __name__ == "__main__":
    unittest.main()
