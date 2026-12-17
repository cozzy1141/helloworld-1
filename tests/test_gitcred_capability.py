#!/usr/bin/env python3
"""git 凭据 capability-only 模式的离线测试（tests/test_gitcred_capability.py）。

验证三件事：
1. 默认关：旧路径（写 /work/gitcred-stage/.git-credentials + store helper）不变。
2. 开：不写任何 .git-credentials、不设 store helper，只透传 BRIDGE_CRED_* 七值、
   helper 指向 !cred-git-helper，并 scrub 既有副本（只 stat/unlink，不读内容）。
3. 缺值/非法值 fail-closed：不回退 PAT，日志/审计无明文。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import lease_health as lh  # noqa: E402
import provider_bootstrap as pb  # noqa: E402
import scheduler as sch  # noqa: E402

TOKEN = "ya29.capability-test-account-token"
RELAY_TOKEN = "relay-token-capability-test"
PROXY_TOKEN = "proxy-token-capability-test"
OK_STDOUT = (
    "__BRIDGE_PID__ 4242\n"
    "__BRIDGE_NODE__ 22.23.4\n"
    "__BRIDGE_PI__ 1.8.0\n"
    "__BRIDGE_STATE__ cached\n"
    "__BRIDGE_BOOTSTRAP__ ok\n"
)
#: 明显占位 capability，不是任何真实凭据。
CRED_ENV = {
    "BRIDGE_CRED_URL": "https://cred.invalid/broker",
    "BRIDGE_CRED_TOKEN": "cbt_placeholder-not-a-real-token-0001",
    "BRIDGE_CRED_EXPIRES": "2099-01-01T12:00:00Z",
    "BRIDGE_CRED_MAX_EXPIRES": "2099-01-01T20:00:00Z",
    "BRIDGE_CRED_ID": "cap-placeholder-1",
    "BRIDGE_CRED_LANE": "lane-placeholder",
    "BRIDGE_CRED_LEASE": "lease-placeholder",
}
CAPABILITY_MARKER = "__GITCRED_CAPABILITY__"
SCRUB_MARKER = "__GITCRED_SCRUB__"


class FakeRuntime:
    def __init__(self):
        self.execs: list[str] = []
        self.allocate_calls: list[tuple] = []
        self.unassigns: list[tuple] = []
        self.endpoint = "m-s-capability"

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
        return "kernel-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        self.execs.append(code)
        if CAPABILITY_MARKER in code:
            return CAPABILITY_MARKER + " " + json.dumps(
                {
                    "mode": "capability",
                    "keys": sorted(gc.CAPABILITY_KEYS),
                    "helper": "!cred-git-helper",
                    "configs": ["/root/.gitconfig", "/tmp/.gitconfig"],
                    "scrub": {
                        "removed": ["/work/gitcred-stage"],
                        "absent": [],
                        "helper_unset": ["/root/.gitconfig"],
                    },
                },
                sort_keys=True,
            ), "", 0
        if SCRUB_MARKER in code:
            return SCRUB_MARKER + " " + json.dumps(
                {"removed": ["/work/gitcred-stage"], "absent": [], "helper_unset": []},
                sort_keys=True,
            ), "", 0
        if "__BRIDGE_PROBE__" in code:
            return (
                'probe\n__BRIDGE_PROBE__ {"alive": true, "serve_alive": true, '
                '"output": "bridge serve"}\n',
                "",
                0,
            )
        return OK_STDOUT, "", 0

    def unassign(self, token, endpoint):
        self.unassigns.append((token, endpoint))


class CapabilityModeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self._saved_env = {
            k: os.environ.get(k) for k in (gc.CAPABILITY_ENV, *gc.CAPABILITY_KEYS)
        }
        for key in (gc.CAPABILITY_ENV, *gc.CAPABILITY_KEYS):
            os.environ.pop(key, None)
        cred_dir = self.base / "newapi" / ".secrets"
        cred_dir.mkdir(parents=True, exist_ok=True)
        self.cred_src = cred_dir / "git-credentials"
        self.cred_src.write_text("https://placeholder:placeholder@github.com\n")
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
        self._mgr_extra: list[el.LeaseManager] = []
        self.mgr = self._manager()

    def _manager(self, **cfg_kw) -> el.LeaseManager:
        if cfg_kw:
            cfg = el.LeaseConfig(
                bridge_url=self.cfg.bridge_url,
                bridge_sha256=self.cfg.bridge_sha256,
                ttl_s=3600,
                monitor_interval_s=0.02,
                sync_workspace=False,
                workspace_src_root=str(self.base),
                **cfg_kw,
            )
        else:
            cfg = self.cfg
        mgr = el.LeaseManager(
            self.store,
            token_for=lambda slug: TOKEN,
            relay_token=RELAY_TOKEN,
            config=cfg,
            allocate=self.rt.allocate,
            start_keepalive=self.rt.start_keepalive,
            create_session=self.rt.create_session,
            execute_code=self.rt.execute_code,
            unassign=self.rt.unassign,
            allocate_existing=self.rt.allocate_existing,
        )
        self._mgr_extra.append(mgr)
        return mgr

    def tearDown(self):
        for mgr in [self.mgr, *self._mgr_extra]:
            try:
                mgr.shutdown()
            except Exception:  # noqa: BLE001
                pass
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    # —— 默认关：旧路径不变 ——

    def test_default_still_writes_staged_pat_and_store_helper(self):
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)
        staged = [c for c in self.rt.execs if "__GITCRED__ ok" in c]
        self.assertTrue(staged, "默认模式应仍走 staged PAT 预同步")
        code = staged[0]
        self.assertIn("/work/gitcred-stage/.git-credentials", code)
        self.assertIn("store --file=/work/gitcred-stage/.git-credentials", code)
        self.assertNotIn("BRIDGE_CRED_", code)
        self.assertFalse(any(CAPABILITY_MARKER in c for c in self.rt.execs))
        bootstrap = [c for c in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in c][0]
        self.assertIn("GIT_CRED_CAPABILITY = False", bootstrap)
        self.assertIn("gitcred_state = ensure_git_credentials()", bootstrap)

    # —— 开：不写任何凭据文件，只透传七值 + helper + scrub ——

    def test_capability_never_writes_staged_credentials(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        # 源头 PAT 不存在也必须能跑（不再读它）。
        self.cred_src.unlink()
        rec = self.mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_ACTIVE)

        injected = [c for c in self.rt.execs if CAPABILITY_MARKER in c]
        self.assertEqual(len(injected), 1)
        code = injected[0]
        for key, value in CRED_ENV.items():
            self.assertIn(key, code)
            self.assertIn(value, code)  # 透传（同一 execute_code 信任边界）
        self.assertNotIn("base64.b64decode", code)
        self.assertNotIn("GIT_CRED_DEFAULT_HELPER", code)
        self.assertNotIn("shutil.copyfile", code)
        self.assertNotIn("open('/work/gitcred-stage", code)
        self.assertNotIn("open(\"/work/gitcred-stage", code)
        self.assertIn("!cred-git-helper", code)
        # scrub 与注入同一 cell：删除旧副本 + 清 store 指针。
        for path in gc.SCRUB_FILES:
            self.assertIn(path, code)
        for path in gc.SCRUB_DIRS:
            self.assertIn(path, code)
        # 旧 staged 预同步 cell（__GITCRED__ ok）一次都不应执行；capability
        # 入口本身只做 env 透传 + scrub（unlink/rmtree），不写入任何凭据文件。
        self.assertFalse(any("__GITCRED__ ok" in c for c in self.rt.execs))
        bootstrap = [c for c in self.rt.execs if "__BRIDGE_BOOTSTRAP__" in c][0]
        self.assertIn("GIT_CRED_CAPABILITY = True", bootstrap)
        self.assertIn("gitcred_state = ensure_git_cred_capability()", bootstrap)

    def test_capability_audit_and_logs_have_no_plaintext(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        with self.assertLogs(level="INFO") as logs:
            self.mgr.create("primary", async_=False)
        text = "\n".join(logs.output)
        self.assertIn("gitcred_capability_injected", text)
        self.assertNotIn(CRED_ENV["BRIDGE_CRED_TOKEN"], text)
        self.assertNotIn(CRED_ENV["BRIDGE_CRED_URL"], text)
        # 审计里有指纹/宿主，但永远没有值。
        self.assertIn(gc.token_fingerprint(CRED_ENV["BRIDGE_CRED_TOKEN"]), text)

    def test_bootstrap_render_has_capability_branch(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        code = el.build_bootstrap(self.cfg, RELAY_TOKEN)
        compile(code, "<capability-bootstrap>", "exec")
        self.assertIn("GIT_CRED_CAPABILITY = True", code)
        self.assertIn("gitcred_state = ensure_git_cred_capability()", code)
        self.assertIn("scrub_git_cred_staging()", code)
        self.assertNotIn("GIT_CRED_CAPABILITY = False", code)

    def test_ensure_lease_staging_capability_skips_pat_audit(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        rec = self.mgr.create("primary", async_=False)
        summary = self.mgr.ensure_lease_staging(rec["id"])
        self.assertEqual(summary["mode"], gc.MODE_CAPABILITY)
        self.assertEqual(summary["cred_files"], 0)
        self.assertFalse(summary["pat_staging"])
        self.assertEqual(summary["capability_keys"], 7)
        self.assertFalse(any("__LEASE_STAGING__" in c for c in self.rt.execs))

    def test_stop_scrubs_staged_copies_in_capability_mode(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        rec = self.mgr.create("primary", async_=False)
        before = len(self.rt.execs)
        self.mgr.stop(rec["id"], async_=False)
        stopped = self.mgr.get(rec["id"])
        self.assertEqual(stopped["status"], el.LEASE_STOPPED)
        scrub = [c for c in self.rt.execs[before:] if SCRUB_MARKER in c]
        self.assertEqual(len(scrub), 1)
        for path in gc.SCRUB_DIRS + gc.SCRUB_FILES:
            self.assertIn(path, scrub[0])
        self.assertIn("scrub_git_cred_staging()", scrub[0])
        self.assertNotIn("git-credentials').read", scrub[0])

    def test_stop_does_not_scrub_when_default_off(self):
        rec = self.mgr.create("primary", async_=False)
        before = len(self.rt.execs)
        self.mgr.stop(rec["id"], async_=False)
        self.assertFalse(any(SCRUB_MARKER in c for c in self.rt.execs[before:]))

    # —— fail-closed：缺值/非法值，绝不回退 PAT ——

    def test_missing_key_fails_closed_before_allocate(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        partial = dict(CRED_ENV)
        partial.pop("BRIDGE_CRED_LEASE")
        os.environ.update(partial)
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
            self.mgr.create("primary", async_=False)
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_MISSING_CODE)
        self.assertIn("BRIDGE_CRED_LEASE", str(ctx.exception))
        self.assertEqual(self.rt.allocate_calls, [])
        # 没有 PAT 回退：没有任何 staged 写入/读取 cell。
        self.assertFalse(
            any("store --file=/work/gitcred-stage" in c for c in self.rt.execs)
        )

    def test_pat_token_is_rejected(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        bad = dict(CRED_ENV)
        bad["BRIDGE_CRED_TOKEN"] = "ghp_staticPatMustNeverPass000000"
        os.environ.update(bad)
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
            self.mgr.create("primary", async_=False)
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_INVALID_CODE)
        self.assertEqual(self.rt.allocate_calls, [])

    def test_credential_url_with_userinfo_is_rejected(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        bad = dict(CRED_ENV)
        bad["BRIDGE_CRED_URL"] = "https://user:pass@cred.invalid/broker"
        os.environ.update(bad)
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
            self.mgr.create("primary", async_=False)
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_INVALID_CODE)

    def test_missing_capability_env_fails_closed(self):
        os.environ[gc.CAPABILITY_ENV] = "1"
        with self.assertRaises(el.GitCredCapabilityMissing) as ctx:
            self.mgr.create("primary", async_=False)
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_MISSING_CODE)
        self.assertIn("BRIDGE_CRED_URL", str(ctx.exception))

    # —— 可观测告警：近 1h capability bootstrap 失败计数/state/health ——

    def test_create_precheck_failure_counts_and_exposes_alert(self):
        public = self.base / "public.json"
        mgr = self._manager(state_file=str(public))
        os.environ[gc.CAPABILITY_ENV] = "1"
        # 缺七值：create 预检就 fail-closed，不 allocate、不产生租约记录。
        for expected in (1, 2):
            with self.assertRaises(el.GitCredCapabilityMissing):
                mgr.create("primary", async_=False)
            doc = json.loads(public.read_text())
            cap = doc["gitcred_capability"]
            self.assertEqual(doc["leases"], [])
            self.assertEqual(cap["failures_1h"], expected)
            self.assertTrue(cap["alert"])
            self.assertIsInstance(cap["last_failure_at"], int)
            self.assertGreater(cap["last_failure_at"], 0)
            self.assertIn("git_credentials_capability_missing", cap["last_failure_reason"])
            self.assertIn("BRIDGE_CRED_URL", cap["last_failure_reason"])
            # 公开 state/health 都不含任何凭据值（这里本来就没有值，只断言结构）。
            health = lh.summarize(doc, now=cap["last_failure_at"] + 1)
            self.assertEqual(health["status"], "none")
            self.assertEqual(health["gitcred_capability"]["failures_1h"], expected)
            self.assertTrue(health["gitcred_capability"]["alert"])
            self.assertEqual(
                health["gitcred_capability"]["last_failure_at"],
                cap["last_failure_at"],
            )
        self.assertEqual(self.rt.allocate_calls, [])
        # 内部状态库同样持久化，admin 重启后窗口不丢。
        internal = self.store.gitcred_capability_failures()
        self.assertEqual(len(internal["events"]), 2)
        fresh = self._manager(state_file=str(public))
        restored = fresh._gitcred_capability_failures.snapshot(fresh.now())
        self.assertEqual(restored["failures_1h"], 2)
        self.assertTrue(restored["alert"])

    def test_bootstrap_injection_failure_counts_once_and_marks_failed(self):
        public = self.base / "public.json"
        os.environ[gc.CAPABILITY_ENV] = "1"
        os.environ.update(CRED_ENV)
        real_execute = self.rt.execute_code

        def execute_code(*args, **kwargs):
            code = args[3] if len(args) > 3 else kwargs.get("code", "")
            if CAPABILITY_MARKER in code:
                return "", "RuntimeError: cred-git-helper missing", 1
            return real_execute(*args, **kwargs)

        mgr = self._manager(state_file=str(public))
        # _manager 只透传 cfg_kw 给 LeaseConfig；这里直接替换远端执行面。
        mgr.execute_code = execute_code
        rec = mgr.create("primary", async_=False)
        self.assertEqual(rec["status"], el.LEASE_FAILED)
        self.assertTrue(self.rt.allocate_calls, "应已 allocate 后才在注入处失败")
        doc = json.loads(public.read_text())
        cap = doc["gitcred_capability"]
        # 一次 bootstrap 只计一次；不因 create 预检 / 注入内层日志重复计数。
        self.assertEqual(cap["failures_1h"], 1)
        self.assertTrue(cap["alert"])
        self.assertIn("git_credentials_capability_unavailable", cap["last_failure_reason"])
        self.assertNotIn(CRED_ENV["BRIDGE_CRED_TOKEN"], json.dumps(doc))

    def test_capability_failure_window_expires_after_one_hour(self):
        win = el.GitCredCapabilityFailureWindow()
        first = win.note_failure("git_credentials_capability_missing: 缺少 X", 1000.0)
        self.assertEqual(first["failures_1h"], 1)
        self.assertTrue(first["alert"])
        # 恰好 1h 算过期；last_* 保留最近一次供排障。
        expired = win.snapshot(1000.0 + el.GITCRED_CAPABILITY_ALERT_WINDOW_S)
        self.assertEqual(expired["failures_1h"], 0)
        self.assertFalse(expired["alert"])
        self.assertEqual(expired["last_failure_at"], 1000)
        self.assertIn("缺少 X", expired["last_failure_reason"])
        # 新失败重新进窗。
        again = win.note_failure("git_credentials_capability_invalid: bad URL", 4601.0)
        self.assertEqual(again["failures_1h"], 1)
        self.assertTrue(again["alert"])

    def test_health_without_capability_block_keeps_legacy_shape(self):
        self.assertEqual(lh.summarize({"leases": []}, now=1.0), {"status": "none"})

    def test_health_expires_stale_state_window(self):
        doc = {
            "leases": [],
            "gitcred_capability": {
                "window_s": 3600,
                "failures_1h": 1,
                "last_failure_at": 1000,
                "last_failure_reason": "git_credentials_capability_missing: X",
                "alert": True,
            },
        }
        fresh = lh.summarize(doc, now=1000 + 3599)
        self.assertTrue(fresh["gitcred_capability"]["alert"])
        stale = lh.summarize(doc, now=1000 + 3600)
        self.assertEqual(stale["gitcred_capability"]["failures_1h"], 0)
        self.assertFalse(stale["gitcred_capability"]["alert"])
        self.assertEqual(stale["gitcred_capability"]["last_failure_at"], 1000)
        self.assertIn("missing", stale["gitcred_capability"]["last_failure_reason"])

    def test_config_field_turns_mode_on_without_env(self):
        cfg = el.LeaseConfig(gitcred_capability=True)
        self.assertTrue(gc.enabled(cfg))
        self.assertEqual(gc.mode(cfg), gc.MODE_CAPABILITY)
        self.assertFalse(gc.enabled(el.LeaseConfig()))

    def test_capability_env_off_wins_over_config(self):
        os.environ[gc.CAPABILITY_ENV] = "0"
        self.assertFalse(gc.enabled(el.LeaseConfig(gitcred_capability=True)))



class LeaseEnvFileCollectTest(unittest.TestCase):
    """collect() 的 lane.env 补齐：fresh 读、进程 env 优先、缺失 fail-closed。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.env_file = self.base / "cred-broker" / "lane.env"
        self.env_file.parent.mkdir(parents=True)
        keys = (gc.CAPABILITY_ENV, gc.LEASE_ENV_FILE_ENV, *gc.CAPABILITY_KEYS)
        self._saved = {k: os.environ.get(k) for k in keys}
        for key in keys:
            os.environ.pop(key, None)
        self._saved_paths = gc.LEASE_ENV_DEFAULT_PATHS

    def tearDown(self):
        gc.LEASE_ENV_DEFAULT_PATHS = self._saved_paths
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def _write(self, pairs, path=None):
        target = self.env_file if path is None else Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            "\n".join(f"{key}={value}" for key, value in pairs.items()) + "\n",
            encoding="utf-8",
        )
        return target

    def test_explicit_env_file_fills_all_seven_values(self):
        self._write(CRED_ENV)
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.env_file)
        self.assertEqual(gc.collect(), CRED_ENV)

    def test_each_collect_rereads_renewed_env_file(self):
        self._write(CRED_ENV)
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.env_file)
        first = gc.collect()
        renewed = dict(CRED_ENV)
        renewed["BRIDGE_CRED_TOKEN"] = "cbt_renewed-after-watch-0002"
        renewed["BRIDGE_CRED_EXPIRES"] = "2099-01-01T13:00:00Z"
        self._write(renewed)
        second = gc.collect()
        self.assertEqual(first["BRIDGE_CRED_TOKEN"], CRED_ENV["BRIDGE_CRED_TOKEN"])
        self.assertEqual(second["BRIDGE_CRED_TOKEN"], renewed["BRIDGE_CRED_TOKEN"])
        self.assertEqual(second["BRIDGE_CRED_EXPIRES"], renewed["BRIDGE_CRED_EXPIRES"])

    def test_process_env_wins_and_complete_env_does_not_read_file(self):
        os.environ.update(CRED_ENV)
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.base / "missing-lane.env")
        self.assertEqual(gc.collect(), CRED_ENV)

    def test_partial_process_env_overrides_file_and_is_filled(self):
        file_pairs = dict(CRED_ENV)
        file_pairs["BRIDGE_CRED_URL"] = "https://from-file.invalid/broker"
        file_pairs["BRIDGE_CRED_ID"] = "cap-from-file"
        self._write(file_pairs)
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.env_file)
        os.environ["BRIDGE_CRED_URL"] = "https://from-process.invalid/broker"
        out = gc.collect()
        self.assertEqual(out["BRIDGE_CRED_URL"], "https://from-process.invalid/broker")
        self.assertEqual(out["BRIDGE_CRED_ID"], "cap-from-file")
        self.assertEqual(out["BRIDGE_CRED_TOKEN"], CRED_ENV["BRIDGE_CRED_TOKEN"])

    def test_default_paths_try_both_hosts_in_order(self):
        self._write(CRED_ENV)
        gc.LEASE_ENV_DEFAULT_PATHS = (
            str(self.base / "missing-home" / "lane.env"),
            str(self.env_file),
        )
        os.environ.pop(gc.LEASE_ENV_FILE_ENV, None)
        self.assertEqual(gc.collect()["BRIDGE_CRED_TOKEN"], CRED_ENV["BRIDGE_CRED_TOKEN"])

    def test_missing_env_file_fails_closed_without_pat_fallback(self):
        missing = self.base / "no-such-lane.env"
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(missing)
        with self.assertRaises(gc.CapabilityUnavailable) as ctx:
            gc.collect()
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_MISSING_CODE)
        self.assertEqual(set(ctx.exception.missing), set(gc.CAPABILITY_KEYS))
        self.assertIn(str(missing), str(ctx.exception))
        self.assertNotIn("ghp_", str(ctx.exception))

    def test_unreadable_env_file_fails_closed(self):
        # 目录代替文件：read_text 抛 IsADirectoryError（OSError），同样 fail-closed。
        self.env_file.mkdir()
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.env_file)
        with self.assertRaises(gc.CapabilityUnavailable) as ctx:
            gc.collect()
        self.assertEqual(ctx.exception.error_code, gc.CAPABILITY_MISSING_CODE)
        self.assertIn("IsADirectoryError", str(ctx.exception))
        self.assertEqual(set(ctx.exception.missing), set(gc.CAPABILITY_KEYS))

    def test_parser_only_accepts_seven_capability_keys(self):
        self._write(
            {
                **CRED_ENV,
                "BRIDGE_CRED_LEASE_ENV_FILE": "/tmp/other-lane.env",
                "GIT_CREDENTIALS": "https://user:pat@github.com",
                "ANTHROPIC_AUTH_TOKEN": "sk-not-ours",
            }
        )
        os.environ[gc.LEASE_ENV_FILE_ENV] = str(self.env_file)
        out = gc.collect()
        self.assertEqual(sorted(out), sorted(gc.CAPABILITY_KEYS))
        self.assertNotIn("GIT_CREDENTIALS", out)
        self.assertNotIn("sk-not-ours", str(out))


class RemoteFragmentTest(unittest.TestCase):
    def test_scrub_code_only_lists_paths(self):
        code = gc.scrub_code()
        compile(code, "<scrub>", "exec")
        for path in gc.SCRUB_DIRS + gc.SCRUB_FILES + gc.HELPER_CONFIGS:
            self.assertIn(path, code)
        self.assertNotIn("read()", code)
        self.assertNotIn("read_bytes", code)
        self.assertNotIn("base64", code)

    def test_injection_and_scrub_codes_are_self_contained(self):
        # 远端 cell 只有 python 内核：shutil/subprocess 必须自带，不能靠外部。
        for code in (gc.injection_code(CRED_ENV), gc.scrub_code()):
            self.assertIn("import json, os, shutil, subprocess", code)

    def test_scrub_actually_removes_copies_and_store_helper(self):
        import colab_templates as ct

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            stage = base / "gitcred-stage"
            stage.mkdir()
            (stage / ".git-credentials").write_text("https://x:y@github.com\n")
            home = base / "home"
            (home / ".config" / "git").mkdir(parents=True)
            cred = home / ".git-credentials"
            cred.write_text("https://x:y@github.com\n")
            helper_cfg = home / ".gitconfig"
            helper_cfg.write_text(
                "[credential]\n\thelper = store --file=" + str(cred) + "\n\thelper = cache\n"
            )
            ns: dict = {}
            exec("import os, shutil, subprocess\n" + ct._GIT_CRED_CAPABILITY_TEMPLATE, ns)
            ns["GIT_CRED_SCRUB_DIRS"] = (str(stage),)
            ns["GIT_CRED_SCRUB_FILES"] = (str(cred), str(home / ".config/git/credentials"))
            ns["GIT_CRED_HELPER_CONFIGS"] = (str(helper_cfg),)
            report = ns["scrub_git_cred_staging"]()
            self.assertFalse(stage.exists())
            self.assertFalse(cred.exists())
            self.assertIn(str(stage), report["removed"])
            self.assertIn(str(helper_cfg), report["helper_unset"])
            remaining = helper_cfg.read_text()
            self.assertNotIn("store", remaining)
            self.assertIn("cache", remaining)  # 非 store helper 原样保留

    def test_injection_code_compiles_and_sets_env(self):
        code = gc.injection_code(CRED_ENV)
        compile(code, "<inject>", "exec")
        self.assertIn("os.environ.update", code)
        self.assertIn("!cred-git-helper", code)
        self.assertIn(CRED_ENV["BRIDGE_CRED_TOKEN"], code)

    def test_validate_accepts_seven_values(self):
        out = gc.validate(CRED_ENV)
        self.assertEqual(sorted(out), sorted(gc.CAPABILITY_KEYS))
        fields = gc.audit_fields(out)
        self.assertNotIn("BRIDGE_CRED_TOKEN", fields)
        self.assertNotIn(CRED_ENV["BRIDGE_CRED_TOKEN"], json.dumps(fields))
        self.assertEqual(fields["keys"], 7)
        self.assertEqual(fields["url_host"], "cred.invalid")

    def test_validate_rejects_max_before_expires(self):
        bad = dict(CRED_ENV)
        bad["BRIDGE_CRED_MAX_EXPIRES"] = "2099-01-01T11:00:00Z"
        with self.assertRaises(gc.CapabilityUnavailable):
            gc.validate(bad)


class ProviderBootstrapCapabilityTest(unittest.TestCase):
    def test_render_kernel_blocking_capability_mode(self):
        spec = pb.BootstrapSpec(
            provider="kaggle",
            name="kaggle",
            profile="kernel-blocking",
            git_cred_capability=True,
        )
        rendered = pb.render_kernel_blocking(spec)
        compile(rendered, "<provider-capability>", "exec")
        self.assertIn("GIT_CRED_CAPABILITY = True", rendered)
        self.assertIn("gitcred_state = ensure_git_cred_capability()", rendered)
        self.assertIn("scrub_git_cred_staging()", rendered)
        self.assertIn("GIT_CRED_CAPABILITY_KEYS", rendered)
        self.assertIn("GIT_CRED_STAGE_ROOTS = []", rendered)

    def test_default_render_keeps_staging_path(self):
        spec = pb.BootstrapSpec(provider="kaggle", name="kaggle", profile="kernel-blocking")
        rendered = pb.render_kernel_blocking(spec)
        self.assertIn("GIT_CRED_CAPABILITY = False", rendered)
        self.assertIn("gitcred_state = ensure_git_credentials()", rendered)
        # 默认渲染仍保留 capability 分支代码（死分支），但入口是 elif stage roots。
        self.assertIn("if GIT_CRED_CAPABILITY:", rendered)
        self.assertIn("elif GIT_CRED_STAGE_ROOTS:", rendered)

    def test_capability_and_stage_roots_are_mutually_exclusive(self):
        with self.assertRaises(ValueError):
            pb.BootstrapSpec(
                provider="kaggle",
                name="kaggle",
                profile="kernel-blocking",
                git_cred_capability=True,
                git_cred_stage_roots=("/work/gitcred-stage",),
            )


if __name__ == "__main__":
    unittest.main()
