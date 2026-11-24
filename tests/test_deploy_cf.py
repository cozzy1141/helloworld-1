#!/usr/bin/env python3
"""deploy_cf：路由解析、ingress 合并、Api 错误处理。全部离线（FakeApi）。"""

from __future__ import annotations

import io
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import deploy_cf as d  # noqa: E402


class FakeApi:
    """按 (method, path) 查表返回；记录所有调用。"""

    def __init__(self, table):
        self.table = table
        self.calls = []

    def __call__(self, method, path, payload=None):
        self.calls.append((method, path, payload))
        return self.table.get((method, path), {"success": False, "errors": ["no stub"]})

    def need(self, method, path, payload=None):
        out = self(method, path, payload)
        if not out.get("success"):
            raise SystemExit(f"API fail {method} {path}")
        return out


class ParseRoutesTest(unittest.TestCase):
    def test_valid(self):
        out = d.parse_routes(["Example.COM=http://127.0.0.1:8790", "a.b.cc=https://x/"])
        self.assertEqual(out, {"example.com": "http://127.0.0.1:8790", "a.b.cc": "https://x/"})

    def test_empty(self):
        self.assertEqual(d.parse_routes(None), {})
        self.assertEqual(d.parse_routes([]), {})

    def test_bad_no_equals(self):
        with self.assertRaises(SystemExit):
            d.parse_routes(["noequals"])

    def test_bad_origin(self):
        with self.assertRaises(SystemExit):
            d.parse_routes(["h=ftp://x"])

    def test_bad_empty_host(self):
        with self.assertRaises(SystemExit):
            d.parse_routes(["=http://x"])


class CatchallTest(unittest.TestCase):
    def test_terminal(self):
        self.assertTrue(d._is_terminal_catchall({"service": "http_status:404"}))
        self.assertFalse(d._is_terminal_catchall({"hostname": "a", "service": "http_status:404"}))
        self.assertFalse(d._is_terminal_catchall({"path": "/x", "service": "http_status:404"}))
        self.assertFalse(d._is_terminal_catchall({"service": "http_status:403"}))


class BuildIngressTest(unittest.TestCase):
    def test_empty_plus_routes(self):
        out = d.build_ingress([], {"a.example.com": "http://127.0.0.1:8790"}, None, replace=False)
        self.assertEqual(
            out,
            [
                {"hostname": "a.example.com", "service": "http://127.0.0.1:8790"},
                {"service": "http_status:404"},
            ],
        )

    def test_terminal_catchall_replaced(self):
        existing = [
            {"hostname": "keep.example.com", "service": "http://127.0.0.1:1"},
            {"service": "http_status:404"},
        ]
        out = d.build_ingress(
            existing, {"a.example.com": "http://127.0.0.1:8790"}, None, replace=False
        )
        self.assertEqual(out[0], {"hostname": "keep.example.com", "service": "http://127.0.0.1:1"})
        self.assertEqual(out[-1], {"service": "http_status:404"})
        self.assertEqual(len(out), 3)

    def test_replace_drops_everything(self):
        existing = [{"hostname": "keep.example.com", "service": "http://127.0.0.1:1"}]
        out = d.build_ingress(
            existing, {"a.example.com": "http://127.0.0.1:8790"}, None, replace=True
        )
        self.assertEqual(
            out,
            [
                {"hostname": "a.example.com", "service": "http://127.0.0.1:8790"},
                {"service": "http_status:404"},
            ],
        )

    def test_target_host_old_rule_replaced(self):
        existing = [
            {"hostname": "a.example.com", "service": "http://old"},
            {"hostname": "b.example.com", "service": "http://b"},
        ]
        out = d.build_ingress(existing, {"a.example.com": "http://new"}, None, replace=False)
        hosts = [e.get("hostname") for e in out if e.get("hostname")]
        self.assertEqual(hosts, ["b.example.com", "a.example.com"])
        self.assertEqual(out[-2]["service"], "http://new")

    def test_bridge_rule_before_hosts_and_path_first(self):
        existing = [
            {"hostname": "x.example.com", "path": "/api", "service": "http://x"},
            {"hostname": "y.example.com", "service": "http://y"},
        ]
        out = d.build_ingress(
            existing,
            {"a.example.com": "http://127.0.0.1:8790"},
            "http://127.0.0.1:18881",
            replace=False,
        )
        self.assertEqual(
            out[0], {"hostname": "x.example.com", "path": "/api", "service": "http://x"}
        )
        self.assertEqual(
            out[1],
            {
                "hostname": "colab.uglycat.cc",
                "path": "/v1/tunnel/register",
                "service": "http://127.0.0.1:18881",
            },
        )
        self.assertEqual(out[-1], {"service": "http_status:404"})

    def test_old_bridge_rule_dropped(self):
        existing = [
            {
                "hostname": "colab.uglycat.cc",
                "path": "/v1/tunnel/register",
                "service": "http://old-relay",
            }
        ]
        out = d.build_ingress(existing, {}, "http://127.0.0.1:18881", replace=False)
        self.assertEqual(
            out[0],
            {
                "hostname": "colab.uglycat.cc",
                "path": "/v1/tunnel/register",
                "service": "http://127.0.0.1:18881",
            },
        )

    def test_non_terminal_fallback_kept_and_no_extra_404(self):
        existing = [{"service": "http_status:403"}]
        out = d.build_ingress(existing, {}, None, replace=False)
        self.assertEqual(out, [{"service": "http_status:403"}])

    def test_path_404_rule_kept(self):
        # 带 path 的 404 是有意的拒绝规则，必须保留。
        existing = [{"hostname": "a.example.com", "path": "/blocked", "service": "http_status:404"}]
        out = d.build_ingress(existing, {}, None, replace=False)
        self.assertIn(
            {"hostname": "a.example.com", "path": "/blocked", "service": "http_status:404"}, out
        )


class ApiTest(unittest.TestCase):
    def _http_error(self, code, body):
        return urllib.error.HTTPError("https://x", code, "err", {}, io.BytesIO(body))

    def test_call_success(self):
        api = d.Api("tok")
        resp = mock.MagicMock()
        resp.__enter__.return_value = io.BytesIO(b'{"success": true, "result": 1}')
        resp.__exit__.return_value = False
        with mock.patch.object(d.urllib.request, "urlopen", return_value=resp):
            self.assertEqual(api("GET", "/zones"), {"success": True, "result": 1})

    def test_call_http_error_json(self):
        api = d.Api("tok")
        err = self._http_error(403, b'{"success": false, "errors": ["nope"]}')
        with mock.patch.object(d.urllib.request, "urlopen", side_effect=err):
            self.assertEqual(api("GET", "/zones"), {"success": False, "errors": ["nope"]})

    def test_call_http_error_non_json(self):
        api = d.Api("tok")
        err = self._http_error(500, b"<html>oops</html>")
        with mock.patch.object(d.urllib.request, "urlopen", side_effect=err):
            out = api("GET", "/zones")
        self.assertFalse(out["success"])
        self.assertIn("HTTP 500", out["errors"][0]["message"])

    def test_need_raises_on_failure(self):
        api = d.Api("tok")
        with mock.patch.object(api, "__call__", return_value={"success": False, "errors": ["x"]}):
            with self.assertRaises(SystemExit):
                api.need("GET", "/zones")

    def test_auth_header_sent(self):
        api = d.Api("secret-token")
        seen = {}

        def fake_urlopen(req, timeout=None):
            seen["auth"] = req.get_header("Authorization")
            resp = mock.MagicMock()
            resp.__enter__.return_value = io.BytesIO(b'{"success": true}')
            resp.__exit__.return_value = False
            return resp

        with mock.patch.object(d.urllib.request, "urlopen", fake_urlopen):
            api("GET", "/zones")
        self.assertEqual(seen["auth"], "Bearer secret-token")


class LookupTest(unittest.TestCase):
    def test_zone_found_and_missing(self):
        api = FakeApi(
            {
                ("GET", "/zones?name=example.com"): {
                    "success": True,
                    "result": [{"id": "z1", "name": "example.com"}],
                },
                ("GET", "/zones?name=other.com"): {"success": True, "result": []},
            }
        )
        self.assertEqual(d.zone(api, "example.com")["id"], "z1")
        self.assertIsNone(d.zone(api, "other.com"))

    def test_zone_failure_returns_none(self):
        api = FakeApi({("GET", "/zones?name=x.com"): {"success": False, "errors": ["e"]}})
        self.assertIsNone(d.zone(api, "x.com"))

    def test_find_tunnel(self):
        table = {
            ("GET", "/accounts/acc/cfd_tunnel?is_deleted=false&name=colab-lab"): {
                "success": True,
                "result": [{"name": "colab-lab", "id": "t1"}, {"name": "other", "id": "t2"}],
            }
        }
        api = FakeApi(table)
        self.assertEqual(d.find_tunnel(api, "acc", "colab-lab")["id"], "t1")
        api2 = FakeApi(
            {
                ("GET", "/accounts/acc/cfd_tunnel?is_deleted=false&name=colab-lab"): {
                    "success": True,
                    "result": [],
                }
            }
        )
        self.assertIsNone(d.find_tunnel(api2, "acc", "colab-lab"))
        api3 = FakeApi(
            {
                ("GET", "/accounts/acc/cfd_tunnel?is_deleted=false&name=colab-lab"): {
                    "success": False,
                    "errors": ["e"],
                }
            }
        )
        with self.assertRaises(SystemExit):
            d.find_tunnel(api3, "acc", "colab-lab")

    def test_zone_of_longest_suffix(self):
        calls = []

        def zone(api, name):
            calls.append(name)
            if name == "example.co.uk":
                return {"id": "z9", "name": "example.co.uk"}
            return None

        with mock.patch.object(d, "zone", side_effect=zone):
            out = d._zone_of(FakeApi({}), "a.b.example.co.uk")
        self.assertEqual(out["id"], "z9")
        self.assertEqual(calls, ["a.b.example.co.uk", "b.example.co.uk", "example.co.uk"])

    def test_existing_ingress(self):
        api = FakeApi(
            {
                ("GET", "/accounts/acc/cfd_tunnel/t1/configurations"): {
                    "success": True,
                    "result": {"config": {"ingress": [{"hostname": "h", "service": "http://x"}]}},
                }
            }
        )
        self.assertEqual(
            d.existing_ingress(api, "acc", "t1"), [{"hostname": "h", "service": "http://x"}]
        )
        api2 = FakeApi(
            {
                ("GET", "/accounts/acc/cfd_tunnel/t1/configurations"): {
                    "success": False,
                    "errors": ["e"],
                }
            }
        )
        with self.assertRaises(SystemExit):
            d.existing_ingress(api2, "acc", "t1")


class CmdPlanTest(unittest.TestCase):
    def test_plan_all_visible(self):
        table = {
            ("GET", "/zones?per_page=50"): {"success": True, "result": [{"name": "example.com"}]},
            ("GET", "/accounts/acc/cfd_tunnel?is_deleted=false&name=colab-lab"): {
                "success": True,
                "result": [
                    {"id": "t1", "name": "colab-lab", "status": "active", "connections": []}
                ],
            },
            ("GET", "/accounts/acc/cfd_tunnel/t1/configurations"): {
                "success": True,
                "result": {"config": {"ingress": []}},
            },
            ("GET", "/zones?name=a.example.com"): {"success": True, "result": []},
            ("GET", "/zones?name=example.com"): {
                "success": True,
                "result": [{"id": "z1", "name": "example.com", "status": "active"}],
            },
            ("GET", "/zones/z1/dns_records?name=a.example.com"): {"success": True, "result": []},
        }
        api = FakeApi(table)
        rc = d.cmd_plan(api, "acc", {"a.example.com": "http://127.0.0.1:8790"})
        self.assertEqual(rc, 0)

    def test_plan_blocked_zone_invisible(self):
        table = {
            ("GET", "/zones?per_page=50"): {"success": True, "result": []},
            ("GET", "/accounts/acc/cfd_tunnel?is_deleted=false&name=colab-lab"): {
                "success": True,
                "result": [],
            },
            ("GET", "/zones?name=a.example.com"): {"success": True, "result": []},
            ("GET", "/zones?name=example.com"): {"success": True, "result": []},
        }
        api = FakeApi(table)
        rc = d.cmd_plan(api, "acc", {"a.example.com": "http://127.0.0.1:8790"})
        self.assertEqual(rc, 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
