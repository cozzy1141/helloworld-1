#!/usr/bin/python3
"""mcp-relay 连接上限单测（MCP-RELAY-CONN-LIMIT-0100）。

覆盖：上限解析（默认 64/非法回落/硬顶）、槽位上限边界、回收与幂等释放、
拒绝日志带 active/limit、handle 早退（bad secret）回收槽位、以及泄漏场景——
child 先退出而 client 保持连接不断开时，pump 必须被 shutdown 唤醒回收，
槽位与线程都必须归零（旧版 close() 唤不醒阻塞 recv 的 pump，会虚占名额）。

Run:  python3 deploy/test_codeg_mcp_relay_conn_limit.py
  or: python3 -m unittest discover -s deploy -p 'test_codeg_mcp_relay_conn_limit.py'
"""
import importlib.util
import json
import os
import socket
import subprocess
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    "relay", os.path.join(HERE, "codeg-mcp-relay.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

SECRET = "test-secret-for-conn-limit"
VALID_ARGS = ["--parent-connection-id", "conn-1",
              "--socket-path", "/tmp/codeg-delegation-test",
              "--token", "12345678", "--parent-pid", "4242"]


class ParseMaxConnTest(unittest.TestCase):
    def test_default_64_for_empty(self):
        self.assertEqual(m.parse_max_conn(None), 64)
        self.assertEqual(m.parse_max_conn(""), 64)
        self.assertEqual(m.parse_max_conn("   "), 64)
        self.assertEqual(m.DEFAULT_MAX_CONN, 64)
        self.assertGreaterEqual(m.MAX_CONN, 1)

    def test_explicit_value(self):
        self.assertEqual(m.parse_max_conn("32"), 32)
        self.assertEqual(m.parse_max_conn(" 18 "), 18)
        self.assertEqual(m.parse_max_conn("1"), 1)

    def test_invalid_falls_back_to_default(self):
        for raw in ("abc", "0", "-5", "3.5", "12x"):
            self.assertEqual(m.parse_max_conn(raw), 64, raw)

    def test_hard_cap(self):
        self.assertEqual(m.parse_max_conn("99999"), m.MAX_CONN_HARD_CAP)


class ConnLimiterTest(unittest.TestCase):
    def test_boundary(self):
        lim = m.ConnLimiter(3)
        tokens = [lim.acquire() for _ in range(3)]
        self.assertTrue(all(t is not None for t in tokens))
        self.assertIsNone(lim.acquire())  # 第 4 条必须被拒
        self.assertEqual(lim.snapshot(), (3, 3))
        self.assertEqual(lim.limit, 3)

    def test_release_recycles_slot(self):
        lim = m.ConnLimiter(1)
        t1 = lim.acquire()
        self.assertIsNone(lim.acquire())
        self.assertTrue(lim.release(t1))
        self.assertEqual(lim.snapshot(), (0, 1))
        t2 = lim.acquire()
        self.assertIsNotNone(t2)
        self.assertEqual(lim.snapshot(), (1, 1))

    def test_double_release_does_not_free_others(self):
        lim = m.ConnLimiter(2)
        t1, t2 = lim.acquire(), lim.acquire()
        self.assertTrue(lim.release(t1))
        self.assertFalse(lim.release(t1))  # 重复回收：no-op，不误放 t2 的槽位
        self.assertEqual(lim.snapshot(), (1, 2))
        self.assertTrue(lim.release(t2))
        self.assertEqual(lim.snapshot(), (0, 2))

    def test_release_none_and_unknown_token(self):
        lim = m.ConnLimiter(2)
        t1 = lim.acquire()
        self.assertFalse(lim.release(None))
        self.assertFalse(lim.release(object()))
        self.assertEqual(lim.snapshot(), (1, 2))
        lim.release(t1)

    def test_no_leak_over_many_cycles(self):
        lim = m.ConnLimiter(4)
        for _ in range(200):
            toks = [lim.acquire() for _ in range(4)]
            self.assertIsNone(lim.acquire())
            for t in toks:
                lim.release(t)
        self.assertEqual(lim.snapshot(), (0, 4))

    def test_concurrent_acquire_never_exceeds_limit(self):
        lim = m.ConnLimiter(8)
        got = []
        lock = threading.Lock()

        def worker():
            t = lim.acquire()
            if t is not None:
                with lock:
                    got.append(t)
                time.sleep(0.02)
                lim.release(t)

        threads = [threading.Thread(target=worker) for _ in range(64)]
        for th in threads:
            th.start()
        for th in threads:
            th.join(10)
        self.assertLessEqual(len(got), 64)
        self.assertEqual(lim.snapshot(), (0, 8))

    def test_non_positive_limit_rejected(self):
        with self.assertRaises(ValueError):
            m.ConnLimiter(0)


class AdmitConnectionTest(unittest.TestCase):
    def test_reject_logs_active_and_limit_and_closes(self):
        lines = []
        orig_log = m.log
        m.log = lines.append
        try:
            lim = m.ConnLimiter(2)
            t1, t2 = lim.acquire(), lim.acquire()
            srv, cli = socket.socketpair()
            try:
                self.assertIsNone(m.admit_connection(lim, ("127.0.0.1", 9999), srv))
                # 被拒的连接应被关闭：对端 recv 立即 EOF。
                cli.settimeout(2)
                self.assertEqual(cli.recv(16), b"")
            finally:
                cli.close()
                lim.release(t1)
                lim.release(t2)
        finally:
            m.log = orig_log
        self.assertEqual(len(lines), 1)
        self.assertIn("too many connections", lines[0])
        self.assertIn("active=2", lines[0])
        self.assertIn("limit=2", lines[0])

    def test_admit_within_limit_returns_token(self):
        lim = m.ConnLimiter(1)
        srv, cli = socket.socketpair()
        try:
            tok = m.admit_connection(lim, ("127.0.0.1", 9998), srv)
            self.assertIsNotNone(tok)
            self.assertEqual(lim.snapshot(), (1, 1))
            lim.release(tok)
        finally:
            srv.close()
            cli.close()


class _HandleFixture(unittest.TestCase):
    """handle 集成测试基座：真实 subprocess 做假 MCP_BIN，socketpair 做连接。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="relay-conn-limit-")
        self.addCleanup(self.tmp.cleanup)
        self._saved = (m.SECRET_FILE, m.LOG_FILE, m.MCP_BIN, m.resolve_executor)
        self.addCleanup(self._restore)
        secret_path = os.path.join(self.tmp.name, "secret")
        with open(secret_path, "w") as f:
            f.write(SECRET + "\n")
        m.SECRET_FILE = secret_path
        m.LOG_FILE = os.path.join(self.tmp.name, "relay.log")
        m.resolve_executor = lambda: ""
        # 假 MCP：读一行、原样回一行、然后退出（模拟 child 先于 client 结束）。
        fake = os.path.join(self.tmp.name, "fake-mcp")
        with open(fake, "w") as f:
            f.write("#!/usr/bin/env python3\n"
                    "import sys\n"
                    "line = sys.stdin.readline()\n"
                    "if line:\n"
                    "    sys.stdout.write(line); sys.stdout.flush()\n")
        os.chmod(fake, 0o755)
        m.MCP_BIN = fake
        self.errlog = open(os.path.join(self.tmp.name, "child.log"), "ab", buffering=0)
        self.addCleanup(self.errlog.close)

    def _restore(self):
        (m.SECRET_FILE, m.LOG_FILE, m.MCP_BIN, m.resolve_executor) = self._saved

    def _run_handle(self, header, payload=b""):
        """起一对 socketpair，跑 handle 线程；返回 (client, limiter, thread)。"""
        cli, srv = socket.socketpair()
        lim = m.ConnLimiter(1)
        tok = lim.acquire()
        self.assertIsNotNone(tok)
        real_popen = subprocess.Popen

        def popen_no_cwd(*a, **kw):
            kw.pop("cwd", None)  # handle 写死 cwd=/home/collin，测试机不一定有
            return real_popen(*a, **kw)

        orig_popen = subprocess.Popen
        subprocess.Popen = popen_no_cwd
        self.addCleanup(lambda: setattr(subprocess, "Popen", orig_popen))
        cli.sendall(json.dumps(header).encode() + b"\n" + payload)
        th = threading.Thread(target=m.handle,
                              args=(srv, ("127.0.0.1", 40000), self.errlog, lim, tok),
                              daemon=True)
        th.start()
        return cli, lim, th

    def _wait_threads_back(self, baseline, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if threading.active_count() <= baseline:
                return True
            time.sleep(0.05)
        return threading.active_count() <= baseline


class HandleRecycleTest(_HandleFixture):
    def test_bad_secret_releases_slot(self):
        baseline = threading.active_count()
        cli, lim, th = self._run_handle(
            {"secret": "wrong", "args": VALID_ARGS})
        try:
            th.join(5)
            self.assertFalse(th.is_alive(), "handle 早退路径应迅速结束")
            self.assertEqual(lim.snapshot(), (0, 1), "bad secret 也必须回收槽位")
            self.assertTrue(self._wait_threads_back(baseline))
        finally:
            cli.close()

    def test_child_exit_client_stays_open_releases_slot_and_pump(self):
        """泄漏核心场景：child 回一行后退出，client 不断开也不再发数据。

        旧版：pump 阻塞在 conn.recv，handle join(2s) 超时后仅 conn.close()，
        唤不醒 pump，线程与名额滞留。新版 shutdown(RDWR) 必须唤醒并回收。
        """
        baseline = threading.active_count()
        cli, lim, th = self._run_handle(
            {"secret": SECRET, "args": VALID_ARGS}, payload=b"hello-mcp\n")
        try:
            cli.settimeout(5)
            got = b""
            while b"\n" not in got:
                chunk = cli.recv(4096)
                self.assertTrue(chunk, "child 应先回 echo")
                got += chunk
            self.assertEqual(got, b"hello-mcp\n")
            # client 故意保持打开；handle 必须自己收尾而不是等 client 关。
            th.join(5)
            self.assertFalse(th.is_alive(), "child 退出后 handle 应收尾（pump 被唤醒）")
            self.assertEqual(lim.snapshot(), (0, 1), "槽位必须及时回收")
            self.assertTrue(self._wait_threads_back(baseline),
                            "pump 线程不得滞留（active_count=%d baseline=%d）"
                            % (threading.active_count(), baseline))
        finally:
            cli.close()
            th.join(5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
