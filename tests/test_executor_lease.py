#!/usr/bin/env python3
"""执行端租约的离线测试：假 runtime + 真状态存储 + 真线程。

覆盖创建/失败/停止/恢复/TTL/holding，以及最重要的安全性质：
**token 不落 state、不进日志、不进错误信息**。
"""

from __future__ import annotations

import base64
import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import tracemalloc
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import okx_hygiene  # noqa: E402
import rotation as rot  # noqa: E402
import scheduler as sch  # noqa: E402

TOKEN = "ya29.secret-relay-token-do-not-leak"
RELAY_TOKEN = "relay-shared-secret-do-not-leak"
PROXY_TOKEN = "proxy-token-do-not-leak"
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_NODE__ 22.23.4\n"
    "__BRIDGE_PI__ 1.8.0\n"
    "__BRIDGE_STATE__ cached\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)
def _pi_probe(**kw):
    doc = {
        "ok": True, "missing": False, "version": "1.8.0", "expected": "1.8.0",
        "warning": "", "repair_attempted": False, "repair": "", "repair_ok": False,
    }
    doc.update(kw)
    return "__BRIDGE_PI_PROBE__ " + json.dumps(doc, sort_keys=True) + "\n"


PROBE_ALIVE = (
    'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, "output": "bridge serve"}\n'
    + _pi_probe()
)
PROBE_DEAD = (
    'probe\n__BRIDGE_PROBE__ {"alive": false, "serve_alive": false, "output": ""}\n'
    + _pi_probe()
)
PROBE_PI_MISSING = (
    'probe\n__BRIDGE_PROBE__ {"alive": false, "serve_alive": true, "output": ""}\n'
    + _pi_probe(ok=False, missing=True, version="", warning="pi_not_executable")
)
PROBE_PI_VERSION_MISMATCH = (
    'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, "output": ""}\n'
    + _pi_probe(warning="pi_version_mismatch", version="1.7.0")
)
PROBE_PI_REPAIRED = (
    'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, "output": ""}\n'
    + _pi_probe(repair_attempted=True, repair="1.8.0", repair_ok=True)
)
PROBE_PI_REPAIR_FAILED = (
    'probe\n__BRIDGE_PROBE__ {"alive": false, "serve_alive": true, "output": ""}\n'
    + _pi_probe(ok=False, missing=True, version="", warning="npm-failed",
                repair_attempted=True, repair="npm-failed", repair_ok=False)
)
# 迁移/轮换接管 gate 的假审计返回（只含元数据，无凭据值）。
STAGING_OK = (
    '__LEASE_STAGING__ {"installed": {"mode": "0o600", "bytes": 397}, '
    '"ls_remote_rc": 0, "roots": [{"path": "/work/gitcred-stage/.git-credentials", '
    '"mode": "0o600", "bytes": 397}], "worktree": true}'
)
STAGING_MISSING = (
    '__LEASE_STAGING__ {"installed": null, "ls_remote_rc": 128, '
    '"roots": [], "worktree": false}'
)
#: 2026-12-12 colab-h 事故签名：凭据齐、ls-remote 通，但全新 successor 还没跑过
#: lane、workspace-sync 的 900s 年龄门也没到，所以 /work/newapi（及 /work/.git、
#: /work/bridge）都不存在 → worktree=False。此时 /work 存在且可写，lane Gate0
#: 会自己 clone，不应判为 staging 缺失。
STAGING_FRESH_WORK_ROOT = (
    '__LEASE_STAGING__ {"installed": {"mode": "0o600", "bytes": 128}, '
    '"ls_remote_rc": 0, "roots": [{"path": "/work/gitcred-stage/.git-credentials", '
    '"mode": "0o600", "bytes": 128}], "worktree": false, '
    '"work_root": true, "work_writable": true}'
)
STAGING_NO_WORK_ROOT = (
    '__LEASE_STAGING__ {"installed": {"mode": "0o600", "bytes": 128}, '
    '"ls_remote_rc": 0, "roots": [{"path": "/work/gitcred-stage/.git-credentials", '
    '"mode": "0o600", "bytes": 128}], "worktree": false, '
    '"work_root": false, "work_writable": false}'
)


#: 假凭据哨兵值：只用于断言预同步/阻断行为，本身不是任何真实凭据。
SENTINEL_CRED = "https://sentinel-user:sentinel-pass@github.com"


def seed_git_cred_source(root, value: str = SENTINEL_CRED):
    """在临时 workspace_src_root 下造源头凭据文件；套件永不碰真实凭据。"""
    cred_dir = Path(root) / "newapi" / ".secrets"
    cred_dir.mkdir(parents=True, exist_ok=True)
    path = cred_dir / "git-credentials"
    path.write_text(value + "\n")
    return path


class FakeRuntime:
    def __init__(self):
        self.allocate_calls: list[tuple[str, str]] = []
        self.sessions: list[tuple[str, str]] = []
        self.execs: list[dict] = []
        self.unassigns: list[tuple[str, str]] = []
        #: 置异常时 unassign 抛错（终态收敛退避/放弃用例）。
        self.unassign_error: Exception | None = None
        self.keepalives: list[threading.Event] = []
        self.gate: threading.Event | None = None
        self.exec_gate: threading.Event | None = None
        self.bootstrap_started = threading.Event()
        self.allocate_error: Exception | None = None
        #: 只读列举（P0-3）：默认返回与 self.endpoint 一致的现存分配；
        #: 置成 dict 可定制返回（模拟复用 / 无分配）。
        self.alloc_existing_calls: list[tuple[str, str, str | None, str]] = []
        self.alloc_existing: dict | None = None
        self.exec_stdout = OK_STDOUT
        self.exec_rc = 0
        self.exec_errors: list[str] = []
        self.endpoint = "m-s-test"
        self.probe_stdout = PROBE_ALIVE
        # staging 审计的假返回；staging_after_gitcred=True 时，补投凭据后转为 OK。
        self.staging_stdout = STAGING_OK
        self.staging_after_gitcred = False
        # 置 True 时：一次 bootstrap 执行会让 serve 重新活过来（模拟原地重启成功）。
        self.restart_fixes_serve = False

    def allocate(self, token, accelerator, notebook_hash=None):
        self.allocate_calls.append((token, accelerator, notebook_hash))
        if self.gate is not None:
            self.gate.wait(5)
        if self.allocate_error is not None:
            raise self.allocate_error
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
        }

    def allocate_existing(self, token, accelerator, notebook_hash=None, *, endpoint=""):
        self.alloc_existing_calls.append((token, accelerator, notebook_hash, endpoint))
        if self.alloc_existing is not None:
            return dict(self.alloc_existing)
        if endpoint and endpoint != self.endpoint:
            return {}
        return {
            "endpoint": self.endpoint,
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "reused": True,
        }

    def start_keepalive(self, token, endpoint):
        ev = threading.Event()
        self.keepalives.append(ev)
        return ev

    def create_session(self, proxy_url, proxy_token):
        self.sessions.append((proxy_url, proxy_token))
        return "kernel-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        if "__BRIDGE_BOOTSTRAP__" in code:
            self.bootstrap_started.set()
            if self.restart_fixes_serve:
                # 原地重启 serve：bootstrap 跑完后探活恢复。
                self.probe_stdout = PROBE_ALIVE
            if self.exec_gate is not None:
                self.exec_gate.wait(5)
        if "__BRIDGE_PROBE__" in code:
            return self.probe_stdout, "", 0
        self.execs.append({"code": code, "timeout": timeout})
        if "__LEASE_STAGING__" in code:
            if self.staging_after_gitcred and any(
                "__GITCRED__" in e["code"] for e in self.execs
            ):
                self.staging_stdout = STAGING_OK
            return self.staging_stdout, "", 0
        return self.exec_stdout, "", self.exec_rc

    def unassign(self, token, endpoint):
        if self.unassign_error is not None:
            raise self.unassign_error
        self.unassigns.append((token, endpoint))


class LeaseManagerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            proactive_reclaim=True,
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            # 2026-12-08：bootstrap 预同步会读 <root>/newapi/.secrets/
            # git-credentials；指到临时目录，套件永不碰机器上的真实凭据。
            workspace_src_root=str(self.base),
        )  # 默认关同步钩子；同步测试里单独打开
        # 2026-12-10 inc：create() 现在会预检源头凭据并阻断缺失；给所有用例
        # 造一份假凭据，缺凭据的阻断行为由 test_gitcred_presync_harden 覆盖。
        self.cred_src = seed_git_cred_source(self.base)
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    # —— 创建 ——

    def test_create_sync_reaches_active_and_uses_cpu(self):
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.assertEqual(rec["accelerator"], "CPU")
        self.assertEqual(rec["endpoint"], "m-s-test")
        self.assertEqual(rec["pid"], "4242")
        self.assertEqual(rec["pi_version"], "1.8.0")
        self.assertEqual(len(self.rt.allocate_calls), 1)
        tok, acc, nbh = self.rt.allocate_calls[0]
        self.assertEqual(
            (tok, acc), (TOKEN, ""), "CPU 必须走 accelerator=''；传 'CPU' 会变成 GPU variant"
        )
        self.assertEqual(
            nbh,
            el.notebook_hash_for("primary", "colab"),
            "必须用稳定的 notebook hash，恢复时才能复用同一个 runtime",
        )
        self.assertEqual(len(self.rt.sessions), 1)
        # bridge serve 的 BRIDGE_TOKEN 必须是 relay 共享密钥，不是 Colab OAuth token。
        self.assertIn(RELAY_TOKEN, self.rt.execs[-1]["code"])
        self.assertNotIn(TOKEN, self.rt.execs[-1]["code"])

    def test_create_requires_relay_token(self):
        mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
        )
        with self.assertRaises(el.LeaseError) as ctx:
            mgr.create("primary", async_=False)
        self.assertEqual(ctx.exception.error_code, "relay_token_missing")
        self.assertEqual(self.store.leases(), [], "配置错误不应留下 failed 租约")

    def test_non_finite_ttl_rejected(self):
        with self.assertRaises(el.LeaseError) as ctx:
            self.mgr.create("primary", ttl_s=float("nan"), async_=False)
        self.assertEqual(ctx.exception.error_code, "bad_ttl")
        self.assertEqual(self.store.leases(), [])

    # —— pool 角色 ——

    def test_create_pool_role_succeeds_with_warm_ttl(self):
        # pool 成员走和 warm 完全一样的 create/bootstrap 流程，不另起路径；
        # TTL window 也与 warm 相同（都取 cfg.ttl_s）。
        rec = self.mgr.create("primary", role="pool", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.assertEqual(rec["role"], "pool")
        self.assertAlmostEqual(rec["expires_at"] - rec["created"], 3600.0)
        self.assertEqual(len(self.rt.allocate_calls), 1)
        self.assertEqual(len(self.rt.sessions), 1)
        self.assertTrue(
            any("__BRIDGE_BOOTSTRAP__" in e["code"] for e in self.rt.execs),
            "pool 必须走常规 bootstrap 路径",
        )

        warm = self.mgr.create("secondary", name="colab-b", role="warm", async_=False)
        self.assertAlmostEqual(
            rec["expires_at"] - rec["created"], warm["expires_at"] - warm["created"]
        )

    def test_create_rejects_unknown_role(self):
        for role in ("bogus", "stopped", "pool2", ""):
            with self.subTest(role=role):
                with self.assertRaises(el.LeaseError) as ctx:
                    self.mgr.create("primary", role=role, async_=False)
                self.assertEqual(ctx.exception.error_code, "invalid_role")
        self.assertEqual(self.store.leases(), [], "非法 role 不能留下租约")

    def test_publish_includes_pool_role_and_contract_fields(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        rec = self.mgr.create("primary", role="pool", async_=False)
        doc = json.loads(state_file.read_text())
        self.assertEqual(len(doc["leases"]), 1)
        row = doc["leases"][0]
        for key in ("backend", "account", "id", "status", "expires_at", "role", "draining"):
            self.assertIn(key, row)
        self.assertEqual(row["backend"], "colab")
        self.assertEqual(row["account"], "primary")
        self.assertEqual(row["id"], rec["id"])
        self.assertEqual(row["status"], el.LEASE_ACTIVE)
        self.assertEqual(row["role"], "pool")
        self.assertIs(row["draining"], False)
        self.assertIsInstance(row["expires_at"], int, "bridge 按 int64 解析 expires_at")
        self.assertGreater(row["expires_at"], int(time.time()))

    def test_create_is_async_by_default(self):
        self.rt.gate = threading.Event()
        rec = self.mgr.create("primary")
        self.assertEqual(rec["status"], el.LEASE_STARTING)
        self.rt.gate.set()
        deadline = time.time() + 5
        while time.time() < deadline:
            if self.mgr.get(rec["id"])["status"] == el.LEASE_ACTIVE:
                break
            time.sleep(0.01)
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_ACTIVE)

    def test_ensure_is_idempotent_under_concurrency(self):
        rec = self.mgr.create("primary", async_=False)
        got, created = self.mgr.ensure("primary", async_=False)
        self.assertFalse(created)
        self.assertEqual(got["id"], rec["id"])

        self.mgr.stop(rec["id"], async_=False)
        # 终态租约不再占槽位，ensure 应能重建一个新的。
        got2, created2 = self.mgr.ensure("primary", async_=False)
        self.assertTrue(created2)
        self.assertNotEqual(got2["id"], rec["id"])

    def test_ensure_racing_callers_share_one_lease(self):
        results = []
        barrier = threading.Barrier(2)

        def run():
            barrier.wait(5)
            results.append(self.mgr.ensure("primary", async_=False))

        threads = [threading.Thread(target=run) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5)
        self.assertEqual(len(results), 2)
        self.assertEqual(len({r[0]["id"] for r in results}), 1)
        self.assertEqual(sum(1 for _, created in results if created), 1)

    def test_ensure_skips_when_rotation_managed_and_other_account_holds(self):
        # 轮转接管后 active 合法地住在别的账号上：ensure("primary") 只按账号查
        # 会误判“primary 没租约”而新建，造出第二个 role=active，被 plan() 的
        # 重复 active 清理停掉（2026-11-25 事故）。接管期间必须跳过。
        warm = self.mgr.create("cozzy1141", name="colab-b", role="warm", async_=False)
        self.mgr.rotation_managed = True
        got, created = self.mgr.ensure("primary", async_=False)
        self.assertFalse(created)
        self.assertEqual(got["id"], warm["id"], "应复用全系统已有的 holding 租约")
        self.assertEqual([r["id"] for r in self.store.leases()], [warm["id"]])
        self.assertEqual(len(self.rt.allocate_calls), 1, "不能新 allocate runtime")

    def test_ensure_creates_when_rotation_managed_without_any_holding(self):
        # 接管期间也不能把 ensure 彻底废掉：全系统无 holding 租约时仍要新建
        # （轮转交接后没有任何 active 的紧急情况）。
        self.mgr.rotation_managed = True
        got, created = self.mgr.ensure("primary", async_=False)
        self.assertTrue(created)
        self.assertEqual(got["account"], "primary")
        self.assertEqual(got["status"], el.LEASE_ACTIVE)

    def test_ensure_keeps_per_account_behavior_when_rotation_not_managed(self):
        # 未接管时行为不变：别的账号有租约不影响本账号 ensure。
        self.mgr.create("cozzy1141", name="colab-b", role="warm", async_=False)
        self.assertFalse(self.mgr.rotation_managed)
        got, created = self.mgr.ensure("primary", async_=False)
        self.assertTrue(created)
        self.assertEqual(got["account"], "primary")

    def test_duplicate_account_is_conflict(self):
        self.mgr.create("primary", async_=False)
        with self.assertRaises(el.LeaseConflict):
            self.mgr.create("primary", async_=False)

    def test_concurrent_create_only_one_wins(self):
        self.rt.gate = threading.Event()
        barrier = threading.Barrier(2)
        recs: list[dict] = []
        conflicts: list[Exception] = []

        def worker():
            barrier.wait(5)
            try:
                recs.append(self.mgr.create("primary"))
            except Exception as exc:  # noqa: BLE001
                conflicts.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5)
        self.rt.gate.set()
        self.assertEqual(len(recs), 1, f"只能成功一个：{recs}")
        self.assertEqual(len(conflicts), 1, conflicts)
        self.assertIsInstance(conflicts[0], el.LeaseConflict)
        self.assertEqual(len(self.store.leases()), 1)
        # 等 bootstrap 真正跑完，避免 tearDown 清临时目录时后台线程还在写。
        deadline = time.time() + 5
        while time.time() < deadline:
            if self.mgr.get(recs[0]["id"])["status"] == el.LEASE_ACTIVE:
                break
            time.sleep(0.01)
        self.assertEqual(self.mgr.get(recs[0]["id"])["status"], el.LEASE_ACTIVE)

    def test_allocate_failure_marks_failed_and_stops_keepalive(self):
        self.rt.allocate_error = RuntimeError(f"boom {TOKEN}")
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        self.assertNotIn(TOKEN, rec["error"], "错误信息必须打码")
        self.assertNotIn(TOKEN, self.store.path.read_text())

    def test_bootstrap_failure_marks_failed(self):
        self.rt.exec_rc = 1
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        self.assertIn("bootstrap", rec["error"])
        self.assertTrue(self.rt.keepalives[0].is_set(), "失败后必须停 keepalive")

    def test_bootstrap_presyncs_git_credentials_before_cell(self):
        # 2026-12-08 credstage 死锁修复（方案 a）：cell 执行前先把凭据同步
        # 到 runtime，凭据片段必须出现在 bootstrap cell 之前。假凭据只
        # 用于断言顺序，本身不是任何真实凭据。
        cred_dir = self.base / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        (cred_dir / "git-credentials").write_text(
            "https://sentinel-user:sentinel-pass@github.com\n"
        )
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        codes = [e["code"] for e in self.rt.execs]
        presync_idx = next(i for i, c in enumerate(codes) if "__GITCRED__" in c)
        cell_idx = next(
            i for i, c in enumerate(codes) if "__BRIDGE_BOOTSTRAP__" in c
        )
        self.assertLess(presync_idx, cell_idx, "凭据预同步必须在 bootstrap cell 之前")
        self.assertIn(
            "/work/gitcred-stage/.git-credentials", codes[presync_idx]
        )
        self.assertNotIn("sentinel-pass", json.dumps(rec, ensure_ascii=False))

    def test_gitcred_sync_defaults_helper_to_staged_file(self):
        # 2026-12-09：helper 必须是 store --file=<path> 形式，且缺文件时静默跳过。
        # 假凭据只用于触发预同步，不触网、不读真实凭据。
        cred_dir = self.base / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        (cred_dir / "git-credentials").write_text(
            "https://sentinel-user:sentinel-pass@github.com\n"
        )
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        code = next(
            e["code"] for e in self.rt.execs if "__GITCRED__" in e["code"]
        )
        self.assertIn("store --file=/work/gitcred-stage/.git-credentials", code)
        self.assertNotIn("store --file /work/gitcred-stage/.git-credentials", code)
        self.assertIn("os.path.isfile", code)  # 缺 staged 文件时跳过，不创建空凭据
        self.assertNotIn("sentinel-pass", json.dumps(rec, ensure_ascii=False))

    def test_bootstrap_failure_error_keeps_stdout_and_stderr_tails(self):
        # 2026-12-08：失败信息必须同时含 stdout 与 stderr 尾巴——cell 的
        # fail() 把根因打到 stdout，IPython 格式化崩溃在 stderr；只存一边的
        # 尾巴会让根因不可见。
        def fake_execute(proxy_url, proxy_token, kernel_id, code, *, timeout,
                         access_token, endpoint):
            if "__BRIDGE_BOOTSTRAP__" in code:
                return (
                    "__BRIDGE_ERROR__ gitcred staging failed: RuntimeError: "
                    "gitcred staging missing: roots=['/work/credstage']\n",
                    "Traceback (most recent call last):\n"
                    '  File "<ipython>", line 1, in <module>\n'
                    "TypeError: object of ty\n",
                    1,
                )
            return "", "", 0

        self.mgr.execute_code = fake_execute
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        self.assertIn("gitcred staging missing", rec["error"])
        self.assertIn("TypeError: object of ty", rec["error"])

    def test_bootstrap_failure_signature_survives_long_logs(self):
        # 签名来源（非自造）：reports/bootstrap-sha-hardfail-merge-20261207.md:63。
        # 长前缀/长 stderr 只是填充，用来复现 MAX_ERROR_CHARS 截断；签名本身取自仓内报告。
        signature_line = (
            "__BRIDGE_ERROR__ artifact 安装硬失败: fake-adapter:fatal-sha-mismatch "
            "expected=… actual=…"
        )

        def fake_execute(proxy_url, proxy_token, kernel_id, code, *, timeout,
                         access_token, endpoint):
            if "__BRIDGE_BOOTSTRAP__" in code:
                return (
                    ("prefix-line\n" * 500) + signature_line + "\n",
                    ("Traceback (most recent call last):\n"
                     '  File "<ipython>", line 1, in <module>\n'
                     "TypeError: object of ty\n") * 200,
                    1,
                )
            return "", "", 0

        self.mgr.execute_code = fake_execute
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        self.assertIn(signature_line, rec["error"])
        head = rec["error"].split("stdout=", 1)[0]
        self.assertIn(signature_line, head, "签名必须留在 error 头部而非被截断丢失")
        self.assertNotIn("prefix-line", head)
        self.assertEqual(
            rot.classify_bootstrap_failure(rec["error"]),
            "bootstrap_cell_error",
        )

    # —— 迁移/轮换接管 staging 门禁（不经过 bootstrap 预同步的路径）——

    def test_takeover_staging_ready_skips_backfill(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.execs.clear()
        summary = self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(summary["ls_remote_rc"], 0)
        self.assertTrue(summary["worktree"])
        codes = [e["code"] for e in self.rt.execs]
        self.assertEqual(len([c for c in codes if "__LEASE_STAGING__" in c]), 1)
        self.assertFalse(any("__GITCRED__" in c for c in codes))
        self.assertNotIn("sentinel", json.dumps(summary, ensure_ascii=False))

    def test_takeover_staging_reclaims_missing_live_kernel(self):
        """warm 接管时 _live 没有 kernel：复用 active 的只读认领路径找回。"""
        rec = self.mgr.create("primary", role="warm", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.rt.execs.clear()
        # 模拟 bootstrap 完成但内存态 kernel 丢失（如 admin 重启后接管）。
        self.mgr._live[rec["id"]]["kernel_id"] = None
        sessions_before = len(self.rt.sessions)
        allocs_before = len(self.rt.allocate_calls)

        summary = self.mgr.ensure_lease_staging(rec["id"])

        self.assertEqual(summary["ls_remote_rc"], 0)
        self.assertEqual(self.mgr._live[rec["id"]]["kernel_id"], "kernel-1")
        self.assertEqual(len(self.rt.sessions), sessions_before + 1)
        # 只读查活，绝不 allocate 新 runtime 抢占账号槽位。
        self.assertEqual(len(self.rt.allocate_calls), allocs_before)
        self.assertTrue(self.rt.alloc_existing_calls)
        self.assertEqual(
            len([e for e in self.rt.execs if "__LEASE_STAGING__" in e["code"]]), 1
        )

    def test_takeover_staging_without_live_kernel_fails_closed(self):
        rec = self.mgr.create("primary", role="warm", async_=False)
        self.mgr._live[rec["id"]]["kernel_id"] = None
        self.rt.alloc_existing = {}  # runtime 已被回收：不新建，也不放行 lane
        with self.assertRaises(el.LeaseError) as ctx:
            self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(ctx.exception.error_code, "git_staging_unavailable")
        self.assertIn("无 live kernel", str(ctx.exception))

    def test_staging_audit_accepts_bridge_worktree_without_newapi(self):
        """回归 2026-12-09 误判：/work/bridge 是真 worktree，但 /work/newapi
        还没同步下来、/work/.git 也不存在，旧口径把 worktree 误报为 False，
        导致 cred_files=2 / ls_remote_rc=0 仍拒绝向 lane 放行。"""
        import contextlib
        import subprocess as subprocess_mod

        real_isdir, real_isfile = os.path.isdir, os.path.isfile

        def audit_isdir(path):
            if path in ("/work", "/work/bridge", "/work/bridge/.git"):
                return True
            if path in ("/work/newapi", "/work/.git"):
                return False
            return real_isdir(path)

        def audit_isfile(path):
            if path in ("/work/.git", "/work/bridge/.git"):
                return False
            return real_isfile(path)

        def audit_stat(path):
            raise FileNotFoundError(path)  # 测试不碰任何真实凭据文件

        class _Done:
            returncode = 0

        # 审计代码首行自行 import os/subprocess，因此必须在模块对象上打桩。
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(os.path, "isdir", side_effect=audit_isdir))
            stack.enter_context(mock.patch.object(os.path, "isfile", side_effect=audit_isfile))
            stack.enter_context(mock.patch.object(os, "stat", side_effect=audit_stat))
            stack.enter_context(
                mock.patch.object(subprocess_mod, "run", lambda *a, **k: _Done())
            )
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                exec(el.LEASE_STAGING_AUDIT_CODE, {})
        raw = buf.getvalue().split(el.LEASE_STAGING_MARKER, 1)[1].strip()
        data = json.loads(raw)
        self.assertTrue(data["worktree"])
        self.assertEqual(data["ls_remote_rc"], 0)

    def test_staging_audit_reports_fresh_work_root_without_worktree(self):
        """全新 successor：/work 存在但没有 worktree，必须与“无 /work”区分开。

        2026-12-12 根因：/work/newapi 只在租约 active 且 age≥900s 时由
        sync_workspace 创建，交接时全新 successor 必然还没有 worktree；旧审计
        只有 worktree 一个字段，把这种正常状态报成 staging 缺失，导致 successor
        永远过不了门（colab-h cred_files=1 worktree=False ls_remote_rc=0）。
        """
        import contextlib
        import subprocess as subprocess_mod

        real_isdir, real_isfile = os.path.isdir, os.path.isfile

        def audit_isdir(path):
            if path == "/work":
                return True
            if path in ("/work/newapi", "/work/.git", "/work/bridge"):
                return False
            return real_isdir(path)

        def audit_isfile(path):
            return real_isfile(path) if path not in ("/work/.git",) else False

        def audit_stat(path):
            raise FileNotFoundError(path)  # 测试不碰任何真实凭据文件

        class _Done:
            returncode = 0

        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(os.path, "isdir", side_effect=audit_isdir))
            stack.enter_context(mock.patch.object(os.path, "isfile", side_effect=audit_isfile))
            stack.enter_context(mock.patch.object(os, "stat", side_effect=audit_stat))
            stack.enter_context(
                mock.patch.object(os, "access", lambda path, mode: path == "/work")
            )
            stack.enter_context(
                mock.patch.object(subprocess_mod, "run", lambda *a, **k: _Done())
            )
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                exec(el.LEASE_STAGING_AUDIT_CODE, {})
        data = json.loads(buf.getvalue().split(el.LEASE_STAGING_MARKER, 1)[1].strip())
        self.assertFalse(data["worktree"])
        self.assertTrue(data["work_root"])
        self.assertTrue(data["work_writable"])
        # ls-remote 返回非 0 不是这个用例的断言点，这里只关心字段可区分。
        self.assertIn("ls_remote_rc", data)

    def test_takeover_staging_accepts_fresh_successor_work_root(self):
        """worktree=False 但 /work 可写 + 凭据齐 + ls-remote rc=0 → 放行。"""
        rec = self.mgr.create("primary", async_=False)
        self.rt.staging_stdout = STAGING_FRESH_WORK_ROOT
        self.rt.execs.clear()
        summary = self.mgr.ensure_lease_staging(rec["id"])
        self.assertFalse(summary["worktree"])
        self.assertTrue(summary["work_root"])
        self.assertTrue(summary["work_writable"])
        self.assertEqual(summary["ls_remote_rc"], 0)
        self.assertEqual(summary["cred_files"], 1)
        self.assertTrue(summary["installed"])
        self.assertNotIn("sentinel", json.dumps(summary, ensure_ascii=False))
        # 已就绪：不补投凭据、只审计一次。
        codes = [e["code"] for e in self.rt.execs]
        self.assertEqual(len([c for c in codes if "__LEASE_STAGING__" in c]), 1)
        self.assertFalse(any("__GITCRED__" in c for c in codes))

    def test_takeover_staging_rejects_missing_work_root(self):
        """/work 不存在或不可写：worktree 也没有 → 仍然 fail-closed（不要放宽）。"""
        rec = self.mgr.create("primary", async_=False)
        self.rt.staging_stdout = STAGING_NO_WORK_ROOT
        with self.assertRaises(el.LeaseError) as ctx:
            self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(ctx.exception.error_code, "git_staging_missing")
        self.assertIn("work_root", str(ctx.exception))
        self.assertIn("work_writable", str(ctx.exception))

    def test_takeover_staging_missing_is_backfilled_then_rechecked(self):
        cred_dir = self.base / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        (cred_dir / "git-credentials").write_text(
            "https://sentinel-user:sentinel-pass@github.com\n"
        )
        rec = self.mgr.create("primary", async_=False)
        self.rt.staging_stdout = STAGING_MISSING
        self.rt.staging_after_gitcred = True
        self.rt.execs.clear()
        summary = self.mgr.ensure_lease_staging(rec["id"])
        codes = [e["code"] for e in self.rt.execs]
        audits = [i for i, c in enumerate(codes) if "__LEASE_STAGING__" in c]
        cred_idx = next(i for i, c in enumerate(codes) if "__GITCRED__" in c)
        self.assertEqual(len(audits), 2, "补齐前后各审计一次")
        self.assertLess(audits[0], cred_idx)
        self.assertLess(cred_idx, audits[1])
        self.assertIn("/work/gitcred-stage/.git-credentials", codes[cred_idx])
        self.assertEqual(summary["ls_remote_rc"], 0)
        self.assertNotIn("sentinel-pass", json.dumps(summary, ensure_ascii=False))

    def test_takeover_staging_missing_without_backfill_raises(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.staging_stdout = STAGING_MISSING
        with self.assertRaises(el.LeaseError) as ctx:
            self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(ctx.exception.error_code, "git_staging_missing")
        self.assertIn("ls_remote_rc=128", str(ctx.exception))
        self.assertIn(rec["id"], str(ctx.exception))
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_ACTIVE)

    def test_takeover_staging_audit_without_marker_fails_closed(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.staging_stdout = ""
        with self.assertRaises(el.LeaseError) as ctx:
            self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(ctx.exception.error_code, "git_staging_audit_failed")

    def test_takeover_staging_unknown_lease_raises(self):
        with self.assertRaises(el.LeaseNotFound):
            self.mgr.ensure_lease_staging("0" * 12)

    def test_normal_bootstrap_does_not_run_takeover_staging_gate(self):
        # 32bf479 已验证的正常路径不得被本 gate 改动：bootstrap cell 仍在，
        # 且不得出现接管审计代码。
        rec = self.mgr.create("primary", async_=False)
        codes = [e["code"] for e in self.rt.execs]
        self.assertTrue(any("__BRIDGE_BOOTSTRAP__" in c for c in codes))
        self.assertFalse(any("__LEASE_STAGING__" in c for c in codes))
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)

    def test_token_never_persisted(self):
        rec = self.mgr.create("primary", async_=False)
        blob = json.dumps(rec, ensure_ascii=False)
        self.assertNotIn(TOKEN, blob)
        self.assertNotIn(RELAY_TOKEN, blob)
        self.assertNotIn(PROXY_TOKEN, blob)
        self.assertNotIn(TOKEN, self.store.path.read_text())
        self.assertNotIn(RELAY_TOKEN, self.store.path.read_text())
        self.assertNotIn(PROXY_TOKEN, self.store.path.read_text())

    # —— 停止 ——

    def test_stop_kills_remote_but_does_not_unassign_by_default(self):
        rec = self.mgr.create("primary", async_=False)
        out = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(out["status"], el.LEASE_STOPPED)
        self.assertIn("SIGTERM", self.rt.execs[-1]["code"])
        self.assertIn("pgrep", self.rt.execs[-1]["code"])
        self.assertTrue(self.rt.keepalives[0].is_set())
        self.assertEqual(self.rt.unassigns, [], "默认不 unassign（避免 412/惩罚态）")

    def test_stop_force_unassign_calls_runtime(self):
        rec = self.mgr.create("primary", async_=False)
        self.mgr.stop(rec["id"], force_unassign=True, async_=False)
        self.assertEqual(self.rt.unassigns, [(TOKEN, "m-s-test")])

    def test_stop_terminal_is_idempotent(self):
        rec = self.mgr.create("primary", async_=False)
        self.mgr.stop(rec["id"], async_=False)
        again = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(again["status"], el.LEASE_STOPPED)

    def test_stop_during_bootstrap_does_not_resurrect_lease(self):
        self.rt.exec_gate = threading.Event()
        rec = self.mgr.create("primary")  # async bootstrap
        self.assertTrue(self.rt.bootstrap_started.wait(5), "bootstrap 没有开始")
        self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_STOPPED)
        # 放行 bootstrap；它必须在取消事件上退出，不能把状态写回 active。
        self.rt.exec_gate.set()
        deadline = time.time() + 5
        while time.time() < deadline:
            # 等 bootstrap 线程走完 finally
            if not any(
                t.name == "lease-_bootstrap" and t.is_alive() for t in threading.enumerate()
            ):
                break
            time.sleep(0.01)
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_STOPPED)
        self.assertIn("SIGTERM", self.rt.execs[-1]["code"], "启动后取消必须补杀远端 serve")

    def test_stop_with_replaced_runtime_unassigns_fresh_runtime(self):
        rec = self._seed()
        self.rt.endpoint = "m-s-other"
        out = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(out["status"], el.LEASE_STOPPED)
        self.assertEqual(
            self.rt.unassigns,
            [(TOKEN, "m-s-other")],
            "为停止而新分配的 runtime 必须释放，不能留孤儿",
        )

    def test_force_unassign_works_for_failed_lease(self):
        self.rt.exec_rc = 1
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        out = self.mgr.stop(rec["id"], force_unassign=True, async_=False)
        self.assertEqual(
            self.rt.unassigns,
            [(TOKEN, "m-s-test")],
            "failed 租约的 force_unassign 不能被终态早退吞掉",
        )
        self.assertTrue(out.get("unassigned"))

    def test_concurrent_stop_only_one_worker(self):
        rec = self.mgr.create("primary", async_=False)
        barrier = threading.Barrier(2)

        def worker():
            barrier.wait(5)
            self.mgr.stop(rec["id"], force_unassign=True, async_=False)

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5)
        kills = [e for e in self.rt.execs if "__BRIDGE_KILLED__" in e["code"]]
        self.assertEqual(len(kills), 1, "重复 stop 不能重复杀进程")
        self.assertEqual(self.rt.unassigns, [(TOKEN, "m-s-test")])

    def test_get_unknown_raises_not_found(self):
        with self.assertRaises(el.LeaseNotFound):
            self.mgr.get("000000000000")

    # —— 恢复 ——

    def _seed(self, **overrides):
        now = time.time()
        rec = {
            "id": "aabbccddeeff",
            "account": "primary",
            "status": el.LEASE_ACTIVE,
            "accelerator": "CPU",
            "name": "colab",
            "created": now - 60,
            "updated": now - 60,
            "started": now - 60,
            "finished": None,
            "expires_at": now + 3600,
            "endpoint": "m-s-test",
            "pid": 4242,
            "log": "/tmp/bridge-serve.log",
            "bridge_sha256": "deadbeef",
            "pi_version": "1.8.0",
            "node_version": "22.23.4",
            "error": None,
            "reason": None,
            "recovered": False,
            "last_probe_at": None,
        }
        rec.update(overrides)
        self.store.add_lease(rec)
        return rec

    def test_restore_active_same_runtime_probes_and_recovers(self):
        rec = self._seed()
        self.mgr.restore()
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertTrue(out["recovered"])
        # P0-3：恢复走只读 GET，不再 allocate 新建。
        self.assertEqual(self.rt.allocate_calls, [])
        tok, acc, nbh, want = self.rt.alloc_existing_calls[0]
        self.assertEqual((tok, acc), (TOKEN, ""))
        self.assertEqual(nbh, el.notebook_hash_for("primary", "colab"))
        self.assertEqual(want, "m-s-test")
        self.assertEqual(len(self.rt.keepalives), 1)

    def test_restore_endpoint_changed_marks_lost(self):
        rec = self._seed()
        self.rt.endpoint = "m-s-other"
        self.mgr.restore()
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertIn("endpoint", out["error"])
        self.assertEqual(self.mgr.holding_slugs(), set())
        # P0-3 核心断言：endpoint 不一致时**没有任何 create 路径**被走到。
        self.assertEqual(self.rt.allocate_calls, [], "恢复不允许 POST allocate 新建 runtime")
        self.assertEqual(len(self.rt.sessions), 0, "恢复失败不应新建 kernel")
        self.assertEqual(self.rt.unassigns, [], "没有新建就不该 unassign")

    def test_recover_without_existing_assignment_marks_lost_no_create(self):
        rec = self._seed()
        self.rt.alloc_existing = {}  # assignments 里没有这个 endpoint
        self.mgr.restore()
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(self.rt.allocate_calls, [])
        self.assertEqual(len(self.rt.sessions), 0)
        self.assertIn("endpoint", out["error"])

    def test_restore_dead_serve_marks_lost(self):
        rec = self._seed()
        self.rt.probe_stdout = PROBE_DEAD
        self.mgr.restore()
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_LOST)
        self.assertTrue(self.rt.keepalives[0].is_set())

    def test_restore_starting_is_lost(self):
        rec = self._seed(status=el.LEASE_STARTING)
        self.mgr.restore()
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_LOST)

    def test_start_does_not_block_on_restore(self):
        rec = self._seed()
        self.rt.gate = threading.Event()
        t0 = time.time()
        self.mgr.start()
        self.assertLess(time.time() - t0, 0.5, "admin 启动不能被 Colab allocate 阻塞")
        self.rt.gate.set()
        deadline = time.time() + 5
        out = None
        while time.time() < deadline:
            out = self.mgr.get(rec["id"])
            if out.get("recovered"):
                break
            time.sleep(0.01)
        self.assertTrue(out and out.get("recovered"))

    def test_restore_stopping_finishes_stop(self):
        rec = self._seed(status=el.LEASE_STOPPING)
        self.mgr.restore()
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_STOPPED)

    def test_recover_stops_old_keepalive(self):
        rec = self.mgr.create("primary", async_=False)
        old_keepalive = self.rt.keepalives[0]
        self.assertFalse(old_keepalive.is_set())
        self.mgr._recover(self.mgr.get(rec["id"]))
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_ACTIVE)
        self.assertTrue(old_keepalive.is_set(), "恢复后旧 keepalive 不能继续给旧 runtime 续命")
        self.assertEqual(len(self.rt.keepalives), 2)
        self.assertFalse(self.rt.keepalives[1].is_set())

    # —— 接棒 / 排空（pool 与 warm 的差异） ——

    def test_promote_rejects_non_warm_pool_but_allows_pool_takeover(self):
        active = self.mgr.create("primary", async_=False)
        with self.assertRaises(el.LeaseBadState) as ctx:
            self.mgr.promote(active["id"])
        self.assertEqual(ctx.exception.error_code, "lease_bad_state")
        self.assertEqual(self.mgr.get(active["id"])["role"], "active")

        # pool→active 是接管路径：active 死亡且无 warm 就绪时，plan 会
        # 挑健康的池租约直接提升（见 rotation._pick_pool_takeover）。
        pool = self.mgr.create("secondary", name="colab-pool", role="pool", async_=False)
        out = self.mgr.promote(pool["id"])
        self.assertEqual(out["role"], "active")
        self.assertFalse(out["draining"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE)

    def test_promote_warm_still_hands_off(self):
        warm = self.mgr.create("secondary", name="colab-b", role="warm", async_=False)
        out = self.mgr.promote(warm["id"])
        self.assertEqual(out["role"], "active")
        self.assertFalse(out["draining"])

    def test_pool_draining_and_stop_are_role_agnostic(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        rec = self.mgr.create("primary", role="pool", async_=False)

        marked = self.mgr.mark_draining(rec["id"])
        self.assertTrue(marked["draining"])
        row = json.loads(state_file.read_text())["leases"][0]
        self.assertTrue(row["draining"], "pool 的 draining 必须原样发布")

        cleared = self.mgr.clear_draining(rec["id"])
        self.assertFalse(cleared["draining"])

        stopped = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(stopped["status"], el.LEASE_STOPPED)
        self.assertIn("SIGTERM", self.rt.execs[-1]["code"])
        self.assertEqual(self.rt.unassigns, [], "pool 与其它角色一样默认不 unassign")

    # —— 占用 / TTL ——

    def test_holding_slugs_covers_active_starting_stopping(self):
        for status in (el.LEASE_ACTIVE, el.LEASE_STARTING, el.LEASE_STOPPING):
            self.store._doc = None
            self.store.path.unlink(missing_ok=True)
            self._seed(id=status[:12], account=status, status=status)
            self.assertIn(status, self.mgr.holding_slugs())
        self.store._doc = None
        self.store.path.unlink(missing_ok=True)
        self._seed(account="failed", status=el.LEASE_FAILED)
        self.assertEqual(self.mgr.holding_slugs(), set())

    def test_ttl_monitor_stops_expired_lease(self):
        self._seed(expires_at=time.time() - 1)
        # 绕过 restore：直接起监控线程，避免把已过期租约恢复成 active。
        t = threading.Thread(target=self.mgr._monitor_loop, daemon=True)
        t.start()
        deadline = time.time() + 5
        rec = self.store.find_lease("aabbccddeeff")
        while time.time() < deadline:
            rec = self.store.find_lease("aabbccddeeff")
            if rec["status"] == el.LEASE_STOPPED:
                break
            time.sleep(0.01)
        self.assertEqual(rec["status"], el.LEASE_STOPPED)
        self.assertEqual(rec["reason"], "ttl")

    # —— bootstrap 内容 ——

    def test_bootstrap_default_render_keeps_blocking_disabled(self):
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("wait_for_bridge(pid)", code)
        self.assertIn("__BRIDGE_HEARTBEAT__", code)
        self.assertIn('os.environ.get("BRIDGE_BOOTSTRAP_BLOCKING", "1" if BOOTSTRAP_BLOCKING_DEFAULT else "0")', code)
        manifest = el.load_artifacts()
        baseline = el._render(el._BOOTSTRAP_TEMPLATE, {
            "BRIDGE_URL": self.cfg.bridge_url,
            "BRIDGE_SHA": self.cfg.bridge_sha256,
            "BRIDGE_BIN": self.cfg.bridge_install_path,
            "RELAY": self.cfg.relay_url,
            "NAME": self.cfg.name,
            "ROOTS": self.cfg.roots,
            "MAX_JOBS": self.cfg.max_jobs,
            "MAX_SESSIONS": self.cfg.max_sessions,
            "SESSION_MEM_MB": self.cfg.session_mem_mb,
            "SESSION_IDLE": self.cfg.session_idle,
            "TIMEOUT": self.cfg.timeout,
            "DETACH_GRACE": self.cfg.detach_grace,
            "SUSPEND_TTL": self.cfg.suspend_ttl,
            "LOG": self.cfg.log_path,
            "PIDFILE": self.cfg.pid_path,
            "RELAY_TOKEN": RELAY_TOKEN,
            "PI_PACKAGE": self.cfg.pi_package,
            "PI_ENABLED": bool(self.cfg.pi_enabled),
            "PI_VERSION": el._pi_version_from_package(self.cfg.pi_package),
            "CODEX_ACP_PACKAGE": self.cfg.codex_package,
            "CODEX_ENABLED": bool(self.cfg.codex_enabled),
            "CODEX_ACP_VERSION": el._codex_version_from_package(self.cfg.codex_package),
            # Go 工具链占位符（EXECUTOR-GO-TOOLCHAIN-1808）：与 build_bootstrap 同值。
            "GO_VERSION": self.cfg.go_version,
            "GO_ENABLED": bool(self.cfg.go_enabled),
            "GO_SHA256_AMD64": self.cfg.go_sha256_amd64,
            "GO_SHA256_ARM64": self.cfg.go_sha256_arm64,
            "ARTIFACT_CACHE": manifest["cache_dir"],
            "ARTIFACT_MANIFEST": manifest["manifest_path"],
            "ARTIFACTS": manifest["artifacts"],
            "LINKS": manifest.get("links") or [],
            "REAP_ENFORCE": bool(self.cfg.reap_enforce),
            "REAP_MIN_AGE": int(self.cfg.reap_min_age_s),
            "OKX_LANE_TTL_S": int(self.cfg.okx_lane_ttl_s),
            # capability 模式默认关：新占位符默认 False，旧 staging 路径不变。
            "GIT_CRED_CAPABILITY": False,
            "BRIDGE_CRED_URL": el.gitcred_capability.resolve_cred_url(),
            **el._executor_render_values(self.cfg),
            "RUNTIME_ID": "",
            "LEASE_EXPIRES": 0,
            "ACCELERATOR": self.cfg.display_accelerator,
        })
        self.assertTrue(code.startswith(baseline))
        self.assertIn("BOOTSTRAP_BLOCKING_DEFAULT = False", code)

    def test_bootstrap_blocking_render_contains_wait_and_uses_long_timeout(self):
        cfg = el.LeaseConfig(bootstrap_blocking=True, bootstrap_timeout_s=60)
        code = el.build_bootstrap(cfg, RELAY_TOKEN)
        compile(code, "<blocking-bootstrap>", "exec")
        self.assertIn("wait_for_bridge(pid)", code)
        self.assertIn("__BRIDGE_HEARTBEAT__", code)
        self.assertIn("__BRIDGE_EXIT__", code)
        self.assertIn('os.environ.get("BRIDGE_BOOTSTRAP_BLOCKING"', code)
        self.assertEqual(
            max(cfg.bootstrap_timeout_s, cfg.bootstrap_blocking_timeout_s),
            13 * 3600,
        )

    def test_blocking_wait_exits_nonzero_after_pid_death_and_prints_heartbeat(self):
        class FakeOS:
            def __init__(self):
                self.calls = 0
            def kill(self, pid, sig):
                self.calls += 1
                if self.calls >= 3:
                    raise ProcessLookupError(pid)

        class FakeTime:
            @staticmethod
            def sleep(seconds):
                self.assertEqual(seconds, 30)
            @staticmethod
            def strftime(fmt, value):
                return "2026-12-05T12:34:56Z"
            @staticmethod
            def gmtime():
                return object()

        with tempfile.NamedTemporaryFile(mode="w", delete=False) as log:
            log.write("serve failed\n")
            log_path = log.name
        self.addCleanup(lambda: os.unlink(log_path))
        fake_os = FakeOS()
        fake_os.environ = {}
        ns = {"os": fake_os, "time": FakeTime(), "LOG": log_path}
        suffix = el._render(
            el._BLOCKING_BOOTSTRAP_SUFFIX,
            {"BOOTSTRAP_BLOCKING_DEFAULT": True},
        ).replace("\nwait_for_bridge(pid)\n", "\n")
        exec(compile(suffix, "<blocking-suffix>", "exec"), ns)
        with mock.patch("builtins.print") as printed:
            with self.assertRaises(SystemExit) as ctx:
                ns["wait_for_bridge"](4242)
        self.assertEqual(ctx.exception.code, 2)
        lines = [str(c) for c in printed.call_args_list]
        self.assertTrue(any("__BRIDGE_HEARTBEAT__" in line and "pid=4242" in line for line in lines))
        self.assertTrue(any("__BRIDGE_EXIT__" in line and "serve failed" in line for line in lines))

    def test_restart_serve_timeout_capped_even_when_blocking(self):
        # 3701 KA-AB-FAIL 修复：_restart_serve 同步跑在 monitor 线程上，
        # 阻塞开时也必须封顶（旧实现拉到 13h 把 monitor 冻了 3390s），且
        # 重启 cell 不得带等待段（带等待段要等新 serve 再次死亡才返回）。
        # timeout = min(restart_serve_timeout_s, bootstrap_timeout_s) 且
        # clamp [1,300]；重启后探活通过、状态字段落 succeeded。
        rec = self.mgr.create("primary", async_=False)
        live = dict(self.mgr._live[rec["id"]])
        boots = lambda: [
            e for e in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in e["code"]
        ]
        self.assertEqual(len(boots()), 1)
        self.assertTrue(
            self.mgr._restart_serve(rec["id"], self.mgr.get(rec["id"]), live, TOKEN)
        )
        self.assertEqual(boots()[-1]["timeout"], 300, "默认关仍是旧 300s 封顶")
        after = self.mgr.get(rec["id"])
        self.assertEqual(after.get("restart_serve_state"), "succeeded")
        self.assertEqual(after.get("restart_serve_timeout_s"), 300)
        self.assertIsNotNone(after.get("restart_serve_started_at"))
        self.assertGreaterEqual(
            after.get("restart_serve_finished_at"), after.get("restart_serve_started_at")
        )
        self.assertIsNone(after.get("restart_serve_error"))
        self.cfg.bootstrap_blocking = True
        self.cfg.bootstrap_timeout_s = 60
        self.assertTrue(
            self.mgr._restart_serve(rec["id"], self.mgr.get(rec["id"]), live, TOKEN)
        )
        self.assertEqual(
            boots()[-1]["timeout"],
            60,
            "阻塞开时同样封顶：min(restart_serve_timeout_s=300, bootstrap_timeout_s=60)，绝不拉到 13h",
        )
        self.assertNotIn("wait_for_bridge", boots()[-1]["code"])
        self.assertNotIn("__BRIDGE_HEARTBEAT__", boots()[-1]["code"])

    def test_bootstrap_blocking_two_stage_active_before_wait_same_kernel(self):
        # F3：阻塞配置下 _bootstrap 两阶段——首 cell 只启动 serve 并返回
        # （不含等待段），先完成 rc/marker 检查与 STARTING->ACTIVE，再以
        # 同一 live kernel 发独立 wait cell；wait cell 以 SystemExit(2)
        # 语义的 rc=2 返回也不得把已 ACTIVE 的租约拖回失败。
        self.cfg.bootstrap_blocking = True
        self.cfg.bootstrap_timeout_s = 60
        calls: list[dict] = []

        def fake_execute(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            if "__GITCRED__" in code:  # create() 的凭据预同步，不是 bootstrap cell
                return OK_STDOUT, "", 0
            kind = "wait" if "__BRIDGE_HEARTBEAT__" in code else "bootstrap"
            calls.append(
                {
                    "kind": kind,
                    "kernel_id": kernel_id,
                    "code": code,
                    "timeout": timeout,
                    "statuses": {
                        r["id"]: r["status"] for r in self.store.leases()
                    },
                }
            )
            if kind == "wait":
                return "__BRIDGE_EXIT__ pid=4242 log_tail=serve failed\n", "", 2
            return OK_STDOUT, "", 0

        self.mgr.execute_code = fake_execute
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        self.assertEqual([c["kind"] for c in calls], ["bootstrap", "wait"])
        first, wait = calls
        self.assertNotIn("wait_for_bridge(pid)", first["code"])
        self.assertNotIn("__BRIDGE_HEARTBEAT__", first["code"])
        self.assertEqual(first["timeout"], 60, "首阶段只是启 serve，用普通 bootstrap 超时")
        self.assertEqual(list(first["statuses"].values()), [el.LEASE_STARTING])
        compile(wait["code"], "<blocking-wait>", "exec")
        self.assertIn("wait_for_bridge(pid)", wait["code"])
        self.assertIn("pid = 4242", wait["code"])
        self.assertEqual(wait["kernel_id"], first["kernel_id"], "wait cell 必须用同一 live kernel")
        self.assertGreaterEqual(wait["timeout"], 13 * 3600)
        self.assertEqual(
            wait["statuses"][rec["id"]],
            el.LEASE_ACTIVE,
            "ACTIVE 迁移必须先于 wait cell 调度",
        )

    def test_bootstrap_uses_env_for_token_and_symlinks_node(self):
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("BRIDGE_TOKEN", code)
        self.assertIn("/tools/node/bin", code)
        self.assertIn("node --version", code)
        self.assertIn("start_new_session=True", code)
        self.assertIn("pkill", code)
        self.assertIn("nvidia-smi", code, "bootstrap 必须拒绝复用 GPU runtime")
        # relay token 只出现在环境赋值里，不作为命令行参数；避免 ps 泄漏。
        self.assertIn('env["BRIDGE_TOKEN"] = RELAY_TOKEN', code)
        self.assertNotIn(RELAY_TOKEN + '", "-connect"', code)
        self.assertNotIn('"-connect", RELAY_TOKEN', code)
        # Colab OAuth token 根本不需要进 kernel。
        self.assertNotIn(TOKEN, code)
        # Cloudflare 会 403 默认的 Python-urllib UA（error 1010），下载必须带 UA。
        self.assertNotIn("urlretrieve", code)
        self.assertIn("bridge-executor/2.0", code)
        self.assertIn("User-Agent", code)

    def test_bootstrap_injects_suspend_ttl(self):
        # Colab 执行端的冻结保活时长默认 2h（7200s），过夜停放少走冷恢复；
        # 必须作为显式旗标注入，不能依赖 bridge 二进制里的默认值。
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("SUSPEND_TTL = '2h'", code)
        self.assertIn('"-session-suspend-ttl", suspend_ttl', code)
        # 远端 env 仍可覆盖控制面默认值（显式旗标不能把 env 关死）。
        self.assertIn('os.environ.get("BRIDGE_SESSION_SUSPEND_TTL") or SUSPEND_TTL', code)
        # 仍可用 LeaseConfig 覆盖（控制面 --lease-suspend-ttl / env）。
        cfg = el.LeaseConfig(suspend_ttl="45m")
        self.assertIn("SUSPEND_TTL = '45m'", el.build_bootstrap(cfg, RELAY_TOKEN))

    def test_bootstrap_carries_runtime_lease_metadata(self):
        code = el.build_bootstrap(
            self.cfg, RELAY_TOKEN, lease_id="lease-abc", expires_at=1795299999
        )
        # 执行端 /v1/health 会自报这些值；调度器据此做临期排空/affinity 隔离。
        for key in (
            "BRIDGE_RUNTIME_KIND",
            "BRIDGE_RUNTIME_ID",
            "BRIDGE_LEASE_STATUS",
            "BRIDGE_LEASE_EXPIRES_AT",
            "BRIDGE_ACCELERATOR",
        ):
            self.assertIn(key, code)
        self.assertIn("lease-abc", code)
        self.assertIn("1795299999", code)
        # Colab 没有 /work，而 path_map 默认指向它：bootstrap 必须先建目录。
        self.assertIn("ensure_roots()", code)
        self.assertIn("os.makedirs(root", code)

    def test_bootstrap_is_valid_python_and_has_artifact_cache(self):
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        # 模板是拼出来的，语法错误只有在 Colab 里才会炸；本地先编译一遍。
        compile(code, "<bootstrap>", "exec")
        self.assertIn("ARTIFACT_CACHE", code)
        self.assertIn("ARTIFACT_MANIFEST", code)
        self.assertIn("claude-agent-acp", code)
        self.assertIn("pi-acpinator", code)
        self.assertIn("e6928844daee05acadb941e2601fe6dcef11b63e0b2db6a4a60268b176b6ac70", code)
        self.assertIn("766cba2aa9fc7c08075b0fcf78a14c5a3ea3f7ca5987b2c1c486ca6e5575f310", code)
        # 与 bridge 的 artifact 缓存共用同一目录/布局（sha256/<sha>）。
        self.assertIn("/work/.cache/bridge/artifacts", code)
        self.assertIn('os.path.join(ARTIFACT_CACHE, "sha256"', code)
        self.assertIn("sha256_file", code)
        # 只按清单点名的成员落盘，不能用 extractall（路径穿越）。
        self.assertIn("_install_tar", code)
        self.assertNotIn("extractall(", code)
        # 下载必须带 UA（Cloudflare 1010）。
        self.assertIn("bridge-executor/2.0", code)
        # lease 自己的临时物要有 TTL 回收；Colab 侧没有本地 reaper。
        self.assertIn("cleanup_stale", code)
        self.assertIn("/tmp/.acp-env", code)
        self.assertIn("_cacache/tmp", code)
        # 孤儿 adapter 回收：默认 observe（enforce=False），只认 PPID=1 的已知进程。
        self.assertIn("reap_orphans", code)
        self.assertIn("__BRIDGE_REAP__", code)
        self.assertIn("REAP_ENFORCE = False", code)
        self.assertIn("/proc/%d/stat", code)
        self.assertIn("claude-agent-acp", code)
        # path_map 兼容链接：/home/collin/bridge -> /work/bridge 不再手建。
        self.assertIn("ensure_links", code)
        self.assertIn("__BRIDGE_LINKS__", code)
        self.assertIn("/home/collin/bridge", code)
        self.assertIn("/work/bridge", code)

    def test_reap_can_be_enforced(self):
        self.cfg.reap_enforce = True
        self.cfg.reap_min_age_s = 120
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("REAP_ENFORCE = True", code)
        self.assertIn("REAP_MIN_AGE = 120", code)
        compile(code, "<bootstrap>", "exec")

    def test_bootstrap_skips_npm_when_pi_version_matches(self):
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("PI_VERSION", code)
        self.assertIn('"cached:" + have', code)
        self.assertIn("env -i PATH=/usr/local/bin", code)

    def test_artifacts_can_be_disabled(self):
        self.cfg.artifacts_enabled = False
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn("ARTIFACTS = []", code)
        self.assertNotIn("e6928844", code)
        self.assertNotIn("766cba2a", code)

    def test_load_artifacts_missing_is_empty(self):
        doc = el.load_artifacts(str(self.base / "missing.json"))
        self.assertEqual(doc["artifacts"], [])
        self.assertEqual(doc["cache_dir"], el.DEFAULT_ARTIFACT_CACHE)

    def test_pi_version_from_package(self):
        self.assertEqual(
            el._pi_version_from_package("@earendil-works/pi-coding-agent@1.8.0"), "1.8.0"
        )
        self.assertEqual(el._pi_version_from_package("pi"), "")

    def test_publishes_public_lease_state_without_tokens(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        rec = self.mgr.create("primary", async_=False)
        doc = json.loads(state_file.read_text())
        rows = doc["leases"]
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["backend"], "colab")
        self.assertEqual(row["id"], rec["id"])
        self.assertEqual(row["status"], el.LEASE_ACTIVE)
        self.assertEqual(row["accelerator"], "CPU")
        self.assertTrue(row["expires_at"] > time.time())
        for key in ("expires_at", "started", "updated"):
            self.assertIsInstance(row[key], int, f"{key} 必须是 int，bridge 按 int64 解析")
        self.assertIsInstance(doc["updated"], int)
        raw = state_file.read_text()
        for secret in (TOKEN, RELAY_TOKEN, PROXY_TOKEN):
            self.assertNotIn(secret, raw)
        self.assertEqual(state_file.stat().st_mode & 0o777, 0o600)

    def test_publish_follows_stop_state(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        rec = self.mgr.create("primary", async_=False)
        self.mgr.stop(rec["id"], async_=False)
        doc = json.loads(state_file.read_text())
        self.assertEqual(doc["leases"][0]["status"], el.LEASE_STOPPED)

    def test_probe_success_refreshes_last_probe(self):
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.mgr._probe_active(rec, time.time() + 1000)
        rec2 = self.mgr.get(rec["id"])
        self.assertEqual(rec2["status"], el.LEASE_ACTIVE)
        self.assertEqual(rec2.get("probe_failures"), 0)
        self.assertTrue(rec2.get("last_probe_at"))

    def test_probe_failures_recover_then_mark_lost(self):
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_DEAD
        # 第 1 次只记失败，不立刻判死（给瞬时抖动留窗口）。
        self.mgr._probe_active(rec, time.time() + 1000)
        mid = self.mgr.get(rec["id"])
        self.assertEqual(mid["status"], el.LEASE_ACTIVE)
        self.assertEqual(mid.get("probe_failures"), 1)
        self.assertFalse(mid.get("degraded"))
        # 第 2 次失败标记 degraded（bridge 停接新会话），同时原地重启 serve；
        # FakeRuntime 里 serve 仍死，重启失败，继续计数。
        self.mgr._probe_active(mid, time.time() + 2000)
        mid2 = self.mgr.get(rec["id"])
        self.assertEqual(mid2["status"], el.LEASE_ACTIVE)
        self.assertEqual(mid2.get("probe_failures"), 2)
        self.assertTrue(mid2.get("degraded"))
        # 第 3 次失败仍只计数，不恢复。
        self.mgr._probe_active(mid2, time.time() + 3000)
        mid3 = self.mgr.get(rec["id"])
        self.assertEqual(mid3["status"], el.LEASE_ACTIVE)
        self.assertEqual(mid3.get("probe_failures"), 3)
        self.assertTrue(mid3.get("degraded"))
        # 第 4 次失败后做完整恢复；恢复探活仍死 -> lost，并发布给调度器。
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        self.mgr._probe_active(mid3, time.time() + 4000)
        final = self.mgr.get(rec["id"])
        self.assertEqual(final["status"], el.LEASE_LOST)
        self.assertEqual(final.get("lost_reason"), "probe_failed_4x")
        doc = json.loads(state_file.read_text())
        self.assertEqual(doc["leases"][0]["status"], el.LEASE_LOST)
        self.assertEqual(doc["leases"][0]["lost_reason"], "probe_failed_4x")
        self.assertEqual(doc["leases"][0]["probe_failures"], 4)
        self.assertGreater(float(doc["leases"][0]["reclaimed_at"]), 0)
        self.assertEqual(doc["leases"][0]["reclaim_reason"], "probe_failed_4x")
        self.assertTrue(final.get("successor_needed"))
        self.assertGreater(float(final.get("successor_since") or 0), 0)

    def test_probe_degraded_restart_serve_recovers(self):
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_DEAD
        self.rt.restart_fixes_serve = True
        self.mgr._probe_active(rec, time.time() + 1000)
        mid = self.mgr.get(rec["id"])
        self.assertEqual(mid.get("probe_failures"), 1)
        self.assertFalse(mid.get("degraded"))
        # 第 2 次失败标记 degraded 并原地重启 serve；重启后探活通过，清零。
        self.mgr._probe_active(mid, time.time() + 2000)
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("probe_failures"), 0)
        self.assertFalse(out.get("degraded"))
        self.assertIsNone(out.get("error"))
        boots = [e for e in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in e["code"]]
        self.assertEqual(len(boots), 2, "degraded 时应原地重跑一次 bootstrap（1 创建 + 1 重启）")

    def test_probe_once_queued_error_is_not_runtime_alive(self):
        # 3701：探活 cell 排在 wait cell 后超时（"Timed out waiting for
        # kernel execution"）时 kernel 通路根本没执行过，不能误判成
        # 「kernel 通、serve 死」去触发同 kernel 重启；普通 rc!=0 仍是
        # runtime_alive（serve 死、原地重启的合法入口不变）。
        rec = self.mgr.create("primary", async_=False)
        live = dict(self.mgr._live[rec["id"]])
        queued = lambda *a, **k: ("", "Timed out waiting for kernel execution", 1)
        self.mgr.execute_code = queued
        alive, err, runtime_alive = self.mgr._probe_once(
            live.get("proxy_url") or "", live.get("proxy_token") or "",
            live.get("kernel_id") or "", TOKEN, live.get("endpoint") or "",
        )
        self.assertFalse(alive)
        self.assertIn("waiting for kernel execution", err)
        self.assertFalse(runtime_alive)
        dead = lambda *a, **k: ("", "serve process gone", 1)
        self.mgr.execute_code = dead
        alive, err, runtime_alive = self.mgr._probe_once(
            live.get("proxy_url") or "", live.get("proxy_token") or "",
            live.get("kernel_id") or "", TOKEN, live.get("endpoint") or "",
        )
        self.assertFalse(alive)
        self.assertTrue(runtime_alive)

    def test_restart_serve_bounded_when_bootstrap_cell_queued(self):
        # 冻结复现（假队列）：bootstrap cell 排在 wait cell 后挂住不返回
        # （execute_code 的 timeout 参数被假实现无视，正是 3701 的情形）。
        # _restart_serve 必须靠本地 deadline 有界返回 False、落 timeout
        # 状态、且不再发探活 cell。此前实现同步阻塞在 execute_code 里，
        # 按 13h 超时涨到天荒地老（本测试若回到旧实现会等满假队列的 5s
        # 并返回 True）。
        rec = self.mgr.create("primary", async_=False)
        live = dict(self.mgr._live[rec["id"]])
        self.cfg.bootstrap_blocking = True
        self.cfg.bootstrap_timeout_s = 900
        self.cfg.restart_serve_timeout_s = 1
        gate = threading.Event()
        self.addCleanup(gate.set)
        seen: list[str] = []

        def hanging(*args, **kwargs):
            code = args[3] if len(args) > 3 else kwargs.get("code", "")
            seen.append(code)
            if "__BRIDGE_BOOTSTRAP__" in code:
                gate.wait(5)
                return OK_STDOUT, "", 0
            return PROBE_ALIVE, "", 0

        self.mgr.execute_code = hanging
        started = time.monotonic()
        done = self.mgr._restart_serve(rec["id"], self.mgr.get(rec["id"]), live, TOKEN)
        elapsed = time.monotonic() - started
        self.assertFalse(done)
        self.assertLess(elapsed, 3, "queued 重启必须有界返回，不能等假队列的 5s")
        after = self.mgr.get(rec["id"])
        self.assertEqual(after.get("restart_serve_state"), "timeout")
        self.assertEqual(after.get("restart_serve_timeout_s"), 1)
        self.assertIsNotNone(after.get("restart_serve_started_at"))
        self.assertGreaterEqual(
            after.get("restart_serve_finished_at"), after.get("restart_serve_started_at")
        )
        self.assertIn("timeout", after.get("restart_serve_error") or "")
        self.assertEqual(len(seen), 1, "超时后不应再发探活 cell")
        self.assertIn("__BRIDGE_BOOTSTRAP__", seen[0])

    def test_restart_serve_cancellation_returns_promptly(self):
        # 取消复现（假队列 + 假时钟推进）：重启在途时 stop 置位 per-lease
        # cancel 事件，_restart_serve 必须 promptly 返回 False 并落
        # cancelled 状态（旧实现全程不读 cancel、只能等 execute_code）。
        rec = self.mgr.create("primary", async_=False)
        live = dict(self.mgr._live[rec["id"]])
        self.cfg.bootstrap_blocking = True
        self.cfg.restart_serve_timeout_s = 30
        gate = threading.Event()
        self.addCleanup(gate.set)
        began = threading.Event()

        def hanging(*args, **kwargs):
            code = args[3] if len(args) > 3 else ""
            if "__BRIDGE_BOOTSTRAP__" in code:
                began.set()
                gate.wait(5)
                return OK_STDOUT, "", 0
            return PROBE_ALIVE, "", 0

        self.mgr.execute_code = hanging
        result: list[bool] = []
        worker = threading.Thread(
            target=lambda: result.append(
                self.mgr._restart_serve(rec["id"], self.mgr.get(rec["id"]), live, TOKEN)
            )
        )
        worker.start()
        self.assertTrue(began.wait(2), "重启 cell 应已在途")
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if self.mgr.get(rec["id"]).get("restart_serve_state") == "running":
                break
            time.sleep(0.01)
        self.assertEqual(self.mgr.get(rec["id"]).get("restart_serve_state"), "running")
        cancel = self.mgr._cancel_event(rec["id"])
        self.assertIsNotNone(cancel)
        cancel.set()
        worker.join(3)
        self.assertFalse(worker.is_alive(), "取消后重启调用必须 promptly 返回")
        self.assertEqual(result, [False])
        after = self.mgr.get(rec["id"])
        self.assertEqual(after.get("restart_serve_state"), "cancelled")
        self.assertGreaterEqual(
            after.get("restart_serve_finished_at"), after.get("restart_serve_started_at")
        )

    def test_probe_queued_recovers_on_new_kernel(self):
        # 离线干跑复现 3701 维护腿：旧 kernel (kernel-1) 上探活全 queued
        # 超时 → 跳过同 kernel 重启、失败计数推进到 fail_limit → _recover
        # 在新 kernel (kernel-2) 上探活成功（维护 cell 可达）、清零失败。
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(self.mgr._live[rec["id"]]["kernel_id"], "kernel-1")
        calls: list[tuple[str, str]] = []

        def fake_execute(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            calls.append((kernel_id, code))
            if "__BRIDGE_PROBE__" in code:
                if kernel_id == "kernel-1":
                    return "", "Timed out waiting for kernel execution", 1
                return PROBE_ALIVE, "", 0
            if "__BRIDGE_BOOTSTRAP__" in code:
                return OK_STDOUT, "", 0
            return "", "", 0

        self.mgr.execute_code = fake_execute
        sessions: list[tuple[str, str]] = []
        self.mgr.create_session = lambda pu, pt: (sessions.append((pu, pt)), "kernel-2")[1]
        cur = rec
        base = time.time()
        for tick in (1000, 2000, 3000, 4000):
            self.mgr._probe_active(cur, base + float(tick))
            cur = self.mgr.get(rec["id"])
            if tick == 2000:
                # degraded 时刻：不得往 queued 的旧 kernel 发重启 bootstrap
                self.assertTrue(cur.get("degraded"))
                self.assertEqual(cur.get("probe_failures"), 2)
                self.assertFalse(any("__BRIDGE_BOOTSTRAP__" in c for _, c in calls))
                self.assertIn("waiting for kernel execution", cur.get("error") or "")
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("probe_failures"), 0)
        self.assertFalse(out.get("degraded"))
        self.assertTrue(out.get("recovered"))
        self.assertEqual(self.mgr._live[rec["id"]]["kernel_id"], "kernel-2")
        self.assertTrue(any(k == "kernel-2" and "__BRIDGE_PROBE__" in c for k, c in calls))
        self.assertFalse(
            any("__BRIDGE_BOOTSTRAP__" in c for _, c in calls),
            "queued 路径全程不应在旧 kernel 上发重启 bootstrap",
        )

    def test_probe_success_clears_degraded(self):
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_DEAD
        self.mgr._probe_active(rec, time.time() + 1000)
        mid = self.mgr.get(rec["id"])
        self.mgr._probe_active(mid, time.time() + 2000)
        deg = self.mgr.get(rec["id"])
        self.assertTrue(deg.get("degraded"))
        # serve 恢复后探活通过，degraded 取消、计数清零。
        self.rt.probe_stdout = PROBE_ALIVE
        self.mgr._probe_active(deg, time.time() + 3000)
        out = self.mgr.get(rec["id"])
        self.assertEqual(out.get("probe_failures"), 0)
        self.assertFalse(out.get("degraded"))

    def test_probe_degraded_is_published(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_DEAD
        self.mgr._probe_active(rec, time.time() + 1000)
        self.mgr._probe_active(self.mgr.get(rec["id"]), time.time() + 2000)
        doc = json.loads(state_file.read_text())
        row = doc["leases"][0]
        self.assertTrue(row["degraded"])
        self.assertEqual(row["status"], el.LEASE_ACTIVE)

    # —— 到期前轮换 ——

    def test_maybe_rotate_noop_when_plenty_remaining(self):
        rec = self._seed(expires_at=time.time() + 7200)
        self.assertFalse(self.mgr.maybe_rotate(rec, time.time()))
        self.assertIsNone(self.mgr.get(rec["id"]).get("rotation"))

    def test_maybe_rotate_marks_scheduled(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        rec = self._seed(expires_at=time.time() + 1000)
        self.assertFalse(self.mgr.maybe_rotate(rec, time.time()))
        out = self.mgr.get(rec["id"])
        self.assertEqual(out.get("rotation"), "scheduled")
        doc = json.loads(state_file.read_text())
        self.assertEqual(doc["leases"][0]["rotation"], "scheduled")

    def test_maybe_rotate_switches_before_expiry(self):
        rec = self._seed(expires_at=time.time() + 100)
        self.assertTrue(self.mgr.maybe_rotate(rec, time.time()))
        deadline = time.time() + 10
        new_rec = None
        while time.time() < deadline:
            leases = self.store.leases()
            olds = [r for r in leases if r["id"] == rec["id"]]
            news = [r for r in leases if r.get("rotated_from") == rec["id"]]
            if olds and olds[0]["status"] == el.LEASE_STOPPED and news:
                new_rec = news[0]
                break
            time.sleep(0.01)
        self.assertIsNotNone(new_rec, "轮换应停旧建新")
        self.assertEqual(new_rec["rotated_from_endpoint"], "m-s-test")
        self.assertEqual(self.mgr.get(rec["id"])["reason"], "rotate")
        # 新租约 bootstrap 跑完变 active（FakeRuntime 全程假执行）。
        deadline = time.time() + 5
        while time.time() < deadline:
            if self.mgr.get(new_rec["id"])["status"] == el.LEASE_ACTIVE:
                break
            time.sleep(0.01)
        self.assertEqual(self.mgr.get(new_rec["id"])["status"], el.LEASE_ACTIVE)

    def test_maybe_rotate_skips_when_failed(self):
        rec = self._seed(expires_at=time.time() + 100, rotation="failed")
        self.assertFalse(self.mgr.maybe_rotate(rec, time.time()))
        self.assertEqual(len(self.store.leases()), 1, "失败过的轮换不再重复触发")

    # —— 工作目录同步 ——

    def test_sync_workspace_pushes_chunks(self):
        self.cfg.sync_min_age_s = 0
        self.cfg.workspace_chunk_chars = 100
        rec = self.mgr.create("primary", async_=False)
        blob = b"x" * 200  # base64 后约 268 字符 -> 3 片
        self.mgr.workspace_fetch = lambda: blob
        self.assertTrue(self.mgr.sync_workspace(rec["id"]))
        sync_execs = [e for e in self.rt.execs if "__WORKSPACE_SYNC__" in e["code"]]
        chunks = [e for e in sync_execs if "chunk" in e["code"]]
        self.assertEqual(len(chunks), 3)
        self.assertTrue(
            any("tarfile" in e["code"] and "'/work'" in e["code"] for e in sync_execs),
            "最后一步应解压到 /work",
        )
        self.assertTrue(any("init" in e["code"] for e in sync_execs))

    def test_sync_workspace_failure_does_not_break_lease(self):
        self.cfg.sync_min_age_s = 0
        rec = self.mgr.create("primary", async_=False)
        self.mgr.workspace_fetch = lambda: (_ for _ in ()).throw(RuntimeError("tar boom"))
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self.assertFalse(self.mgr.sync_workspace(rec["id"]))
        self.assertEqual(self.mgr.get(rec["id"])["status"], el.LEASE_ACTIVE)
        self.assertIn("stage=fetch", logs.output[0])
        self.assertIn("tar boom", logs.output[0])

    def test_bootstrap_spawns_workspace_sync(self):
        self.cfg.sync_workspace = True
        self.cfg.sync_min_age_s = 0
        self.mgr.workspace_fetch = lambda: b"y" * 50
        self.mgr.create("primary", async_=False)
        deadline = time.time() + 5
        done = False
        while time.time() < deadline:
            if any("__WORKSPACE_SYNC__ ok" in e["code"] for e in self.rt.execs):
                done = True
                break
            time.sleep(0.01)
        self.assertTrue(done, "bootstrap 成功后应后台同步工作目录")

    def test_sync_skips_warm_and_pool_leases(self):
        self.cfg.sync_min_age_s = 0
        warm = self.mgr.create("secondary", name="colab-b", role="warm", async_=False)
        self.mgr.workspace_fetch = lambda: b"z" * 20
        with self.assertLogs(el.logger, level="INFO") as logs:
            self.assertFalse(self.mgr.sync_workspace(warm["id"]))
        self.assertIn("workspace_sync_skip", logs.output[0])
        self.assertIn("role=warm", logs.output[0])
        self.assertFalse(any("__WORKSPACE_SYNC__" in e["code"] for e in self.rt.execs))

    def test_sync_skips_young_active_lease(self):
        self.cfg.sync_min_age_s = 900
        rec = self.mgr.create("primary", async_=False)
        self.mgr.workspace_fetch = lambda: b"z" * 20
        with self.assertLogs(el.logger, level="INFO") as logs:
            self.assertFalse(self.mgr.sync_workspace(rec["id"]))
        self.assertIn("workspace_sync_skip", logs.output[0])
        self.assertIn("age=", logs.output[0])
        self.assertFalse(any("__WORKSPACE_SYNC__" in e["code"] for e in self.rt.execs))

    def test_sync_runs_for_old_active_lease(self):
        self.cfg.sync_min_age_s = 900
        rec = self.mgr.create("primary", async_=False)
        # 把开始时间往前挪 15 分钟（模拟稳定运行后的补同步）。
        self.mgr._update_if(rec["id"], el.LEASE_ACTIVE, started=time.time() - 900)
        self.mgr.workspace_fetch = lambda: b"z" * 20
        self.assertTrue(self.mgr.sync_workspace(rec["id"]))
        self.assertTrue(any("__WORKSPACE_SYNC__ ok" in e["code"] for e in self.rt.execs))

    def test_sync_logs_progress_every_20_chunks(self):
        self.cfg.sync_min_age_s = 0
        self.cfg.workspace_chunk_chars = 8
        rec = self.mgr.create("primary", async_=False)
        self.mgr.workspace_fetch = lambda: b"x" * 256
        with self.assertLogs(el.logger, level="INFO") as logs:
            self.assertTrue(self.mgr.sync_workspace(rec["id"]))
        progress = [line for line in logs.output if "workspace_sync_progress" in line]
        self.assertTrue(progress, "上传应每 20 片打一条 workspace_sync_progress")
        self.assertIn("chunks=20", progress[0])

    # —— 可观测性 ——

    def test_restore_endpoint_changed_marks_lost_with_reason(self):
        rec = self._seed()
        self.rt.endpoint = "m-s-other"
        self.mgr.restore()
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(out.get("lost_reason"), "endpoint_changed")

    def test_restore_starting_is_lost_with_reason(self):
        rec = self._seed(status=el.LEASE_STARTING)
        self.mgr.restore()
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(out.get("lost_reason"), "restart_while_starting")

    def test_publish_includes_probe_and_lost_fields(self):
        state_file = self.base / "colab-lease.json"
        self.cfg.state_file = str(state_file)
        self.cfg.probe_interval_s = 0.001
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_DEAD
        for i in range(4):
            self.mgr._probe_active(self.mgr.get(rec["id"]), time.time() + 1000 * (i + 1))
        doc = json.loads(state_file.read_text())
        row = doc["leases"][0]
        self.assertEqual(row["status"], el.LEASE_LOST)
        self.assertEqual(row["probe_failures"], 4)
        self.assertTrue(row["last_probe_at"] > 0)
        self.assertIn("恢复失败", row["last_error"])
        self.assertEqual(row["lost_reason"], "probe_failed_4x")

    def test_lease_health_summary(self):
        import lease_health as lh

        now = 1795500000
        doc = {
            "version": 1,
            "leases": [
                {
                    "id": "old",
                    "status": "lost",
                    "updated": 100,
                    "expires_at": now - 100,
                    "lost_reason": "endpoint_changed",
                },
                {
                    "id": "new",
                    "status": "active",
                    "updated": 200,
                    "expires_at": now + 3600,
                    "degraded": True,
                    "probe_failures": 2,
                    "last_probe_at": now - 60,
                    "last_error": "探活失败：x",
                    "endpoint": "m-s-test",
                    "account": "primary",
                },
            ],
        }
        out = lh.summarize(doc, now=now)
        self.assertEqual(out["lease_id"], "new", "应取 updated 最大的租约")
        self.assertEqual(out["status"], "active")
        self.assertEqual(out["remaining_s"], 3600)
        self.assertTrue(out["degraded"])
        self.assertEqual(out["probe_failures"], 2)
        self.assertEqual(out["last_probe_at"], now - 60)
        self.assertEqual(out["last_error"], "探活失败：x")
        self.assertEqual(lh.summarize({"leases": []})["status"], "none")

    # —— 租约名 / npm 包名白名单（防 shell 注入） ——

    def test_lease_name_rejects_shell_metachars(self):
        bad = [
            "x'; id; echo '",
            "a b",
            "a/b",
            "",
            "a\nb",
            "a$b",
            "a`id`",
            "a|id",
            "a$(id)",
            "a\nb",
            "-x;id",
        ]
        for name in bad:
            with self.subTest(name=name):
                with self.assertRaises(ValueError):
                    el.LeaseConfig(name=name)

    def test_lease_name_accepts_normal_names(self):
        for name in ("colab", "colab-gpu-1", "a.b_c", "x"):
            with self.subTest(name=name):
                self.assertEqual(el.LeaseConfig(name=name).name, name)

    def test_pi_package_rejects_shell_metachars(self):
        for package in ("x; id", "x | id", "x y", "@scope/pkg@1.2.3;id"):
            with self.subTest(package=package):
                with self.assertRaises(ValueError):
                    el.LeaseConfig(pi_package=package)
        self.assertEqual(
            el.LeaseConfig(pi_package="@earendil-works/pi-coding-agent@1.8.0").pi_package,
            "@earendil-works/pi-coding-agent@1.8.0",
        )

    def test_bootstrap_kill_old_uses_list_form_pkill(self):
        self.cfg.artifacts_enabled = False
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        self.assertIn('subprocess.run(["pkill", "-f", "bridge serve .* -name " + NAME]', code)
        self.assertNotIn("pkill -f 'bridge serve", code)
        self.assertNotIn('sh("pkill', code)

    def test_bootstrap_rejects_bad_lease_name(self):
        with self.assertRaises(ValueError):
            el.build_bootstrap(el.LeaseConfig(name="bad name"), RELAY_TOKEN)

    # —— 终态租约 runtime 收敛（2026-12-12 36 条陈旧 failed）——

    def _seed_terminal(
        self,
        lease_id: str,
        *,
        status: str = el.LEASE_FAILED,
        account: str = "primary",
        endpoint: str = "m-s-old",
        created: float,
        finished: float,
        **fields,
    ) -> None:
        row = {
            "id": lease_id,
            "account": account,
            "name": "colab-a",
            "status": status,
            "role": rot.ROLE_WARM,
            "created": created,
            "started": None,
            "expires_at": created + 3600,
            "finished": finished,
            "unassigned": False,
            "endpoint": endpoint,
        }
        row.update(fields)
        self.store.add_lease(row)

    def test_terminal_converge_releases_stale_failed_lease(self):
        now = time.time()
        self._seed_terminal("L-old", created=now - 20000, finished=now - 10000)
        done = self.mgr._converge_terminal_leases(now)
        self.assertEqual(done, 1)
        self.assertEqual(self.rt.unassigns, [(TOKEN, "m-s-old")])
        rec = self.store.find_lease("L-old")
        self.assertTrue(rec["unassigned"])
        self.assertEqual(rec["release_attempts"], 1)
        self.assertGreaterEqual(rec["released_at"], now)

    def test_terminal_converge_skips_fresh_failed_lease(self):
        now = time.time()
        self._seed_terminal("L-fresh", created=now - 100, finished=now - 10)
        done = self.mgr._converge_terminal_leases(now)
        self.assertEqual(done, 0)
        self.assertEqual(self.rt.unassigns, [])
        self.assertFalse(self.store.find_lease("L-fresh").get("unassigned"))

    def test_terminal_converge_skips_account_with_live_lease(self):
        now = time.time()
        self._seed_terminal("L-old", created=now - 20000, finished=now - 10000)
        live = {
            "id": "L-live",
            "account": "primary",
            "name": "colab-a",
            "status": el.LEASE_ACTIVE,
            "role": rot.ROLE_ACTIVE,
            "created": now - 50,
            "expires_at": now + 3600,
            "finished": None,
            "unassigned": False,
            "endpoint": "m-s-new",
        }
        self.store.add_lease(live)
        done = self.mgr._converge_terminal_leases(now)
        self.assertEqual(done, 0)
        self.assertEqual(self.rt.unassigns, [], "新 holding 租约在用时绝不能 unassign")

    def test_terminal_converge_marks_no_endpoint_as_done(self):
        now = time.time()
        self._seed_terminal(
            "L-noep", created=now - 20000, finished=now - 10000, endpoint=""
        )
        done = self.mgr._converge_terminal_leases(now)
        self.assertEqual(done, 1)
        self.assertEqual(self.rt.unassigns, [])
        rec = self.store.find_lease("L-noep")
        self.assertTrue(rec["unassigned"])
        self.assertEqual(rec["release_note"], "no_endpoint")

    def test_terminal_converge_retries_with_backoff_then_abandons(self):
        now = time.time()
        self._seed_terminal("L-bad", created=now - 20000, finished=now - 10000)
        self.rt.unassign_error = RuntimeError("runtime unreachable")
        # 首次尝试：记 attempts 并按退避排下一次，但不标 unassigned。
        self.mgr._converge_terminal_leases(now)
        rec = self.store.find_lease("L-bad")
        self.assertEqual(rec["release_attempts"], 1)
        self.assertFalse(rec.get("unassigned"))
        self.assertGreater(rec["next_release_at"], now)
        self.assertIn("runtime unreachable", rec["release_error"])
        # 退避未到：同 now 再扫一次不得重复尝试。
        self.mgr._converge_terminal_leases(now)
        self.assertEqual(self.store.find_lease("L-bad")["release_attempts"], 1)
        # 每次把时间推过退避，直到达到上限后标记放弃（不再永久占号）。
        for i in range(1, el.TERMINAL_CONVERGE_MAX_ATTEMPTS + 1):
            self.mgr._converge_terminal_leases(now + i * 100000)
        rec = self.store.find_lease("L-bad")
        self.assertEqual(rec["release_attempts"], el.TERMINAL_CONVERGE_MAX_ATTEMPTS)
        self.assertTrue(rec.get("unassigned"))
        self.assertTrue(rec.get("release_abandoned"))

    def test_restore_converges_stale_failed_lease(self):
        now = time.time()
        self._seed_terminal("L-old", created=now - 20000, finished=now - 10000)
        self.mgr.restore()
        self.assertEqual(self.rt.unassigns, [(TOKEN, "m-s-old")])
        self.assertTrue(self.store.find_lease("L-old")["unassigned"])

    def test_terminal_converge_handles_lost_and_is_idempotent(self):
        """lost 走同一收敛路径；已 unassigned 的行不会被重复释放。"""
        now = time.time()
        self._seed_terminal(
            "L-lost",
            status=el.LEASE_LOST,
            created=now - 20000,
            finished=now - 10000,
        )
        self.assertEqual(self.mgr._converge_terminal_leases(now), 1)
        self.assertTrue(self.store.find_lease("L-lost")["unassigned"])
        self.assertEqual(self.mgr._converge_terminal_leases(now), 0)
        self.assertEqual(len(self.rt.unassigns), 1, "已收敛的终态行不得重复 unassign")

    def test_terminal_converge_leaves_stopped_to_unassign_after_s(self):
        """状态机边界：stopped 不归终态收敛管，仍由 plan 的 unassign_after_s 处理。"""
        now = time.time()
        self._seed_terminal(
            "L-stop",
            status=el.LEASE_STOPPED,
            created=now - 20000,
            finished=now - 10000,
        )
        self.assertEqual(self.mgr._converge_terminal_leases(now), 0)
        self.assertEqual(self.rt.unassigns, [])
        self.assertFalse(self.store.find_lease("L-stop").get("unassigned"))


class ExecuteHeartbeatTest(unittest.TestCase):
    """execute_code 心跳：按间隔触发、trivial、绝不干扰 lane/探活/monitor。

    背景：bootstrap_blocking=False 下 kernel 从第 ~3 分钟起就 idle，而上游
    Colab 按 region 回收 idle runtime（probe_failed_4x 实证 900-1200s 零
    死亡、1200-1500s 占 66%）。心跳给 kernel 周期性 trivial cell，把 idle
    窗口压到间隔（默认 600s）以内。
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            execute_heartbeat_interval_s=600.0,
            execute_heartbeat_timeout_s=30,
        )
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )
        self.lease_id = "aabbccddeeff"

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _seed_active(self, *, started_age_s: float = 60.0):
        now = time.time()
        rec = {
            "id": self.lease_id,
            "account": "primary",
            "status": el.LEASE_ACTIVE,
            "accelerator": "CPU",
            "name": "colab",
            "role": "active",
            "created": now - started_age_s - 60,
            "started": now - started_age_s,
            "updated": now - started_age_s,
            "expires_at": now + 3600,
            "endpoint": "m-s-test",
            "last_probe_at": None,
        }
        self.store.add_lease(rec)
        self.mgr._live[self.lease_id] = {
            "token": TOKEN,
            "endpoint": "m-s-test",
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "kernel_id": "kernel-1",
            "keepalive": None,
        }
        return rec

    def _heartbeat_execs(self) -> list[dict]:
        return [e for e in self.rt.execs if "lease-heartbeat" in e["code"]]

    def _wait_for(self, pred, timeout: float = 5.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if pred():
                return True
            time.sleep(0.01)
        return pred()

    def test_heartbeat_fires_after_interval_and_is_trivial(self):
        self._seed_active(started_age_s=700.0)  # 默认间隔 600s，已到期
        rec = self.mgr.get(self.lease_id)
        self.assertTrue(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        self.assertTrue(
            self._wait_for(lambda: len(self._heartbeat_execs()) >= 1),
            "到间隔后应发出一次心跳 cell",
        )
        hb = self._heartbeat_execs()[0]
        # trivial：就是一个 print marker，无状态无 IO，不携带 bootstrap/probe/同步逻辑。
        self.assertEqual(hb["code"], el.HEARTBEAT_CODE)
        self.assertLess(len(hb["code"]), 100)
        self.assertNotIn("__BRIDGE_", hb["code"])
        self.assertNotIn("__WORKSPACE_SYNC__", hb["code"])
        self.assertEqual(hb["timeout"], 30)
        # 成功后记录心跳时间与计数，租约仍是 ACTIVE。
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("heartbeats"), 1)
        self.assertEqual(out.get("heartbeat_failures"), 0)
        self.assertGreater(float(out.get("last_heartbeat_at") or 0), 0)

    def test_heartbeat_respects_interval(self):
        self._seed_active(started_age_s=599.0)  # 距默认间隔还差 1s
        rec = self.mgr.get(self.lease_id)
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        time.sleep(0.2)
        self.assertEqual(self._heartbeat_execs(), [])
        self.assertEqual(self.mgr._heartbeating, set())
        self.assertIsNone(self.mgr.get(self.lease_id).get("heartbeats"))

    def test_heartbeat_disabled_is_noop(self):
        self.cfg.execute_heartbeat = False
        self._seed_active(started_age_s=10000.0)
        rec = self.mgr.get(self.lease_id)
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        time.sleep(0.2)
        self.assertEqual(self._heartbeat_execs(), [])
        self.assertEqual(self.mgr._heartbeating, set())

    def test_heartbeat_skips_without_live_kernel(self):
        self._seed_active(started_age_s=700.0)
        # live 缺失 / kernel 缺失都不发：没有可保活的对象，探活路径自理。
        del self.mgr._live[self.lease_id]
        rec = self.mgr.get(self.lease_id)
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        self.mgr._live[self.lease_id] = {"proxy_url": "https://proxy.invalid", "kernel_id": None}
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        time.sleep(0.2)
        self.assertEqual(self._heartbeat_execs(), [])

    def test_heartbeat_failure_does_not_touch_probe_state(self):
        self.rt.exec_rc = 1
        self._seed_active(started_age_s=700.0)
        rec = self.mgr.get(self.lease_id)
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self.assertTrue(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        self.assertTrue(self._wait_for(lambda: self.mgr._heartbeating == set()))
        out = self.mgr.get(self.lease_id)
        # 心跳失败只记日志/计数：不碰探活计数、不标 degraded、不写 error。
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("heartbeats"), 1)
        self.assertEqual(out.get("heartbeat_failures"), 1)
        self.assertIsNone(out.get("probe_failures"))
        self.assertIsNone(out.get("error"))
        self.assertFalse(out.get("degraded"))
        # 失败也推进 last_heartbeat_at：防止 monitor 每 30s 重试堆满队列。
        self.assertGreater(float(out.get("last_heartbeat_at") or 0), 0)
        self.assertTrue(any("lease_heartbeat_failed" in line for line in logs.output))

    def test_heartbeat_single_flight(self):
        release = threading.Event()
        calls: list[str] = []

        def slow_exec(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            calls.append(code)
            release.wait(5)
            return "hb", "", 0

        self.mgr.execute_code = slow_exec
        self._seed_active(started_age_s=700.0)
        rec = self.mgr.get(self.lease_id)
        self.assertTrue(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        self.assertTrue(
            self._wait_for(lambda: self.mgr._heartbeating == {self.lease_id}),
            "在途心跳应登记单飞",
        )
        # 在途期间再调多次：不排第二个心跳。
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time() + 30))
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time() + 60))
        release.set()
        self.assertTrue(self._wait_for(lambda: self.mgr._heartbeating == set()))
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.mgr.get(self.lease_id).get("heartbeats"), 1)

    def test_heartbeat_does_not_block_normal_execution(self):
        """慢心跳跑在独立 worker：正常 lane cell 仍同步返回，探活状态不变。"""
        entered = threading.Event()
        release = threading.Event()
        real_exec = self.mgr.execute_code
        def gated_exec(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            if code == el.HEARTBEAT_CODE:
                entered.set()
                release.wait(5)
            return real_exec(
                proxy_url, proxy_token, kernel_id, code,
                timeout=timeout, access_token=access_token, endpoint=endpoint,
            )

        self.mgr.execute_code = gated_exec
        self._seed_active(started_age_s=700.0)
        rec = self.mgr.get(self.lease_id)
        self.assertTrue(self.mgr._maybe_execute_heartbeat(rec, time.time()))
        try:
            self.assertTrue(entered.wait(5), "心跳 worker 应已进入 execute_code")
            # 心跳在途时发一个正常 cell：不能被引擎锁串行化，也不能被认成心跳。
            start = time.monotonic()
            _out, _err, rc = self.mgr.execute_code(
                "https://proxy.invalid", PROXY_TOKEN, "kernel-1", "print('lane')",
                timeout=5, access_token=TOKEN, endpoint="m-s-test",
            )
            self.assertEqual(rc, 0)
            self.assertLess(time.monotonic() - start, 1.0)
            self.assertTrue(any(e["code"] == "print('lane')" for e in self.rt.execs))
            self.assertEqual(self._heartbeat_execs(), [])
        finally:
            release.set()
        self.assertTrue(self._wait_for(lambda: self.mgr._heartbeating == set()))
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertIsNone(out.get("probe_failures"))
        self.assertIsNone(out.get("error"))
        self.assertEqual(out.get("heartbeats"), 1)

    def test_monitor_loop_runs_heartbeat(self):
        # 全链路：monitor 线程按 cfg 间隔给 active 租约发心跳。
        self.cfg.execute_heartbeat_interval_s = 0.05
        self.cfg.monitor_interval_s = 0.02
        self._seed_active(started_age_s=10.0)
        t = threading.Thread(target=self.mgr._monitor_loop, daemon=True)
        t.start()
        try:
            self.assertTrue(
                self._wait_for(lambda: len(self._heartbeat_execs()) >= 2),
                "monitor 循环应周期性发出心跳 cell",
            )
        finally:
            self.mgr.shutdown()
            t.join(timeout=5)
        self.assertFalse(t.is_alive())
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertGreaterEqual(int(out.get("heartbeats") or 0), 2)

    def test_heartbeat_env_overrides(self):
        import config as cfg_mod

        with mock.patch.dict(
            os.environ,
            {
                "COLAB_LEASE_EXECUTE_HEARTBEAT": "0",
                "COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S": "900",
                "COLAB_LEASE_EXECUTE_HEARTBEAT_TIMEOUT_S": "45",
            },
        ):
            self.assertFalse(cfg_mod.execute_heartbeat_enabled())
            self.assertEqual(cfg_mod.execute_heartbeat_interval_s(), 900.0)
            self.assertEqual(cfg_mod.execute_heartbeat_timeout_s(), 45)
        # A/B 激进组：3min 心跳可通过同一个开关切入，默认值不变。
        with mock.patch.dict(
            os.environ, {"COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S": "180"}
        ):
            self.assertEqual(cfg_mod.execute_heartbeat_interval_s(), 180.0)
        # 缺省：开、600s、60s。
        self.assertTrue(cfg_mod.execute_heartbeat_enabled())
        self.assertEqual(cfg_mod.execute_heartbeat_interval_s(), 600.0)
        self.assertEqual(cfg_mod.execute_heartbeat_timeout_s(), 60)



class KernelDeadRetireTest(unittest.TestCase):
    """2026-12-15 inc：heartbeat/OKX sweep 连续明确 404 才退休租约。

    现场：kernel 代理已死时维护面每秒刷 ``lease_heartbeat_failed`` /
    ``okx_sweep_error``，租约却一直 ACTIVE，账号槽位被僵尸占住、rotation
    看不到 lost 也就不会补位。约束：
    - 单次 404 / 普通超时/断连绝不退休（默认 no-reclaim 契约）；
    - 连续阈值与探活 degraded 同口径（默认 2），heartbeat 与 sweep 共享；
    - 达到阈值才转 lost，写 reclaimed_at + reclaim_reason，释放槽位并标
      successor_needed；不 unassign 仍然健康的 runtime；
    - 退休后不再重试该 kernel，避免无限日志。
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            execute_heartbeat_interval_s=600.0,
            execute_heartbeat_timeout_s=30,
            okx_sweep=True,
            okx_sweep_interval_s=60.0,
        )
        self.lease_id = "aabbccddeeff"
        self.behavior: list[object] = []

        def execute(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            mode = self.behavior.pop(0) if self.behavior else ("ok" if code == el.HEARTBEAT_CODE else "sweep_ok")
            if code == el.HEARTBEAT_CODE:
                self.exec_calls.append(code)
            else:
                self.exec_calls.append(code)
            if isinstance(mode, Exception):
                raise mode
            if mode == "ok":
                return "lease-heartbeat\n", "", 0
            if mode == "sweep_ok":
                marker = okx_hygiene.SWEEP_MARKER
                return f'{marker} {{"trigger":"pressure","removed_count":0,"kept_count":0,"free_gib":30}}\n', "", 0
            if isinstance(mode, tuple):
                return mode
            raise AssertionError(f"bad test mode {mode!r}")

        self.exec_calls: list[str] = []
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=execute,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _seed_active(self, *, started_age_s: float = 700.0):
        now = time.time()
        rec = {
            "id": self.lease_id,
            "account": "primary",
            "status": el.LEASE_ACTIVE,
            "accelerator": "CPU",
            "name": "colab",
            "role": "active",
            "created": now - started_age_s - 60,
            "started": now - started_age_s,
            "updated": now - started_age_s,
            "expires_at": now + 3600,
            "endpoint": "m-s-test",
            "last_probe_at": None,
        }
        self.store.add_lease(rec)
        self.mgr._live[self.lease_id] = {
            "token": TOKEN,
            "endpoint": "m-s-test",
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "kernel_id": "kernel-1",
            "keepalive": None,
        }
        return self.mgr.get(self.lease_id)

    def _wait_for(self, pred, timeout: float = 5.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if pred():
                return True
            time.sleep(0.01)
        return pred()

    def _heartbeat(self, advance_s: float = 700.0) -> None:
        rec = self.mgr.get(self.lease_id)
        t = time.time() + advance_s
        self.assertTrue(self.mgr._maybe_execute_heartbeat(rec, t))
        self.assertTrue(
            self._wait_for(lambda: self.mgr._heartbeating == set()),
            "心跳 worker 未在超时内结束",
        )

    def _sweep(self, advance_s: float = 61.0) -> None:
        rec = self.mgr.get(self.lease_id)
        t = time.time() + advance_s
        self.assertTrue(self.mgr._maybe_okx_sweep(rec, t))
        self.assertTrue(
            self._wait_for(lambda: self.mgr._sweeping == set()),
            "sweep worker 未在超时内结束",
        )

    def test_single_404_does_not_retire(self):
        self.behavior = [(None, "execute failed: websocket 404 not found", 1)]
        self._seed_active()
        self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("heartbeat_failures"), 1)
        self.assertEqual(out.get("kernel_dead_streak"), 1)
        self.assertIsNone(out.get("lost_reason"))
        self.assertIsNone(out.get("reclaimed_at"))
        self.assertIsNone(out.get("probe_failures"), "心跳失败不得碰探活状态")

    def test_consecutive_404_retires_releases_slot_and_requests_successor(self):
        self.behavior = [
            (None, "execute failed: websocket 404 not found", 1),
            (None, "execute failed: websocket 404 not found", 1),
        ]
        self._seed_active()
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self._heartbeat()
            self.assertEqual(self.mgr.get(self.lease_id)["status"], el.LEASE_ACTIVE)
            self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertTrue(out.get("successor_needed"))
        self.assertGreater(float(out.get("successor_since") or 0), 0)
        self.assertEqual(out.get("kernel_dead_streak"), 2)
        self.assertIn("kernel_dead", str(out.get("lost_reason") or ""))
        self.assertIn("404", str(out.get("lost_reason") or ""))
        self.assertGreater(float(out.get("reclaimed_at") or 0), 0)
        self.assertEqual(out.get("reclaim_reason"), out.get("lost_reason"))
        self.assertEqual(out.get("heartbeat_failures"), 1, "第二次 strike 用已落盘证据，不再发请求")
        self.assertEqual(len(self.exec_calls), 1, "WS404 一次证据后不得重复打同一 kernel")
        self.assertEqual(self.mgr.holding_slugs(), set(), "退休后必须释放账号槽位")
        self.assertEqual(self.rt.unassigns, [], "kernel 死不代表 runtime 死，不立即 unassign")
        self.assertNotIn(self.lease_id, self.mgr._live)
        self.assertTrue(any("lease_retired_kernel_dead" in line for line in logs.output))

    def test_retired_lease_is_not_retried(self):
        self.behavior = [
            (None, "websocket 404 not found", 1),
            (None, "websocket 404 not found", 1),
        ]
        self._seed_active()
        self._heartbeat()
        self._heartbeat()
        self.assertEqual(self.mgr.get(self.lease_id)["status"], el.LEASE_LOST)
        before = len(self.exec_calls)
        rec = self.mgr.get(self.lease_id)
        self.assertFalse(self.mgr._maybe_execute_heartbeat(rec, time.time() + 100000))
        self.assertFalse(self.mgr._maybe_okx_sweep(rec, time.time() + 100000))
        time.sleep(0.1)
        self.assertEqual(len(self.exec_calls), before, "已退休租约不得再发心跳/sweep")

    def test_transient_and_generic_errors_never_retire(self):
        # 非明确 kernel 不存在证据：超时、连接关闭、普通 rc=1、普通异常。
        self.behavior = [
            (None, "execute timed out after 30s", 1),
            (None, "websocket connection closed unexpectedly", 1),
            Exception("RuntimeError: runtime temporary scheduler hiccup"),
            (None, "execute timed out after 30s", 1),
            (None, "websocket connection closed unexpectedly", 1),
        ]
        self._seed_active()
        for _ in range(5):
            self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("heartbeat_failures"), 5)
        self.assertFalse(out.get("kernel_dead_streak"))
        self.assertIsNone(out.get("reclaimed_at"))
        self.assertIsNone(out.get("probe_failures"))
        self.assertIsNone(out.get("error"))

    def test_success_resets_kernel_dead_streak(self):
        self.behavior = [
            (None, "websocket 404 not found", 1),
            "ok",
        ]
        self._seed_active()
        self._heartbeat()
        self.assertEqual(self.mgr.get(self.lease_id).get("kernel_dead_streak"), 1)
        # 明确成功（例如探活/外部成功证据）可清掉 pending 证据，随后恢复常规心跳。
        self.mgr._note_kernel_alive(self.lease_id, source="probe")
        self.assertEqual(self.mgr.get(self.lease_id).get("kernel_dead_streak"), 0)
        self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("kernel_dead_streak"), 0)
        self.assertEqual(len(self.exec_calls), 2)
        self.assertIsNone(out.get("reclaimed_at"))

    def test_sweep_ws404_logs_once_and_retires_from_persisted_evidence(self):
        # 现场 okx_sweep_error 同租约刷两次（2/2 strike 各打一次 WS404）。
        # 新约束：同租约只发一次请求，第二次用已落盘 404 证据退休。
        self.behavior = [Exception("websocket 404 not found")]
        self._seed_active()
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self._sweep()
            rec = self.mgr.get(self.lease_id)
            self.assertEqual(rec["status"], el.LEASE_ACTIVE)
            self.assertEqual(rec.get("kernel_dead_streak"), 1)
            self.assertEqual(len(self.exec_calls), 1)
            # 退避窗口内不重评估、不重发请求。
            self.assertFalse(
                self.mgr._maybe_okx_sweep(rec, time.time() + 1.0)
            )
            self.assertEqual(len(self.exec_calls), 1)
            self._sweep(advance_s=61.0)
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(out.get("kernel_dead_streak"), 2)
        self.assertTrue(out.get("successor_needed"))
        self.assertEqual(len(self.exec_calls), 1, "同租约不得再发第二次 WS404")
        self.assertEqual(
            sum("okx_sweep_error" in line for line in logs.output),
            1,
            "okx_sweep_error 同租约不得复现",
        )
        self.assertEqual(out.get("okx_sweeps"), 1)
        self.assertEqual(out.get("okx_sweep_failures"), 1)

    def test_healthy_lease_keeps_sweeping_and_heartbeating(self):
        self.behavior = ["sweep_ok", "sweep_ok", "ok", "ok"]
        self._seed_active()
        self._sweep()
        self._sweep()
        self._heartbeat()
        self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertFalse(out.get("kernel_dead_streak"))
        self.assertEqual(len(self.exec_calls), 4, "健康租约心跳/sweep 应照常重复执行")
        self.assertEqual(out.get("okx_sweeps"), 2)
        self.assertEqual(out.get("heartbeats"), 2)

    def test_worker_state_gate_skips_retired_lease(self):
        self._seed_active()
        live = dict(self.mgr._live[self.lease_id])
        now = time.time()
        self.assertIsNotNone(
            self.mgr._update_if(
                self.lease_id,
                el.LEASE_ACTIVE,
                status=el.LEASE_LOST,
                finished=now,
                updated=now,
                lost_reason="test_retired",
            )
        )
        self.mgr._sweeping.add(self.lease_id)
        self.mgr._okx_sweep_worker(self.lease_id, "colab", live)
        self.assertEqual(self.exec_calls, [], "已退休租约在 worker 状态门被拦下")
        self.assertNotIn(self.lease_id, self.mgr._sweeping)

    def test_okx_sweep_consecutive_404_retires(self):
        self.behavior = [
            (None, "execute failed: HTTP 404 kernel proxy gone", 1),
            (None, "execute failed: HTTP 404 kernel proxy gone", 1),
        ]
        self._seed_active()
        self._sweep()
        self.assertEqual(self.mgr.get(self.lease_id)["status"], el.LEASE_ACTIVE)
        self.assertEqual(self.mgr.get(self.lease_id).get("okx_sweep_failures"), 1)
        self._sweep()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertGreater(float(out.get("reclaimed_at") or 0), 0)
        self.assertIn("kernel_dead", str(out.get("reclaim_reason") or ""))
        self.assertTrue(out.get("successor_needed"))
        self.assertEqual(self.mgr.holding_slugs(), set())

    def test_heartbeat_and_sweep_share_threshold(self):
        self.behavior = [
            (None, "websocket 404 not found", 1),
            (None, "websocket 404 not found", 1),
        ]
        self._seed_active()
        self._heartbeat()
        self.assertEqual(self.mgr.get(self.lease_id)["status"], el.LEASE_ACTIVE)
        self._sweep()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(out.get("kernel_dead_streak"), 2)
        self.assertIn("404", str(out.get("lost_reason") or ""))

    def test_kernel_missing_marker_retires(self):
        self.behavior = [
            (None, "Kernel is dead", 1),
            (None, "Kernel is dead", 1),
        ]
        self._seed_active()
        self._heartbeat()
        self._heartbeat()
        out = self.mgr.get(self.lease_id)
        self.assertEqual(out["status"], el.LEASE_LOST)
        self.assertEqual(out.get("lost_reason"), "kernel_dead")
        self.assertGreater(float(out.get("reclaimed_at") or 0), 0)

    def test_kernel_missing_classifier_conservative(self):
        c = el.LeaseManager._kernel_missing_reason
        self.assertEqual(c("GET returned 404"), "404")
        self.assertEqual(c("Kernel is dead"), "kernel_missing")
        self.assertEqual(c("runtime was released"), "runtime_released")
        self.assertIsNone(c("execute timed out after 30s"))
        self.assertIsNone(c("websocket connection closed unexpectedly"))
        self.assertIsNone(c("RuntimeError: runtime temporary hiccup"))
        self.assertIsNone(c(""))

    def test_threshold_env_override_floor_is_two(self):
        import config as cfg_mod

        with mock.patch.dict(os.environ, {"COLAB_LEASE_KERNEL_DEAD_RETIRE_AFTER": "3"}):
            self.assertEqual(cfg_mod.kernel_dead_retire_after(), 3)
        with mock.patch.dict(os.environ, {"COLAB_LEASE_KERNEL_DEAD_RETIRE_AFTER": "1"}):
            with self.assertRaises(ValueError):
                cfg_mod.kernel_dead_retire_after()



class WorkspaceProvisionMaintenanceTest(unittest.TestCase):
    """存量 active 租约 provisioning 兜底：monitor 补跑同一内嵌模块。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=60,
            sync_workspace=False,
            workspace_src_root=str(self.base),
        )
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )
        self.lease_id = "aabbccddeeff"

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _seed_active(self):
        now = time.time()
        rec = {
            "id": self.lease_id,
            "account": "primary",
            "status": el.LEASE_ACTIVE,
            "accelerator": "CPU",
            "name": "colab",
            "role": "active",
            "created": now - 120,
            "started": now - 60,
            "updated": now - 60,
            "expires_at": now + 3600,
            "endpoint": "m-s-test",
            "last_probe_at": None,
        }
        self.store.add_lease(rec)
        self.mgr._live[self.lease_id] = {
            "token": TOKEN,
            "endpoint": "m-s-test",
            "proxy_url": "https://proxy.invalid",
            "proxy_token": PROXY_TOKEN,
            "kernel_id": "kernel-1",
            "keepalive": None,
        }
        return rec

    def _state_stdout(self, *, complete: bool, degraded: bool, failed: list[str]):
        doc = {
            "work_root": "/work",
            "repos": {name: {"status": "failed" if name in failed else "provisioned"}
                      for name in ("bridge", "colab-lab", "newapi", "one-agent")},
            "provisioned": [] if failed else ["bridge", "colab-lab", "newapi", "one-agent"],
            "existing": [],
            "failed": failed,
            "ok": [n for n in ("bridge", "colab-lab", "newapi", "one-agent")
                   if n not in failed],
            "degraded": degraded,
            "complete": complete,
        }
        return (
            el.WORKSPACE_PROVISION_STATE_MARKER + " "
            + json.dumps(doc, sort_keys=True) + "\n"
        )

    def _wait_for(self, pred, timeout: float = 5.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if pred():
                return True
            time.sleep(0.01)
        return pred()

    def test_old_active_lease_runs_embedded_provisioning_once(self):
        self.rt.exec_stdout = self._state_stdout(
            complete=True, degraded=False, failed=[]
        )
        rec = self._seed_active()
        self.assertTrue(self.mgr._maybe_workspace_provision(rec, time.time()))
        self.assertTrue(self._wait_for(
            lambda: (self.mgr.get(self.lease_id) or {}).get(
                "workspace_provision_complete"
            ) is True
        ))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        prov_execs = [
            e for e in self.rt.execs
            if el.WORKSPACE_PROVISION_STATE_MARKER in e["code"]
        ]
        self.assertEqual(len(prov_execs), 1)
        self.assertIn("__BRIDGE_WORKSPACE_PROVISION__", prov_execs[0]["code"])
        self.assertEqual(prov_execs[0]["timeout"], 900)
        out = self.mgr.get(self.lease_id)
        self.assertTrue(out.get("workspace_provision_complete"))
        self.assertFalse(out.get("workspace_provision_degraded"))
        self.assertEqual(out.get("workspace_provision_attempts"), 1)
        self.assertEqual(out.get("workspace_provision_failures"), 0)
        self.assertEqual(out.get("workspace_provision_failed"), [])
        # complete 后即使过了 interval 也不再补跑。
        self.assertFalse(
            self.mgr._maybe_workspace_provision(out, time.time() + 100000)
        )

    def test_degraded_provisioning_waits_interval_before_retry(self):
        self.rt.exec_stdout = self._state_stdout(
            complete=False, degraded=True, failed=["bridge", "newapi", "one-agent"]
        )
        rec = self._seed_active()
        now = time.time()
        self.assertTrue(self.mgr._maybe_workspace_provision(rec, now))
        self.assertTrue(self._wait_for(
            lambda: (self.mgr.get(self.lease_id) or {}).get(
                "workspace_provision_degraded"
            ) is True
        ))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        out = self.mgr.get(self.lease_id)
        self.assertFalse(out.get("workspace_provision_complete"))
        self.assertEqual(
            out.get("workspace_provision_failed"),
            ["bridge", "newapi", "one-agent"],
        )
        last = float(out.get("last_workspace_provision_at") or 0)
        self.assertFalse(self.mgr._maybe_workspace_provision(out, last + 10))
        self.assertTrue(
            self.mgr._maybe_workspace_provision(out, last + 3601)
        )
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))

    def test_bootstrap_state_marker_is_parsed_into_metadata(self):
        stdout = self._state_stdout(
            complete=False, degraded=True, failed=["newapi"]
        )
        parsed = el._workspace_provision_result(stdout)
        self.assertIsNotNone(parsed)
        fields = el._workspace_provision_state_fields(parsed, 123.0)
        self.assertEqual(fields["workspace_provisioned_at"], 123.0)
        self.assertFalse(fields["workspace_provision_complete"])
        self.assertTrue(fields["workspace_provision_degraded"])
        self.assertEqual(fields["workspace_provision_failed"], ["newapi"])
        self.assertEqual(fields["workspace_provision_repo_count"], 4)

    def test_degraded_provisioning_retries_until_complete_not_permanent_partial(self):
        self.rt.exec_stdout = self._state_stdout(
            complete=False, degraded=True, failed=["bridge", "newapi", "one-agent"]
        )
        rec = self._seed_active()
        now = time.time()
        self.assertTrue(self.mgr._maybe_workspace_provision(rec, now))
        self.assertTrue(self._wait_for(
            lambda: (self.mgr.get(self.lease_id) or {}).get(
                "workspace_provision_degraded"
            ) is True
        ))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        out = self.mgr.get(self.lease_id)
        last = float(out.get("last_workspace_provision_at") or 0)
        self.assertFalse(out.get("workspace_provision_complete"))
        # 下一次补跑恢复成功：complete 置真、failed 清空，不再永久 PARTIAL。
        self.rt.exec_stdout = self._state_stdout(
            complete=True, degraded=False, failed=[]
        )
        self.assertTrue(self.mgr._maybe_workspace_provision(out, last + 3601))
        self.assertTrue(self._wait_for(
            lambda: (self.mgr.get(self.lease_id) or {}).get(
                "workspace_provision_complete"
            ) is True
        ))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        final = self.mgr.get(self.lease_id)
        self.assertFalse(final.get("workspace_provision_degraded"))
        self.assertEqual(final.get("workspace_provision_failed"), [])
        self.assertEqual(final.get("workspace_provision_attempts"), 2)
        self.assertEqual(final.get("workspace_provision_failures"), 0)

    def test_capability_mode_worker_injects_fresh_env_and_helper_before_provisioning(self):
        cred_env = {
            "COLAB_LEASE_GITCRED_CAPABILITY": "1",
            "BRIDGE_CRED_URL": "https://cred.invalid/broker",
            "BRIDGE_CRED_TOKEN": "cbt_fixture-worker-token-0001",
            "BRIDGE_CRED_EXPIRES": "2099-01-01T00:00:00Z",
            "BRIDGE_CRED_MAX_EXPIRES": "2099-01-02T00:00:00Z",
            "BRIDGE_CRED_ID": "cap-worker-1",
            "BRIDGE_CRED_LANE": "lane-worker",
            "BRIDGE_CRED_LEASE": "lease-worker",
        }
        self.rt.exec_stdout = self._state_stdout(
            complete=True, degraded=False, failed=[]
        )
        rec = self._seed_active()
        with mock.patch.dict(os.environ, cred_env, clear=False):
            self.assertTrue(self.mgr._maybe_workspace_provision(rec, time.time()))
            self.assertTrue(self._wait_for(
                lambda: (self.mgr.get(self.lease_id) or {}).get(
                    "workspace_provision_complete"
                ) is True
            ))
            self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        inject = [
            i for i, e in enumerate(self.rt.execs)
            if "__GITCRED_CAPABILITY__" in e["code"]
        ]
        prov = [
            i for i, e in enumerate(self.rt.execs)
            if el.WORKSPACE_PROVISION_STATE_MARKER in e["code"]
        ]
        self.assertEqual(len(inject), 1)
        self.assertEqual(len(prov), 1)
        self.assertLess(inject[0], prov[0])
        self.assertIn("cred-git-helper", self.rt.execs[inject[0]]["code"])

    def test_live_shape_degraded_provisioning_retries_within_five_minutes(self):
        """现网形态：degraded PARTIAL JSON + 上次 07:03 距 08:00 已 57 分钟。

        旧逻辑 degraded 要等 interval=3600s，部署后复探仍不重跑；修复后按
        retry_s（默认 300s）起跳并指数退避。
        """
        self.rt.exec_stdout = self._state_stdout(
            complete=False, degraded=True, failed=["colab-lab", "newapi", "one-agent"]
        )
        rec = self._seed_active()
        now = time.time()
        self.assertTrue(self.mgr._maybe_workspace_provision(rec, now))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        out = self.mgr.get(self.lease_id)
        last = float(out.get("last_workspace_provision_at") or 0)
        self.assertFalse(out.get("workspace_provision_complete"))
        self.assertTrue(out.get("workspace_provision_degraded"))
        # 5 分钟 + 1s 后必须可重试（旧实现 3600s 会挡住）。
        self.assertTrue(self.mgr._maybe_workspace_provision(out, last + 301))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))

    def test_degraded_retry_backoff_doubles_and_caps(self):
        self.rt.exec_stdout = self._state_stdout(
            complete=False, degraded=True, failed=["newapi"]
        )
        rec = self._seed_active()
        now = time.time()
        self.assertTrue(self.mgr._maybe_workspace_provision(rec, now))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        out = self.mgr.get(self.lease_id)
        last = float(out.get("last_workspace_provision_at") or 0)
        attempts = int(out.get("workspace_provision_attempts") or 0)
        self.assertEqual(attempts, 1)
        self.assertFalse(self.mgr._maybe_workspace_provision(out, last + 299))
        self.assertTrue(self.mgr._maybe_workspace_provision(out, last + 301))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        out2 = self.mgr.get(self.lease_id)
        last2 = float(out2.get("last_workspace_provision_at") or 0)
        self.assertEqual(int(out2.get("workspace_provision_attempts") or 0), 2)
        # 第二次退避 600s：301s 不得重试，601s 才可。
        self.assertFalse(self.mgr._maybe_workspace_provision(out2, last2 + 301))
        self.assertTrue(self.mgr._maybe_workspace_provision(out2, last2 + 601))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))

    def test_complete_lease_reruns_after_harness_version_change(self):
        """部署/新版 harness 后存量 complete 租约也必须重跑一次。"""
        self.rt.exec_stdout = self._state_stdout(
            complete=True, degraded=False, failed=[]
        )
        rec = self._seed_active()
        now = time.time()
        self.store.update_lease(
            self.lease_id,
            workspace_provision_complete=True,
            workspace_provision_degraded=False,
            workspace_provision_failed=[],
            workspace_provision_version="old-harness-version",
            last_workspace_provision_at=now - 10,
            workspace_provision_attempts=1,
        )
        out = self.mgr.get(self.lease_id)
        self.assertTrue(self.mgr._maybe_workspace_provision(out, now))
        self.assertTrue(self._wait_for(lambda: self.mgr._provisioning == set()))
        refreshed = self.mgr.get(self.lease_id)
        self.assertEqual(
            refreshed.get("workspace_provision_version"),
            el.WORKSPACE_PROVISION_VERSION,
        )
        # 同版本 complete 不再重跑。
        self.assertFalse(self.mgr._maybe_workspace_provision(refreshed, now + 100000))


class BridgeMaintPolicyTest(unittest.TestCase):
    """blocking 开时维护面不得经同 kernel cell 队列（AB 饿死修复）。

    假 serve 面经构造注入（serve_health/serve_exec）；计数 wrapper 包住
    execute_code 证明探活/kill/sync 没有发 kernel cell。
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            # create() 预检源头凭据：指到临时根并造假凭据，不碰真实文件。
            workspace_src_root=str(self.base),
        )
        seed_git_cred_source(self.base)
        self.serve_doc = None
        self.serve_pi_stdout = _pi_probe()
        self.serve_exec_calls: list[dict] = []
        self.exec_calls: list[dict] = []
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self._counting_execute,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
            serve_health=lambda name: self.serve_doc,
            serve_exec=self._fake_serve_exec,
        )

    def _counting_execute(self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
        self.exec_calls.append({"code": code, "timeout": timeout, "kernel_id": kernel_id})
        return self.rt.execute_code(
            proxy_url, proxy_token, kernel_id, code,
            timeout=timeout, access_token=access_token, endpoint=endpoint,
        )

    def _fake_serve_exec(self, name, argv, *, timeout_s=60, stdin=""):
        self.serve_exec_calls.append(
            {"name": name, "argv": list(argv), "timeout_s": timeout_s, "stdin": stdin}
        )
        joined = " ".join(argv)
        if "__BRIDGE_KILLED__" in joined:
            self.serve_doc = None
            return "__BRIDGE_KILLED__ ok\n", "", 0
        if "__BRIDGE_PI_PROBE__" in joined:
            return self.serve_pi_stdout, "", 0
        return "", "", 0

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _enable_bridge(self):
        self.cfg.bootstrap_blocking = True
        self.cfg.blocking_maintenance_policy = "bridge"
        self.cfg.bootstrap_timeout_s = 60

    def _healthy_doc(self, rec):
        return {"ok": True, "name": self.cfg.name, "runtime_id": rec["id"]}

    def test_bridge_probe_uses_health_not_kernel(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = self._healthy_doc(rec)
        self.exec_calls.clear()
        alive, err, runtime_alive = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertTrue(alive)
        self.assertTrue(runtime_alive)
        self.assertEqual(self.exec_calls, [], "bridge 探活不得发 kernel cell")
        # _probe_active 全链路：探活成功清零（seed 新鲜 rec 走完整路径）。
        self.cfg.probe_interval_s = 0.001
        self.mgr._probe_active(self.mgr.get(rec["id"]), time.time() + 1000)
        out = self.mgr.get(rec["id"])
        self.assertEqual(out.get("probe_failures"), 0)
        self.assertIsNotNone(out.get("last_probe_at"))

    def test_bridge_probe_health_down_falls_back_to_assignments_not_kernel(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = None
        self.exec_calls.clear()
        alive, err, runtime_alive = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertFalse(alive)
        self.assertTrue(runtime_alive, "runtime 仍分配时应允许走 restart 路径")
        self.assertEqual(self.exec_calls, [], "health 不可达也不得发 kernel 探活 cell")
        self.assertTrue(self.rt.alloc_existing_calls)

    def test_bridge_probe_identity_mismatch_is_not_alive(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = {"ok": True, "name": "colab", "runtime_id": "someone-else"}
        alive, err, runtime_alive = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertFalse(alive)
        self.assertIn("identity mismatch", err)

    def test_bridge_restart_bounded_first_cell_and_detached_wait(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = None
        wait_gate = threading.Event()
        seen: list[dict] = []

        def fake_exec(proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint):
            if "__BRIDGE_HEARTBEAT__" in code:
                seen.append({"kind": "wait", "code": code, "timeout": timeout})
                wait_gate.wait(10)
                return "__BRIDGE_EXIT__ pid=4242\n", "", 2
            if "__BRIDGE_BOOTSTRAP__" in code:
                seen.append({"kind": "bootstrap", "code": code, "timeout": timeout})
                self.serve_doc = self._healthy_doc(rec)
                return OK_STDOUT, "", 0
            seen.append({"kind": "other", "code": code, "timeout": timeout})
            return PROBE_ALIVE, "", 0

        self.mgr.execute_code = fake_exec
        live = dict(self.mgr._live[rec["id"]])
        try:
            self.assertTrue(
                self.mgr._restart_serve(rec["id"], self.mgr.get(rec["id"]), live, TOKEN)
            )
            boots = [s for s in seen if s["kind"] == "bootstrap"]
            self.assertEqual(len(boots), 1)
            self.assertEqual(boots[0]["timeout"], 60, "首 cell 恢复旧封顶 min(bootstrap_timeout,300)，不得 13h")
            self.assertNotIn("wait_for_bridge(pid)", boots[0]["code"], "首 cell 只启 serve 不带等待段")
            # wait 已在独立线程发出但 gate 未开 → _restart_serve 已返回（monitor 不被占住）。
            deadline = time.time() + 5
            while time.time() < deadline and not any(s["kind"] == "wait" for s in seen):
                time.sleep(0.01)
            waits = [s for s in seen if s["kind"] == "wait"]
            self.assertEqual(len(waits), 1, "第二阶段 wait cell 应拆到独立线程发出")
            self.assertGreaterEqual(waits[0]["timeout"], 13 * 3600)
            self.assertFalse(wait_gate.is_set(), "wait 仍在 gated 时 restart 已返回")
        finally:
            wait_gate.set()

    def test_bridge_kill_via_tunnel_stop_no_kernel_kill_cell(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = self._healthy_doc(rec)
        self.exec_calls.clear()
        self.serve_exec_calls.clear()
        out = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(out["status"], el.LEASE_STOPPED)
        self.assertIsNone(out.get("cleanup_error"))
        kills = [c for c in self.serve_exec_calls if any("__BRIDGE_KILLED__" in a for a in c["argv"])]
        self.assertEqual(len(kills), 1, "kill 应经隧道 exec 到达 serve")
        self.assertEqual(kills[0]["name"], self.cfg.name)
        kernel_kills = [c for c in self.exec_calls if "__BRIDGE_KILLED__" in c["code"]]
        self.assertEqual(kernel_kills, [], "bridge kill 不得再排队 kernel kill cell")

    def test_bridge_kill_falls_back_to_kernel_when_tunnel_unwired(self):
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        # 拆掉隧道面：kill 必须显式降级原 kernel cell 且 stop 仍完成。
        self.mgr.serve_exec = None
        self.mgr.serve_health = None
        self.mgr.serve_url_for = None
        self.exec_calls.clear()
        out = self.mgr.stop(rec["id"], async_=False)
        self.assertEqual(out["status"], el.LEASE_STOPPED)
        self.assertIsNone(out.get("cleanup_error"))
        kernel_kills = [c for c in self.exec_calls if "__BRIDGE_KILLED__" in c["code"]]
        self.assertEqual(len(kernel_kills), 1, "隧道未接线时降级原 kill cell")

    def test_bridge_policy_inert_when_blocking_off(self):
        rec = self.mgr.create("primary", async_=False)
        self.cfg.blocking_maintenance_policy = "bridge"  # blocking 仍 False
        self.serve_doc = self._healthy_doc(rec)
        self.exec_calls.clear()
        alive, _err, _ra = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertTrue(alive)
        probes = [c for c in self.exec_calls if "__BRIDGE_PROBE__" in c["code"]]
        self.assertEqual(len(probes), 1, "blocking 关时保持 legacy kernel 探活")

    def test_queue_policy_probe_still_kernel_under_blocking(self):
        rec = self.mgr.create("primary", async_=False)
        self.cfg.bootstrap_blocking = True
        self.cfg.blocking_maintenance_policy = "queue"
        self.serve_doc = self._healthy_doc(rec)
        self.exec_calls.clear()
        alive, _err, _ra = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertTrue(alive)
        probes = [c for c in self.exec_calls if "__BRIDGE_PROBE__" in c["code"]]
        self.assertEqual(len(probes), 1, "queue 策略保持现状 kernel 探活")

    def test_interrupt_policy_interrupts_before_probe_cell(self):
        rec = self.mgr.create("primary", async_=False)
        self.cfg.bootstrap_blocking = True
        self.cfg.blocking_maintenance_policy = "interrupt"
        calls: list[dict] = []

        def fake_interrupt(proxy_url, proxy_token, kernel_id, *, access_token, endpoint):
            calls.append({"kernel_id": kernel_id, "endpoint": endpoint})
            return True

        self.mgr.kernel_interrupt = fake_interrupt
        self.exec_calls.clear()
        alive, _err, _ra = self.mgr._probe_once(
            "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
        )
        self.assertTrue(alive)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["kernel_id"], "kernel-1")
        probes = [c for c in self.exec_calls if "__BRIDGE_PROBE__" in c["code"]]
        self.assertEqual(len(probes), 1, "中断后原探活 cell 照常执行")

    def test_bridge_sync_chunks_via_tunnel_stdin_no_kernel(self):
        self.cfg.sync_min_age_s = 0
        self.cfg.workspace_chunk_chars = 100
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        blob = b"x" * 200
        self.mgr.workspace_fetch = lambda: blob
        # kernel 不可用也应能经隧道同步（bridge 策略不依赖 kernel）。
        self.mgr._live[rec["id"]]["kernel_id"] = None
        self.exec_calls.clear()
        self.serve_exec_calls.clear()
        self.assertTrue(self.mgr.sync_workspace(rec["id"]))
        chunks = [c for c in self.serve_exec_calls if c["stdin"]]
        self.assertEqual(len(chunks), 3)
        joined = "".join(c["stdin"] for c in chunks)
        self.assertEqual(joined, base64.b64encode(blob).decode("ascii"))
        sync_cells = [c for c in self.exec_calls if "__WORKSPACE_SYNC__" in c["code"]]
        self.assertEqual(sync_cells, [], "bridge sync 不得发 kernel sync cell")


    def test_bridge_probe_pi_missing_is_not_alive(self):
        # serve /v1/health 通但 pi 丢了：主路径必须经 serve_exec 验证 pi，
        # 不能再把空壳租约报 healthy（2026-12-11 根因）。
        rec = self.mgr.create("primary", async_=False)
        self._enable_bridge()
        self.serve_doc = self._healthy_doc(rec)
        self.serve_pi_stdout = _pi_probe(
            ok=False, missing=True, version="", warning="pi_not_executable"
        )
        self.exec_calls.clear()
        with mock.patch.object(el.survival_log, "record") as recorded:
            alive, err, runtime_alive = self.mgr._probe_once(
                "https://proxy.invalid", PROXY_TOKEN, "kernel-1", TOKEN, "m-s-test",
                cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account="primary",
            )
        self.assertFalse(alive)
        self.assertIn("pi_unhealthy", err)
        self.assertTrue(runtime_alive, "runtime 仍活着，后续应先重装 pi 而不是杀租约")
        self.assertEqual(self.exec_calls, [], "bridge 主路径不得发 kernel cell")
        pi_calls = [c for c in self.serve_exec_calls
                    if "__BRIDGE_PI_PROBE__" in " ".join(c["argv"])]
        self.assertEqual(len(pi_calls), 1)
        events = [c.args[3] for c in recorded.call_args_list]
        self.assertIn(el.survival_log.EVENT_PI_MISSING, events)


class ServeClientTest(unittest.TestCase):
    """serve_client：HMAC 签名与本地假 serve 的真实 HTTP 往返。"""

    def test_sign_v2_matches_spec_string(self):
        import hashlib as _hl
        import hmac as _hm

        import serve_client as sc

        token, ts, nonce = "tok-secret", "1700000000", "0123456789abcdef0123456789abcdef"
        body_hash = _hl.sha256(b"{}").hexdigest()
        expect_msg = f"2\n{ts}\n{nonce}\nPOST\n/v1/exec\n\n{body_hash}\n"
        expect = _hm.new(token.encode(), expect_msg.encode(), _hl.sha256).hexdigest()
        self.assertEqual(sc.sign_v2(token, ts, nonce, "POST", "/v1/exec", "", body_hash), expect)

    def test_health_and_exec_against_local_fake_serve(self):
        import base64 as _b64
        import hashlib as _hl
        import hmac as _hm
        import json as _json
        import threading as _th
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        import serve_client as sc

        seen: dict = {}

        token = "relay-tok"

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path == "/v1/health":
                    body = _json.dumps({"ok": True, "name": "colab", "runtime_id": "L1"}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                seen["body"] = raw
                seen["sig"] = self.headers.get("X-Bridge-Sig")
                seen["ts"] = self.headers.get("X-Bridge-Ts")
                seen["nonce"] = self.headers.get("X-Bridge-Nonce")
                lines = [
                    {"t": "out", "d": _b64.b64encode(b"hello\n").decode()},
                    {"t": "exit", "code": 3},
                ]
                payload = "".join(_json.dumps(x) + "\n" for x in lines).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = _th.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            doc = sc.bridge_health(base, timeout_s=5)
            self.assertEqual(doc, {"ok": True, "name": "colab", "runtime_id": "L1"})
            out, err, rc = sc.bridge_exec(base, token, "colab", ["echo", "hi"], timeout_s=5)
            self.assertEqual((out, err, rc), ("hello\n", "", 3))
            body_hash = _hl.sha256(seen["body"]).hexdigest()
            expect_msg = f"2\n{seen['ts']}\n{seen['nonce']}\nPOST\n/v1/exec\n\n{body_hash}\n"
            expect = _hm.new(token.encode(), expect_msg.encode(), _hl.sha256).hexdigest()
            self.assertEqual(seen["sig"], expect, "exec 签名必须与 Go auth v2 逐字一致")
            self.assertIsNone(sc.bridge_health(base + "x", timeout_s=1))
        finally:
            srv.shutdown()


class WorkspaceFetchTest(unittest.TestCase):
    """默认 fetch 从控制面本地目录打包：不需要 ssh，也不碰旧执行端。"""

    def _source(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel in ("newapi/src", "newapi/tests", "newapi/reports"):
            (root / rel).mkdir(parents=True)
        (root / "newapi/src/app.py").write_text("print('app')\n")
        (root / "newapi/tests/test_app.py").write_text("ok\n")
        (root / "newapi/reports/summary.md").write_text("# report\n")
        (root / "newapi/package.json").write_text('{"name":"newapi"}\n')
        (root / "newapi/package-lock.json").write_text('{"name":"newapi","lockfileVersion":3}\n')
        (root / "newapi/DESIGN.md").write_text("# design\n")
        (root / "newapi/README.md").write_text("# newapi\n")
        (root / "newapi/scripts").mkdir(parents=True)
        (root / "newapi/scripts/seed.py").write_text("print('seed')\n")
        (root / "newapi/schema.sql").write_text("CREATE TABLE t (id INTEGER);\n")
        (root / "newapi/wrangler.toml").write_text('name = "newapi"\n')
        (root / "newapi/.gitignore").write_text("node_modules/\n")
        (root / "newapi/.git").mkdir(parents=True)
        (root / "newapi/.git/HEAD").write_text("ref: refs/heads/main\n")
        # 任意层级的 node_modules 都不能进 tarball。
        (root / "newapi/node_modules/big").mkdir(parents=True)
        (root / "newapi/node_modules/big/index.js").write_text("x" * 1024)
        (root / "newapi/src/node_modules").mkdir()
        (root / "newapi/src/node_modules/dep.js").write_text("y" * 1024)
        return root

    def test_default_fetch_packages_only_workspace_paths(self):
        root = self._source()
        blob = el.default_workspace_fetch(str(root))
        self.assertTrue(blob.startswith(b"\x1f\x8b"), "tarball 必须是 gzip")
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tf:
            names = tf.getnames()
            app = tf.extractfile("newapi/src/app.py").read()
        self.assertEqual(app, b"print('app')\n")
        for rel in el.WORKSPACE_PATHS:
            self.assertTrue(
                any(n == rel or n.startswith(rel + "/") for n in names),
                f"tarball 缺少 {rel}: {names}",
            )
        self.assertFalse(any("node_modules" in n for n in names), names)
        self.assertEqual(
            sorted(n for n in names if n.endswith((".md", ".json", ".py"))),
            [
                "newapi/DESIGN.md",
                "newapi/README.md",
                "newapi/package-lock.json",
                "newapi/package.json",
                "newapi/reports/summary.md",
                "newapi/scripts/seed.py",
                "newapi/src/app.py",
                "newapi/tests/test_app.py",
            ],
        )

    def test_default_fetch_fails_clearly_when_source_missing(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with self.assertRaisesRegex(RuntimeError, "workspace source missing"):
            el.default_workspace_fetch(tmp.name)

    def test_manager_default_fetch_uses_configured_local_root(self):
        root = self._source()
        cfg = el.LeaseConfig(workspace_src_root=str(root), sync_workspace=False)
        mgr = el.LeaseManager(sch.StateStore(root / "state.json"), token_for=lambda _: "t", config=cfg)
        self.assertEqual(mgr.workspace_fetch(), el.default_workspace_fetch(str(root)))

    def test_streaming_fetch_file_matches_bytes_fetch(self):
        root = self._source()
        blob = el.default_workspace_fetch(str(root))
        path = el.default_workspace_fetch_to_file(str(root))
        try:
            with open(path, "rb") as f:
                streamed = f.read()
            self.assertTrue(streamed.startswith(b"\x1f\x8b"), "流式 tar 也必须是 gzip")
            self.assertEqual(streamed, blob, "流式落盘与全量 bytes 必须逐字节一致")
        finally:
            os.unlink(path)


class WorkspaceSourceClassifyTest(unittest.TestCase):
    """缺源分类 + 按 repo 跳过 staging（WSYNC-NEWAPI-SOURCE-20261215）。

    回归背景：2026-12-15 控制面 `/home/collin/newapi` 只剩恢复占位文件，
    fetch 报 `workspace source missing`，日志只有 `repos=newapi`：既看不出
    缺哪些路径，也没法回答“是控制面源仓的问题还是租约 staging 漏仓”。
    这里把判定固定在 fetch（上传前）阶段，并按 repo 隔离缺源。
    """

    TWO_REPO_PATHS = (
        "newapi/src",
        "newapi/.git",
        "bridge/src",
        "bridge/README.md",
    )

    def _root(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Path(tmp.name)

    def _complete_newapi(self, root: Path) -> Path:
        for rel in el.WORKSPACE_PATHS:
            (root / rel).mkdir(parents=True, exist_ok=True)
        (root / "newapi/src/app.py").write_text("print('app')\n")
        (root / "newapi/.git/HEAD").write_text("ref: refs/heads/main\n")
        return root

    def _empty_shell_newapi(self, root: Path) -> Path:
        """复刻事故现场：目录在、只剩恢复占位文件和 .secrets。"""
        (root / "newapi/.secrets").mkdir(parents=True)
        (root / "newapi/.restore-placeholder").write_text("placeholder to restore executor cwd\n")
        return root

    def test_repo_empty_shell_is_classified_and_not_diagnosed_as_staging(self):
        root = self._empty_shell_newapi(self._root())
        plan = el.classify_workspace_source(root)
        info = plan["newapi"]
        self.assertEqual(info["reason"], el.SOURCE_REPO_EMPTY)
        self.assertFalse(info["syncable"])
        self.assertEqual(info["missing"], el.WORKSPACE_PATHS)
        # 空壳源没有 .git 可探测：origin 报 absent 而非 unverified
        # （unverified 只表示“.git 在但探测失败”，见下方 fake .git 用例）。
        self.assertEqual(info["git"]["origin"], el.SOURCE_GIT_ORIGIN_ABSENT)
        self.assertEqual(info["git"]["detail"], "no_git_dir")
        # 分类只在 fetch 阶段得出：fetch 抛错时还没上传，租约侧 staging
        # （解压到 /work/newapi）根本没开始，所以不可能是“漏 staging”。
        with self.assertRaises(el.WorkspaceSourceMissing) as ctx:
            el.default_workspace_fetch(str(root))
        exc = ctx.exception
        self.assertEqual(exc.repos, ("newapi",))
        self.assertEqual(exc.reasons, "newapi=repo_empty")
        self.assertIn("newapi/src", exc.missing_paths)
        self.assertEqual(el.workspace_source_missing_reason(exc), "newapi=repo_empty")

    def test_repo_absent_vs_empty_vs_git_missing_vs_paths_missing(self):
        root = self._root()
        absent = el.classify_workspace_source(root)["newapi"]
        self.assertEqual(absent["reason"], el.SOURCE_REPO_ABSENT)
        self.assertEqual(absent["git"]["origin"], el.SOURCE_GIT_ORIGIN_ABSENT)

        shell = self._empty_shell_newapi(self._root())
        empty = el.classify_workspace_source(shell)["newapi"]
        self.assertEqual(empty["reason"], el.SOURCE_REPO_EMPTY)
        self.assertEqual(empty["git"]["origin"], el.SOURCE_GIT_ORIGIN_ABSENT)

        # 路径齐但 .git 不在：会话无法 commit/push。
        no_git = self._root()
        for rel in el.WORKSPACE_PATHS:
            if rel != "newapi/.git":
                (no_git / rel).mkdir(parents=True)
        git_missing = el.classify_workspace_source(no_git)["newapi"]
        self.assertEqual(git_missing["reason"], el.SOURCE_REPO_GIT_MISSING)
        self.assertEqual(git_missing["git"]["origin"], el.SOURCE_GIT_ORIGIN_ABSENT)
        self.assertEqual(git_missing["git"]["detail"], "no_git_dir")

        # 只有个别路径缺。
        no_reports = self._root()
        for rel in el.WORKSPACE_PATHS:
            if rel != "newapi/reports":
                (no_reports / rel).mkdir(parents=True)
        self.assertEqual(
            el.classify_workspace_source(no_reports)["newapi"]["reason"],
            el.SOURCE_REPO_PATHS_MISSING,
        )

    def test_origin_state_is_diagnostic_not_blocking(self):
        root = self._complete_newapi(self._root())
        plan = el.classify_workspace_source(root)
        self.assertTrue(plan["newapi"]["syncable"])
        self.assertEqual(
            plan["newapi"]["git"]["origin"], el.SOURCE_GIT_UNVERIFIED
        )  # 假 .git（只有空 HEAD）：.git 在但探测失败 -> unverified，不能因此判定缺源
        # 对照：.git 根本不存在时是 absent（不是 unverified），且不改变 syncable 判定。
        no_git_dir = self._root()
        (no_git_dir / "newapi/src").mkdir(parents=True)
        plan = el.classify_workspace_source(
            no_git_dir, ("newapi/src", "newapi/.git")
        )
        self.assertEqual(plan["newapi"]["git"]["origin"], el.SOURCE_GIT_ORIGIN_ABSENT)

        real = self._root()
        self._complete_newapi(real)
        shutil.rmtree(real / "newapi/.git")
        run_git = subprocess.run(
            ["git", "-C", str(real / "newapi"), "init", "-q"], capture_output=True
        )
        if run_git.returncode != 0:  # 环境没有 git：跳过 origin 断言
            self.skipTest("git 不可用")
        self.assertEqual(
            el.classify_workspace_source(real)["newapi"]["git"]["origin"],
            el.SOURCE_GIT_ORIGIN_MISSING,
        )
        subprocess.run(
            [
                "git",
                "-C",
                str(real / "newapi"),
                "remote",
                "add",
                "origin",
                "https://example.invalid/newapi.git",
            ],
            check=True,
            capture_output=True,
        )
        plan = el.classify_workspace_source(real)
        self.assertEqual(plan["newapi"]["git"]["origin"], el.SOURCE_GIT_ORIGIN_PRESENT)
        self.assertTrue(plan["newapi"]["syncable"])

    def test_partial_fetch_skips_missing_repo_and_packages_healthy_one(self):
        root = self._empty_shell_newapi(self._root())
        (root / "bridge/src").mkdir(parents=True)
        (root / "bridge/src/main.py").write_text("print('bridge')\n")
        (root / "bridge/README.md").write_text("# bridge\n")
        plan = el.classify_workspace_source(root, self.TWO_REPO_PATHS)
        self.assertFalse(plan["newapi"]["syncable"])
        self.assertTrue(plan["bridge"]["syncable"])
        with self.assertLogs(el.logger, level="WARNING") as logs:
            blob = el.default_workspace_fetch(str(root), self.TWO_REPO_PATHS)
        joined = "\n".join(logs.output)
        self.assertIn("workspace_sync_source_skip", joined)
        self.assertIn("repos=newapi", joined)
        self.assertIn("reason=newapi=repo_empty", joined)
        self.assertIn("action=partial", joined)
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tf:
            names = tf.getnames()
        self.assertIn("bridge/src/main.py", names)
        self.assertIn("bridge/README.md", names)
        self.assertFalse([n for n in names if n.startswith("newapi")], names)

    def test_streaming_partial_fetch_matches_bytes_fetch(self):
        root = self._empty_shell_newapi(self._root())
        (root / "bridge/src").mkdir(parents=True)
        (root / "bridge/src/main.py").write_text("print('bridge')\n")
        (root / "bridge/README.md").write_text("# bridge\n")
        with self.assertLogs(el.logger, level="WARNING"):
            blob = el.default_workspace_fetch(str(root), self.TWO_REPO_PATHS)
            path = el.default_workspace_fetch_to_file(str(root), self.TWO_REPO_PATHS)
        try:
            with open(path, "rb") as f:
                self.assertEqual(f.read(), blob)
        finally:
            os.unlink(path)

    def test_all_repos_missing_reports_every_repo(self):
        root = self._root()
        with self.assertRaises(el.WorkspaceSourceMissing) as ctx:
            el.default_workspace_fetch(str(root), self.TWO_REPO_PATHS)
        exc = ctx.exception
        self.assertEqual(exc.repos, ("bridge", "newapi"))
        self.assertEqual(exc.reasons, "bridge=repo_absent,newapi=repo_absent")
        self.assertTrue(exc.missing_paths.startswith("newapi/src") or "newapi" in exc.missing_paths)


class NoteAbnormalDisconnectTest(unittest.TestCase):
    """bridge 死亡事件 → 探活失败数抬到“下一次失败即 lost”。

    事件是即时的，探活是 60s × 4 次的慢路径；这里只做短路，最终判定仍由
    探活确认，避免事件误报（relay 闪断）直接停掉健康执行端。
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=el.LeaseConfig(ttl_s=3600, monitor_interval_s=60),
            allocate=FakeRuntime().allocate,
        )

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _row(self, *, status=el.LEASE_ACTIVE, name="colab-a", probe_failures=0, lid="L1"):
        row = {
            "id": lid,
            "name": name,
            "account": "primary",
            "status": status,
            "role": "active",
            "created": 1000.0,
            "updated": 1000.0,
            "last_probe_at": 1000.0,
            "probe_failures": probe_failures,
            "degraded": False,
        }
        self.store.add_lease(row)
        return row

    def test_sets_probe_failures_to_limit_minus_one(self):
        self._row()
        rec = self.mgr.note_abnormal_disconnect(
            "colab-a", reason="tunnel reset", dead_at=2000.0, uptime_s=120.0
        )
        self.assertIsNotNone(rec)
        self.assertEqual(rec["probe_failures"], el.PROBE_FAIL_LIMIT - 1)
        self.assertEqual(rec["last_probe_at"], 0.0, "下一次探活应立刻执行")
        self.assertEqual(rec["death_event_at"], 2000.0)
        self.assertEqual(rec["death_event_reason"], "tunnel reset")
        self.assertEqual(rec["death_event_uptime_s"], 120.0)
        # 不直接判死：状态仍是 active，等探活确认。
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)

    def test_does_not_lower_already_advanced_failures(self):
        self._row(probe_failures=el.PROBE_FAIL_LIMIT)
        rec = self.mgr.note_abnormal_disconnect("colab-a", reason="tunnel reset")
        self.assertEqual(rec["probe_failures"], el.PROBE_FAIL_LIMIT)
        self.assertIn("death_event_at", rec)

    def test_unknown_backend_is_noop(self):
        self._row()
        self.assertIsNone(self.mgr.note_abnormal_disconnect("colab-z", reason="reset"))

    def test_terminal_lease_is_ignored(self):
        self._row(status=el.LEASE_STOPPED)
        self.assertIsNone(self.mgr.note_abnormal_disconnect("colab-a", reason="reset"))


class ProbeEnvTest(unittest.TestCase):
    """COLAB_LEASE_PROBE_* 环境变量在 import 时读入常量（config.py 接线）。

    用 importlib.reload 验证：改 env 后重载，LeaseConfig 的默认值跟着变；
    非法值 / degraded > fail_limit 在重载时即抛 ValueError。
    """

    def _reload(self, env):
        with mock.patch.dict(os.environ, env):
            return importlib.reload(el)

    def test_probe_params_from_env(self):
        env = {
            "COLAB_LEASE_PROBE_INTERVAL_S": "5",
            "COLAB_LEASE_PROBE_FAIL_LIMIT": "2",
            "COLAB_LEASE_PROBE_DEGRADED_AT": "1",
            "COLAB_LEASE_PROBE_TIMEOUT_S": "10",
        }
        try:
            reloaded = self._reload(env)
            self.assertEqual(reloaded.PROBE_INTERVAL_S, 5.0)
            self.assertEqual(reloaded.PROBE_FAIL_LIMIT, 2)
            self.assertEqual(reloaded.PROBE_DEGRADED_AT, 1)
            self.assertEqual(reloaded.PROBE_TIMEOUT_S, 10)
            # LeaseConfig 的默认值跟着常量走。
            self.assertEqual(reloaded.LeaseConfig().probe_interval_s, 5.0)
            self.assertEqual(reloaded.LeaseConfig().probe_fail_limit, 2)
        finally:
            importlib.reload(el)
        self.assertEqual(el.PROBE_INTERVAL_S, 60.0)
        self.assertEqual(el.PROBE_FAIL_LIMIT, 4)

    def test_probe_invalid_value_fails_fast(self):
        with self.assertRaises(ValueError):
            self._reload({"COLAB_LEASE_PROBE_FAIL_LIMIT": "abc"})
        importlib.reload(el)

    def test_probe_degraded_above_fail_limit_fails(self):
        with self.assertRaisesRegex(ValueError, "不能大于"):
            self._reload(
                {"COLAB_LEASE_PROBE_FAIL_LIMIT": "2", "COLAB_LEASE_PROBE_DEGRADED_AT": "3"}
            )
        importlib.reload(el)


class SyncCaptureRuntime(FakeRuntime):
    """捕获 workspace 分片上传的假 runtime；可注入失败点。

    只接管 memfix 相关标记（ping/init/chunk/ok），其余（bootstrap/probe 等）
    交回 FakeRuntime，保证租约状态机与探活行为不变。
    """

    def __init__(self):
        super().__init__()
        self.b64_path = ""
        self.init_calls = 0
        self.done_calls = 0
        self.chunk_calls = 0
        self.chunk_seqs: list[int] = []
        self.ping_rc = 0
        self.ping_err = ""
        self.fail_on_chunk: int | None = None
        self.fail_kind = "404"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        if "__WS_PING__" in code:
            return "pong", self.ping_err, self.ping_rc
        if "__WORKSPACE_SYNC__ init" in code:
            self.init_calls += 1
            if self.b64_path:
                with open(self.b64_path, "w"):
                    pass
            return "", "", 0
        if "__WORKSPACE_SYNC__ chunk" in code:
            idx = int(re.search(r"chunk (\d+)", code).group(1))
            if self.fail_on_chunk is not None and idx == self.fail_on_chunk:
                if self.fail_kind == "404":
                    raise RuntimeError("execute failed: websocket 404 not found")
                if self.fail_kind == "closed":
                    raise RuntimeError("websocket connection closed unexpectedly")
                if self.fail_kind == "rc":
                    return "", "Kernel died while executing chunk", 1
            self.chunk_calls += 1
            self.chunk_seqs.append(idx)
            part = re.search(r"\.write\('([A-Za-z0-9+/=]*)'\)", code).group(1)
            if self.b64_path:
                with open(self.b64_path, "a") as f:
                    f.write(part)
            return "", "", 0
        if "__WORKSPACE_SYNC__ ok" in code:
            self.done_calls += 1
            return "ok", "", 0
        return super().execute_code(
            proxy_url,
            proxy_token,
            kernel_id,
            code,
            timeout=timeout,
            access_token=access_token,
            endpoint=endpoint,
        )


class StreamingWorkspaceSyncTest(unittest.TestCase):
    """memfix r2：流式上传字节等价、峰值受限、失败语义 distinct。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = SyncCaptureRuntime()
        # 监控间隔调大，避免探活线程在测峰值时干扰；年龄门控归零，专测流式上传本身。
        self.cfg = el.LeaseConfig(
            ttl_s=3600,
            monitor_interval_s=3600,
            sync_workspace=False,
            sync_min_age_s=0,
            workspace_src_root=str(self.base),
        )
        seed_git_cred_source(self.base)
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda _slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
        )

    def tearDown(self):
        self.mgr.shutdown()

    def _make_src(self, size: int) -> str:
        path = self.base / "src.tar.gz"
        block = bytes(range(256)) * 64  # 16KB
        with open(path, "wb") as f:
            written = 0
            while written < size:
                n = min(len(block), size - written)
                f.write(block[:n])
                written += n
        return str(path)

    def _active(self) -> dict:
        return self.mgr.create("primary", async_=False)

    def test_streaming_upload_byte_exact_and_low_peak(self):
        size = 22 * 1024 * 1024
        tar_path = self._make_src(size)
        b64_path = self.base / "captured.b64"
        self.rt.b64_path = str(b64_path)
        self.mgr.workspace_fetch_file = lambda: tar_path
        rec = self._active()

        tracemalloc.start()
        try:
            ok = self.mgr.sync_workspace(rec["id"])
            _current, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()

        self.assertTrue(ok)
        self.assertLess(peak, 8 * 1024 * 1024, f"流式上传峰值过高：{peak} bytes")
        # 逐片 b64 拼接后解码，必须与源 tar 字节逐字节一致。
        decoded = base64.b64decode(b64_path.read_bytes())
        with open(tar_path, "rb") as f:
            self.assertEqual(decoded, f.read())
        self.assertEqual(self.rt.init_calls, 1)
        self.assertEqual(self.rt.done_calls, 1)

    def test_upload_404_distinct_reason_and_single_retry(self):
        tar_path = self._make_src(500 * 1024)  # >1 片，足以在中间失败
        self.rt.b64_path = str(self.base / "cap.b64")
        self.rt.fail_on_chunk = 1
        self.rt.fail_kind = "404"
        self.mgr.workspace_fetch_file = lambda: tar_path
        rec = self._active()

        with self.assertLogs(el.logger, level="WARNING") as logs:
            ok = self.mgr.sync_workspace(rec["id"])

        self.assertFalse(ok)
        rec_after = self.mgr.get(rec["id"])
        self.assertEqual(rec_after["error"], "workspace_sync_failed:upload_404")
        self.assertEqual(rec_after["status"], el.LEASE_ACTIVE, "同步失败不改变租约状态")
        self.assertEqual(self.rt.init_calls, 2, "至多带刷新信息重试一次（两轮 init）")
        self.assertEqual(self.rt.done_calls, 0, "未完成解压，不能被误判为成功")
        text = "\n".join(logs.output)
        self.assertIn("reason=upload_404", text)
        self.assertIn("chunk=1/", text)

    def test_kernel_dead_fails_fast_without_upload(self):
        tar_path = self._make_src(500 * 1024)
        self.rt.ping_rc = 1
        self.rt.ping_err = "Kernel not found / dead"
        self.mgr.workspace_fetch_file = lambda: tar_path
        rec = self._active()

        with self.assertLogs(el.logger, level="WARNING"):
            ok = self.mgr.sync_workspace(rec["id"])

        self.assertFalse(ok)
        self.assertEqual(self.mgr.get(rec["id"])["error"], "workspace_sync_failed:kernel_dead")
        self.assertEqual(self.rt.chunk_calls, 0, "kernel 已死时不应上传任何分片")
        self.assertEqual(self.rt.done_calls, 0)


class WorkspaceSyncBackoffStateTest(unittest.TestCase):
    """缺源退避状态机：指数退避到上限、抑制计数、恢复清零、多 repo 隔离。"""

    def test_backoff_grows_exponentially_and_caps(self):
        b = el.WorkspaceSyncBackoff(initial_s=60, factor=2, max_s=1800)
        delays = []
        t = 1000.0
        for _ in range(8):
            info = b.note_missing(("newapi",), t)
            delays.append(info["next_check_s"])
            self.assertFalse(b.allows(t + info["next_check_s"] - 1))
            self.assertTrue(b.allows(t + info["next_check_s"]))
            t += info["next_check_s"]
        self.assertEqual(delays, [60, 120, 240, 480, 960, 1800, 1800, 1800])

    def test_log_suppression_counts_and_reports_window_and_recovery(self):
        b = el.WorkspaceSyncBackoff(initial_s=10, factor=2, max_s=60, log_window_s=100)
        first = b.note_missing(("newapi",), 0.0)
        self.assertTrue(first["emit"], "窗口内首条必须落日志")
        for t in (1.0, 2.0, 5.0, 9.0):
            info = b.note_missing(("newapi",), t)
            self.assertFalse(info["emit"], "同 repo 同错误窗口内应只记首条")
        # 窗口结束：这条日志兼作上个窗口的汇总。
        info = b.note_missing(("newapi",), 100.0)
        self.assertTrue(info["emit"])
        self.assertEqual(info["suppressed"], 4)
        b.note_deferred(101.0)
        b.note_deferred(102.0)
        rec = b.note_ok(120.0)
        self.assertIsNotNone(rec)
        self.assertEqual(rec["repos"], ("newapi",))
        self.assertEqual(rec["deferred"], 2)
        self.assertEqual(rec["outage_s"], 120)
        self.assertTrue(b.allows(120.0), "源恢复后退避清零，下一周期立即恢复")
        self.assertEqual(b.snapshot()["repos"], {})

    def test_multi_repo_backoff_is_isolated(self):
        b = el.WorkspaceSyncBackoff(initial_s=60, factor=2, max_s=1800)
        b.note_missing(("alpha",), 0.0)   # alpha attempt 1 -> next 60
        b.note_missing(("alpha",), 60.0)  # attempt 2 -> next 180
        b.note_missing(("alpha",), 180.0)  # attempt 3 -> next 420
        self.assertFalse(b.allows(200.0))
        # beta 新缺源：不继承 alpha 的 420s 长间隔，按自己的首次间隔起算。
        info = b.note_missing(("alpha", "beta"), 420.0)
        self.assertEqual(info["next_check_s"], 60)
        self.assertTrue(b.allows(480.0))
        self.assertFalse(b.allows(479.0))
        # alpha 恢复、只剩 beta：alpha 的退避状态被清掉，beta 自己继续指数递增。
        info = b.note_missing(("beta",), 480.0)
        snap = b.snapshot()
        self.assertEqual(snap["missing"], ("beta",))
        self.assertNotIn("alpha", snap["repos"])
        self.assertEqual(snap["repos"]["beta"]["attempts"], 2)
        self.assertEqual(info["next_check_s"], 120)

    def test_concurrent_note_missing_is_thread_safe(self):
        # 多租约 worker + monitor 会并发打缺源状态，不能因 dict 迭代/pop 撞车
        # 掉到 workspace_sync_failed stage=worker（新故障形态）。
        b = el.WorkspaceSyncBackoff(initial_s=1, factor=2, max_s=8, log_window_s=10)
        errors: list[BaseException] = []

        def worker(i: int) -> None:
            try:
                for k in range(200):
                    repos = ("newapi",) if i % 2 else ("newapi", "bridge")
                    b.note_missing(repos, float(k))
                    b.allows(float(k))
                    b.note_deferred(float(k))
                    if k % 50 == 0:
                        b.note_ok(float(k))
                    b.snapshot()
            except BaseException as exc:  # noqa: BLE001 — 测试要看到线程内异常
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for th in threads:
            th.start()
        for th in threads:
            th.join(10)
        self.assertEqual(errors, [])

    def test_classify_only_source_missing(self):
        exc = el.WorkspaceSourceMissing(["newapi/src", "newapi/tests"], "/home/collin")
        self.assertEqual(el.workspace_source_missing_repos(exc), ("newapi",))
        plain = RuntimeError("workspace source missing: newapi/.git under /home/collin")
        self.assertEqual(el.workspace_source_missing_repos(plain), ("newapi",))
        self.assertIsNone(el.workspace_source_missing_repos(RuntimeError("tar boom")))
        self.assertIsNone(el.workspace_source_missing_repos(RuntimeError("fetch rc=2")))

    def test_state_persists_to_path_and_restores_after_restart(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / el.WORKSPACE_SYNC_BACKOFF_STATE_NAME
            b1 = el.WorkspaceSyncBackoff(
                initial_s=60, factor=2, max_s=1800, persist_path=path
            )
            first = b1.note_missing(("newapi",), 1000.0)
            self.assertTrue(first["emit"])
            second = b1.note_missing(("newapi",), 1060.0)
            self.assertFalse(second["emit"])
            self.assertEqual(second["next_check_s"], 120)
            b1.note_deferred(1070.0)
            self.assertTrue(path.is_file())
            raw = json.loads(path.read_text())
            self.assertEqual(raw["version"], 1)
            self.assertEqual(raw["missing"], ["newapi"])
            self.assertAlmostEqual(raw["repos"]["newapi"]["attempts"], 2.0)
            self.assertAlmostEqual(raw["repos"]["newapi"]["next_at"], 1180.0)
            self.assertAlmostEqual(raw["log"]["newapi"]["suppressed"], 1.0)
            self.assertAlmostEqual(raw["log"]["newapi"]["deferred"], 1.0)

            b2 = el.WorkspaceSyncBackoff(
                initial_s=60, factor=2, max_s=1800, persist_path=path
            )
            snap = b2.snapshot()
            self.assertEqual(snap["missing"], ("newapi",))
            self.assertEqual(snap["repos"]["newapi"]["attempts"], 2)
            self.assertAlmostEqual(snap["repos"]["newapi"]["next_at"], 1180.0)
            self.assertFalse(b2.allows(1179.0), "重启后 next_check 必须继续生效")
            self.assertTrue(b2.allows(1180.0))
            info = b2.note_missing(("newapi",), 1180.0)
            self.assertFalse(info["emit"])
            self.assertEqual(info["next_check_s"], 240, "重启后 attempts 继续翻倍")
            self.assertEqual(info["outage_s"], 180, "重启后 outage 仍从首次失败起算")
            # 窗口到期时带出的 suppressed/deferred 必须包含重启前的计数。
            info = b2.note_missing(("newapi",), 4600.0)
            self.assertTrue(info["emit"])
            self.assertEqual(info["suppressed"], 2)
            self.assertEqual(info["deferred"], 1)
            self.assertEqual(info["outage_s"], 3600)

    def test_note_skipped_gates_without_outage_or_deferred(self):
        """纯 repo_empty/repo_absent skip：不建 outage 窗口、不计 deferred。

        回归背景：空壳源持续约 9h 时旧路径每 1800s 记一次
        workspace_sync_failed（attempt=23、outage_s=32931、deferred 不断累加），
        源没恢复不是租约故障。skip 只用固定间隔（退避上限）门控复查。
        """
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / el.WORKSPACE_SYNC_BACKOFF_STATE_NAME
            b = el.WorkspaceSyncBackoff(
                initial_s=60, factor=2, max_s=1800, log_window_s=3600,
                persist_path=path,
            )
            info = b.note_skipped(("newapi",), 1000.0)
            self.assertTrue(info["emit"])
            self.assertEqual(info["next_check_s"], 1800)
            self.assertEqual(info["suppressed"], 0)
            snap = b.snapshot()
            self.assertEqual(snap["missing"], ())
            self.assertEqual(snap["repos"], {})
            self.assertAlmostEqual(snap["skipped"]["newapi"]["next_at"], 2800.0)
            self.assertFalse(b.allows(2799.0))
            # skip 态轮询被挡是预期节奏：不计 deferred、不建 outage 日志条目。
            b.note_deferred(1500.0)
            snap = b.snapshot()
            self.assertEqual(snap["repos"], {})
            self.assertTrue(b.allows(2800.0))
            # 窗口内再 skip：不重复打日志（emit=False，只累加 suppressed）。
            info = b.note_skipped(("newapi",), 2800.0)
            self.assertFalse(info["emit"])
            # 落盘恢复后 skip 门控仍在；旧文件无 skipped 键的兼容见恢复路径。
            restored = el.WorkspaceSyncBackoff(persist_path=path)
            rsnap = restored.snapshot()
            self.assertEqual(rsnap["missing"], ())
            self.assertAlmostEqual(rsnap["skipped"]["newapi"]["next_at"], 4600.0)
            self.assertFalse(restored.allows(4599.0))
            # 转入 outage 态（git_missing 等）时 skip 清掉，两态互斥。
            restored.note_missing(("newapi",), 4600.0)
            self.assertEqual(restored.snapshot()["skipped"], {})
            # note_ok 清空 skip 态。
            restored.note_skipped(("newapi",), 4700.0)
            restored.note_ok(4800.0)
            self.assertEqual(restored.snapshot()["skipped"], {})
            self.assertTrue(restored.allows(4800.0))

    def test_corrupt_or_missing_state_falls_back_and_recovers(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / el.WORKSPACE_SYNC_BACKOFF_STATE_NAME
            b_missing = el.WorkspaceSyncBackoff(persist_path=path)
            self.assertEqual(b_missing.snapshot()["missing"], ())
            self.assertTrue(b_missing.allows(0.0))

            path.write_text("{not-json")
            with self.assertLogs(el.logger, level="WARNING") as logs:
                b_corrupt = el.WorkspaceSyncBackoff(persist_path=path)
            self.assertEqual(b_corrupt.snapshot()["missing"], ())
            self.assertTrue(b_corrupt.allows(0.0), "损坏文件必须回退内存默认")
            self.assertIn("workspace_sync_state_unreadable", "\n".join(logs.output))
            self.assertTrue(
                list(path.parent.glob(f"{el.WORKSPACE_SYNC_BACKOFF_STATE_NAME}.corrupt-*"))
            )
            self.assertTrue(b_corrupt.note_missing(("newapi",), 100.0)["emit"])
            self.assertTrue(path.exists())
            restored = el.WorkspaceSyncBackoff(persist_path=path)
            self.assertEqual(restored.snapshot()["missing"], ("newapi",))

    def test_persist_write_failure_does_not_block_sync_state(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / el.WORKSPACE_SYNC_BACKOFF_STATE_NAME
            b = el.WorkspaceSyncBackoff(persist_path=path)
            with mock.patch.object(el.os, "replace", side_effect=OSError("disk full")):
                with self.assertLogs(el.logger, level="WARNING") as logs:
                    info = b.note_missing(("newapi",), 10.0)
            self.assertTrue(info["emit"])
            self.assertEqual(info["next_check_s"], 60)
            self.assertEqual(b.snapshot()["repos"]["newapi"]["attempts"], 1)
            self.assertIn("workspace_sync_state_save_failed", "\n".join(logs.output))


class WorkspaceSyncBackoffManagerTest(unittest.TestCase):
    """LeaseManager 接线：缺源被退避挡下、瞬时错误照旧重试、恢复后回归同步。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            ttl_s=3600,
            monitor_interval_s=3600,
            sync_workspace=False,  # 先关，避免 create 时后台 sync 干扰计数
            sync_min_age_s=0,
            workspace_src_root=str(self.base),
        )
        seed_git_cred_source(self.base)
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda _slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
        )
        self.rec = self.mgr.create("primary", async_=False)
        self.cfg.sync_workspace = True
        # 假时钟：从租约 started 起算，年龄门/退避/汇总都用它。
        self.clock = [float(self.rec.get("started") or time.time())]
        self.mgr.now = lambda: self.clock[0]
        self.fetch_calls = 0

    def tearDown(self):
        self.mgr.shutdown()

    def _missing_fetch(self):
        self.fetch_calls += 1
        raise el.WorkspaceSourceMissing(["newapi/src"], self.base)

    def _empty_shell_source(self) -> Path:
        """现网空仓形态：newapi 目录在，但只剩恢复占位与 .secrets。"""
        shell = self.base / "newapi"
        (shell / ".secrets").mkdir(parents=True, exist_ok=True)
        (shell / ".restore-placeholder").write_text(
            "placeholder to restore executor cwd\n"
        )
        return self.base

    def _absent_source(self) -> Path:
        """现网源仓缺失形态：整个 newapi 目录不在挂载里。"""
        shutil.rmtree(self.base / "newapi", ignore_errors=True)
        return self.base

    def _deferred(self, now: float) -> None:
        self.clock[0] = now
        self.mgr._maybe_deferred_workspace_sync(self.rec, now)
        deadline = time.time() + 5
        while self.mgr._syncing and time.time() < deadline:
            time.sleep(0.005)

    def test_source_missing_backs_off_and_suppresses_logs(self):
        self.mgr.workspace_fetch_file = self._missing_fetch
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self._deferred(t0)
            self.assertEqual(self.fetch_calls, 1)
            # 退避内：不再 spawn 注定失败的 fetch，只累加 deferred。
            self._deferred(t0 + 10)
            self._deferred(t0 + 30)
            self.assertEqual(self.fetch_calls, 1)
        lines = [ln for ln in logs.output if "workspace_sync_failed" in ln]
        self.assertEqual(len(lines), 1, "同 repo 同错误窗口内只记首条")
        self.assertIn("error=source_missing", lines[0])
        self.assertIn("repos=newapi", lines[0])
        self.assertIn("next_check_s=60", lines[0])
        # 缺源状态仍可观测：租约 last_error 带 repo 名。
        self.assertEqual(
            self.mgr.get(self.rec["id"])["error"],
            "workspace_sync_failed:source_missing:newapi",
        )
        # 到期后再次尝试，退避翻倍。
        self._deferred(t0 + 60)
        self.assertEqual(self.fetch_calls, 2)
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["repos"]["newapi"]["attempts"], 2)
        self.assertAlmostEqual(snap["repos"]["newapi"]["next_at"], t0 + 60 + 120)

    def test_empty_shell_source_no_data_without_outage_or_error(self):
        """现网空仓形态（repo_empty）：显式 no_data，不报 error/skipped 刷屏。"""
        self._empty_shell_source()
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="INFO") as logs:
            self._deferred(t0)
        joined = "\n".join(logs.output)
        lines = [ln for ln in logs.output if "workspace_sync_no_data" in ln]
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("stage=fetch", lines[0])
        self.assertIn("status=no_data", lines[0])
        self.assertIn("source=missing", lines[0])
        self.assertIn("repos=newapi", lines[0])
        self.assertIn("reason=newapi=repo_empty", lines[0])
        self.assertIn("missing=newapi/src", lines[0])
        self.assertIn("action=no_data", lines[0])
        self.assertNotIn("error=", lines[0])
        # 缺失不是故障：不出现 failed/skipped 行，也没有误导性的 git 诊断。
        self.assertNotIn("workspace_sync_failed", joined)
        self.assertNotIn("workspace_sync_skipped", joined)
        self.assertNotIn("workspace_source_git", joined)
        rec = self.mgr.get(self.rec["id"])
        self.assertIsNone(rec["error"], "no_data 不应把 error/last_error 留成故障")
        self.assertEqual(rec["workspace_sync_state"], el.WORKSPACE_SYNC_STATE_NO_DATA)
        self.assertEqual(rec["workspace_sync_reason"], "newapi=repo_empty")
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["missing"], ())
        self.assertEqual(snap["repos"], {}, "repo_empty 不计 attempt/outage")
        self.assertAlmostEqual(snap["skipped"]["newapi"]["next_at"], t0 + 1800)
        # 门控期内轮询：不重复 fetch、不计 deferred（状态不变）。
        self._deferred(t0 + 30)
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["repos"], {})
        self.assertAlmostEqual(snap["skipped"]["newapi"]["next_at"], t0 + 1800)
        # 到期复查仍是空仓：继续 no_data，仍不建 outage/error。
        with self.assertLogs(el.logger, level="INFO"):
            self._deferred(t0 + 1800)
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["missing"], ())
        self.assertEqual(snap["repos"], {})
        self.assertAlmostEqual(snap["skipped"]["newapi"]["next_at"], t0 + 3600)

    def test_absent_source_repo_no_data_without_outage_or_error(self):
        """现网源仓缺失形态（repo_absent）：整个 newapi 不在挂载也走 no_data。"""
        self._absent_source()
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="INFO") as logs:
            self._deferred(t0)
        joined = "\n".join(logs.output)
        lines = [ln for ln in logs.output if "workspace_sync_no_data" in ln]
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("status=no_data", lines[0])
        self.assertIn("source=missing", lines[0])
        self.assertIn("repos=newapi", lines[0])
        self.assertIn("reason=newapi=repo_absent", lines[0])
        self.assertIn("missing=newapi/src", lines[0])
        self.assertIn("action=no_data", lines[0])
        self.assertNotIn("error=", lines[0])
        self.assertNotIn("workspace_sync_failed", joined)
        self.assertNotIn("workspace_sync_skipped", joined)
        self.assertNotIn("workspace_source_git", joined)
        rec = self.mgr.get(self.rec["id"])
        self.assertIsNone(rec["error"])
        self.assertEqual(rec["workspace_sync_state"], el.WORKSPACE_SYNC_STATE_NO_DATA)
        self.assertEqual(rec["workspace_sync_reason"], "newapi=repo_absent")
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["missing"], ())
        self.assertEqual(snap["repos"], {})
        self.assertAlmostEqual(snap["skipped"]["newapi"]["next_at"], t0 + 1800)

    def test_git_missing_source_still_logs_failed_with_classification(self):
        """残缺 checkout（git_missing）不是纯空壳：保持 outage 路径与分类日志。"""
        for rel in el.WORKSPACE_PATHS:
            if rel != "newapi/.git":
                (self.base / rel).mkdir(parents=True, exist_ok=True)
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self._deferred(t0)
        joined = "\n".join(logs.output)
        lines = [ln for ln in logs.output if "error=source_missing" in ln]
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("stage=fetch", lines[0])
        self.assertIn("repos=newapi", lines[0])
        self.assertIn("reason=newapi=git_missing", lines[0])
        self.assertIn("missing=newapi/.git", lines[0])
        # .git 不存在报 absent（不是 unverified），且 checkout 在时仍要记这行。
        self.assertIn("workspace_source_git repo=newapi origin=absent", joined)
        self.assertIn("detail=no_git_dir", joined)
        self.assertEqual(
            self.mgr.get(self.rec["id"])["error"],
            "workspace_sync_failed:source_missing:newapi:newapi=git_missing",
        )
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["missing"], ("newapi",))
        self.assertEqual(snap["repos"]["newapi"]["attempts"], 1)
        self.assertEqual(snap["skipped"], {})

    def test_source_recovery_clears_backoff_and_resumes_sync(self):
        self.mgr.workspace_fetch_file = self._missing_fetch
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="WARNING"):
            self._deferred(t0)
            self._deferred(t0 + 60)
        self.assertEqual(self.fetch_calls, 2)
        tar = self.base / "sync.tar.gz"
        tar.write_bytes(b"x" * 100)
        self.mgr.workspace_fetch_file = lambda: str(tar)
        with self.assertLogs(el.logger, level="INFO") as logs:
            self._deferred(t0 + 180)  # 第二次失败后的下一个允许检查点
        self.assertTrue(self.mgr.get(self.rec["id"]).get("workspace_synced_at"))
        snap = self.mgr._ws_backoff.snapshot()
        self.assertEqual(snap["missing"], ())
        self.assertEqual(snap["repos"], {})
        self.assertTrue(self.mgr._ws_backoff.allows(t0 + 181))
        recovery = [ln for ln in logs.output if "workspace_sync_recovered" in ln]
        self.assertEqual(len(recovery), 1)
        self.assertIn("repos=newapi", recovery[0])
        self.assertIn("outage_s=180", recovery[0])

    def test_backoff_persists_in_store_state_dir(self):
        self.mgr.workspace_fetch_file = self._missing_fetch
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="WARNING"):
            self._deferred(t0)
        state_path = self.base / el.WORKSPACE_SYNC_BACKOFF_STATE_NAME
        self.assertTrue(state_path.is_file(), "退避状态应落到 state.json 同目录")
        restored = el.WorkspaceSyncBackoff(persist_path=state_path)
        snap = restored.snapshot()
        self.assertEqual(snap["missing"], ("newapi",))
        self.assertEqual(snap["repos"]["newapi"]["attempts"], 1)
        self.assertAlmostEqual(snap["repos"]["newapi"]["next_at"], t0 + 60)

    def test_transient_fetch_error_keeps_retrying_every_tick(self):
        def boom():
            self.fetch_calls += 1
            raise RuntimeError("tar boom")

        self.mgr.workspace_fetch_file = boom
        t0 = self.clock[0]
        with self.assertLogs(el.logger, level="WARNING") as logs:
            self._deferred(t0)
            self._deferred(t0 + 1)
        self.assertEqual(self.fetch_calls, 2, "瞬时错误不进长退避，仍每轮重试")
        self.assertEqual(self.mgr._ws_backoff.snapshot()["missing"], ())
        lines = [ln for ln in logs.output if "workspace_sync_failed" in ln]
        self.assertEqual(len(lines), 2, "瞬时错误日志语义不变，不抑制")
        self.assertIn("tar boom", lines[0])


class SyncReasonClassifyTest(unittest.TestCase):
    def test_classify_distinct_reasons(self):
        c = el.LeaseManager._classify_sync_reason
        self.assertEqual(c(RuntimeError("GET returned 404")), "upload_404")
        self.assertEqual(c(RuntimeError("websocket connection closed")), "upload_closed")
        self.assertEqual(c(None, "Kernel is dead"), "kernel_dead")
        self.assertEqual(c(RuntimeError("runtime was released")), "runtime_released")
        self.assertEqual(c(RuntimeError("boom")), "upload_error:RuntimeError")
        self.assertEqual(c(None, "plain failure"), "upload_failed")


class GitCredPresyncHardenTest(unittest.TestCase):
    """2026-12-10 inc：源头凭据缺失时创建必须明确失败，不得静默放行。

    背景：租约 bootstrap cell 里有 ensure_git_credentials 硬关卡，源头文件
    丢失时 presync 只记 warning 就放行，新租约 100% 死在 bootstrap，白烧
    creates/预算。这里断言两条确定性路径：

    1. 源头缺失：create() 在写状态、allocate 之前就抛
       GitCredentialsMissing（错误信息只含路径）；
    2. 源头存在：presync 正常 stage，且凭据值不进租约记录/日志/state。

    全部用临时目录 + 假 runtime；假凭据只是哨兵字符串，不触网、不读真实凭据。
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=60,
            sync_workspace=False,
            workspace_src_root=str(self.base),
        )
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )

    def tearDown(self):
        self.mgr.shutdown()

    def test_create_blocked_when_source_missing(self):
        # 先造一份假凭据再删掉：断言错误/日志里不残留任何凭据值。
        src = seed_git_cred_source(self.base)
        src.unlink()
        with self.assertRaises(el.GitCredentialsMissing) as ctx:
            self.mgr.create("primary", async_=False)
        exc = ctx.exception
        self.assertEqual(exc.error_code, el.GIT_CREDENTIALS_MISSING)
        self.assertIn(str(src), str(exc), "错误信息必须指明缺失的路径")
        self.assertIn("拒绝创建租约", str(exc))
        # 没有任何凭据值，也没有分配 runtime / 落库：创建被真正阻断。
        self.assertNotIn("sentinel-pass", str(exc))
        self.assertEqual(self.rt.allocate_calls, [], "缺失时连 runtime 都不能分配")
        self.assertEqual(self.rt.sessions, [])
        self.assertEqual(self.store.leases(), [], "缺失时不能留下半成品租约")
        self.assertFalse(self.store.path.exists())

    def test_create_blocked_when_source_is_empty(self):
        src = seed_git_cred_source(self.base)
        src.write_text("")  # 空文件同样不可用：staged 空凭据只会让 git 401
        with self.assertRaises(el.GitCredentialsMissing):
            self.mgr.create("primary", async_=False)
        self.assertEqual(self.store.leases(), [])
        self.assertEqual(self.rt.allocate_calls, [])

    def test_create_stages_source_when_present(self):
        seed_git_cred_source(self.base)
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        codes = [e["code"] for e in self.rt.execs]
        cred_cells = [c for c in codes if "__GITCRED__" in c]
        self.assertEqual(len(cred_cells), 1, "源头存在时必须预同步一次凭据")
        self.assertIn("/work/gitcred-stage/.git-credentials", cred_cells[0])
        boot_idx = next(i for i, c in enumerate(codes) if "__BRIDGE_BOOTSTRAP__" in c)
        self.assertLess(
            next(i for i, c in enumerate(codes) if "__GITCRED__" in c),
            boot_idx,
            "凭据 stage 必须在 bootstrap cell 之前",
        )
        dumped = json.dumps(rec, ensure_ascii=False) + self.store.path.read_text()
        self.assertNotIn("sentinel-pass", dumped, "凭据值绝不进租约记录/state")

    def test_sync_strict_raises_after_source_removed(self):
        src = seed_git_cred_source(self.base)
        rec = self.mgr.create("primary", async_=False)
        self.rt.execs.clear()
        src.unlink()
        live = dict(self.mgr._live.get(rec["id"]) or {})
        # 非严格（active 周期同步）：只记 error 并返回 False，不抛。
        with self.assertLogs("executor_lease", level="ERROR") as logs:
            self.assertFalse(self.mgr._sync_git_credentials(rec["id"], live))
        self.assertIn("no-local-cred", "\n".join(logs.output))
        self.assertIn(str(src), "\n".join(logs.output))
        self.assertNotIn("sentinel-pass", "\n".join(logs.output))
        self.assertFalse(any("__GITCRED__" in e["code"] for e in self.rt.execs))
        # 严格（创建/bootstrap 预同步）：明确抛出，信息只含路径。
        with self.assertRaises(el.GitCredentialsMissing) as ctx:
            self.mgr._sync_git_credentials(rec["id"], live, strict=True)
        self.assertIn(str(src), str(ctx.exception))
        self.assertNotIn("sentinel-pass", str(ctx.exception))

    def test_bootstrap_rechecks_source_before_allocate(self):
        seed_git_cred_source(self.base)
        lid = "aabbccddeeff"
        self.store.add_lease(
            {
                "id": lid,
                "account": "primary",
                "status": el.LEASE_STARTING,
                "accelerator": "CPU",
                "name": "colab-a",
                "created": 1000.0,
                "updated": 1000.0,
                "started": None,
                "finished": None,
                "expires_at": 99999.0,
                "role": "active",
            }
        )
        (self.base / "newapi" / ".secrets" / "git-credentials").unlink()
        self.mgr._bootstrap(lid, "primary")
        row = self.store.find_lease(lid)
        self.assertEqual(row["status"], el.LEASE_FAILED)
        self.assertIn("git-credentials", row["error"])
        self.assertEqual(self.rt.allocate_calls, [], "源头缺失时 bootstrap 不得分配 runtime")
        self.assertEqual(self.rt.sessions, [])


def _run_pi_probe_template(code, *, pi_exists=True, npm_ok=True, pi_version="1.8.0"):
    """在控制面用假 subprocess/os 跑渲染后的 pi 探活片段，验证真实模板行为。"""
    state = {"pi": bool(pi_exists)}
    real_isfile, real_lexists, real_access = os.path.isfile, os.path.lexists, os.access

    def fake_run(cmd, **_kw):
        if "pgrep" in cmd:
            return mock.Mock(returncode=0, stdout="bridge serve -name colab\n", stderr="")
        if "/usr/local/bin/node" in cmd and "--version" in cmd:
            return mock.Mock(returncode=0, stdout="v22.23.4\n", stderr="")
        if "/usr/local/bin/pi" in cmd and "--version" in cmd:
            if state["pi"]:
                return mock.Mock(returncode=0, stdout=pi_version + "\n", stderr="")
            return mock.Mock(returncode=1, stdout="", stderr="not found")
        if "npm" in cmd and (" i -g " in cmd or " install " in cmd):
            state["pi"] = bool(npm_ok)
            return mock.Mock(returncode=0 if npm_ok else 1, stdout="", stderr="")
        return mock.Mock(returncode=0, stdout="", stderr="")

    def fake_isfile(path):
        if str(path) == "/usr/local/bin/pi":
            return state["pi"]
        if str(path) == "/usr/local/bin/node":
            return True
        return real_isfile(path)

    def fake_lexists(path):
        if str(path) in ("/usr/local/bin/node", "/usr/local/bin/npm", "/usr/local/bin/npx"):
            return True
        return real_lexists(path)

    def fake_access(path, mode):
        if str(path) == "/usr/local/bin/pi":
            return state["pi"]
        return real_access(path, mode)

    buf = io.StringIO()
    with mock.patch("subprocess.run", side_effect=fake_run), \
            mock.patch.object(os.path, "isfile", side_effect=fake_isfile), \
            mock.patch.object(os.path, "lexists", side_effect=fake_lexists), \
            mock.patch.object(os, "access", side_effect=fake_access), \
            mock.patch.object(os, "makedirs"), \
            mock.patch("sys.stdout", buf):
        exec(code, {"__name__": "__probe_pi_test__"})
    raw = el._marker(buf.getvalue(), "__BRIDGE_PROBE__")
    probe = json.loads(raw) if raw else {}
    raw_pi = el._marker(buf.getvalue(), "__BRIDGE_PI_PROBE__")
    pi = json.loads(raw_pi) if raw_pi else {}
    return probe, pi


class ProbePiTemplateTest(unittest.TestCase):
    """探活模板本身：pi 在/不在、重装成功/失败的判定必须可离线复现。"""

    def setUp(self):
        self.cfg = el.LeaseConfig()

    def test_pi_present_reports_alive(self):
        probe, pi = _run_pi_probe_template(el.build_probe_script(self.cfg))
        self.assertTrue(probe["alive"])
        self.assertTrue(probe["serve_alive"])
        self.assertTrue(pi["ok"])
        self.assertFalse(pi["missing"])
        self.assertEqual(pi["version"], "1.8.0")

    def test_pi_missing_reports_not_alive(self):
        probe, pi = _run_pi_probe_template(
            el.build_probe_script(self.cfg), pi_exists=False
        )
        self.assertFalse(probe["alive"])
        self.assertTrue(probe["serve_alive"], "serve 还在，只有 pi 丢了")
        self.assertTrue(pi["missing"])
        self.assertFalse(pi["ok"])

    def test_pi_version_mismatch_warns_but_stays_alive(self):
        probe, pi = _run_pi_probe_template(
            el.build_probe_script(self.cfg), pi_version="1.7.0"
        )
        self.assertEqual(pi["warning"], "pi_version_mismatch")
        self.assertTrue(pi["ok"])
        self.assertTrue(probe["alive"])

    def test_repair_success_restores_alive(self):
        probe, pi = _run_pi_probe_template(
            el.build_probe_script(self.cfg, repair_pi=True), pi_exists=False, npm_ok=True
        )
        self.assertTrue(pi["repair_attempted"])
        self.assertTrue(pi["repair_ok"])
        self.assertTrue(pi["ok"])
        self.assertTrue(probe["alive"])

    def test_repair_failure_stays_not_alive(self):
        probe, pi = _run_pi_probe_template(
            el.build_probe_script(self.cfg, repair_pi=True), pi_exists=False, npm_ok=False
        )
        self.assertTrue(pi["repair_attempted"])
        self.assertFalse(pi["repair_ok"])
        self.assertTrue(pi["missing"])
        self.assertFalse(probe["alive"])

    def test_probe_reuses_bootstrap_install_pi(self):
        code = el.build_probe_script(self.cfg, repair_pi=True)
        self.assertIn("def install_pi(node_version):", code)
        self.assertIn("def npm_installer(unit, facts):", code)
        self.assertIn("def _node_version_of(facts):", code)
        self.assertIn("i -g --prefix %s", code)
        self.assertIn("REPAIR_PI = True", code)


class ProbePiRecoveryTest(unittest.TestCase):
    """_probe_active：重装成功恢复 / 重装失败 degraded，不误杀租约。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.store = sch.StateStore(self.base / "state.json")
        self.rt = FakeRuntime()
        self.cfg = el.LeaseConfig(
            bridge_url="https://colab.example/dl/bridge/deadbeef",
            bridge_sha256="deadbeef",
            ttl_s=3600,
            monitor_interval_s=0.02,
            sync_workspace=False,
            workspace_src_root=str(self.base),
        )
        seed_git_cred_source(self.base)
        self.mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=self.cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )
        self.cfg.probe_interval_s = 0.001

    def tearDown(self):
        self.mgr.shutdown()
        self._tmp.cleanup()

    def _probe_once(self, rec):
        live = dict(self.mgr._live[rec["id"]])
        return self.mgr._probe_once(
            live.get("proxy_url") or "", live.get("proxy_token") or "",
            live.get("kernel_id") or "", TOKEN, live.get("endpoint") or "",
            cfg=self.mgr._lease_cfg(rec), lease_id=rec["id"], account=rec.get("account") or "",
        )

    def test_pi_missing_not_alive_logs_structured_and_survival(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_PI_MISSING
        with mock.patch.object(el.survival_log, "record") as recorded:
            alive, err, runtime_alive = self._probe_once(rec)
        self.assertFalse(alive)
        self.assertTrue(runtime_alive)
        self.assertIn("pi_unhealthy", err)
        events = [c.args[3] for c in recorded.call_args_list]
        self.assertIn(el.survival_log.EVENT_PI_MISSING, events)
        self.assertTrue(all(c.args[0] == "colab" and c.args[2] == rec["id"]
                            for c in recorded.call_args_list))

    def test_pi_version_mismatch_logs_survival_event(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_PI_VERSION_MISMATCH
        with mock.patch.object(el.survival_log, "record") as recorded:
            alive, err, _ = self._probe_once(rec)
        self.assertTrue(alive)
        self.assertEqual(err, "")
        events = [c.args[3] for c in recorded.call_args_list]
        self.assertIn(el.survival_log.EVENT_PI_VERSION_MISMATCH, events)

    def test_repair_success_recovers_lease(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_PI_REPAIRED
        seen: list[str] = []
        orig = self.mgr.execute_code

        def capture(*args, **kwargs):
            seen.append(args[3])
            return orig(*args, **kwargs)

        self.mgr.execute_code = capture
        with mock.patch.object(el.survival_log, "record") as recorded:
            self.mgr._probe_active(rec, time.time() + 1000)
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE)
        self.assertEqual(out.get("probe_failures"), 0)
        self.assertFalse(out.get("degraded"))
        probes = [c for c in seen if "__BRIDGE_PI_PROBE__" in c]
        self.assertTrue(probes)
        self.assertIn("REPAIR_PI = True", probes[0])
        self.assertIn("install_pi(node_version)", probes[0])
        events = [c.args[3] for c in recorded.call_args_list]
        self.assertIn(el.survival_log.EVENT_PI_REPAIRED, events)

    def test_repair_failure_degrades_without_killing_lease(self):
        rec = self.mgr.create("primary", async_=False)
        self.rt.probe_stdout = PROBE_PI_REPAIR_FAILED
        boots_before = len([e for e in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in e["code"]])
        with mock.patch.object(el.survival_log, "record") as recorded:
            self.mgr._probe_active(rec, time.time() + 1000)
            mid = self.mgr.get(rec["id"])
            self.assertEqual(mid.get("probe_failures"), 1)
            self.assertFalse(mid.get("degraded"))
            self.mgr._probe_active(mid, time.time() + 2000)
        out = self.mgr.get(rec["id"])
        self.assertEqual(out["status"], el.LEASE_ACTIVE, "pi 缺失不能立即杀租约")
        self.assertTrue(out.get("degraded"))
        self.assertEqual(out.get("probe_failures"), 2)
        boots_after = len([e for e in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in e["code"]])
        self.assertEqual(boots_after, boots_before, "pi 故障不应误触发 serve 原地重启")
        events = [c.args[3] for c in recorded.call_args_list]
        self.assertIn(el.survival_log.EVENT_PI_REPAIR_FAILED, events)
        self.assertIn(el.survival_log.EVENT_PI_MISSING, events)
        self.assertIn(el.survival_log.EVENT_PI_DEGRADED, events)


if __name__ == "__main__":
    unittest.main()
