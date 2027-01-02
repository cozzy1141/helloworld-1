"""merge_queue 红测: 同 trunk 串行组合门 + 毒候选踢出 + 合并事件落持久面.

change_kind=deploy. 场景 S1-S8 与 scenarios/pipeline-merge-queue.scenarios.json
trace 绑定; 本文件只冻结契约, 不包含实现.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

try:
    from merge_queue import MergeQueue, Candidate  # noqa: E402
    IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - 红阶段预期走到这里
    MergeQueue = None
    Candidate = None
    IMPORT_ERROR = exc


def _by_pr(actions):
    return {a["pr"]: a for a in actions}


def _terminal_events(queue):
    return [e for e in queue.events
            if e.get("event") == "pipeline_merged"]


def _candidate_marker(candidate):
    for attr in ("state", "status", "terminal", "result"):
        if hasattr(candidate, attr):
            return str(getattr(candidate, attr)).lower()
    return ""


class TestMergeQueue(unittest.TestCase):
    def _require_impl(self):
        if MergeQueue is None or Candidate is None:
            self.fail("merge_queue not implemented: %r" % (IMPORT_ERROR,))

    def test_S1_happy_serial_merge_no_lost_pipeline_merged(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-main", trunk="main")
        first = Candidate(pr=101, trunk="main", head_sha="sha-101",
                          combination_red=False)
        second = Candidate(pr=102, trunk="main", head_sha="sha-102",
                           combination_red=False)
        q.enqueue(first)
        q.enqueue(second)

        actions = q.decide()
        self.assertEqual([a["pr"] for a in actions], [101, 102])
        amap = _by_pr(actions)
        self.assertEqual(amap[101]["action"], "merge")
        self.assertEqual(amap[102]["action"], "rebase_reverify")

        next_actions = q.decide()
        self.assertEqual(_by_pr(next_actions)[102]["action"], "merge")

        events = _terminal_events(q)
        self.assertEqual(len(events), 2)
        self.assertEqual([e["pr"] for e in events], [101, 102])
        for event in events:
            self.assertEqual(event["trunk"], "main")
            self.assertIn("head_sha", event)
        self.assertEqual(events[0]["head_sha"], "sha-101")
        self.assertEqual(events[1]["head_sha"], "sha-102")

    def test_S2_boundary_empty_and_single_no_wait(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-boundary", trunk="main")
        self.assertEqual(q.decide(), [])

        only = Candidate(pr=201, trunk="main", head_sha="sha-201",
                         combination_red=False)
        q.enqueue(only)
        actions = q.decide()
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["pr"], 201)
        self.assertEqual(actions[0]["action"], "merge")
        events = _terminal_events(q)
        self.assertEqual([(e["pr"], e["head_sha"]) for e in events],
                         [(201, "sha-201")])

    def test_S3_error_kick_toxic_continue(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-toxic", trunk="main")
        first = Candidate(pr=301, trunk="main", head_sha="sha-301",
                          combination_red=False)
        toxic = Candidate(pr=302, trunk="main", head_sha="sha-302",
                          combination_red=True)
        third = Candidate(pr=303, trunk="main", head_sha="sha-303",
                          combination_red=False)
        q.enqueue(first)
        q.enqueue(toxic)
        q.enqueue(third)

        actions = q.decide()
        amap = _by_pr(actions)
        self.assertEqual(amap[301]["action"], "merge")
        self.assertEqual(amap[302]["action"], "kick")
        self.assertTrue(amap[302].get("reason"))
        self.assertIn("red", _candidate_marker(toxic) + " "
                      + q.render_queue().lower())
        self.assertNotEqual(amap[303]["action"], "kick")
        self.assertNotEqual(amap[303]["action"], "merge")

        next_actions = q.decide()
        self.assertEqual(_by_pr(next_actions)[303]["action"], "merge")

        events = _terminal_events(q)
        self.assertEqual([e["pr"] for e in events], [301, 303])
        self.assertNotIn(302, [e["pr"] for e in events])

    def test_S4_wiring_event_sink_and_gate_events(self):
        self._require_impl()
        received = []
        q = MergeQueue(queue_id="mq-main", trunk="main",
                       event_sink=received.append)
        cand = Candidate(pr=401, trunk="main", head_sha="sha-401",
                         combination_red=False)
        q.enqueue(cand)
        q.decide()

        self.assertEqual(len(received), 1)
        ev = received[0]
        self.assertEqual(ev["event"], "pipeline_merged")
        self.assertEqual(ev["queue_id"], "mq-main")
        self.assertEqual(ev["trunk"], "main")
        self.assertEqual(ev["pr"], 401)
        self.assertEqual(ev["state"], "merged")

        gate_hits = [g for g in q.gate_events
                     if g.get("event") == "pipeline_merged"]
        self.assertEqual(len(gate_hits), 1)
        for key in ("queue_id", "trunk", "pr", "state"):
            self.assertIn(key, gate_hits[0])
        self.assertEqual(gate_hits[0]["pr"], 401)
        self.assertEqual(q.events[-1]["pr"], 401)

        # sink 缺失时不崩且事件仍留在队列持久事件列表
        q_no_sink = MergeQueue(queue_id="mq-nosink", trunk="main")
        cand2 = Candidate(pr=402, trunk="main", head_sha="sha-402",
                          combination_red=False)
        q_no_sink.enqueue(cand2)
        q_no_sink.decide()
        self.assertEqual([e["pr"] for e in _terminal_events(q_no_sink)],
                         [402])
        self.assertEqual(q_no_sink.events[-1]["event"], "pipeline_merged")

    def test_S5_regression_manual_merge_preserves_order(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-manual", trunk="main")
        first = Candidate(pr=501, trunk="main", head_sha="sha-501",
                          combination_red=False)
        second = Candidate(pr=502, trunk="main", head_sha="sha-502",
                           combination_red=False)
        manual = Candidate(pr=509, trunk="main", head_sha="sha-509",
                           combination_red=False)
        q.enqueue(first)
        q.enqueue(second)

        q.manual_merge(manual)
        events = _terminal_events(q)
        self.assertEqual([(e["pr"], e["head_sha"]) for e in events],
                         [(509, "sha-509")])

        actions = q.decide()
        self.assertEqual([a["pr"] for a in actions], [501, 502])
        amap = _by_pr(actions)
        self.assertEqual(amap[501]["action"], "merge")
        self.assertEqual(amap[502]["action"], "rebase_reverify")
        self.assertNotIn(509, [a["pr"] for a in actions])

    def test_S6_behavior_render_queue_order_and_badges(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-dash", trunk="main")

        merged = Candidate(pr=601, trunk="main", head_sha="sha-601",
                           combination_red=False)
        q.enqueue(merged)
        q.decide()

        toxic = Candidate(pr=602, trunk="main", head_sha="sha-602",
                          combination_red=True)
        q.enqueue(toxic)
        q.decide()

        queued = Candidate(pr=603, trunk="main", head_sha="sha-603",
                           combination_red=False)
        q.enqueue(queued)

        text = q.render_queue()
        lower = text.lower()
        self.assertNotIn("error", lower)
        self.assertIn("merged", lower)
        self.assertIn("kicked", lower)
        self.assertIn("queued", lower)
        pos_601 = text.find("601")
        pos_602 = text.find("602")
        pos_603 = text.find("603")
        self.assertGreaterEqual(pos_601, 0)
        self.assertGreater(pos_602, pos_601)
        self.assertGreater(pos_603, pos_602)

    def test_S7_lifecycle_disable_enable_and_source_questions(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-life", trunk="main")

        reg = q.register_source(source="keeper-auto-merge",
                                registered_by="keeper",
                                resume_path="scripts/keeperlib.py")
        for key in ("source", "registered_by", "disabled_by", "resume_path"):
            self.assertIn(key, reg)
        self.assertEqual(reg["source"], "keeper-auto-merge")
        self.assertEqual(reg["registered_by"], "keeper")
        self.assertEqual(reg["resume_path"], "scripts/keeperlib.py")

        disabled = q.disable(disabled_by="operator:alice",
                             reason="pause auto-merge")
        self.assertEqual(disabled["disabled_by"], "operator:alice")

        waiting = Candidate(pr=701, trunk="main", head_sha="sha-701",
                            combination_red=False)
        q.enqueue(waiting)
        actions = q.decide()
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["pr"], 701)
        self.assertEqual(actions[0]["action"], "waiting")
        self.assertNotIn(701, [e["pr"] for e in _terminal_events(q)])

        q.enable()
        resumed = q.decide()
        self.assertEqual(_by_pr(resumed)[701]["action"], "merge")
        self.assertIn(701, [e["pr"] for e in _terminal_events(q)])

        unreg = q.unregister_source(source="keeper-auto-merge")
        for key in ("source", "registered_by", "disabled_by", "resume_path"):
            self.assertIn(key, unreg)
        self.assertEqual(unreg["source"], "keeper-auto-merge")
        self.assertEqual(unreg["registered_by"], "keeper")
        self.assertEqual(unreg["disabled_by"], "operator:alice")
        self.assertEqual(unreg["resume_path"], "scripts/keeperlib.py")

    def test_S8_presentation_empty_neutral_no_error(self):
        self._require_impl()
        q = MergeQueue(queue_id="mq-empty", trunk="main")
        text = q.render_queue()
        lower = text.lower()
        self.assertTrue("空" in text or "empty" in lower)
        self.assertNotIn("error", lower)
        self.assertNotIn("错误", text)


if __name__ == "__main__":
    unittest.main()
