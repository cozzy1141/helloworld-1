#!/usr/bin/env python3
"""bridge_executor：relay 管理 + Mount 远端原语。全部离线（mock 网络/进程）。"""

from __future__ import annotations

import json
import os
import signal
import sys
import tempfile
import time
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import bridge_executor as be  # noqa: E402


class FakeResponse:
    def __init__(self, status_code=200, payload=None, content=b""):
        self.status_code = status_code
        self._payload = payload
        self.content = content

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class RelayHelpersTest(unittest.TestCase):
    def test_pid_alive(self):
        self.assertTrue(be._pid_alive(os.getpid()))
        self.assertFalse(be._pid_alive(0))
        self.assertFalse(be._pid_alive(-5))
        self.assertFalse(be._pid_alive(999999))

    def test_read_pid(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "x.pid"
            self.assertEqual(be._read_pid(p), 0)
            p.write_text("1234\n")
            self.assertEqual(be._read_pid(p), 1234)
            p.write_text("not-a-pid")
            self.assertEqual(be._read_pid(p), 0)

    def test_listener_pid(self):
        with mock.patch.object(be.subprocess, "run") as run:
            run.return_value.stdout = 'users:(("bridge",pid=1234,fd=5))'
            self.assertEqual(be._listener_pid(18881), 1234)
            run.return_value.stdout = ""
            self.assertEqual(be._listener_pid(18881), 0)
            run.side_effect = RuntimeError("boom")
            self.assertEqual(be._listener_pid(18881), 0)

    def test_stop_pid_term_dies(self):
        calls = []

        def fake_kill(pid, sig):
            calls.append((pid, sig))
            if sig == 0:
                raise OSError("gone")

        with mock.patch.object(be.os, "kill", fake_kill):
            be._stop_pid(1234)
        self.assertEqual(calls, [(1234, signal.SIGTERM), (1234, 0)])

    def test_stop_pid_term_raises(self):
        with mock.patch.object(be.os, "kill", side_effect=OSError("gone")) as kill:
            be._stop_pid(1234)
        kill.assert_called_once_with(1234, signal.SIGTERM)

    def test_stop_pid_zero_noop(self):
        with mock.patch.object(be.os, "kill") as kill:
            be._stop_pid(0)
        kill.assert_not_called()

    def test_relay_agents(self):
        with mock.patch.object(be.requests, "get") as get:
            get.return_value = FakeResponse(200, {"agents": []})
            self.assertEqual(be.relay_agents(), {"agents": []})
            get.return_value = FakeResponse(500, None)
            self.assertIsNone(be.relay_agents())
            get.side_effect = RuntimeError("down")
            self.assertIsNone(be.relay_agents())

    def test_has_colab_agent(self):
        with mock.patch.object(be, "relay_agents", return_value=None):
            self.assertFalse(be.has_colab_agent("colab"))
        with mock.patch.object(be, "relay_agents", return_value={"agents": [{"name": "colab"}]}):
            self.assertTrue(be.has_colab_agent("colab"))
            self.assertFalse(be.has_colab_agent("other"))


class EnsureRelayTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.state = Path(self._tmp.name)
        self._old_state = be.STATE_DIR
        self._old_pid = be.RELAY_PID
        self._old_spawn = be.RELAY_SPAWN_AT
        be.STATE_DIR = self.state
        be.RELAY_PID = self.state / "relay.pid"
        be.RELAY_SPAWN_AT = 0.0

    def tearDown(self):
        be.STATE_DIR = self._old_state
        be.RELAY_PID = self._old_pid
        be.RELAY_SPAWN_AT = self._old_spawn
        self._tmp.cleanup()

    def test_responsive_relay_returns(self):
        with (
            mock.patch.object(be, "relay_agents", return_value={"agents": []}),
            mock.patch.object(be, "_read_pid", return_value=9999),
        ):
            be.ensure_relay("/bin/true", "/nonexistent-token")
        self.assertFalse(be.RELAY_PID.exists())

    def test_adopts_external_relay_pid(self):
        with (
            mock.patch.object(be, "relay_agents", return_value={"agents": []}),
            mock.patch.object(be, "_read_pid", return_value=0),
            mock.patch.object(be, "_listener_pid", return_value=777),
        ):
            be.ensure_relay("/bin/true", "/nonexistent-token")
        self.assertEqual(be.RELAY_PID.read_text(), "777")

    def test_unresponsive_then_recent_spawn_raises(self):
        """F823 回归：relay 活着但不响应 + 刚重启过 → RuntimeError。

        旧代码里 `log` 文件句柄遮住了模块级 log()，这条分支会在 log() 调用处
        先抛 UnboundLocalError；新代码必须走到 _stop_pid 再抛 RuntimeError。
        """
        stopped = []
        with (
            mock.patch.object(be, "relay_agents", return_value=None),
            mock.patch.object(be, "_read_pid", return_value=1234),
            mock.patch.object(be, "_pid_alive", return_value=True),
            mock.patch.object(be, "_stop_pid", lambda pid, grace=3.0: stopped.append(pid)),
            mock.patch("time.sleep"),
        ):
            be.RELAY_SPAWN_AT = time.time()
            with self.assertRaisesRegex(RuntimeError, "刚重启过"):
                be.ensure_relay("/bin/true", "/nonexistent-token")
        self.assertEqual(stopped, [1234])

    def test_spawns_relay_when_dead(self):
        token = self.state / "token"
        token.write_text("x" * 30)
        calls = []

        class FakeProc:
            pid = 4242

        def fake_popen(*args, **kw):
            calls.append(args[0])
            return FakeProc()

        seq = [None, {"agents": [{"name": "colab"}]}]
        with (
            mock.patch.object(be, "relay_agents", side_effect=seq),
            mock.patch.object(be, "_read_pid", return_value=0),
            mock.patch.object(be, "_listener_pid", return_value=0),
            mock.patch.object(be, "_pid_alive", return_value=False),
            mock.patch.object(be.subprocess, "Popen", fake_popen),
            mock.patch("time.sleep"),
        ):
            be.ensure_relay("/home/collin/bridge/bridge", str(token))
        self.assertEqual(be.RELAY_PID.read_text(), "4242")
        self.assertIn("relay", calls[0])
        self.assertTrue((self.state / "relay.log").exists())


class MountTest(unittest.TestCase):
    def _mount(self):
        m = object.__new__(be.Mount)
        m.args = Namespace(
            name="colab",
            accelerator="T4",
            account="primary",
            token_file="/nonexistent",
            binary="/bin/true",
            config="/nonexistent",
        )
        m.token = "tok"
        m.endpoint = "ep-1"
        m.proxy_url = "https://proxy.example"
        m.proxy_token = "ptok"
        m.kernel = "k1"
        m.keepalive = None
        m.serve_pid = 0
        m.contents_prefix = ".bridge"
        return m

    def test_headers(self):
        m = self._mount()
        h = m._headers()
        self.assertEqual(h["X-Colab-Runtime-Proxy-Token"], "ptok")
        self.assertEqual(h["Content-Type"], "application/json")

    def test_contents_retries_500_then_ok(self):
        m = self._mount()
        seq = [FakeResponse(500, None, b"err"), FakeResponse(200, {"content": []}, b"{}")]
        with (
            mock.patch.object(be.requests, "request", side_effect=seq) as req,
            mock.patch("time.sleep"),
        ):
            out = m._contents("GET", "")
        self.assertEqual(out, {"content": []})
        self.assertEqual(req.call_count, 2)

    def test_contents_raises_after_retries(self):
        m = self._mount()
        with (
            mock.patch.object(
                be.requests, "request", side_effect=be.requests.exceptions.ConnectionError("down")
            ),
            mock.patch("time.sleep"),
        ):
            with self.assertRaises(be.requests.exceptions.ConnectionError):
                m._contents("GET", "")

    def test_remote_sha_missing(self):
        m = self._mount()
        with mock.patch.object(m, "_contents", side_effect=RuntimeError("404")):
            self.assertEqual(m._remote_sha(), "")
        with mock.patch.object(m, "_contents", return_value={"content": "abc\n"}):
            self.assertEqual(m._remote_sha(), "abc")

    def test_write_state_and_mount_until_healthy(self):
        with tempfile.TemporaryDirectory() as d:
            old_state, old_pid = be.STATE_DIR, be.RELAY_PID
            be.STATE_DIR = Path(d)
            be.RELAY_PID = Path(d) / "relay.pid"
            try:
                m = self._mount()
                be.write_state(m)
                saved = json.loads((Path(d) / "state.json").read_text())
                self.assertEqual(saved["name"], "colab")
                self.assertEqual(saved["endpoint"], "ep-1")
                self.assertEqual(oct((Path(d) / "state.json").stat().st_mode & 0o777), "0o600")
                with mock.patch.object(be, "has_colab_agent", return_value=True):
                    self.assertTrue(be.mount_until_healthy(m, timeout=5))
                fake = mock.Mock()
                fake.args.name = "colab"
                fake.serve_log_tail.return_value = "tail"
                with (
                    mock.patch.object(be, "has_colab_agent", return_value=False),
                    mock.patch("time.sleep"),
                ):
                    self.assertFalse(be.mount_until_healthy(fake, timeout=0.01))
            finally:
                be.STATE_DIR, be.RELAY_PID = old_state, old_pid

    def test_keepalive_token_cached(self):
        with mock.patch.object(be.colab_auth, "get_account_token", return_value="tok123") as get:
            k = be.Keepalive("primary", "ep-1")
            self.assertEqual(k.token(), "tok123")
            self.assertEqual(k.token(), "tok123")
            get.assert_called_once_with("primary")

    def test_main_name_mismatch(self):
        with tempfile.TemporaryDirectory() as d:
            old_state, old_pid = be.STATE_DIR, be.RELAY_PID
            be.STATE_DIR = Path(d)
            be.RELAY_PID = Path(d) / "relay.pid"
            try:
                rc = be.main(["--name", "wrong", "--log-dir", d, "--log-no-console"])
                self.assertEqual(rc, 2)
            finally:
                be.STATE_DIR, be.RELAY_PID = old_state, old_pid


if __name__ == "__main__":
    unittest.main(verbosity=2)
