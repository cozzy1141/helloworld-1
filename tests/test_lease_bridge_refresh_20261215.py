#!/usr/bin/env python3
"""旧租约 bridge artifact 刷新 + capability fail-closed 回归测试（离线）。

覆盖 2026-12-15 修复：
1. 控制面 artifact sha 变化后，已在跑的 active 租约由 monitor/probe 触发
   有界重启：重跑 bootstrap 下载新 bridge 并执行 bridge cred install；
2. 刷新失败（下载/sha/cred install 降级/health 仍旧）→ degraded + draining
   显式 fail-closed，不再当健康租约接新会话；
3. capability-only 刷新先注入 BRIDGE_CRED_* 七值（require_helper=False）
   并 scrub staged，且绝不回退 staged PAT；缺键/helper 缺失拒绝刷新；
4. capability staging 门禁失败时 active 租约同样标 degraded+draining，
   并尽力 scrub 旧 staged 副本/store 指针；
5. 刷新复用 _restart_serve 的有界/单飞路径，不阻塞 monitor。
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

import pytest

import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import scheduler as sch  # noqa: E402

TOKEN = "ya29.lease-refresh-test-account"
RELAY_TOKEN = "relay-lease-refresh-test"
PROXY_TOKEN = "proxy-lease-refresh-test"
OLD_SHA = "a" * 64
NEW_SHA = "b" * 64
CAPABILITY_MARKER = "__GITCRED_CAPABILITY__"
SCRUB_MARKER = "__GITCRED_SCRUB__"
CRED_ENV = {
    "BRIDGE_CRED_URL": "https://cred.invalid/broker",
    "BRIDGE_CRED_TOKEN": "cbt_placeholder-refresh-not-real-0001",
    "BRIDGE_CRED_EXPIRES": "2026-12-15T12:00:00Z",
    "BRIDGE_CRED_MAX_EXPIRES": "2026-12-15T20:00:00Z",
    "BRIDGE_CRED_ID": "cap-refresh-1",
    "BRIDGE_CRED_LANE": "lane-refresh",
    "BRIDGE_CRED_LEASE": "lease-refresh",
}
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_NODE__ 22.23.4\n"
    "__BRIDGE_PI__ 1.8.0\n"
    "__BRIDGE_STATE__ cached\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)
NEW_BOOT_STDOUT = OK_STDOUT + (
    "__BRIDGE_CRED_INSTALL__ "
    + json.dumps(
        {
            "state": "installed",
            "rc": 0,
            "bridge_bin": "/usr/local/bin/bridge",
            "dir": "/usr/local/bin",
        },
        sort_keys=True,
    )
    + "\n"
    "__BRIDGE_CRED_READINESS__ "
    + json.dumps(
        {
            "mode": "capability",
            "helper_found": True,
            "helper_path": "/usr/local/bin/cred-git-helper",
            "ready": True,
        },
        sort_keys=True,
    )
    + "\n"
    "__BRIDGE_CRED_DOCTOR__ "
    + json.dumps({"ok": True, "state": "ok", "rc": 0}, sort_keys=True)
    + "\n"
    "__BRIDGE_GITCRED__ "
    + json.dumps({"mode": "capability", "helper_found": True}, sort_keys=True)
    + "\n"
)
DEGRADED_BOOT_STDOUT = OK_STDOUT + (
    "__BRIDGE_CRED_INSTALL__ "
    + json.dumps(
        {
            "state": "degraded",
            "rc": 1,
            "reason": "cred-subcommand-unavailable",
            "bridge_bin": "/usr/local/bin/bridge",
            "dir": "/usr/local/bin",
        },
        sort_keys=True,
    )
    + "\n"
    "__BRIDGE_CRED_READINESS__ "
    + json.dumps({"mode": "capability", "ready": False}, sort_keys=True)
    + "\n"
    "__BRIDGE_CRED_DOCTOR__ "
    + json.dumps({"ok": False, "state": "failed", "rc": 2}, sort_keys=True)
    + "\n"
)


def _pi_probe():
    return "__BRIDGE_PI_PROBE__ " + json.dumps(
        {
            "ok": True,
            "missing": False,
            "version": "1.8.0",
            "expected": "1.8.0",
            "warning": "",
            "repair_attempted": False,
            "repair": "",
            "repair_ok": False,
        },
        sort_keys=True,
    )


PROBE_ALIVE = (
    "probe\n"
    '__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, "output": "bridge serve"}\n'
    + _pi_probe()
)


class FakeRuntime:
    def __init__(self):
        self.allocate_calls = []
        self.execs: list[str] = []
        self.unassigns = []
        self.endpoint = "m-s-refresh"
        self.capability_fail = False
        self.capability_requires_preinstalled_helper = False
        self.bootstrap_stdout = OK_STDOUT
        self.bootstrap_rc = 0
        self.hang_bootstrap = False
        self.bootstrap_started = threading.Event()
        self.bootstrap_gate = threading.Event()
        self.on_bootstrap = None

    def allocate(self, token, accelerator, notebook_hash=None):
        self.allocate_calls.append((token, accelerator, notebook_hash))
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
        }

    def allocate_existing(self, token, accelerator, notebook_hash=None, *, endpoint=""):
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "reused": True,
        }

    def start_keepalive(self, token, endpoint):
        return threading.Event()

    def create_session(self, proxy_url, proxy_token):
        return "kernel-refresh-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        self.execs.append(code)
        if CAPABILITY_MARKER in code:
            if self.capability_fail:
                return "", "gitcred capability needs cred-git-helper", 1
            if (
                self.capability_requires_preinstalled_helper
                and "require_helper=False" not in code
            ):
                return "", "gitcred capability needs cred-git-helper", 1
            return (
                CAPABILITY_MARKER
                + " "
                + json.dumps(
                    {
                        "mode": "capability",
                        "keys": sorted(gc.CAPABILITY_KEYS),
                        "helper": "!cred-git-helper",
                        "helper_found": False,
                        "configs": ["/root/.gitconfig", "/tmp/.gitconfig"],
                        "scrub": {"removed": [], "absent": [], "helper_unset": []},
                    },
                    sort_keys=True,
                )
            ), "", 0
        if SCRUB_MARKER in code:
            return (
                SCRUB_MARKER
                + " "
                + json.dumps({"removed": [], "absent": [], "helper_unset": []}, sort_keys=True)
            ), "", 0
        if "__BRIDGE_PROBE__" in code:
            return PROBE_ALIVE, "", 0
        if "__BRIDGE_BOOTSTRAP__" in code:
            if self.hang_bootstrap:
                self.bootstrap_started.set()
                self.bootstrap_gate.wait(5)
            if self.on_bootstrap is not None:
                self.on_bootstrap()
            return self.bootstrap_stdout, "", self.bootstrap_rc
        if "__GITCRED__ ok" in code:
            return "__GITCRED__ ok\n", "", 0
        return OK_STDOUT, "", 0

    def unassign(self, token, endpoint):
        self.unassigns.append((token, endpoint))


def _seed_cred_source(tmp_path: Path) -> None:
    cred_dir = tmp_path / "newapi" / ".secrets"
    cred_dir.mkdir(parents=True, exist_ok=True)
    (cred_dir / "git-credentials").write_text(
        "https://placeholder:placeholder@github.com\n"
    )


def _make_mgr(tmp_path: Path, rt: FakeRuntime, *, capability: bool = False, serve_health=None):
    _seed_cred_source(tmp_path)
    store = sch.StateStore(tmp_path / "state.json")
    cfg = el.LeaseConfig(
        bridge_url=f"https://colab.example/dl/bridge/{OLD_SHA}",
        bridge_sha256=OLD_SHA,
        ttl_s=3600,
        monitor_interval_s=0.02,
        probe_interval_s=0.001,
        sync_workspace=False,
        workspace_src_root=str(tmp_path),
        gitcred_capability=capability,
    )
    mgr = el.LeaseManager(
        store,
        token_for=lambda slug: TOKEN,
        relay_token=RELAY_TOKEN,
        config=cfg,
        allocate=rt.allocate,
        start_keepalive=rt.start_keepalive,
        create_session=rt.create_session,
        execute_code=rt.execute_code,
        unassign=rt.unassign,
        allocate_existing=rt.allocate_existing,
        serve_health=serve_health,
        serve_exec=(
            (lambda name, argv, *, timeout_s=60, stdin="": ("", "", 0))
            if serve_health is not None
            else None
        ),
    )
    return mgr, store


@pytest.fixture
def clean_capability_env(monkeypatch):
    for key in (gc.CAPABILITY_ENV, gc.LEASE_ENV_FILE_ENV, *gc.CAPABILITY_KEYS):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv(gc.CAPABILITY_ENV, "1")
    for key, value in CRED_ENV.items():
        monkeypatch.setenv(key, value)


def _capable_doc(rec):
    return {
        "ok": True,
        "name": "colab",
        "runtime_id": rec["id"],
        "bridge_version": "6f9dc9a",
        "cred_plane": ["dispatch-env"],
        "cred_helper": True,
        "cred_lease": True,
    }


def test_sha_change_refreshes_existing_lease_via_probe(tmp_path: Path):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt)
    try:
        rec = mgr.create("primary", async_=False)
        assert rec["bridge_sha256"] == OLD_SHA
        rt.execs.clear()
        rt.bootstrap_stdout = NEW_BOOT_STDOUT

        mgr.cfg.bridge_sha256 = NEW_SHA
        mgr.cfg.bridge_url = f"https://colab.example/dl/bridge/{NEW_SHA}"
        mgr._probe_active(mgr.get(rec["id"]), time.time() + 1000)

        out = mgr.get(rec["id"])
        assert out["status"] == el.LEASE_ACTIVE
        assert out["bridge_sha256"] == NEW_SHA
        assert out["bridge_refresh_state"] == "succeeded"
        assert out["bridge_refresh_from"] == OLD_SHA
        assert out["bridge_refresh_to"] == NEW_SHA
        assert out["bridge_refresh_drift"] == "bridge_sha_drift"
        assert out["bridge_refreshed_at"] is not None
        assert out.get("degraded") is False
        assert out.get("draining") is False

        boots = [c for c in rt.execs if "__BRIDGE_BOOTSTRAP__" in c]
        assert len(boots) == 1, "sha 漂移应触发一次原地重启 bootstrap"
        assert NEW_SHA in boots[0]
        assert NEW_SHA in boots[0]
        assert f"/bridge/{NEW_SHA}" in boots[0]

        # 刷新成功后同一记录不再重复刷新。
        rt.execs.clear()
        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 2000) is False
        assert not any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
    finally:
        mgr.shutdown()


def test_refresh_failure_marks_active_lease_draining_and_degraded(tmp_path: Path):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt)
    state_file = tmp_path / "colab-lease.json"
    mgr.cfg.state_file = str(state_file)
    try:
        rec = mgr.create("primary", async_=False)
        mgr.cfg.bridge_sha256 = NEW_SHA
        rt.bootstrap_rc = 1
        rt.execs.clear()

        mgr._probe_active(mgr.get(rec["id"]), time.time() + 1000)

        out = mgr.get(rec["id"])
        assert out["status"] == el.LEASE_ACTIVE, "degraded 不是终态，租约仍 active 供探活/轮换"
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["drain_reason"] == "bridge_refresh_failed"
        assert out["bridge_refresh_state"] == "failed"
        assert out["bridge_refresh_drift"] == "bridge_sha_drift"
        assert "bridge_refresh_failed" in (out.get("error") or "")
        assert out["bridge_sha256"] == OLD_SHA

        doc = json.loads(state_file.read_text())
        row = doc["leases"][0]
        assert row["degraded"] is True
        assert row["draining"] is True

        # 已 draining/failed 后不再反复重启；探活 success 也不能清掉
        # degraded/error（否则发布视图又变回健康）。
        rt.execs.clear()
        mgr._probe_active(out, time.time() + 2000)
        assert not any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
        still = mgr.get(rec["id"])
        assert still["degraded"] is True
        assert still["draining"] is True
        assert "bridge_refresh_failed" in (still.get("error") or "")
    finally:
        mgr.shutdown()


def test_capability_refresh_primes_env_scrubs_and_installs_before_bootstrap(
    tmp_path: Path, clean_capability_env, caplog
):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.execs.clear()
        rt.bootstrap_stdout = NEW_BOOT_STDOUT
        # 刷新前后的 health 都应报告新 bridge 的 capability 字段。
        rt.on_bootstrap = lambda: health.__setitem__(0, _capable_doc(rec))

        mgr.cfg.bridge_sha256 = NEW_SHA
        mgr.cfg.bridge_url = f"https://colab.example/dl/bridge/{NEW_SHA}"
        with caplog.at_level("INFO", logger=el.logger.name):
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        assert out["bridge_sha256"] == NEW_SHA
        assert out["bridge_refresh_state"] == "succeeded"
        assert out["bridge_version"] == "6f9dc9a"
        assert out.get("degraded") is False
        assert out.get("draining") is False

        inject_idx = next(
            i for i, c in enumerate(rt.execs) if CAPABILITY_MARKER in c and "require_helper=False" in c
        )
        boot_idx = next(i for i, c in enumerate(rt.execs) if "__BRIDGE_BOOTSTRAP__" in c)
        assert inject_idx < boot_idx, "必须先注入七值/scrub，再 bootstrap 下载并装 helper"
        inject_code = rt.execs[inject_idx]
        assert "scrub_git_cred_staging()" in inject_code
        assert "!cred-git-helper" in inject_code
        assert "base64.b64decode" not in inject_code
        assert "open('/work/gitcred-stage" not in inject_code
        assert "store --file=/work/gitcred-stage" not in inject_code
        boot_code = rt.execs[boot_idx]
        assert "GIT_CRED_CAPABILITY = True" in boot_code
        assert NEW_SHA in boot_code
        assert not any("__GITCRED__ ok" in c for c in rt.execs)

        logs = "\n".join(r.getMessage() for r in caplog.records)
        assert CRED_ENV["BRIDGE_CRED_TOKEN"] not in logs
        assert CRED_ENV["BRIDGE_CRED_URL"] not in logs
        assert CRED_ENV["BRIDGE_CRED_TOKEN"] not in json.dumps(out, ensure_ascii=False)
    finally:
        mgr.shutdown()


def test_capability_refresh_install_degraded_fails_closed(tmp_path: Path, clean_capability_env):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.execs.clear()
        rt.bootstrap_stdout = DEGRADED_BOOT_STDOUT
        mgr.cfg.bridge_sha256 = NEW_SHA

        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        assert out["status"] == el.LEASE_ACTIVE
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["bridge_refresh_state"] == "failed"
        assert "cred_install_degraded:cred-subcommand-unavailable" in out["bridge_refresh_error"]
        assert out["bridge_sha256"] == OLD_SHA
        assert any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
        assert not any("__GITCRED__ ok" in c for c in rt.execs)
    finally:
        mgr.shutdown()


def test_capability_missing_keys_fails_closed_and_scrubs_staged(
    tmp_path: Path, clean_capability_env, monkeypatch
):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt, capability=True)
    try:
        rec = mgr.create("primary", async_=False)
        rt.execs.clear()
        # 七值缺失且显式 lane.env 不存在 → collect fail-closed。
        for key in CRED_ENV:
            monkeypatch.delenv(key, raising=False)
        monkeypatch.setenv(gc.LEASE_ENV_FILE_ENV, str(tmp_path / "missing-lane.env"))
        mgr.cfg.bridge_sha256 = NEW_SHA

        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["bridge_refresh_state"] == "failed"
        assert out["bridge_refresh_error"].startswith("capability_missing:")
        assert "BRIDGE_CRED_" in out["bridge_refresh_error"]
        assert not any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
        assert any(SCRUB_MARKER in c for c in rt.execs), "失败后仍需尽力 scrub 旧 staged"
        assert not any("__GITCRED__ ok" in c for c in rt.execs)
    finally:
        mgr.shutdown()


def test_new_lease_bootstrap_injection_does_not_require_preinstalled_helper(
    tmp_path: Path, clean_capability_env
):
    """新租约 bootstrap 前 helper 尚未安装，注入不得要求 helper 预装。

    旧行为在 presync 调 injection_code(pairs) 默认 require_helper=True，
    新租约会在 bootstrap 安装 credtools shim 之前就 fail-closed。修复后注入
    用 require_helper=False，随后 bootstrap 跑 readiness/doctor 门禁兜底。
    """
    rt = FakeRuntime()
    rt.capability_requires_preinstalled_helper = True
    mgr, store = _make_mgr(tmp_path, rt, capability=True)
    try:
        rec = mgr.create("primary", async_=False)
        assert rec["status"] == el.LEASE_ACTIVE
        assert rec.get("degraded") is False
        assert rec.get("draining") is False

        inject_idx = next(
            i
            for i, c in enumerate(rt.execs)
            if CAPABILITY_MARKER in c and "require_helper=False" in c
        )
        boot_idx = next(i for i, c in enumerate(rt.execs) if "__BRIDGE_BOOTSTRAP__" in c)
        assert inject_idx < boot_idx, "注入必须早于 bootstrap 安装 helper"
        inject_code = rt.execs[inject_idx]
        assert "!cred-git-helper" in inject_code
        assert "store --file=/work/gitcred-stage" not in inject_code

        boot_code = rt.execs[boot_idx]
        assert "GIT_CRED_CAPABILITY = True" in boot_code
        assert "def ensure_bridge_cred_shims(" in boot_code
        assert '["cred", "install", "-dir", install_dir]' in boot_code or (
            "['cred', 'install', '-dir', install_dir]" in boot_code
        )
        assert '["cred", "doctor", "-capability-only", "-no-broker"]' in boot_code or (
            "['cred', 'doctor', '-capability-only', '-no-broker']" in boot_code
        )
        assert boot_code.index("bridge_state = ensure_bridge()") < boot_code.index(
            "if GIT_CRED_CAPABILITY:"
        )
        assert "ensure_git_cred_capability()" in boot_code
    finally:
        mgr.shutdown()


def test_capability_health_old_doc_triggers_refresh_when_sha_same(
    tmp_path: Path, clean_capability_env
):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        # 旧执行端 /v1/health 不报 bridge_version/cred_*，即使 sha 相同也要刷新。
        health[0] = {"ok": True, "name": "colab", "runtime_id": rec["id"]}
        rt.execs.clear()
        rt.bootstrap_stdout = NEW_BOOT_STDOUT
        rt.on_bootstrap = lambda: health.__setitem__(0, _capable_doc(rec))

        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        assert out["bridge_refresh_state"] == "succeeded"
        assert out["bridge_refresh_drift"] == "capability_health:bridge_version_missing"
        assert out["bridge_version"] == "6f9dc9a"
        assert any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
    finally:
        mgr.shutdown()


def test_capability_health_still_old_after_refresh_fails_closed(
    tmp_path: Path, clean_capability_env
):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        old_doc = {"ok": True, "name": "colab", "runtime_id": rec["id"]}
        health[0] = old_doc
        rt.execs.clear()
        rt.bootstrap_stdout = NEW_BOOT_STDOUT  # bootstrap 假装成功但 serve 仍旧

        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["bridge_refresh_state"] == "failed"
        assert "health_not_capable_after_refresh" in out["bridge_refresh_error"]
        assert out["bridge_refresh_error"].endswith("bridge_version_missing")
    finally:
        mgr.shutdown()


def test_staging_capability_failure_marks_active_draining_and_scrubs(
    tmp_path: Path, clean_capability_env
):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt, capability=True)
    state_file = tmp_path / "colab-lease.json"
    mgr.cfg.state_file = str(state_file)
    try:
        rec = mgr.create("primary", async_=False)
        rt.execs.clear()
        rt.capability_fail = True
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr.ensure_lease_staging(rec["id"])

        out = mgr.get(rec["id"])
        assert out["status"] == el.LEASE_ACTIVE
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["drain_reason"] == "gitcred_capability_missing"
        assert out["capability_fail_closed"] is True
        assert "fail-closed" in (out.get("error") or "")
        assert any(SCRUB_MARKER in c for c in rt.execs)
        assert not any("__GITCRED__ ok" in c for c in rt.execs)
        row = json.loads(state_file.read_text())["leases"][0]
        assert row["degraded"] is True and row["draining"] is True
    finally:
        mgr.shutdown()


def test_refresh_respects_bounded_restart_timeout(tmp_path: Path):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt)
    try:
        rec = mgr.create("primary", async_=False)
        mgr.cfg.bridge_sha256 = NEW_SHA
        mgr.cfg.restart_serve_timeout_s = 1
        mgr.cfg.bootstrap_timeout_s = 60
        rt.hang_bootstrap = True
        try:
            started = time.monotonic()
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True
            elapsed = time.monotonic() - started
        finally:
            rt.hang_bootstrap = False
            rt.bootstrap_gate.set()
        assert elapsed < 3, "刷新复用有界 _restart_serve，不能等假队列 5s"
        out = mgr.get(rec["id"])
        assert out["degraded"] is True
        assert out["draining"] is True
        assert out["bridge_refresh_state"] == "failed"
        assert out["restart_serve_state"] == "timeout"
    finally:
        mgr.shutdown()


def test_refresh_single_flight_skips_when_restart_in_progress(tmp_path: Path):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt)
    try:
        rec = mgr.create("primary", async_=False)
        mgr.cfg.bridge_sha256 = NEW_SHA
        mgr._restarting_serve.add(rec["id"])
        rt.execs.clear()
        assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is False
        out = mgr.get(rec["id"])
        assert out.get("draining") is False
        assert not any("__BRIDGE_BOOTSTRAP__" in c for c in rt.execs)
    finally:
        mgr.shutdown()


# —— 2026-12-17 cred doctor 原文回传回归（红先行）——

DOCTOR_ENV_FAIL = (
    "[FAIL] env 1/7 keys missing=BRIDGE_CRED_TOKEN,BRIDGE_CRED_EXPIRES,"
    "BRIDGE_CRED_MAX_EXPIRES,BRIDGE_CRED_ID,BRIDGE_CRED_LANE,"
    "BRIDGE_CRED_LEASE (required)"
)


def _doctor_failure_marker(output: object = None, *, include_output: bool = True) -> dict:
    doctor = {
        "ok": False,
        "state": "failed",
        "rc": 2,
        "homes": {
            "/root": {"ok": False, "state": "failed", "rc": 2},
            "/tmp": {"ok": False, "state": "failed", "rc": 2},
        },
        "failed_home": "/root",
        "failed_homes": ["/root", "/tmp"],
        "reason": "",
    }
    if include_output:
        doctor["output"] = DOCTOR_ENV_FAIL if output is None else output
        doctor["homes"]["/root"]["output"] = doctor["output"]
        doctor["homes"]["/tmp"]["output"] = doctor["output"]
    return doctor


def _boot_stdout_with_doctor(doctor: dict) -> str:
    return OK_STDOUT + (
        "__BRIDGE_CRED_INSTALL__ "
        + json.dumps(
            {
                "state": "installed",
                "rc": 0,
                "bridge_bin": "/usr/local/bin/bridge",
                "dir": "/usr/local/bin",
            },
            sort_keys=True,
        )
        + "\n"
        "__BRIDGE_CRED_READINESS__ "
        + json.dumps(
            {
                "mode": "capability",
                "helper_found": True,
                "helper_path": "/usr/local/bin/cred-git-helper",
                "ready": True,
            },
            sort_keys=True,
        )
        + "\n"
        "__BRIDGE_CRED_DOCTOR__ "
        + json.dumps(doctor, sort_keys=True)
        + "\n"
        "__BRIDGE_GITCRED__ "
        + json.dumps({"mode": "capability", "helper_found": True}, sort_keys=True)
        + "\n"
    )


def test_bootstrap_doctor_failure_output_visible_in_reason_logs_and_report(
    tmp_path: Path, clean_capability_env, caplog
):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.bootstrap_stdout = _boot_stdout_with_doctor(_doctor_failure_marker())
        mgr.cfg.bridge_sha256 = NEW_SHA

        with caplog.at_level("WARNING", logger=el.logger.name):
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        why = mgr._verify_bridge_refresh_stdout(rt.bootstrap_stdout)
        assert why.startswith("cred_doctor_failed")
        assert DOCTOR_ENV_FAIL in why

        out = mgr.get(rec["id"])
        assert out["bridge_refresh_state"] == "failed"
        assert out["degraded"] is True and out["draining"] is True
        assert out["bridge_refresh_error"].startswith("cred_doctor_failed")
        assert DOCTOR_ENV_FAIL in out["bridge_refresh_error"]
        assert DOCTOR_ENV_FAIL in (out.get("error") or "")
        logs = "\n".join(r.getMessage() for r in caplog.records)
        assert DOCTOR_ENV_FAIL in logs
    finally:
        mgr.shutdown()


def test_bootstrap_doctor_failure_redacts_token_and_truncates(
    tmp_path: Path, clean_capability_env, caplog
):
    fake_token = CRED_ENV["BRIDGE_CRED_TOKEN"]
    shape_token = "cbt_doctor-leak-marker-0001"
    detail = (
        DOCTOR_ENV_FAIL
        + " Authorization: Bearer "
        + shape_token
        + " token="
        + fake_token
        + " "
        + ("padding-" * 600)
    )
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.bootstrap_stdout = _boot_stdout_with_doctor(
            _doctor_failure_marker(detail)
        )
        mgr.cfg.bridge_sha256 = NEW_SHA

        with caplog.at_level("WARNING", logger=el.logger.name):
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        err = out["bridge_refresh_error"]
        logs = "\n".join(r.getMessage() for r in caplog.records)
        assert DOCTOR_ENV_FAIL in err
        assert fake_token not in err
        assert shape_token not in err
        assert fake_token not in logs
        assert shape_token not in logs
        assert fake_token not in json.dumps(out, ensure_ascii=False)
        assert shape_token not in json.dumps(out, ensure_ascii=False)
        assert "[REDACTED]" in err or "…" in err
        assert "…[head-only" in err or "...[truncated]" in err
        assert len(err) < 3000
    finally:
        mgr.shutdown()


def test_bootstrap_doctor_marker_missing_output_and_success_unchanged(
    tmp_path: Path, clean_capability_env
):
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt, capability=True)
    try:
        assert mgr._verify_bridge_refresh_stdout(NEW_BOOT_STDOUT) == ""
        legacy = _boot_stdout_with_doctor(_doctor_failure_marker(include_output=False))
        assert mgr._verify_bridge_refresh_stdout(legacy) == "cred_doctor_failed"
        no_doctor = (
            OK_STDOUT
            + "__BRIDGE_CRED_INSTALL__ "
            + json.dumps({"state": "installed", "rc": 0}, sort_keys=True)
            + "\n__BRIDGE_CRED_READINESS__ "
            + json.dumps({"mode": "capability", "ready": True}, sort_keys=True)
            + "\n"
        )
        assert mgr._verify_bridge_refresh_stdout(no_doctor) == ""
        assert mgr._verify_bridge_refresh_stdout("") == ""
    finally:
        mgr.shutdown()


def test_bootstrap_rc_nonzero_carries_redacted_doctor_output(
    tmp_path: Path, clean_capability_env, caplog
):
    fake_token = CRED_ENV["BRIDGE_CRED_TOKEN"]
    detail = DOCTOR_ENV_FAIL + " token=" + fake_token
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.bootstrap_stdout = _boot_stdout_with_doctor(
            _doctor_failure_marker(detail)
        )
        rt.bootstrap_rc = 1
        mgr.cfg.bridge_sha256 = NEW_SHA

        with caplog.at_level("WARNING", logger=el.logger.name):
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        err = out["bridge_refresh_error"]
        logs = "\n".join(r.getMessage() for r in caplog.records)
        assert "bootstrap_rc=1" in err
        assert DOCTOR_ENV_FAIL in err
        assert fake_token not in err
        assert fake_token not in logs
        assert DOCTOR_ENV_FAIL in logs
    finally:
        mgr.shutdown()


def test_bridge_policy_bootstrap_rc_nonzero_carries_doctor_output(
    tmp_path: Path, clean_capability_env, caplog
):
    rt = FakeRuntime()
    health = [None]
    mgr, store = _make_mgr(
        tmp_path, rt, capability=True, serve_health=lambda name: health[0]
    )
    try:
        rec = mgr.create("primary", async_=False)
        health[0] = _capable_doc(rec)
        rt.bootstrap_stdout = _boot_stdout_with_doctor(_doctor_failure_marker())
        rt.bootstrap_rc = 1
        mgr.cfg.bridge_sha256 = NEW_SHA
        mgr.cfg.bootstrap_blocking = True
        mgr.cfg.blocking_maintenance_policy = "bridge"

        with caplog.at_level("WARNING", logger=el.logger.name):
            assert mgr._maybe_refresh_bridge(mgr.get(rec["id"]), time.time() + 1000) is True

        out = mgr.get(rec["id"])
        err = out["bridge_refresh_error"]
        logs = "\n".join(r.getMessage() for r in caplog.records)
        assert "bootstrap_rc=1" in err
        assert DOCTOR_ENV_FAIL in err
        assert DOCTOR_ENV_FAIL in logs
    finally:
        mgr.shutdown()


def test_bootstrap_install_degraded_output_visible_and_redacted(
    tmp_path: Path, clean_capability_env
):
    fake_token = CRED_ENV["BRIDGE_CRED_TOKEN"]
    detail = "[FAIL] install output missing helper token=" + fake_token
    install = {
        "state": "degraded",
        "rc": 1,
        "reason": "shim-conflict",
        "bridge_bin": "/usr/local/bin/bridge",
        "dir": "/usr/local/bin",
        "homes": {"/root": {"state": "degraded", "rc": 1, "reason": "shim-conflict"}},
        "failed_home": "/root",
        "failed_homes": ["/root"],
        "output": detail,
    }
    stdout = OK_STDOUT + (
        "__BRIDGE_CRED_INSTALL__ " + json.dumps(install, sort_keys=True) + "\n"
    )
    rt = FakeRuntime()
    mgr, store = _make_mgr(tmp_path, rt, capability=True)
    try:
        why = mgr._verify_bridge_refresh_stdout(stdout)
        assert why.startswith("cred_install_degraded:shim-conflict")
        assert "[FAIL] install output missing helper" in why
        assert fake_token not in why
    finally:
        mgr.shutdown()
