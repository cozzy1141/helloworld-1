#!/usr/bin/env python3
"""probe_assign：verdict 分类表 + token 加载 + http 层。全部离线。"""

from __future__ import annotations

import json
import os
import sys
import unittest
import urllib.error
from argparse import Namespace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import probe_assign as pa  # noqa: E402


class ClassifyTest(unittest.TestCase):
    def test_assigned_wins(self):
        self.assertEqual(pa.classify(200, "{}", True)[0], "OK_ASSIGNED")

    def test_wrong_host_404_html(self):
        v, _ = pa.classify(404, "<!doctype html><html></html>", False)
        self.assertEqual(v, "WRONG_HOST")

    def test_no_token_401_html(self):
        v, _ = pa.classify(401, "<html>login</html>", False)
        self.assertEqual(v, "NO_TOKEN")

    def test_too_many_412(self):
        v, _ = pa.classify(412, "", False)
        self.assertEqual(v, "TOO_MANY_ASSIGNMENTS")

    def test_not_entitled_400_html(self):
        v, _ = pa.classify(400, "<html></html>", False)
        self.assertEqual(v, "NOT_ENTITLED")

    def test_no_token_401_json(self):
        v, _ = pa.classify(401, '{"error": "invalid_token"}', False)
        self.assertEqual(v, "NO_TOKEN")

    def test_unreachable(self):
        v, _ = pa.classify(None, "net down", False)
        self.assertEqual(v, "UNREACHABLE")

    def test_keyword_scope(self):
        self.assertEqual(pa.classify(403, "SCOPE_NOT_PERMITTED", False)[0],
                         "SCOPE_MISSING")
        self.assertEqual(
            pa.classify(403, "insufficient authentication scopes", False)[0],
            "SCOPE_MISSING")

    def test_keyword_entitlement(self):
        self.assertEqual(pa.classify(400, "user is not entitled", False)[0],
                         "NOT_ENTITLED")

    def test_keyword_too_many(self):
        self.assertEqual(pa.classify(200, "TooManyAssignments", False)[0],
                         "TOO_MANY_ASSIGNMENTS")

    def test_keyword_quota(self):
        self.assertEqual(pa.classify(403, "QUOTA_EXCEEDED for project", False)[0],
                         "QUOTA_EXCEEDED")

    def test_403_fallback_scope(self):
        self.assertEqual(pa.classify(403, "something else", False)[0], "SCOPE_MISSING")

    def test_429_quota(self):
        self.assertEqual(pa.classify(429, "", False)[0], "QUOTA_EXCEEDED")

    def test_empty_2xx(self):
        self.assertEqual(pa.classify(200, "{}", False)[0], "EMPTY")

    def test_protocol_drift(self):
        self.assertEqual(pa.classify(500, "weird body", False)[0], "PROTOCOL_DRIFT")


class ParseHelpersTest(unittest.TestCase):
    def test_strip_xssi(self):
        self.assertEqual(pa.strip_xssi(")]}'\n{\"a\": 1}"), '{"a": 1}')
        self.assertEqual(pa.strip_xssi('{"a": 1}'), '{"a": 1}')

    def test_parse_json(self):
        self.assertEqual(pa.parse_json(")]}'\n{\"a\": 1}"), {"a": 1})
        self.assertEqual(pa.parse_json("[1, 2]"), {"_raw": [1, 2]})
        out = pa.parse_json("not json")
        self.assertTrue(out["_parse_error"])
        self.assertEqual(pa.parse_json(""), {"_parse_error": True, "_raw": ""})

    def test_assignment_summary(self):
        data = {"endpoint": "ep", "runtimeProxyInfo": {"url": "https://p/", "token": "t"},
                "accelerator": "T4", "variant": "GPU", "machineShape": "n1",
                "_reused": True}
        s = pa.assignment_summary(data)
        self.assertEqual(s["endpoint"], "ep")
        self.assertEqual(s["proxy_url"], "https://p")
        self.assertTrue(s["has_proxy_token"])
        self.assertTrue(s["is_reused"])
        s2 = pa.assignment_summary({})
        self.assertIsNone(s2["endpoint"])
        self.assertIsNone(s2["proxy_url"])
        self.assertFalse(s2["has_proxy_token"])

    def test_new_notebook_hash(self):
        h = pa.new_notebook_hash()
        self.assertEqual(len(h), 44)
        self.assertNotIn("-", h)
        self.assertNotEqual(h, pa.new_notebook_hash())


class LoadTokenTest(unittest.TestCase):
    def _args(self, **kw):
        base = {"token": None, "token_file": "~/.config/colab-exec/token.json"}
        base.update(kw)
        return Namespace(**base)

    def test_explicit_token_wins(self):
        self.assertEqual(pa.load_token(self._args(token="abc")), "abc")

    def test_env_token(self):
        with mock.patch.dict(os.environ, {"COLAB_TOKEN": "env-tok"}):
            self.assertEqual(pa.load_token(self._args()), "env-tok")

    def test_token_file(self):
        import tempfile

        fake_auth = mock.MagicMock()
        fake_auth.load_authorized_user.side_effect = SystemExit("no vault")
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "token.json"
            f.write_text(json.dumps({"access_token": "file-tok"}))
            with mock.patch.dict(sys.modules, {"colab_auth": fake_auth}), \
                    mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(pa.load_token(self._args(token_file=str(f))),
                                 "file-tok")

    def test_token_file_bad_json(self):
        import tempfile

        fake_auth = mock.MagicMock()
        fake_auth.load_authorized_user.side_effect = SystemExit("no vault")
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "token.json"
            f.write_text("{not json")
            with mock.patch.dict(sys.modules, {"colab_auth": fake_auth}), \
                    mock.patch.dict(os.environ, {}, clear=True):
                self.assertIsNone(pa.load_token(self._args(token_file=str(f))))

    def test_no_token_anywhere(self):
        fake_auth = mock.MagicMock()
        fake_auth.load_authorized_user.side_effect = SystemExit("no vault")
        with mock.patch.dict(sys.modules, {"colab_auth": fake_auth}), \
                mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(pa.load_token(self._args(token_file="/nonexistent/x.json")))


class HttpTest(unittest.TestCase):
    def test_success(self):
        resp = mock.MagicMock()
        resp.status = 200
        resp.read.return_value = b'{"ok": true}'
        resp.__enter__.return_value = resp
        resp.__exit__.return_value = False
        with mock.patch.object(pa.urllib.request, "urlopen", return_value=resp):
            st, body = pa.http("GET", "/tun/m/assignments", {"authuser": "0"}, "tok")
        self.assertEqual((st, body), (200, '{"ok": true}'))

    def test_http_error(self):
        import io

        err = urllib.error.HTTPError("https://x", 401, "unauth", {},
                                     io.BytesIO(b"nope"))
        with mock.patch.object(pa.urllib.request, "urlopen", side_effect=err):
            st, body = pa.http("GET", "/tun/m/assignments", {"authuser": "0"}, "tok")
        self.assertEqual((st, body), (401, "nope"))

    def test_url_error(self):
        err = urllib.error.URLError("conn refused")
        with mock.patch.object(pa.urllib.request, "urlopen", side_effect=err):
            st, body = pa.http("GET", "/tun/m/assignments", {"authuser": "0"}, "tok")
        self.assertIsNone(st)
        self.assertIn("network:", body)


if __name__ == "__main__":
    unittest.main(verbosity=2)
