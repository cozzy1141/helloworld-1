#!/usr/bin/env python3
"""deploy_cf 的 ingress 合并逻辑测试（不联网）。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import deploy_cf as cf  # noqa: E402


class RoutesTest(unittest.TestCase):
    def test_parse_routes(self):
        got = cf.parse_routes(["a.example=http://127.0.0.1:1", "b.example=https://b:2"])
        self.assertEqual(got, {"a.example": "http://127.0.0.1:1", "b.example": "https://b:2"})
        with self.assertRaises(SystemExit):
            cf.parse_routes(["no-equals"])
        with self.assertRaises(SystemExit):
            cf.parse_routes(["a.example=ftp://nope"])

    def test_build_ingress_merges_and_preserves(self):
        existing = [
            {"hostname": "colab.uglycat.cc", "service": "http://127.0.0.1:8790"},
            {
                "hostname": "colab.uglycat.cc",
                "path": "/v1/tunnel/register",
                "service": "http://127.0.0.1:18880",
            },
            {"hostname": "old.example", "service": "http://127.0.0.1:9999"},
            {"service": "http_status:404"},
        ]
        routes = {
            "colab.stickland.top": "http://127.0.0.1:8790",
            "colab-relay.stickland.top": "http://127.0.0.1:18881",
        }
        out = cf.build_ingress(existing, routes, "http://127.0.0.1:18881", replace=False)
        self.assertEqual(out[-1], {"service": "http_status:404"})
        # 未提及的 host 保留
        self.assertIn({"hostname": "old.example", "service": "http://127.0.0.1:9999"}, out)
        # 指定 host 按新 origin
        self.assertIn(
            {"hostname": "colab-relay.stickland.top", "service": "http://127.0.0.1:18881"}, out
        )
        # 旧 bridge path 被替换，且 path 规则必须在新 hostname 规则前面
        paths = [e for e in out if e.get("path")]
        self.assertEqual(
            paths,
            [
                {
                    "hostname": "colab.uglycat.cc",
                    "path": "/v1/tunnel/register",
                    "service": "http://127.0.0.1:18881",
                }
            ],
        )
        host_idx = next(
            i
            for i, e in enumerate(out)
            if e.get("hostname") == "colab.uglycat.cc" and not e.get("path")
        )
        path_idx = out.index(paths[0])
        self.assertLess(path_idx, host_idx)

    def test_build_ingress_replace_drops_old(self):
        existing = [
            {"hostname": "old.example", "service": "http://127.0.0.1:9999"},
            {"service": "http_status:404"},
        ]
        out = cf.build_ingress(existing, {"new.example": "http://127.0.0.1:1"}, None, replace=True)
        self.assertNotIn({"hostname": "old.example", "service": "http://127.0.0.1:9999"}, out)
        self.assertEqual(
            out,
            [
                {"hostname": "new.example", "service": "http://127.0.0.1:1"},
                {"service": "http_status:404"},
            ],
        )

    def test_existing_ingress_fails_closed_on_api_error(self):
        """读取失败不能被当成“没有 ingress”，否则 apply 会静默覆盖线上路由。"""

        class FakeApi:
            def __init__(self, out):
                self.out = out

            def __call__(self, method, path, payload=None):
                return self.out

        with self.assertRaises(SystemExit) as ctx:
            cf.existing_ingress(
                FakeApi({"success": False, "errors": [{"message": "boom"}]}), "acct", "tunnel"
            )
        self.assertIn("ingress", str(ctx.exception))

        ok = FakeApi(
            {
                "success": True,
                "result": {
                    "config": {
                        "ingress": [
                            {"hostname": "a.example", "service": "http://127.0.0.1:1"},
                        ]
                    }
                },
            }
        )
        self.assertEqual(
            cf.existing_ingress(ok, "acct", "tunnel"),
            [{"hostname": "a.example", "service": "http://127.0.0.1:1"}],
        )

    def test_find_tunnel_failure_is_not_missing_tunnel(self):
        class FakeApi:
            def __call__(self, method, path, payload=None):
                return {"success": False, "errors": [{"message": "denied"}]}

        with self.assertRaises(SystemExit):
            cf.find_tunnel(FakeApi(), "acct", "colab-lab")

    def test_build_ingress_preserves_scoped_404_and_orders_fallback_last(self):
        existing = [
            {"hostname": "a.example", "path": "/private", "service": "http_status:404"},
            {"service": "http://127.0.0.1:9999"},  # 无 hostname 的默认服务
            {"service": "http_status:404"},
        ]
        out = cf.build_ingress(existing, {"b.example": "http://127.0.0.1:1"}, None, replace=False)
        self.assertIn(
            {"hostname": "a.example", "path": "/private", "service": "http_status:404"},
            out,
            "有意的 path 级 404 拒绝规则不能被合并逻辑删掉",
        )
        self.assertEqual(
            out[-1],
            {"service": "http://127.0.0.1:9999"},
            "无 hostname 的默认服务必须排在所有 host 规则之后",
        )
        self.assertLess(
            out.index({"hostname": "b.example", "service": "http://127.0.0.1:1"}), len(out) - 1
        )

    def test_build_ingress_custom_bridge_host(self):
        out = cf.build_ingress(
            [],
            {"new.example": "http://127.0.0.1:1"},
            "http://127.0.0.1:18881",
            replace=True,
            bridge_host="relay.example",
        )
        self.assertIn(
            {
                "hostname": "relay.example",
                "path": "/v1/tunnel/register",
                "service": "http://127.0.0.1:18881",
            },
            out,
        )


if __name__ == "__main__":
    unittest.main()
