#!/usr/bin/env python3
"""``harness/rotation_rescue.py`` 的离线测试：真实会话数提供方 + Stop 前抢救。

全部用假 HTTP/假子进程，不碰网络、不跑真 bridge、不碰真实 Colab。
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation_rescue as rr  # noqa: E402

NOW = 1_000_000.0


class _FakeHTTPResponse:
    def __init__(self, body: bytes) -> None:
        self._body = body

    def read(self, _n: int = -1) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeProc:
    def __init__(self, returncode: int = 0, stdout: bytes = b"", stderr: bytes = b"") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class ParseHealthTest(unittest.TestCase):
    def test_takes_max_of_session_fields(self):
        doc = {"sessions": 0, "suspended": 2, "resumable_sessions": 2}
        self.assertEqual(rr.parse_health_sessions(doc), 2)

    def test_sessions_zero_all_zero(self):
        doc = {"sessions": 0, "suspended": 0, "resumable_sessions": 0}
        self.assertEqual(rr.parse_health_sessions(doc), 0)

    def test_missing_fields_returns_none(self):
        self.assertIsNone(rr.parse_health_sessions({"ok": True}))
        self.assertIsNone(rr.parse_health_sessions(None))
        self.assertIsNone(rr.parse_health_sessions("nope"))

    def test_ignores_bool_and_uses_present_fields(self):
        # bool 是 int 的子类，必须排除，否则 True 会被当成 1。
        doc = {"sessions": True, "suspended": 0, "resumable_sessions": 0}
        self.assertEqual(rr.parse_health_sessions(doc), 0)


class SessionCountProviderTest(unittest.TestCase):
    def _patch_health(self, body: bytes | None, *, raises: bool = False):
        self.urls: list[str] = []

        def fake_urlopen(url, timeout=None):  # noqa: ANN001
            self.urls.append(url)
            if raises:
                raise OSError("connection refused")
            return _FakeHTTPResponse(body)

        self._orig = rr.urllib.request.urlopen
        rr.urllib.request.urlopen = fake_urlopen

    def tearDown(self):
        if hasattr(self, "_orig"):
            rr.urllib.request.urlopen = self._orig

    def test_provider_reads_real_sessions_from_health(self):
        self._patch_health(json.dumps({"sessions": 0, "suspended": 2}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        # 内置默认：colab-c → 19004
        self.assertEqual(provider("colab-c"), 2)

    def test_provider_unknown_backend_returns_none(self):
        self._patch_health(json.dumps({"sessions": 1}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertIsNone(provider("colab-z"))

    def test_provider_transport_error_returns_none(self):
        self._patch_health(b"", raises=True)
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertIsNone(provider("colab-a"))

    def test_provider_bad_json_returns_none(self):
        self._patch_health(b"not json")
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertIsNone(provider("colab-a"))

    def test_provider_resolves_legacy_name_via_account(self):
        self._patch_health(json.dumps({"sessions": 4}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertEqual(provider("colab", "primary"), 4)
        self.assertEqual(self.urls, ["http://127.0.0.1:19002/v1/health"])

    def test_provider_direct_relay_name_unchanged(self):
        self._patch_health(json.dumps({"sessions": 7}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertEqual(provider("colab-b", "cozzy1141"), 7)
        self.assertEqual(provider("colab-c", "cozzy1147"), 7)
        self.assertEqual(provider("colab-d", "cozzy1149"), 7)
        # 名字与账号不一致时名字优先：colab-b 仍命中 19003 而非账号的 19004。
        self.assertEqual(provider("colab-b", "cozzy1147"), 7)
        self.assertEqual(
            self.urls,
            [
                "http://127.0.0.1:19003/v1/health",
                "http://127.0.0.1:19004/v1/health",
                "http://127.0.0.1:19005/v1/health",
                "http://127.0.0.1:19003/v1/health",
            ],
        )

    def test_provider_legacy_name_without_account_returns_none(self):
        self._patch_health(json.dumps({"sessions": 4}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        # colab + 空 account 必须返回 None，不能默认 primary（不猜端口）。
        self.assertIsNone(provider("colab", ""))
        self.assertIsNone(provider("colab"))
        self.assertEqual(self.urls, [])

    def test_provider_account_wins_when_name_unknown(self):
        self._patch_health(json.dumps({"sessions": 3}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertEqual(provider("colab", "cozzy1141"), 3)
        self.assertEqual(self.urls, ["http://127.0.0.1:19003/v1/health"])

    def test_provider_unknown_name_and_account_returns_none(self):
        self._patch_health(json.dumps({"sessions": 1}).encode())
        provider = rr.make_session_count_provider(rotation_config_path="/nonexistent.json")
        self.assertIsNone(provider("colab-zzz", "no-such-account"))
        self.assertEqual(self.urls, [])


class BackendPortsTest(unittest.TestCase):
    def test_backend_ports_keys_unchanged(self):
        # backend_ports 本身不改语义：键仍只有 relay 名，不含 legacy 名 colab；
        # 解析在 resolve_backend_port 里做。
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "rotation.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "enabled": True,
                        "accounts": {
                            "primary": {"backend": "colab-a", "port": 19002},
                            "cozzy1141": {"backend": "colab-b", "port": 19003},
                            "cozzy1147": {"backend": "colab-c", "port": 19004},
                            "cozzy1149": {"backend": "colab-d", "port": 19005},
                        },
                    }
                )
            )
            ports = rr.backend_ports(cfg_path)
        self.assertEqual(set(ports), {"colab-a", "colab-b", "colab-c", "colab-d"})
        self.assertNotIn("colab", ports)


class DiscoverReposTest(unittest.TestCase):
    def test_finds_git_dirs_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "repo-a" / ".git").mkdir(parents=True)
            (base / "plain-dir").mkdir()
            (base / "repo-b" / ".git").mkdir(parents=True)
            (base / "a-file").write_text("x")
            self.assertEqual(rr.discover_workspace_repos(base), ["repo-a", "repo-b"])

    def test_missing_root_returns_empty(self):
        self.assertEqual(rr.discover_workspace_repos("/no/such/dir"), [])


class ParseSessionPsCwdsTest(unittest.TestCase):
    PS_TABLE = (
        "BACKEND  ID      STATE      PID   AGE    ATTACH  DETAIL              OUT    STDIN  CWD                  CMD\n"
        "colab-c  abc123  ACTIVE     4242  5m03s  1       已连接              12/34  0      /work/one-agent/sub  pi\n"
        "colab-c  def456  SUSPENDED  4243  2m00s  2       断线 30s，45s 后回收  5/6    0      /work/newapi         pi\n"
        "colab-c  ghi789  QUEUED     -     10s    0       排队第 3 位         0/0    0      /work/queued-dir     pi\n"
        "colab-c  jkl012  EXITED     -     1m00s  1       已退出，待取走       0/0    0      /work/exited-dir     pi\n"
        "colab-c  mno345  ACTIVE     4244  1m00s  1       已连接              1/2    0      /tmp/other           pi\n"
        "colab-c  pqr678  ACTIVE     4245  30s    1       已重连 2 次         3/4    0      /work/one-agent/x    pi\n"
        "colab-c  -       (无会话 2/5)  -    -      -       -                   -      -      -                    -\n"
    )

    def test_takes_active_and_suspended_work_tops_only(self):
        # QUEUED/EXITED、/work 之外、空表行一律排除；同一顶层目录去重。
        self.assertEqual(rr.parse_session_ps_cwds(self.PS_TABLE), ["newapi", "one-agent"])

    def test_empty_and_header_only_return_empty(self):
        self.assertEqual(rr.parse_session_ps_cwds(""), [])
        self.assertEqual(rr.parse_session_ps_cwds("BACKEND  ID  STATE  CWD\n"), [])
        self.assertEqual(rr.parse_session_ps_cwds(None), [])


class ParseSessionPsDirsTest(unittest.TestCase):
    PS_TABLE = (
        "BACKEND  ID      STATE      PID   AGE    ATTACH  DETAIL  OUT    STDIN  CWD  CMD\n"
        "colab-c  abc123  ACTIVE     4242  5m03s  1       已连接  12/34  0      /work/one-agent/sub  pi\n"
        "colab-c  def456  SUSPENDED  4243  2m00s  2       断线 30s  5/6    0      /tmp/lane-ps/sub  pi\n"
        "colab-c  ghi789  ACTIVE     4244  1m00s  1       已连接  1/2    0      /tmp/other  pi\n"
        "colab-c  jkl012  QUEUED     -     10s    0       排队第 3 位  0/0    0      /tmp/queued  pi\n"
    )

    def test_returns_absolute_tops_for_both_roots(self):
        self.assertEqual(
            rr.parse_session_ps_dirs(self.PS_TABLE, ("/work", "/tmp")),
            ["/tmp/lane-ps", "/tmp/other", "/work/one-agent"],
        )

    def test_restricts_to_requested_roots(self):
        self.assertEqual(rr.parse_session_ps_dirs(self.PS_TABLE, ("/tmp",)), ["/tmp/lane-ps", "/tmp/other"])
        self.assertEqual(rr.parse_session_ps_dirs(self.PS_TABLE, ("/work",)), ["/work/one-agent"])


class IsolationScanParseTest(unittest.TestCase):
    def _scan(self, records):
        lines = [rr._ISOLATION_SCAN_BEGIN]
        lines.extend(json.dumps(rec, ensure_ascii=False) for rec in records)
        lines.append(rr._ISOLATION_SCAN_END)
        return "\n".join(lines)

    def test_parses_only_marked_json_and_dedupes(self):
        text = "\n".join(
            [
                "bridge exec: starting old runtime",
                rr._ISOLATION_SCAN_BEGIN,
                json.dumps(
                    {"path": "/work/lane-b", "mtime": 200, "git": [""], "source": "evil"}
                ),
                "not json",
                json.dumps({"path": "/work/lane-a", "mtime": 100}),
                json.dumps({"path": "/work/lane-b/sub", "mtime": 50}),
                json.dumps({"path": "relative/lane", "mtime": 300}),
                json.dumps({"path": "/work/../etc", "mtime": 300}),
                json.dumps({"path": "/", "mtime": 300}),
                json.dumps({"path": "/work/lane-a", "mtime": 150}),  # 同一路径取较新
                rr._ISOLATION_SCAN_END,
                json.dumps({"path": "/work/after-marker"}),
            ]
        )
        records = rr.parse_isolation_scan(text, ("/work", "/tmp"))
        self.assertEqual(
            [rec["path"] for rec in records],
            ["/work/lane-b", "/work/lane-a", "/work/lane-b/sub"],
        )
        self.assertEqual(records[0]["git"], [""])
        self.assertEqual(records[0]["source"], "scan")
        self.assertEqual(records[1]["mtime"], 150.0)

    def test_missing_markers_bad_json_and_out_of_root_return_empty(self):
        self.assertEqual(rr.parse_isolation_scan("", ("/work",)), [])
        self.assertEqual(rr.parse_isolation_scan("not json", ("/work",)), [])
        text = self._scan([{"path": "/tmp/lane-x", "mtime": 1}])
        self.assertEqual(rr.parse_isolation_scan(text, ("/work",)), [])

    def test_isolation_roots_from_env(self):
        self.assertEqual(
            rr.isolation_roots_from_env(env={}), rr.DEFAULT_ISOLATION_ROOTS
        )
        self.assertEqual(rr.isolation_roots_from_env(env={"COLAB_RESCUE_ISOLATION_ROOTS": ""}), ())
        self.assertEqual(
            rr.isolation_roots_from_env(
                env={"COLAB_RESCUE_ISOLATION_ROOTS": "/work:/tmp:/bad/../x:/"}
            ),
            ("/work", "/tmp"),
        )


class LoggerTest(unittest.TestCase):
    def test_logger_is_colab_lab_rotation(self):
        # 抢救日志必须进 rotation.jsonl：日志器是 colab_lab.rotation，
        # 不是无接收器的 rotation_rescue。
        self.assertEqual(rr.logger.name, "colab_lab.rotation")


class RescueWorkspaceTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.dest = self.base / "rescue"
        self.token = self.base / "colab.token"
        self.token.write_text("tok")

    def tearDown(self):
        self._tmp.cleanup()

    def _run_recorder(self, *, returncode=0, exc=None):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if exc is not None:
                raise exc
            return _FakeProc(returncode=returncode)

        return calls, fake_run

    def test_pulls_each_repo_into_timestamped_dir_without_network(self):
        calls, fake_run = self._run_recorder()
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a", "repo-b"],
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["ok"], ["repo-a", "repo-b"])
        self.assertEqual(summary["failed"], [])
        # 落点带租约 id + UTC 时间戳目录；Pi 会话文件先拉，再拉工作区。
        stamp = rr._utc_stamp(NOW)
        self.assertEqual(summary["dest"], str(self.dest / "L1" / stamp))
        self.assertTrue((self.dest / "L1" / stamp / "pi-sessions").is_dir())
        self.assertTrue((self.dest / "L1" / stamp / "workspaces" / "repo-a").is_dir())
        self.assertTrue(summary["pi_sessions_ok"])
        self.assertEqual(summary["pi_sessions_status"], "ok")
        self.assertEqual(summary["cwd_source"], "explicit")
        manifest = json.loads((self.dest / "L1" / stamp / "MANIFEST.json").read_text())
        self.assertEqual(manifest["dest"], summary["dest"])
        self.assertEqual(manifest["ok"], ["repo-a", "repo-b"])
        # 3 次调用：pi-sessions pull + 每个仓库一条 sync pull，精确指向旧后端
        # 端口 + /work/<repo> / /tmp/.pi/agent/sessions。
        self.assertEqual(len(calls), 3)
        pi_call = calls[0]
        self.assertEqual(pi_call[0], "/usr/bin/bridge")
        self.assertEqual(pi_call[1:3], ["sync", "pull"])
        self.assertTrue(pi_call[3].endswith("pi-sessions"))
        self.assertEqual(pi_call[pi_call.index("-from") + 1], "/tmp/.pi/agent/sessions")
        first = calls[1]
        self.assertEqual(first[0], "/usr/bin/bridge")
        self.assertEqual(first[1:3], ["sync", "pull"])
        self.assertIn("-backend", first)
        self.assertEqual(first[first.index("-backend") + 1], "colab-c")
        self.assertEqual(first[first.index("-from") + 1], "/work/repo-a")
        # 临时配置直连旧后端 :19004，而不是代理 :19000。
        cfg_path = Path(first[first.index("-config") + 1])
        self.assertFalse(cfg_path.exists(), "临时配置应在结束后清理")

    def test_pi_sessions_pull_failure_does_not_block_workspace_pulls(self):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[cmd.index("-from") + 1] == "/tmp/.pi/agent/sessions":
                return _FakeProc(returncode=1)
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertFalse(summary["pi_sessions_ok"])
        self.assertEqual(summary["pi_sessions_status"], "failed")
        self.assertEqual(summary["pi_sessions_files"], 0)
        # Pi 拉失败也不阻断工作区。
        self.assertEqual(summary["ok"], ["repo-a"])

    def test_session_ps_cwds_join_repo_list(self):
        home = self.base / "home"
        (home / "repo-a" / ".git").mkdir(parents=True)
        ps_table = (
            "BACKEND  ID      STATE      PID   AGE    ATTACH  DETAIL  OUT    STDIN  CWD  CMD\n"
            "colab-c  abc123  ACTIVE     4242  5m03s  1       已连接  12/34  0      /work/one-agent/sub  pi\n"
            "colab-c  def456  SUSPENDED  4243  2m00s  2       断线 30s  5/6    0      /work/newapi  pi\n"
        )
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=0, stdout=ps_table.encode())
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            home_root=home,
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["cwd_source"], "session-ps")
        # CWD 顶层目录 ∪ 仓库清单，去重排序。
        self.assertEqual(summary["ok"], ["newapi", "one-agent", "repo-a"])
        pulls = [c for c in calls if c[1:3] == ["sync", "pull"]]
        froms = [c[c.index("-from") + 1] for c in pulls]
        self.assertEqual(
            froms,
            ["/tmp/.pi/agent/sessions", "/work/newapi", "/work/one-agent", "/work/repo-a"],
        )
        self.assertEqual(len([c for c in calls if c[1] == "session"]), 1)

    def test_session_ps_failure_falls_back_to_repos(self):
        home = self.base / "home"
        (home / "repo-a" / ".git").mkdir(parents=True)
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=1, stdout=b"boom")
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            home_root=home,
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["cwd_source"], "fallback-repos")
        self.assertEqual(summary["ok"], ["repo-a"])

    def test_too_many_dirs_skips_excess(self):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            return _FakeProc(returncode=0)

        repos = [f"dir-{i:02d}" for i in range(22)]
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=repos,
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(len(summary["ok"]), 20)
        self.assertEqual(summary["skipped"], ["dir-20", "dir-21"])
        # pi pull + 20 个工作区 pull。
        self.assertEqual(len(calls), 21)

    @staticmethod
    def _scan_output(records):
        lines = [rr._ISOLATION_SCAN_BEGIN]
        lines.extend(json.dumps(rec, ensure_ascii=False) for rec in records)
        lines.append(rr._ISOLATION_SCAN_END)
        return ("\n".join(lines) + "\n").encode()

    def test_isolation_explicit_session_and_scan_are_pulled(self):
        calls: list[list[str]] = []
        ps_table = (
            "BACKEND  ID      STATE      PID   AGE    ATTACH  DETAIL  OUT    STDIN  CWD  CMD\n"
            "colab-c  abc123  ACTIVE     4242  5m03s  1       已连接  12/34  0      /tmp/lane-ps/sub  pi\n"
        )
        scan = self._scan_output(
            [
                {"path": "/work/repo-a", "mtime": 400, "git": [""]},
                {"path": "/work/lane-scan", "mtime": 300, "git": [""]},
                {"path": "/tmp/lane-scan", "mtime": 200, "git": ["repo"]},
            ]
        )

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=0, stdout=ps_table.encode())
            if cmd[1] == "exec":
                return _FakeProc(returncode=0, stdout=scan)
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            isolation_roots=("/work", "/tmp"),
            isolation_dirs=["/work/lane-explicit"],
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["ok"], ["repo-a"])
        self.assertEqual(
            summary["isolation_ok"],
            [
                "/work/lane-explicit",
                "/tmp/lane-ps",
                "/work/lane-scan",
                "/tmp/lane-scan",
            ],
        )
        self.assertEqual(summary["isolation_source"], "explicit+scan+session")
        self.assertEqual(summary["isolation_failed"], [])
        # /work/repo-a 已进工作区清单，不重复当隔离目录拉。
        self.assertNotIn("/work/repo-a", summary["isolation_ok"])
        stamp = rr._utc_stamp(NOW)
        for rel in (
            "isolation/work/lane-explicit",
            "isolation/tmp/lane-ps",
            "isolation/work/lane-scan",
            "isolation/tmp/lane-scan",
            "workspaces/repo-a",
        ):
            self.assertTrue((self.dest / "L1" / stamp / rel).is_dir(), rel)
        pulls = [c for c in calls if c[1:3] == ["sync", "pull"]]
        froms = [c[c.index("-from") + 1] for c in pulls]
        self.assertEqual(
            froms,
            [
                "/tmp/.pi/agent/sessions",
                "/work/lane-explicit",
                "/tmp/lane-ps",
                "/work/lane-scan",
                "/tmp/lane-scan",
                "/work/repo-a",
            ],
        )
        exec_calls = [c for c in calls if c[1] == "exec"]
        self.assertEqual(len(exec_calls), 1)
        self.assertIn("-backend", exec_calls[0])
        self.assertEqual(exec_calls[0][exec_calls[0].index("-backend") + 1], "colab-c")
        manifest = json.loads((self.dest / "L1" / stamp / "MANIFEST.json").read_text())
        self.assertEqual(manifest["isolation_ok"], summary["isolation_ok"])
        self.assertEqual(len(manifest["isolation_candidates"]), 4)
        self.assertEqual(
            [rec["git"] for rec in manifest["isolation_candidates"]],
            [[], [], [""], ["repo"]],
        )

    def test_scan_failure_falls_back_to_pi_transcript_paths(self):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=1)
            if cmd[1] == "exec":
                return _FakeProc(returncode=1, stderr=b"draining")
            if cmd[cmd.index("-from") + 1] == "/tmp/.pi/agent/sessions":
                dest = Path(cmd[3])
                dest.mkdir(parents=True, exist_ok=True)
                (dest / "2026-12-15T00-00-00-000Z_x.jsonl").write_text(
                    json.dumps(
                        {
                            "type": "message",
                            "text": "cd /tmp/lane-transcript/sub && echo ok; "
                            "cd /tmp/random && ls; cd /work/lane-from-transcript",
                        }
                    )
                )
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=[],
            isolation_roots=("/work", "/tmp"),
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["isolation_source"], "transcript")
        self.assertEqual(
            summary["isolation_ok"],
            ["/tmp/lane-transcript", "/work/lane-from-transcript"],
        )
        pulls = [c for c in calls if c[1:3] == ["sync", "pull"]]
        froms = [c[c.index("-from") + 1] for c in pulls]
        self.assertEqual(
            froms,
            [
                "/tmp/.pi/agent/sessions",
                "/tmp/lane-transcript",
                "/work/lane-from-transcript",
            ],
        )

    def test_isolation_top_filters_tmp_noise(self):
        self.assertEqual(rr._isolation_top("/tmp/lane-a/sub", ("/work", "/tmp")), "/tmp/lane-a")
        self.assertEqual(rr._isolation_top("/work/foo/bar", ("/work", "/tmp")), "/work/foo")
        self.assertIsNone(rr._isolation_top("/tmp/random", ("/work", "/tmp")))
        self.assertIsNone(rr._isolation_top("/tmp/.pi/x", ("/work", "/tmp")))
        self.assertIsNone(rr._isolation_top("/etc/passwd", ("/work", "/tmp")))

    def test_scan_failure_keeps_explicit_and_workspace(self):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=1)
            if cmd[1] == "exec":
                return _FakeProc(returncode=2, stderr=b"lease draining")
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            isolation_roots=("/work", "/tmp"),
            isolation_dirs=["/tmp/lane-exp"],
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["isolation_ok"], ["/tmp/lane-exp"])
        self.assertEqual(summary["isolation_failed"], [])
        self.assertEqual(summary["isolation_source"], "explicit")
        self.assertEqual(summary["ok"], ["repo-a"])
        # 扫描失败仍尝试了 ps，但没有候选时不会多拉。
        self.assertEqual(len([c for c in calls if c[1] == "session"]), 1)
        self.assertEqual(len([c for c in calls if c[1] == "exec"]), 1)

    def test_isolation_pull_failure_marks_failed_but_workspace_continues(self):
        scan = self._scan_output([{"path": "/tmp/lane-bad", "mtime": 100}])

        def fake_run(cmd, **kw):
            if cmd[1] == "session":
                return _FakeProc(returncode=1)
            if cmd[1] == "exec":
                return _FakeProc(returncode=0, stdout=scan)
            if cmd[cmd.index("-from") + 1] == "/tmp/lane-bad":
                return _FakeProc(returncode=1)
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            isolation_roots=("/tmp",),
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["isolation_failed"], ["/tmp/lane-bad"])
        self.assertEqual(summary["isolation_ok"], [])
        self.assertEqual(summary["ok"], ["repo-a"])

    def test_workspace_repo_not_duplicated_as_isolation(self):
        scan = self._scan_output([{"path": "/work/repo-a", "mtime": 100, "git": [""]}])
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[1] == "session":
                return _FakeProc(returncode=1)
            if cmd[1] == "exec":
                return _FakeProc(returncode=0, stdout=scan)
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            isolation_roots=("/work",),
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["isolation_candidates"], [])
        self.assertEqual(summary["isolation_ok"], [])
        pulls = [c for c in calls if c[1:3] == ["sync", "pull"]]
        self.assertEqual(
            [c[c.index("-from") + 1] for c in pulls],
            ["/tmp/.pi/agent/sessions", "/work/repo-a"],
        )

    def test_isolation_cap_skips_excess(self):
        calls: list[list[str]] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            return _FakeProc(returncode=0)

        dirs = [f"/tmp/lane-{i:02d}" for i in range(10)]
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=[],
            isolation_dirs=dirs,
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["isolation_ok"], dirs[:8])
        self.assertEqual(summary["isolation_skipped"], dirs[8:])
        self.assertEqual(len(calls), 1 + 8)  # pi + 8 个隔离目录

    def test_no_bridge_bin_returns_none(self):
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            run=lambda *a, **k: self.fail("不应调用 bridge"),
        )
        self.assertIsNone(summary)

    def test_timeout_is_swallowed_and_marks_failed(self):
        _calls, fake_run = self._run_recorder(
            exc=subprocess.TimeoutExpired(cmd="bridge", timeout=1)
        )
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a"],
            run=fake_run,
        )
        self.assertIsNotNone(summary)
        self.assertEqual(summary["failed"], ["repo-a"])

    def test_nonzero_rc_marks_failed_but_continues(self):
        calls, fake_run = self._run_recorder(returncode=1)
        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a", "repo-b"],
            run=fake_run,
        )
        self.assertEqual(summary["failed"], ["repo-a", "repo-b"])
        self.assertEqual(len(calls), 3)  # pi pull + 每个仓库一条，单个失败不阻断下一个

    def test_deadline_skips_remaining_repos(self):
        calls: list[list[str]] = []
        # clock 调用顺序：时间戳(1) → deadline 基准(2) → pi 剩余(3) →
        # repo-a 剩余(4) → repo-b 剩余(5)。让 #4 在预算内、#5 超预算。
        times = iter([NOW, NOW, NOW, NOW, NOW + 999])

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            return _FakeProc(returncode=0)

        summary = rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["repo-a", "repo-b"],
            run=fake_run,
            clock=lambda: next(times, NOW + 999),
            timeout_s=1.0,
        )
        self.assertEqual(summary["ok"], ["repo-a"])
        self.assertEqual(summary["skipped"], ["repo-b"])
        # pi pull + repo-a pull；repo-b 到点放弃，不再调 bridge。
        self.assertEqual(len(calls), 2)

    def test_does_not_overwrite_existing_control_plane_content(self):
        # 落点是新时间戳目录：已有同名仓库的控制面内容不受影响。
        existing = self.base / "colab-lab"
        existing.mkdir()
        (existing / "keep.txt").write_text("control-plane")
        _calls, fake_run = self._run_recorder()
        rr.rescue_workspace_before_stop(
            "L1",
            "colab-c",
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.token),
            port=19004,
            dest_root=self.dest,
            repo_names=["colab-lab"],
            run=fake_run,
            clock=lambda: NOW,
        )
        self.assertTrue((existing / "keep.txt").is_file())
        self.assertEqual((existing / "keep.txt").read_text(), "control-plane")
        self.assertTrue(
            (self.dest / "L1" / rr._utc_stamp(NOW) / "workspaces" / "colab-lab").is_dir()
        )


class PreStopRescueFactoryTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._orig_discover = rr.discover_workspace_repos
        rr.discover_workspace_repos = lambda root=None: ["repo-a"]

    def tearDown(self):
        rr.discover_workspace_repos = self._orig_discover
        self._tmp.cleanup()

    def test_factory_swallows_exceptions(self):
        # 工厂返回的回调本身也必须吞掉异常（controller 侧还有一层保险）。
        def boom(*a, **k):
            raise RuntimeError("boom")

        rescue = rr.make_pre_stop_rescue(
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.base / "tok"),
            dest_root=self.base / "rescue",
            run=boom,
        )
        # 不应抛
        rescue("L1", "colab-c")

    def test_factory_skips_unknown_backend(self):
        calls: list = []
        rescue = rr.make_pre_stop_rescue(
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.base / "tok"),
            dest_root=self.base / "rescue",
            run=lambda *a, **k: calls.append(a),
        )
        rescue("L1", "colab-zzz")
        self.assertEqual(calls, [])

    def test_rescue_resolves_legacy_name_via_account(self):
        calls: list[list[str]] = []
        cfg_urls: list[str] = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            cfg_path = Path(cmd[cmd.index("-config") + 1])
            doc = json.loads(cfg_path.read_text())
            cfg_urls.append(doc["backends"][0]["url"])
            return _FakeProc(returncode=0)

        rescue = rr.make_pre_stop_rescue(
            bridge_bin="/usr/bin/bridge",
            token_file=str(self.base / "tok"),
            dest_root=self.base / "rescue",
            rotation_config_path="/nonexistent.json",
            run=fake_run,
        )
        summary = rescue("L1", "colab", "primary")
        # 三次调用：先 pi-sessions pull，再 session ps（取活会话 CWD），最后 sync pull。
        self.assertEqual(len(calls), 3)
        _pi_call, ps_call, first = calls
        self.assertEqual(ps_call[1:3], ["session", "ps"])
        self.assertEqual(ps_call[ps_call.index("-backend") + 1], "colab")
        # 临时配置直连 primary 的 relay 端口 19002，而不是代理 :19000。
        self.assertEqual(
            cfg_urls,
            ["http://127.0.0.1:19002", "http://127.0.0.1:19002", "http://127.0.0.1:19002"],
        )
        self.assertEqual(first[first.index("-backend") + 1], "colab")
        self.assertEqual(first[first.index("-from") + 1], "/work/repo-a")
        # rescue 现在原样返回 summary（P0-1 只改返回，清单本身不动）。
        self.assertIsNotNone(summary)
        self.assertEqual(summary["ok"], ["repo-a"])
        self.assertTrue(summary["pi_sessions_ok"])
        # ps 输出为空 → 回退到仓库清单。
        self.assertEqual(summary["cwd_source"], "fallback-repos")


if __name__ == "__main__":
    unittest.main()
