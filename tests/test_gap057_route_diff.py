"""GAP-057 unit tests for the upstream/local route diff generator.

    python3 tests/test_gap057_route_diff.py

Everything is synthetic and runs in temp directories: no upstream checkout,
network, D1 or Worker port is needed.
"""
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
SPEC = importlib.util.spec_from_file_location("gap057_route_diff", REPO / "scripts" / "route_diff.py")
assert SPEC is not None and SPEC.loader is not None
RD = importlib.util.module_from_spec(SPEC)
# dataclasses need the module registered before exec_module in Python 3.13.
sys.modules[SPEC.name] = RD
SPEC.loader.exec_module(RD)


UPSTREAM = """\
package router

func SetApiRouter(router *gin.Engine) {
	api := router.Group("/api")
	api.GET("/health", func(c *gin.Context) {})
	api.POST("/widgets", func(c *gin.Context) {})
	api.GET("/widgets/:id", func(c *gin.Context) {})
	api.GET("/reports/export", func(c *gin.Context) {})
	api.POST(
		"/multiline",
		func(c *gin.Context) {},
	)
	api.POST("/gone", controller.RelayNotImplemented)
}
"""


LOCAL_INDEX = """\
import { routeWidgets } from './widgets.js';

export function handle(request) {
  const path = new URL(request.url).pathname;
  if (path === '/api/health' && request.method === 'GET') return routeWidgets(request);
  if (path.startsWith('/api/widget') && request.method === 'GET') return routeWidgets(request);
  return routeWidgets(request);
}
"""


LOCAL_WIDGETS = """\
export function routeWidgets(request) {
  const path = new URL(request.url).pathname;
  if (path === '/api/widgets' && request.method === 'GET') return null;
  if (path === '/api/widgets/{slug}' && request.method === 'GET') return null;
  if (path === '/api/local-only' && request.method === 'POST') return null;
  return null;
}
"""


class Gap057RouteDiffTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.upstream = root / "upstream"
        (self.upstream / "router").mkdir(parents=True)
        (self.upstream / "router" / "api-router.go").write_text(UPSTREAM, encoding="utf-8")
        self.src = root / "src"
        self.src.mkdir()
        (self.src / "index.js").write_text(LOCAL_INDEX, encoding="utf-8")
        (self.src / "widgets.js").write_text(LOCAL_WIDGETS, encoding="utf-8")
        (self.src / "orphan.js").write_text(
            "export function unused() { return '/api/never-wired'; }\n", encoding="utf-8"
        )

    def diff(self):
        upstream = RD.parse_upstream(self.upstream)
        local = RD.parse_local(self.src)
        return upstream, local, RD.compare(upstream, local)

    def test_upstream_parser_resolves_group_and_multiline_registration(self) -> None:
        paths = {(r.method, r.path) for r in RD.parse_upstream(self.upstream)}
        self.assertIn(("GET", "/api/health"), paths)
        self.assertIn(("POST", "/api/multiline"), paths)
        self.assertNotIn(("GET", "/health"), paths)

    def test_local_parser_follows_imports_but_ignores_unwired_modules(self) -> None:
        paths = {r.path for r in RD.parse_local(self.src)}
        self.assertIn("/api/health", paths)
        self.assertIn("/api/widgets/{slug}", paths)
        self.assertNotIn("/api/never-wired", paths)

    def test_all_four_categories_and_implemented_route(self) -> None:
        upstream, local, rows = self.diff()
        keys = lambda xs: {(r["method"], r["path"]) for r in xs}
        self.assertIn(("GET", "/api/reports/export"), keys(rows["upstream_only"]))
        self.assertIn(("POST", "/api/local-only"), keys(rows["local_only"]))
        self.assertIn(("POST", "/api/widgets"), keys(rows["method_mismatch"]))
        self.assertIn(("GET", "/api/widgets/{id}"), keys(rows["param_mismatch"]))
        self.assertIn(("GET", "/api/health"), keys(rows["_matched"]))
        self.assertNotIn(("GET", "/api/health"), keys(rows["upstream_only"]))

    def test_deprecated_upstream_route_is_not_reported_as_missing(self) -> None:
        _upstream, _local, rows = self.diff()
        gone = next(r for r in rows["upstream_only"] if r["path"] == "/api/gone")
        self.assertEqual(gone["status"], "上游已废弃")
        self.assertEqual(RD.status_for("upstream_only", True), "上游已废弃")

    def test_every_manual_baseline_row_is_covered_in_generated_report(self) -> None:
        report = (REPO / "reports" / "route-diff.md").read_text(encoding="utf-8")
        self.assertIn("## 手工对照表", report)
        self.assertNotIn("| CHECK |", report)
        for method, path, _expected, _note in RD.MANUAL_BASELINE:
            self.assertIn(f"| {method} | `{path}` |", report, path)

    def test_baseline_metadata_and_report_location(self) -> None:
        self.assertEqual(RD.PINNED_SHORT, "185e1e5")
        self.assertEqual(len(RD.PINNED_COMMIT), 40)
        self.assertTrue(RD.PINNED_COMMIT.startswith(RD.PINNED_SHORT))
        self.assertEqual(
            RD.__doc__ and "--commit" in RD.__doc__ and "--update" in RD.__doc__, True
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
