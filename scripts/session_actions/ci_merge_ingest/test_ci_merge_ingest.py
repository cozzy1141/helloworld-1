"""ci-merge-ingest-bridge 红测: CI/merge 判读事件化入 gate_events 的冻结契约.

change_kind=infra. 场景 S1-S8 与 scenarios/ci-merge-ingest-bridge.scenarios.json
trace 绑定; 本文件只冻结契约, 不包含实现.

红线: ci.ok 才标绿 (workflow run success 不算绿); judge 不进 broker
(broker 只传输/鉴权). 真行证据面: evidence_events/gate_events 持久行含
ci_merge_ingest_event 关键词, keeper 一行文本可指认; ci_probe 口径对账零差.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    from ci_merge_ingest import CiMergeIngest, CiObservation  # noqa: E402
    IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - 红阶段预期走到这里
    CiMergeIngest = None
    CiObservation = None
    IMPORT_ERROR = exc


OBS_FIELDS = (
    "row_id",
    "run_id",
    "head_sha",
    "expected_head_sha",
    "ci_ok",
    "workflow_conclusion",
    "keeper_verdict",
    "input_hash",
    "source",
)


def _obs(**overrides):
    base = {
        "row_id": "row-1",
        "run_id": "run-1",
        "head_sha": "sha-head",
        "expected_head_sha": "sha-head",
        "ci_ok": True,
        "workflow_conclusion": "success",
        "keeper_verdict": "green",
        "input_hash": "hash-1",
        "source": "keeper",
    }
    base.update(overrides)
    return CiObservation(**base)


def _get(obj, key):
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)


def _verdict(result):
    if isinstance(result, str):
        return result
    return _get(result, "verdict")


def _has_marker(obj, *names):
    """Check result flags/markers without depending on a single field name."""
    names = tuple(n.lower() for n in names)
    if isinstance(obj, dict):
        for name in names:
            for key in (name, name + "ed"):
                if key in obj and obj[key]:
                    return True
        for key in ("markers", "flags"):
            vals = obj.get(key) or []
            if isinstance(vals, str):
                vals = [vals]
            if any(name in str(v).lower() for v in vals for name in names):
                return True
        text = " ".join(str(obj.get(k, "")) for k in
                        ("reason", "status", "message", "marker")).lower()
        return any(name in text for name in names)
    for name in names:
        for key in (name, name + "ed"):
            if getattr(obj, key, None):
                return True
    for key in ("markers", "flags"):
        vals = getattr(obj, key, None) or []
        if isinstance(vals, str):
            vals = [vals]
        if any(name in str(v).lower() for v in vals for name in names):
            return True
    text = " ".join(str(getattr(obj, k, "")) for k in
                    ("reason", "status", "message", "marker")).lower()
    return any(name in text for name in names)


def _event_kind(event):
    for key in ("event", "kind", "type", "name"):
        val = _get(event, key)
        if val:
            return val
    return ""


def _events(ing):
    for attr in ("events", "gate_events", "evidence_events"):
        val = getattr(ing, attr, None)
        if val is not None:
            return list(val)
    return []


def _ingest_events(ing):
    return [e for e in _events(ing)
            if _event_kind(e) == "ci_merge_ingest_event"]


def _all_event_lists(ing):
    lists = []
    for attr in ("events", "gate_events", "evidence_events"):
        val = getattr(ing, attr, None)
        if isinstance(val, list):
            lists.append(val)
    return lists


def _shadow_diffs(ing):
    result = ing.shadow_compare()
    if isinstance(result, dict):
        return result.get("diffs", [])
    if hasattr(result, "diffs"):
        return result.diffs
    return result


def _conflicts(ing):
    for attr in ("conflict_queue", "conflicts"):
        val = getattr(ing, attr, None)
        if isinstance(val, list):
            return val
    return []


def _scalar_values(obj):
    values = []
    if isinstance(obj, dict):
        for value in obj.values():
            values.extend(_scalar_values(value))
    elif isinstance(obj, (list, tuple, set)):
        for value in obj:
            values.extend(_scalar_values(value))
    elif obj is not None:
        values.append(str(obj))
    return values


def _contains_value(entry, expected):
    expected = str(expected)
    return any(value == expected for value in _scalar_values(entry))


def _agg_field(result, names):
    for name in names:
        if isinstance(result, dict) and name in result:
            val = result[name]
            return len(val) if isinstance(val, (list, tuple)) else val
        if not isinstance(result, dict) and hasattr(result, name):
            val = getattr(result, name)
            return len(val) if isinstance(val, (list, tuple)) else val
    return None


def _harvest_by_row(result, observations):
    if isinstance(result, dict) and any(
            k in result for k in ("results", "items", "rows")):
        for key in ("results", "items", "rows"):
            if key in result:
                result = result[key]
                break
    mapped = {}
    if isinstance(result, dict):
        for key, value in result.items():
            if isinstance(value, (dict, object)) and not isinstance(value, str):
                verdict = _get(value, "verdict")
                if verdict is None:
                    verdict = _get(value, "keeper_verdict")
                if verdict is None:
                    verdict = _get(value, "value")
                mapped[str(key)] = verdict if verdict is not None else value
            else:
                mapped[str(key)] = value
        return mapped
    for index, item in enumerate(result or []):
        row_id = _get(item, "row_id")
        if row_id is None and isinstance(item, (list, tuple)) and item:
            row_id = item[0]
            verdict = item[1] if len(item) > 1 else None
        else:
            verdict = _get(item, "verdict")
            if verdict is None:
                verdict = _get(item, "keeper_verdict")
            if verdict is None:
                verdict = _get(item, "value")
            if verdict is None and not isinstance(item, (dict, object)):
                verdict = item
        if row_id is None:
            if index >= len(observations):
                continue
            row_id = observations[index].row_id
            if verdict is None:
                verdict = item
        mapped[str(row_id)] = verdict
    return mapped


class TestCiMergeIngest(unittest.TestCase):
    def _require_impl(self):
        if CiMergeIngest is None or CiObservation is None:
            self.fail("ci_merge_ingest not implemented: %r" % (IMPORT_ERROR,))

    def test_S1_happy_shadow_zero_diff_ci_merge_ingest_event(self):
        self._require_impl()
        ing = CiMergeIngest()
        obs = _obs(
            row_id="row-s1-happy",
            run_id="run-s1-1",
            head_sha="sha-s1-head",
            expected_head_sha="sha-s1-head",
            ci_ok=True,
            workflow_conclusion="success",
            keeper_verdict="green",
            input_hash="hash-s1-happy",
        )
        result = ing.ingest(obs)
        self.assertEqual(_verdict(result), "green")

        self.assertEqual(_shadow_diffs(ing), [])

        events = _ingest_events(ing)
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(_event_kind(event), "ci_merge_ingest_event")
        for key in ("row_id", "run_id", "head_sha", "verdict"):
            self.assertIn(key, event if isinstance(event, dict)
                          else vars(event))
        self.assertEqual(_get(event, "row_id"), "row-s1-happy")
        self.assertEqual(_get(event, "run_id"), "run-s1-1")
        self.assertEqual(_get(event, "head_sha"), "sha-s1-head")
        self.assertEqual(_get(event, "verdict"), "green")

        # ci.ok=None 时 workflow run success 不得标绿
        ing_run_success = CiMergeIngest()
        run_success = _obs(
            row_id="row-s1-run-success",
            run_id="run-s1-2",
            ci_ok=None,
            workflow_conclusion="success",
            keeper_verdict="red",
            input_hash="hash-s1-run-success",
        )
        run_result = ing_run_success.ingest(run_success)
        self.assertNotEqual(_verdict(run_result), "green")

        # head_sha 与 expected_head_sha 不对齐时不得标绿
        ing_head = CiMergeIngest()
        bad_head = _obs(
            row_id="row-s1-head-mismatch",
            run_id="run-s1-3",
            head_sha="sha-s1-stale",
            expected_head_sha="sha-s1-expected",
            ci_ok=True,
            workflow_conclusion="success",
            keeper_verdict="red",
            input_hash="hash-s1-head-mismatch",
        )
        head_result = ing_head.ingest(bad_head)
        self.assertNotEqual(_verdict(head_result), "green")

    def test_S2_boundary_same_input_hash_judged_once_no_early_promote(self):
        self._require_impl()
        ing_dedup = CiMergeIngest()
        first = _obs(
            row_id="row-s2-dup-a",
            run_id="run-s2-a",
            input_hash="hash-s2-same",
            keeper_verdict="green",
        )
        ing_dedup.ingest(first)
        events_before = len(_events(ing_dedup))

        duplicate = _obs(
            row_id="row-s2-dup-b",
            run_id="run-s2-b",
            input_hash="hash-s2-same",
            keeper_verdict="green",
        )
        dup_result = ing_dedup.ingest(duplicate)
        self.assertTrue(_has_marker(dup_result, "deduped", "dedupe", "duplicate"))
        self.assertEqual(len(_events(ing_dedup)), events_before)
        self.assertEqual(len(_events(ing_dedup)), 1)

        ing_samples = CiMergeIngest()
        min_samples = 3
        for i in range(min_samples - 1):
            ing_samples.ingest(_obs(
                row_id="row-s2-sample-%d" % i,
                run_id="run-s2-sample-%d" % i,
                input_hash="hash-s2-sample-%d" % i,
                head_sha="sha-s2-%d" % i,
                expected_head_sha="sha-s2-%d" % i,
                ci_ok=True,
                keeper_verdict="green",
            ))
        self.assertFalse(ing_samples.promote_ready(min_samples))
        self.assertEqual(_shadow_diffs(ing_samples), [])

        ing_samples.ingest(_obs(
            row_id="row-s2-sample-last",
            run_id="run-s2-sample-last",
            input_hash="hash-s2-sample-last",
            head_sha="sha-s2-last",
            expected_head_sha="sha-s2-last",
            ci_ok=True,
            keeper_verdict="green",
        ))
        self.assertEqual(_shadow_diffs(ing_samples), [])
        self.assertTrue(ing_samples.promote_ready(min_samples))

    def test_S3_error_bridge_fault_isolated_diff_conflict_redline_refused(self):
        self._require_impl()
        ing_down = CiMergeIngest(bridge_down=True)
        fallback_obs = _obs(
            row_id="row-s3-fallback",
            run_id="run-s3-fallback",
            input_hash="hash-s3-fallback",
            ci_ok=True,
            keeper_verdict="green",
        )
        fallback_result = ing_down.ingest(fallback_obs)
        self.assertEqual(_verdict(fallback_result), "green")
        self.assertTrue(_has_marker(fallback_result, "fallback", "fallback_to_keeper"))
        self.assertEqual(len(_events(ing_down)), 1)
        self.assertEqual(_get(_events(ing_down)[0], "row_id"), "row-s3-fallback")

        ing_diff = CiMergeIngest()
        diff_obs = _obs(
            row_id="row-s3-conflict",
            run_id="run-s3-conflict",
            input_hash="hash-s3-conflict",
            head_sha="sha-s3-head",
            expected_head_sha="sha-s3-head",
            ci_ok=True,
            keeper_verdict="red",
        )
        diff_result = ing_diff.ingest(diff_obs)
        self.assertEqual(_verdict(diff_result), "green")
        self.assertNotEqual(_shadow_diffs(ing_diff), [])

        conflicts = _conflicts(ing_diff)
        self.assertGreaterEqual(len(conflicts), 1)
        matching = [entry for entry in conflicts
                    if _contains_value(entry, "row-s3-conflict")]
        self.assertTrue(matching, conflicts)
        self.assertTrue(any(_contains_value(entry, "green")
                            and _contains_value(entry, "red")
                            for entry in matching), conflicts)

        ing_broker = CiMergeIngest()
        broker_obs = _obs(
            row_id="row-s3-broker",
            run_id="run-s3-broker",
            input_hash="hash-s3-broker",
            ci_ok=True,
            keeper_verdict="green",
            source="broker",
        )
        events_before = len(_events(ing_broker))
        broker_result = ing_broker.ingest(broker_obs)
        self.assertTrue(_has_marker(broker_result, "redline", "rejected", "refused"))
        self.assertNotEqual(_verdict(broker_result), "green")
        self.assertEqual(len(_events(ing_broker)), events_before)

    def test_S4_wiring_keeper_tick_one_line_aggregate(self):
        self._require_impl()
        ing = CiMergeIngest()
        observations = [
            _obs(
                row_id="row-s4-a",
                run_id="run-s4-a",
                input_hash="hash-s4-a",
                head_sha="sha-s4-a",
                expected_head_sha="sha-s4-a",
                ci_ok=True,
                keeper_verdict="green",
            ),
            _obs(
                row_id="row-s4-b",
                run_id="run-s4-b",
                input_hash="hash-s4-b",
                head_sha="sha-s4-b",
                expected_head_sha="sha-s4-b",
                ci_ok=True,
                keeper_verdict="red",
            ),
        ]
        before = [tuple(getattr(o, f, None) for f in OBS_FIELDS)
                  for o in observations]
        before_ids = [id(o) for o in observations]

        result = ing.keeper_tick(observations)

        self.assertEqual([tuple(getattr(o, f, None) for f in OBS_FIELDS)
                          for o in observations], before)
        self.assertEqual([id(o) for o in observations], before_ids)

        if isinstance(result, str):
            self.assertRegex(result, r"(?<!\d)2(?!\d)")
            self.assertRegex(result, r"(?<!\d)1(?!\d)")
            self.assertIn("shadow", result.lower())
        else:
            sample_count = _agg_field(
                result, ("sample_count", "samples", "sample_size", "n_samples"))
            diff_count = _agg_field(
                result, ("diff_count", "diffs", "diff_num", "n_diffs"))
            phase = _agg_field(result, ("phase", "stage", "period", "分期"))
            self.assertEqual(sample_count, 2)
            self.assertEqual(diff_count, 1)
            self.assertIn("shadow", str(phase).lower())

    def test_S5_regression_legacy_harvest_unchanged(self):
        self._require_impl()
        ing = CiMergeIngest()
        observations = [
            _obs(
                row_id="row-s5-green",
                run_id="run-s5-green",
                input_hash="hash-s5-green",
                ci_ok=True,
                keeper_verdict="green",
            ),
            _obs(
                row_id="row-s5-red",
                run_id="run-s5-red",
                input_hash="hash-s5-red",
                ci_ok=False,
                workflow_conclusion="failure",
                keeper_verdict="red",
            ),
            _obs(
                row_id="row-s5-ready",
                run_id="run-s5-ready",
                input_hash="hash-s5-ready",
                ci_ok=True,
                keeper_verdict="green",
            ),
        ]
        harvest = ing.legacy_harvest(observations)
        mapped = _harvest_by_row(harvest, observations)
        for obs in observations:
            self.assertIn(obs.row_id, mapped)
            self.assertEqual(mapped[obs.row_id], obs.keeper_verdict)

        for event_list in _all_event_lists(ing):
            self.assertEqual(event_list, [])

    def test_S6_behavior_render_line_sample_diff_phase(self):
        self._require_impl()
        ing = CiMergeIngest()
        for i in range(2):
            ing.ingest(_obs(
                row_id="row-s6-ok-%d" % i,
                run_id="run-s6-ok-%d" % i,
                input_hash="hash-s6-ok-%d" % i,
                head_sha="sha-s6-ok-%d" % i,
                expected_head_sha="sha-s6-ok-%d" % i,
                ci_ok=True,
                keeper_verdict="green",
            ))
        ing.ingest(_obs(
            row_id="row-s6-diff",
            run_id="run-s6-diff",
            input_hash="hash-s6-diff",
            head_sha="sha-s6-diff",
            expected_head_sha="sha-s6-diff",
            ci_ok=True,
            keeper_verdict="red",
        ))

        text = ing.render_line()
        lower = text.lower()
        self.assertIn("ci-merge-ingest-bridge", lower)
        self.assertIn("3", text)
        self.assertIn("1", text)
        self.assertIn("shadow", lower)
        self.assertNotIn("error", lower)

    def test_S7_lifecycle_source_questions_epoch_recovery_zero_diff(self):
        self._require_impl()
        ing = CiMergeIngest()
        reg = ing.register_source(
            source="keeper-ci-probe",
            registered_by="keeper",
            resume_path="scripts/keeper.py",
        )
        for key in ("source", "registered_by", "removed_by", "resume_path"):
            self.assertIn(key, reg if isinstance(reg, dict) else vars(reg))
        self.assertEqual(_get(reg, "source"), "keeper-ci-probe")
        self.assertEqual(_get(reg, "registered_by"), "keeper")
        self.assertEqual(_get(reg, "resume_path"), "scripts/keeper.py")

        ing.ingest(_obs(
            row_id="row-s7-ok",
            run_id="run-s7-ok",
            input_hash="hash-s7-ok",
            head_sha="sha-s7-head",
            expected_head_sha="sha-s7-head",
            ci_ok=True,
            keeper_verdict="green",
        ))
        self.assertEqual(_shadow_diffs(ing), [])

        unreg = ing.unregister_source(
            source="keeper-ci-probe",
            removed_by="main-session",
        )
        for key in ("source", "registered_by", "removed_by", "resume_path"):
            self.assertIn(key, unreg if isinstance(unreg, dict) else vars(unreg))
        self.assertEqual(_get(unreg, "source"), "keeper-ci-probe")
        self.assertEqual(_get(unreg, "registered_by"), "keeper")
        self.assertEqual(_get(unreg, "removed_by"), "main-session")
        self.assertEqual(_get(unreg, "resume_path"), "scripts/keeper.py")

        removed_line = ing.render_line()
        self.assertNotIn("error", removed_line.lower())
        self.assertIn("ci-merge-ingest-bridge", removed_line.lower())

        ing.recover(2)
        self.assertEqual(_shadow_diffs(ing), [])

    def test_S8_presentation_empty_neutral_diff_red_with_number(self):
        self._require_impl()
        ing_empty = CiMergeIngest()
        empty_line = ing_empty.render_line()
        empty_lower = empty_line.lower()
        self.assertNotIn("error", empty_lower)
        self.assertNotIn("错误", empty_line)
        self.assertTrue("0" in empty_line or "empty" in empty_lower
                        or "无" in empty_line or "no " in empty_lower)

        ing_down = CiMergeIngest(bridge_down=True)
        down_line = ing_down.render_line()
        down_lower = down_line.lower()
        self.assertNotIn("error", down_lower)
        self.assertNotIn("错误", down_line)
        self.assertIn("ci-merge-ingest-bridge", down_lower)

        ing_diff = CiMergeIngest()
        ing_diff.ingest(_obs(
            row_id="row-s8-ok",
            run_id="run-s8-ok",
            input_hash="hash-s8-ok",
            head_sha="sha-s8-ok",
            expected_head_sha="sha-s8-ok",
            ci_ok=True,
            keeper_verdict="green",
        ))
        ing_diff.ingest(_obs(
            row_id="row-s8-diff",
            run_id="run-s8-diff",
            input_hash="hash-s8-diff",
            head_sha="sha-s8-diff",
            expected_head_sha="sha-s8-diff",
            ci_ok=True,
            keeper_verdict="red",
        ))
        diff_line = ing_diff.render_line()
        diff_lower = diff_line.lower()
        self.assertIn("1", diff_line)
        self.assertTrue("red" in diff_lower or "alert" in diff_lower
                        or "红" in diff_line)


if __name__ == "__main__":
    unittest.main()
