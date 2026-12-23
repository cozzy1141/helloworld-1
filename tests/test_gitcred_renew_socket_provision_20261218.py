#!/usr/bin/env python3
"""红先验收：live 容器 renew socket/CLI/spec 解析 + provisioning fresh capability。

复现现网形态（2026-12-17/18 colab 租约）：
* 进程 env 没有 ``BRIDGE_CRED_ADMIN_SOCKET`` / spec 环境变量；
* bridge CLI 只在 ``/opt/bridge-bin/bridge``（配置里的旧路径不存在）；
* cred-lease spec 只在宿主默认路径；
* renew/bootstrap argv 必须带 ``-socket <path>``，否则 rc=2 "needs ... socket"。
* provisioning clone 必须使用 fresh capability 七值 + helper/insteadOf，
  不能依赖旧 HOME .gitconfig 或过期 dispatch env；degraded 必须可重试。
"""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parents[1]
import sys

sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(ROOT / "tests"))

import gitcred_capability as gc  # noqa: E402
import workspace_provision as wp  # noqa: E402
from test_cred_refresh_resign_20261217 import (  # noqa: E402
    BOOTSTRAP_TOKEN,
    FIXED_NOW,
    RENEWED_TOKEN,
    FakeBridge,
    _fixed_env,
)


class LiveShapeRenewTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.base = Path(self._tmp.name)
        tracked = (
            *gc.CAPABILITY_KEYS,
            gc.CAPABILITY_ENV,
            gc.LEASE_ENV_FILE_ENV,
            gc.ADMIN_SOCKET_ENV,
            gc.LEASE_BOOTSTRAP_ENV,
            *gc.LEASE_SPEC_ENVS,
            "FAKE_BRIDGE_CFG",
            "FAKE_BRIDGE_LOG",
            "PATH",
        )
        self._saved = {k: os.environ.get(k) for k in tracked}
        for key in tracked:
            if key != "PATH":
                os.environ.pop(key, None)
        gc.reset_renew_backoff()
        self._saved_admin = gc.ADMIN_SOCKET_DEFAULT_PATHS
        self._saved_spec = gc.DECLARATION_SPEC_DEFAULT_PATHS
        self._saved_bins = gc.BRIDGE_BIN_CANDIDATES

    def tearDown(self) -> None:
        gc.reset_renew_backoff()
        gc.ADMIN_SOCKET_DEFAULT_PATHS = self._saved_admin
        gc.DECLARATION_SPEC_DEFAULT_PATHS = self._saved_spec
        gc.BRIDGE_BIN_CANDIDATES = self._saved_bins
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def test_default_candidates_cover_live_colab_and_collin_paths(self):
        self.assertIn("/opt/bridge-bin/bridge", gc.BRIDGE_BIN_CANDIDATES)
        self.assertEqual(
            gc.ADMIN_SOCKET_DEFAULT_PATHS,
            (
                "/home/colab/.local/state/bridge/cred-broker/admin.sock",
                "/home/collin/.local/state/bridge/cred-broker/admin.sock",
            ),
        )
        self.assertEqual(
            gc.DECLARATION_SPEC_DEFAULT_PATHS,
            (
                "/home/colab/.config/bridge/cred-lease.json",
                "/home/collin/.config/bridge/cred-lease.json",
            ),
        )

    def test_live_shape_no_env_uses_default_socket_spec_and_opt_bin(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_rc": 2,
                "renew_stderr": "cred-lease: renew needs token, lease, lane and socket",
                "bootstrap_token": BOOTSTRAP_TOKEN,
                "bootstrap_id": "cap-bootstrap-live",
            },
        )
        fake.save_env()
        socket_path = self.base / "state" / "cred-broker" / "admin.sock"
        socket_path.parent.mkdir(parents=True)
        socket_path.write_text("", encoding="utf-8")
        spec_path = self.base / "config" / "bridge" / "cred-lease.json"
        spec_path.parent.mkdir(parents=True)
        spec_path.write_text('{"lease":"lease-expired"}\n', encoding="utf-8")
        gc.ADMIN_SOCKET_DEFAULT_PATHS = (str(socket_path),)
        gc.DECLARATION_SPEC_DEFAULT_PATHS = (str(spec_path),)
        # 模拟 live：配置的旧 /usr/local 路径不存在，/opt 候选才是真 CLI。
        missing_old = str(self.base / "missing-usr-local-bridge")
        gc.BRIDGE_BIN_CANDIDATES = (str(fake.bridge), "/usr/local/bin/bridge")
        env = _fixed_env()
        self.assertNotIn(gc.ADMIN_SOCKET_ENV, env)
        for key in gc.LEASE_SPEC_ENVS:
            self.assertNotIn(key, env)

        out = gc.ensure_fresh(env, bridge_bin=missing_old, now=FIXED_NOW)

        self.assertTrue(out["renewed"])
        self.assertEqual(out["action"], "bootstrap")
        renews = fake.calls(["cred", "lease", "renew"])
        self.assertEqual(len(renews), 1)
        renew_argv = renews[0]["argv"]
        self.assertIn("-socket", renew_argv)
        self.assertEqual(renew_argv[renew_argv.index("-socket") + 1], str(socket_path))
        boots = fake.calls(["cred", "lease", "bootstrap"])
        self.assertEqual(len(boots), 1)
        boot_argv = boots[0]["argv"]
        self.assertIn("-socket", boot_argv)
        self.assertEqual(boot_argv[boot_argv.index("-socket") + 1], str(socket_path))
        self.assertIn("-spec", boot_argv)
        self.assertEqual(boot_argv[boot_argv.index("-spec") + 1], str(spec_path))
        log_text = fake.log_path.read_text(encoding="utf-8")
        self.assertNotIn("cbt_expired-fixture-0001", log_text)
        self.assertNotIn(BOOTSTRAP_TOKEN, log_text)

    def test_explicit_env_socket_precedes_default_candidates(self):
        fake = FakeBridge(self.base, {})
        fake.save_env()
        env_socket = self.base / "env-admin.sock"
        env_socket.write_text("", encoding="utf-8")
        default_socket = self.base / "default-admin.sock"
        default_socket.write_text("", encoding="utf-8")
        gc.ADMIN_SOCKET_DEFAULT_PATHS = (str(default_socket),)
        env = _fixed_env(**{gc.ADMIN_SOCKET_ENV: str(env_socket)})
        out = gc.ensure_fresh(env, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        self.assertTrue(out["renewed"])
        argv = fake.calls(["cred", "lease", "renew"])[0]["argv"]
        self.assertEqual(argv[argv.index("-socket") + 1], str(env_socket))


class ProvisionCapabilityTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = __import__("tempfile").TemporaryDirectory()
        self.base = Path(self._tmp.name)
        tracked = (
            *gc.CAPABILITY_KEYS,
            gc.CAPABILITY_ENV,
            gc.LEASE_ENV_FILE_ENV,
            gc.ADMIN_SOCKET_ENV,
            gc.LEASE_BOOTSTRAP_ENV,
            *gc.LEASE_SPEC_ENVS,
        )
        self._saved = {k: os.environ.get(k) for k in tracked}
        for key in tracked:
            os.environ.pop(key, None)
        self._saved_env = dict(os.environ)
        self._saved_wp_socket = wp.ADMIN_SOCKET_DEFAULT_PATHS
        self._saved_wp_spec = wp.DECLARATION_SPEC_DEFAULT_PATHS
        self._saved_wp_bins = wp.BRIDGE_BIN_CANDIDATES

    def tearDown(self) -> None:
        wp.ADMIN_SOCKET_DEFAULT_PATHS = self._saved_wp_socket
        wp.DECLARATION_SPEC_DEFAULT_PATHS = self._saved_wp_spec
        wp.BRIDGE_BIN_CANDIDATES = self._saved_wp_bins
        os.environ.clear()
        os.environ.update(self._saved_env)
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def _capturing_runner(self, captured: list[dict]):
        class R:
            def __init__(self, rc: int, stdout: str = "", stderr: str = "") -> None:
                self.returncode = rc
                self.stdout = stdout
                self.stderr = stderr

        def runner(argv, timeout=None, env=None):
            if argv[:2] == ["git", "clone"]:
                captured.append({"argv": list(argv), "env": dict(env or {})})
                clone_dir = Path(argv[-1])
                (clone_dir / ".git").mkdir(parents=True, exist_ok=True)
                return R(0)
            if "rev-parse" in argv:
                return R(0, stdout="a" * 40 + "\n")
            if "remote.origin.url" in argv:
                return R(0, stdout="https://github.com/stickland1101/repo.git\n")
            return R(0)

        return runner

    def _assert_helper_env(self, env: dict[str, str]) -> None:
        count = int(env.get("GIT_CONFIG_COUNT") or 0)
        entries = {
            env.get(f"GIT_CONFIG_KEY_{i}"): env.get(f"GIT_CONFIG_VALUE_{i}")
            for i in range(count)
        }
        self.assertEqual(entries.get("credential.helper"), "!cred-git-helper --direct")
        count = int(env.get("GIT_CONFIG_COUNT") or 0)
        pairs = [
            (env.get(f"GIT_CONFIG_KEY_{i}"), env.get(f"GIT_CONFIG_VALUE_{i}"))
            for i in range(count)
        ]
        rewrites = [
            v for k, v in pairs
            if k and k.endswith("/v1/git/git/github/.pushInsteadOf")
        ]
        self.assertEqual(rewrites, ["https://github.com/", "git@github.com:"])

    def test_clone_env_uses_fresh_lane_env_and_helper_without_home_gitconfig(self):
        expired = _fixed_env()
        fresh_token = "cbt_fresh-lane-token-0004"
        fresh = _fixed_env(
            BRIDGE_CRED_TOKEN=fresh_token,
            BRIDGE_CRED_EXPIRES="2099-01-01T00:00:00Z",
            BRIDGE_CRED_MAX_EXPIRES="2099-01-02T00:00:00Z",
        )
        lane_env = self.base / "lane.env"
        lane_env.write_text(
            "\n".join(f"{k}={v}" for k, v in fresh.items()) + "\n",
            encoding="utf-8",
        )
        fake = FakeBridge(self.base, {})
        env = dict(expired)
        env.update(
            {
                gc.LEASE_ENV_FILE_ENV: str(lane_env),
                "PATH": str(fake.bin_dir) + os.pathsep + str(self._saved_env.get("PATH", "")),
                # 明确不提供 HOME .gitconfig / GIT_CONFIG_GLOBAL
                "HOME": str(self.base / "empty-home"),
            }
        )
        (self.base / "empty-home").mkdir()
        captured: list[dict] = []
        result = wp.provision_workspaces(
            work_root=str(self.base / "work"),
            env=env,
            runner=self._capturing_runner(captured),
        )
        self.assertTrue(result["complete"], result)
        self.assertEqual(len(captured), len(wp.WORKSPACE_REPOS))
        for item in captured:
            clone_env = item["env"]
            self.assertEqual(clone_env["BRIDGE_CRED_TOKEN"], fresh_token)
            self.assertEqual(clone_env["BRIDGE_CRED_EXPIRES"], "2099-01-01T00:00:00Z")
            self._assert_helper_env(clone_env)
        self.assertNotIn(fresh_token, json.dumps(result, sort_keys=True))

    def test_expired_env_refreshes_via_default_socket_and_opt_bin_for_clone(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_token": RENEWED_TOKEN,
                "renew_id": "cap-provision-renewed",
                "renew_expires": "2099-01-01T00:00:00Z",
                "renew_max_expires": "2099-01-02T00:00:00Z",
            },
        )
        fake.save_env()
        socket_path = self.base / "state" / "cred-broker" / "admin.sock"
        socket_path.parent.mkdir(parents=True)
        socket_path.write_text("", encoding="utf-8")
        wp.ADMIN_SOCKET_DEFAULT_PATHS = (str(socket_path),)
        wp.BRIDGE_BIN_CANDIDATES = (str(fake.bridge), "/usr/local/bin/bridge")
        env = dict(os.environ)
        env.update(_fixed_env())
        for key in (wp.ADMIN_SOCKET_ENV, *wp.DECLARATION_SPEC_ENVS):
            env.pop(key, None)
        env[wp.LEASE_ENV_FILE_ENV] = str(self.base / "missing-lane.env")
        env["BRIDGE_BIN"] = str(self.base / "missing-bridge")
        captured: list[dict] = []
        result = wp.provision_workspaces(
            work_root=str(self.base / "work"),
            env=env,
            runner=self._capturing_runner(captured),
        )
        self.assertTrue(result["complete"], result)
        renews = fake.calls(["cred", "lease", "renew"])
        self.assertEqual(len(renews), 1)
        argv = renews[0]["argv"]
        self.assertIn("-socket", argv)
        self.assertEqual(argv[argv.index("-socket") + 1], str(socket_path))
        self.assertEqual(result["capability"]["action"], "renew")
        self.assertTrue(all(c["env"]["BRIDGE_CRED_TOKEN"] == RENEWED_TOKEN for c in captured))


if __name__ == "__main__":
    unittest.main()
