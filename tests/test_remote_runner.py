#!/usr/bin/env python3
"""remote_runner：wrap/extract 纯逻辑 + run_code 释放语义（fake colab_runtime）。"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import remote_runner as rr  # noqa: E402


class FakeCR:
    def __init__(self):
        self.unassigned = []
        self.keepalive_stopped = []
        self.fail_execute = False

    def allocate_runtime(self, token, accelerator):
        return {"endpoint": "ep-1", "proxy_url": "https://p/",
                "proxy_token": "pt"}

    def start_keepalive(self, token, endpoint):
        stop = mock.Mock()
        stop.set.side_effect = lambda: self.keepalive_stopped.append(endpoint)
        return stop

    def create_session(self, proxy_url, proxy_token):
        return "kernel-1"

    def execute_code(self, proxy_url, proxy_token, kernel, code, timeout=None,
                     access_token=None, endpoint=None):
        if self.fail_execute:
            raise RuntimeError("execute boom")
        return ("ran-ok", "", 0)

    def unassign_runtime(self, token, endpoint):
        self.unassigned.append(endpoint)


class RunCodeTest(unittest.TestCase):
    def _patched(self, fake):
        # 注意：不能用 patch.dict(sys.modules) 换掉 colab_runtime——
        # `from mcp_server_colab_exec import colab_runtime` 会先取父包上已绑定
        # 的属性，全量运行时真实模块早已被别的测试 import 过，dict 替换会被绕过。
        # 直接 patch 真实模块的 5 个函数才是可靠的。
        from mcp_server_colab_exec import colab_runtime as real_cr

        return mock.patch.multiple(
            real_cr,
            allocate_runtime=fake.allocate_runtime,
            start_keepalive=fake.start_keepalive,
            create_session=fake.create_session,
            execute_code=fake.execute_code,
            unassign_runtime=fake.unassign_runtime)

    def test_success_releases(self):
        fake = FakeCR()
        with self._patched(fake):
            out = rr.run_code("tok", "print(1)")
        self.assertEqual(out["stdout"], "ran-ok")
        self.assertEqual(out["exit_code"], 0)
        self.assertEqual(out["endpoint"], "ep-1")
        self.assertEqual(fake.unassigned, ["ep-1"])
        self.assertEqual(fake.keepalive_stopped, ["ep-1"])

    def test_execute_failure_still_releases(self):
        fake = FakeCR()
        fake.fail_execute = True
        with self._patched(fake):
            with self.assertRaises(RuntimeError):
                rr.run_code("tok", "print(1)")
        self.assertEqual(fake.unassigned, ["ep-1"])


class WrapTest(unittest.TestCase):
    def test_wrap_source_fields(self):
        code = rr.wrap_source("print(1)", "s.py", ["--x", "1"])
        self.assertIn("SRC = 'print(1)'", code)
        self.assertIn("NAME = 's.py'", code)
        self.assertIn("ARGV = ['--x', '1']", code)
        self.assertIn("__PI_EXIT__", code)

    def test_wrap_source_executes(self):
        code = rr.wrap_source("print('hello-remote')", "s.py", [])
        buf = io.StringIO()
        with redirect_stdout(buf):
            exec(compile(code, "wrap", "exec"), {"__name__": "__main__"})
        self.assertIn("hello-remote", buf.getvalue())
        self.assertIn("__PI_EXIT__ 0", buf.getvalue())

    def test_wrap_source_system_exit_code(self):
        code = rr.wrap_source("import sys; sys.exit(3)", "s.py", [])
        buf = io.StringIO()
        with redirect_stdout(buf):
            exec(compile(code, "wrap", "exec"), {"__name__": "__main__"})
        self.assertIn("__PI_EXIT__ 3", buf.getvalue())

    def test_wrap_source_exception_rc1(self):
        code = rr.wrap_source("raise ValueError('boom')", "s.py", [])
        buf = io.StringIO()
        with redirect_stdout(buf):
            exec(compile(code, "wrap", "exec"), {"__name__": "__main__"})
        self.assertIn("__PI_EXIT__ 1", buf.getvalue())

    def test_wrap_source_artifact(self):
        with tempfile.TemporaryDirectory() as d:
            art = Path(d) / "out.json"
            art.write_text('{"a": 1}')
            code = rr.wrap_source("print('done')", "s.py", ["--out", str(art)])
            buf = io.StringIO()
            with redirect_stdout(buf):
                exec(compile(code, "wrap", "exec"), {"__name__": "__main__"})
        out = buf.getvalue()
        self.assertIn("__PI_ARTIFACT__ " + str(art), out)
        self.assertIn('{"a": 1}', out)
        self.assertIn("__PI_ARTIFACT_END__", out)

    def test_wrap_script_reads_file(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "job.py"
            f.write_text("print('from-file')")
            code = rr.wrap_script(f, [])
            self.assertIn("print('from-file')", code)
            self.assertIn("NAME = 'job.py'", code)


class ExtractTest(unittest.TestCase):
    def test_rc_from_marker(self):
        out = rr.extract({"stdout": "hello\n__PI_EXIT__ 3\n", "exit_code": 0})
        self.assertEqual(out["rc"], 3)
        self.assertIsNone(out["artifact"])

    def test_rc_fallback_exit_code(self):
        out = rr.extract({"stdout": "no marker", "exit_code": 5})
        self.assertEqual(out["rc"], 5)

    def test_rc_missing_is_minus_one(self):
        out = rr.extract({"stdout": "", "exit_code": None})
        self.assertEqual(out["rc"], -1)

    def test_artifact_json(self):
        out = rr.extract({"stdout": "__PI_ARTIFACT__ /tmp/o.json\n"
                                    '{"a": 1}\n__PI_ARTIFACT_END__\n'
                                    "__PI_EXIT__ 0\n", "exit_code": 0})
        self.assertEqual(out["artifact"], {"a": 1})
        self.assertEqual(out["rc"], 0)

    def test_artifact_unparsed(self):
        out = rr.extract({"stdout": "__PI_ARTIFACT__ /tmp/o.json\n"
                                    "not json\n__PI_ARTIFACT_END__\n",
                          "exit_code": 0})
        self.assertEqual(out["artifact"], {"_unparsed": "not json"})

    def test_artifact_truncated(self):
        big = "x" * 3000
        out = rr.extract({"stdout": f"__PI_ARTIFACT__ /tmp/o.json\n{big}\n"
                                    "__PI_ARTIFACT_END__\n", "exit_code": 0},
                         max_artifact_bytes=100)
        self.assertTrue(out["artifact"]["_truncated"])
        self.assertEqual(len(out["artifact"]["_unparsed"]), 2000)

    def test_tail_last_2000(self):
        out = rr.extract({"stdout": "y" * 5000, "exit_code": 0})
        self.assertEqual(len(out["tail"]), 2000)


class ProbeAssignmentsTest(unittest.TestCase):
    def _resp(self, status, text):
        r = mock.Mock()
        r.status_code = status
        r.text = text
        return r

    def test_auth_ok_with_assignments(self):
        body = ")]}'\n" + json.dumps({"assignments": [
            {"endpoint": "ep-1"}, {"endpoint": "ep-2"}]})
        with mock.patch("requests.get",
                        return_value=self._resp(200, body)):
            out = rr.probe_assignments("tok")
        self.assertEqual(out["verdict"], "AUTH_OK")
        self.assertEqual(out["entries"], 2)
        self.assertEqual(out["endpoints"], ["ep-1", "ep-2"])

    def test_unreachable(self):
        import requests

        with mock.patch("requests.get",
                        side_effect=requests.RequestException("down")):
            out = rr.probe_assignments("tok")
        self.assertEqual(out["verdict"], "UNREACHABLE")
        self.assertEqual(out["entries"], 0)

    def test_401_no_token(self):
        with mock.patch("requests.get",
                        return_value=self._resp(401, "<html>login</html>")):
            out = rr.probe_assignments("tok")
        self.assertEqual(out["verdict"], "NO_TOKEN")


if __name__ == "__main__":
    unittest.main(verbosity=2)
