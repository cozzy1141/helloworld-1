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
        # 落点带 UTC 时间戳目录，且按仓库分子目录。
        stamp = rr._utc_stamp(NOW)
        self.assertEqual(summary["dest"], str(self.dest / stamp))
        self.assertTrue((self.dest / stamp / "repo-a").is_dir())
        # 每个仓库一条 sync pull，精确指向旧后端端口 + /work/<repo>。
        self.assertEqual(len(calls), 2)
        first = calls[0]
        self.assertEqual(first[0], "/usr/bin/bridge")
        self.assertEqual(first[1:3], ["sync", "pull"])
        self.assertIn("-backend", first)
        self.assertEqual(first[first.index("-backend") + 1], "colab-c")
        self.assertEqual(first[first.index("-from") + 1], "/work/repo-a")
        # 临时配置直连旧后端 :19004，而不是代理 :19000。
        cfg_path = Path(first[first.index("-config") + 1])
        self.assertFalse(cfg_path.exists(), "临时配置应在结束后清理")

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
        self.assertEqual(len(calls), 2)  # 单个失败不阻断下一个

    def test_deadline_skips_remaining_repos(self):
        calls: list[list[str]] = []
        # clock 调用顺序：时间戳(1) → deadline 基准(2) → repo-a 剩余(3) →
        # repo-b 剩余(4)。让 #3 在预算内、#4 超预算。
        times = iter([NOW, NOW, NOW, NOW + 999])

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
        self.assertEqual(len(calls), 1)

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
        self.assertTrue((self.dest / rr._utc_stamp(NOW) / "colab-lab").is_dir())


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
        self.assertEqual(len(calls), 1)
        # 临时配置直连 primary 的 relay 端口 19002，而不是代理 :19000。
        self.assertEqual(cfg_urls, ["http://127.0.0.1:19002"])
        first = calls[0]
        self.assertEqual(first[first.index("-backend") + 1], "colab")
        self.assertEqual(first[first.index("-from") + 1], "/work/repo-a")
        # rescue 现在原样返回 summary（P0-1 只改返回，清单本身不动）。
        self.assertIsNotNone(summary)
        self.assertEqual(summary["ok"], ["repo-a"])


if __name__ == "__main__":
    unittest.main()
