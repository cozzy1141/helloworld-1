#!/usr/bin/env python3
"""waf_exempt：子句匹配、apply/revert 幂等、备份。Cloudflare Api 用 FakeApi。"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import waf_exempt as w  # noqa: E402


class FakeApi:
    def __init__(self, entrypoint_rules):
        self.rules = entrypoint_rules
        self.puts = []

    def need(self, method, path, payload=None):
        if method == "GET":
            return {"result": {"id": "rs1", "phase": w.PHASE, "rules": self.rules}}
        if method == "PUT":
            self.puts.append((path, payload))
            self.rules = payload["rules"]
            return {"result": {}}
        raise AssertionError(f"unexpected {method} {path}")


def _rules():
    anchor = w.ANCHOR
    return [
        {
            "id": "r1",
            "action": "managed_challenge",
            "description": "geo challenge",
            "expression": f'(ip.geoip.country ne "CN"){anchor}',
        },
        {
            "id": "r2",
            "action": "block",
            "description": "other",
            "expression": 'http.request.uri.path eq "/x"',
        },
    ]


class ClauseTest(unittest.TestCase):
    def test_clause(self):
        self.assertEqual(
            w.clause("colab.uglycat.cc"),
            ' and not http.request.full_uri contains "https://colab.uglycat.cc"',
        )

    def test_target_rule(self):
        rules = _rules()
        self.assertIs(w.target_rule(rules, "colab.uglycat.cc"), rules[0])
        # 已有本 host 子句 -> 不再是目标
        rules[0]["expression"] += w.clause("colab.uglycat.cc")
        self.assertIsNone(w.target_rule(rules, "colab.uglycat.cc"))
        # 没有锚点的规则集 -> None
        self.assertIsNone(w.target_rule([{"expression": "true"}], "h.example.com"))


class BackupTest(unittest.TestCase):
    def test_backup_writes_0600(self):
        with tempfile.TemporaryDirectory() as d:
            with mock.patch.object(w, "BACKUP_DIR", Path(d)):
                p = w.backup("z1", {"host": "h.example.com", "rules": []})
            self.assertTrue(p.exists())
            self.assertEqual(oct(p.stat().st_mode & 0o777), "0o600")
            self.assertEqual(json.loads(p.read_text())["host"], "h.example.com")
            self.assertIn("z1-", p.name)


class ApplyRevertTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._dir_patch = mock.patch.object(w, "BACKUP_DIR", Path(self._tmp.name))
        self._dir_patch.start()
        self._zone_patch = mock.patch.object(
            w.d, "_zone_of", return_value={"id": "z1", "name": "uglycat.cc"}
        )
        self._zone_patch.start()

    def tearDown(self):
        self._zone_patch.stop()
        self._dir_patch.stop()
        self._tmp.cleanup()

    def test_apply_adds_clause_once(self):
        api = FakeApi(_rules())
        self.assertEqual(w.cmd_apply(api, "colab.uglycat.cc"), 0)
        self.assertEqual(len(api.puts), 1)
        self.assertIn(w.clause("colab.uglycat.cc"), api.rules[0]["expression"])
        # 幂等：第二次直接跳过，不再 PUT
        self.assertEqual(w.cmd_apply(api, "colab.uglycat.cc"), 0)
        self.assertEqual(len(api.puts), 1)

    def test_apply_no_anchor_rule_refuses(self):
        api = FakeApi([{"id": "r9", "action": "block", "expression": "true"}])
        self.assertEqual(w.cmd_apply(api, "colab.uglycat.cc"), 2)
        self.assertEqual(api.puts, [])

    def test_revert_removes_clause(self):
        rules = _rules()
        rules[0]["expression"] += w.clause("colab.uglycat.cc")
        api = FakeApi(rules)
        self.assertEqual(w.cmd_revert(api, "colab.uglycat.cc"), 0)
        self.assertEqual(len(api.puts), 1)
        self.assertNotIn(w.clause("colab.uglycat.cc"), api.rules[0]["expression"])
        # 再次 revert：无子句可撤
        self.assertEqual(w.cmd_revert(api, "colab.uglycat.cc"), 0)
        self.assertEqual(len(api.puts), 1)

    def test_list_ok(self):
        api = FakeApi(_rules())
        self.assertEqual(w.cmd_list(api, "colab.uglycat.cc"), 0)


class StatusTest(unittest.TestCase):
    def test_status_ok(self):
        resp = mock.MagicMock()
        resp.status = 200
        resp.__enter__.return_value = resp
        resp.__exit__.return_value = False
        with mock.patch.object(w.urllib.request, "urlopen", return_value=resp):
            self.assertEqual(w.cmd_status(mock.Mock(), "h.example.com"), 0)

    def test_status_challenged(self):
        err = urllib.error.HTTPError(
            "https://h/", 403, "forbidden", {}, io.BytesIO(b"Just a moment...")
        )
        with mock.patch.object(w.urllib.request, "urlopen", side_effect=err):
            self.assertEqual(w.cmd_status(mock.Mock(), "h.example.com"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
