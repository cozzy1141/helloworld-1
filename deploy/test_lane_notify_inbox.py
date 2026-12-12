#!/usr/bin/python3
"""Tests for lane_notify (aggregator) + the lane inbox reader.

Run:  python3 deploy/test_lane_notify_inbox.py
  or: python3 -m unittest discover -s deploy -p 'test_lane_notify_inbox.py'

The three scenarios from the lane task book are covered end-to-end:
  1. a fake lane writes 3 events; dispatch + dedupe (same seq resend);
  2. delete one seq; gap warning;
  3. tamper tasks.jsonl; `done` is judged blocked, not done.
"""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

# Isolate HOME (STATE/log) before importing the aggregator under test.
_FAKE_HOME = tempfile.mkdtemp(prefix="lane-notify-test-home-")
os.environ["HOME"] = _FAKE_HOME
os.environ.pop("CODEG_LANE_ID", None)
os.environ.pop("CODEG_SESSION_ID", None)
os.environ.pop("BRIDGE_TRACE_ID", None)

_HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, _HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ws = _load("codeg_mcp_workspace", "codeg-mcp-workspace.py")
inbox = _load("lane_inbox", "lane_inbox.py")

LANE = "lane-notify-inbox-20261212"
EXT = "01a266af-0000-4000-8000-000000000001"
TRACE = "trace-20261212-01"


class LaneNotifyTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="lane-notify-")
        self.addCleanup(self._tmp.cleanup)
        self.root = os.path.join(self._tmp.name, "lane-inbox")
        self.tasks = os.path.join(self._tmp.name, "tasks.jsonl")
        self._prev_root = ws.LANE_INBOX_ROOT
        self._prev_rate = ws.LANE_RATE_PER_MIN
        ws.LANE_INBOX_ROOT = self.root
        self.addCleanup(self._restore)

    def _restore(self):
        ws.LANE_INBOX_ROOT = self._prev_root
        ws.LANE_RATE_PER_MIN = self._prev_rate

    def notify(self, kind, seq=None, external_id=EXT, summary="ok",
               branch="fix/lane-notify-inbox-20261212", commit="abc1234"):
        args = {
            "lane_id": LANE,
            "kind": kind,
            "external_id": external_id,
            "trace": TRACE,
            "summary": summary,
            "marker": "LANE-NOTIFY-INBOX-%s" % kind.upper(),
            "branch": branch,
            "commit": commit,
        }
        if seq is not None:
            args["seq"] = seq
        res = ws.handle_workspace_tool("lane_notify", args)
        self.assertFalse(res.get("isError"), res)
        return json.loads(res["content"][0]["text"])

    def write_tasks(self, row):
        Path(self.tasks).write_text(json.dumps(row) + "\n")

    def events(self):
        lane_dir = os.path.join(self.root, LANE)
        return sorted(n for n in os.listdir(lane_dir)
                      if n.endswith(".json") and not n.startswith("."))

    # 1) three events: dispatch + dedupe -----------------------------------
    def test_three_events_dispatch_and_dedupe(self):
        self.notify("start", summary="started")
        self.notify("milestone", summary="half way")
        self.notify("done", summary="finished")

        self.assertEqual(len(self.events()), 3)
        names = self.events()
        self.assertTrue(names[0].startswith("1-start-"), names)
        self.assertTrue(names[1].startswith("2-milestone-"), names)
        self.assertTrue(names[2].startswith("3-done-"), names)

        report = inbox.scan(self.root, tasks_path=self.tasks)
        self.assertEqual(report["lanes"][LANE]["count"], 3)
        self.assertEqual([u["seq"] for u in report["unseen"]], [1, 2, 3])
        self.assertEqual([u["decision"] for u in report["unseen"]],
                         ["board", "board", "done"])
        self.assertEqual(report["warnings"], [])

        # Same (lane, external_id, seq) resend: no new file, payload updated.
        again = self.notify("milestone", seq=2, summary="half way (retry)")
        self.assertTrue(again["dedup"], again)
        self.assertEqual(len(self.events()), 3, self.events())
        doc = json.loads((Path(self.root) / LANE / self.events()[1]).read_text())
        self.assertEqual(doc["summary"], "half way (retry)")

        # Cursor: first scan with --commit returns 3, second returns 0.
        first = inbox.scan(self.root, tasks_path=self.tasks, commit=True)
        self.assertEqual(len(first["unseen"]), 3)
        second = inbox.scan(self.root, tasks_path=self.tasks, commit=True)
        self.assertEqual(second["unseen"], [])
        self.assertTrue((Path(self.root) / LANE / inbox.SEEN_FILE).exists())

        # A resend after commit stays deduped and is still not reprocessed.
        self.notify("done", seq=3, summary="finished (retry)")
        third = inbox.scan(self.root, tasks_path=self.tasks, commit=True)
        self.assertEqual(third["unseen"], [])

    # 2) missing seq -> gap warning ----------------------------------------
    def test_missing_seq_warns(self):
        for kind in ("start", "milestone", "done"):
            self.notify(kind)
        os.unlink(os.path.join(self.root, LANE, self.events()[1]))
        report = inbox.scan(self.root, tasks_path=self.tasks)
        gaps = [w for w in report["warnings"] if w["type"] == "seq-gap"]
        self.assertEqual(len(gaps), 1, report["warnings"])
        self.assertEqual(gaps[0]["missing"], [2])
        self.assertEqual(report["lanes"][LANE]["count"], 2)

    # 3) tampered tasks.jsonl -> done downgraded to blocked -----------------
    def test_tampered_tasks_blocks_done(self):
        self.notify("done", summary="I am done")
        self.write_tasks({"phase": "end", "trace": TRACE, "exit_code": 0,
                          "error_code": "transport_abnormal_close"})
        report = inbox.scan(self.root, tasks_path=self.tasks)
        item = report["unseen"][0]
        self.assertEqual(item["decision"], "blocked", item)
        self.assertIn("error_code=transport_abnormal_close", item["reason"])

        # A clean tasks.jsonl row keeps the done claim (still verify facts).
        self.write_tasks({"phase": "end", "trace": TRACE, "exit_code": 0})
        self.assertEqual(
            inbox.scan(self.root, tasks_path=self.tasks)["unseen"][0]["decision"],
            "done")

        # A done without branch/commit is unknown, never done.
        self.notify("done", seq=2, branch="", commit="")
        item = [u for u in inbox.scan(self.root, tasks_path=self.tasks)["unseen"]
                if u["seq"] == 2][0]
        self.assertEqual(item["decision"], "unknown", item)

    # path/kind/rate hardening --------------------------------------------
    def test_rejects_bad_lane_id_and_kind(self):
        bad_id = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": "../evil", "kind": "start"})
        self.assertTrue(bad_id.get("isError"))
        bad_kind = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": LANE, "kind": "deploy"})
        self.assertTrue(bad_kind.get("isError"))
        missing = ws.handle_workspace_tool("lane_notify", {"kind": "start"})
        self.assertTrue(missing.get("isError"))
        self.assertFalse(os.path.exists(os.path.join(
            os.path.dirname(self.root), "evil")))

    def test_rate_limit(self):
        ws.LANE_RATE_PER_MIN = 2
        self.notify("start")
        self.notify("milestone")
        res = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": LANE, "kind": "done",
                            "external_id": EXT})
        self.assertTrue(res.get("isError"), res)
        self.assertIn("rate limited", res["content"][0]["text"])

    def test_seq_collision_other_external_id_gets_new_seq(self):
        self.notify("start", seq=1, external_id="ext-a")
        out = self.notify("start", seq=1, external_id="ext-b")
        self.assertFalse(out["dedup"], out)
        self.assertEqual(out["seq"], 2)
        self.assertEqual(len(self.events()), 2)
        report = inbox.scan(self.root, tasks_path=self.tasks)
        self.assertEqual([u["seq"] for u in report["unseen"]], [1, 2])

    def test_duplicate_seq_file_is_warned_not_double_processed(self):
        self.notify("milestone", seq=1)
        lane_dir = Path(self.root) / LANE
        # A fake/manual writer produced a second file with the same seq.
        (lane_dir / "1-milestone-20260101T000000Z.json").write_text(
            json.dumps({"lane_id": LANE, "external_id": "other", "seq": 1,
                        "kind": "milestone", "summary": "dup"}))
        report = inbox.scan(self.root, tasks_path=self.tasks)
        self.assertEqual(len(report["unseen"]), 1)
        dups = [w for w in report["warnings"] if w["type"] == "duplicate-seq"]
        self.assertEqual(len(dups), 1, report["warnings"])

    # 注册与事件文件格式 ---------------------------------------------------
    def test_lane_notify_registered_in_lane_toolset(self):
        """lane_notify 必须出现在聚合器对外工具集里，三件套不得被放回来。"""
        names = [t["name"] for t in ws.WORKSPACE_TOOLS]
        self.assertIn("lane_notify", names)
        self.assertIn("lane_notify", ws.WORKSPACE_NAMES)
        tool = [t for t in ws.WORKSPACE_TOOLS if t["name"] == "lane_notify"][0]
        self.assertEqual(tool["inputSchema"]["properties"]["kind"]["enum"],
                         list(ws.LANE_KINDS))
        # 退役/封禁的工具不能因为本次注册被放回聚合器工具集。
        self.assertNotIn("workspace_bash", names)
        self.assertNotIn("workspace_sync", names)
        self.assertEqual(ws.RETIRED_WORKSPACE_TOOLS,
                         {"workspace_bash", "workspace_sync"})

    def test_event_file_name_and_payload_fields(self):
        out = self.notify("start", summary="started")
        lane_dir = Path(self.root) / LANE
        names = self.events()
        self.assertEqual(len(names), 1)
        self.assertRegex(names[0], r"^1-start-\d{8}T\d{6}Z\.json$")
        doc = json.loads((lane_dir / names[0]).read_text())
        self.assertEqual(doc["v"], 1)
        self.assertEqual(doc["lane_id"], LANE)
        self.assertEqual(doc["external_id"], EXT)
        self.assertEqual(doc["seq"], 1)
        self.assertEqual(doc["kind"], "start")
        self.assertEqual(doc["marker"], "LANE-NOTIFY-INBOX-START")
        self.assertEqual(doc["summary"], "started")
        self.assertFalse(doc["summary_truncated"])
        self.assertEqual(doc["trace"], TRACE)
        self.assertEqual(doc["branch"], "fix/lane-notify-inbox-20261212")
        self.assertEqual(doc["commit"], "abc1234")
        self.assertEqual(doc["ts_compact"] + ".json",
                         names[0].split("-", 2)[2])
        for key in ("ts", "host", "path"):
            if key == "path":
                continue
            self.assertTrue(doc.get(key), key)
        self.assertEqual(out["path"], str(lane_dir / names[0]))

    # 路径收紧：符号链接逃逸 -----------------------------------------------
    def test_symlink_lane_dir_escape_rejected(self):
        os.makedirs(self.root)
        outside = os.path.join(self._tmp.name, "outside")
        os.makedirs(outside)
        os.symlink(outside, os.path.join(self.root, "evil"))
        res = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": "evil", "kind": "start",
                            "external_id": EXT})
        self.assertTrue(res.get("isError"), res)
        self.assertIn("escapes inbox root", res["content"][0]["text"])
        self.assertEqual(os.listdir(outside), [])

    def test_symlink_to_other_lane_rejected(self):
        self.notify("start")
        os.symlink(os.path.join(self.root, LANE),
                   os.path.join(self.root, "alias"))
        res = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": "alias", "kind": "start",
                            "external_id": EXT})
        self.assertTrue(res.get("isError"), res)
        self.assertIn("escapes inbox root", res["content"][0]["text"])
        self.assertEqual(len(self.events()), 1)

    def test_symlink_lock_file_rejected(self):
        lane_dir = Path(self.root) / LANE
        lane_dir.mkdir(parents=True)
        outside = Path(self._tmp.name) / "outside-lock"
        outside.write_text("untouched")
        os.symlink(outside, lane_dir / ".lock")
        res = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": LANE, "kind": "start",
                            "external_id": EXT})
        self.assertTrue(res.get("isError"), res)
        self.assertIn("unsafe lock file", res["content"][0]["text"])
        self.assertEqual(outside.read_text(), "untouched")
        self.assertEqual(self.events(), [])

    def test_symlink_rate_file_rejected(self):
        lane_dir = Path(self.root) / LANE
        lane_dir.mkdir(parents=True)
        (lane_dir / ".lock").touch()
        outside = Path(self._tmp.name) / "outside-rate"
        outside.write_text('{"ts": []}')
        os.symlink(outside, lane_dir / ".rate.json")
        res = ws.handle_workspace_tool(
            "lane_notify", {"lane_id": LANE, "kind": "start",
                            "external_id": EXT})
        self.assertTrue(res.get("isError"), res)
        self.assertIn("unsafe rate file", res["content"][0]["text"])
        self.assertEqual(outside.read_text(), '{"ts": []}')
        self.assertEqual(self.events(), [])

    def test_symlink_event_file_ignored(self):
        self.notify("start")
        lane_dir = Path(self.root) / LANE
        outside = Path(self._tmp.name) / "outside-event"
        outside.write_text(json.dumps({"external_id": EXT, "seq": 9}))
        os.symlink(outside, lane_dir / "9-start-20260101T000000Z.json")
        # 符号链接不算已有 seq：不读取、不删、也不让 seq 走错。
        out = self.notify("done")
        self.assertEqual(out["seq"], 2)
        self.assertTrue(outside.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
