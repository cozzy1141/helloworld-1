#!/usr/bin/env python3
"""cred refresh/resign acceptance tests (fix/cred-refresh-resign-20261217).

验收先行：现网形态夹具 = 过期七值（fake token、expires 在过去）+
正确的 gitconfig/helper/rewrite。修复前代码没有过期检查/续期/重签，
refresh/doctor 原样路径必然 doctor rc=1 且命中 ``expiry=expired``。
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import gitcred_capability as gc  # noqa: E402

# 2026-12-17 15:48Z 在本机 `/usr/local/bin/bridge cred doctor -capability-only
# -no-broker` 上捕获的现网原文（fake token，未出现任何真实凭据）：
EXPIRED_DOCTOR_EXCERPT = (
    "bridge 4c29f40 credential plane mode=full (ready=false)\n"
    "  features: dispatch-env,git-helper,lease\n"
    "  [FAIL] env        7/7 keys expiry=expired (required)\n"
    "  [ok  ] helpers    helper+lease present (required)\n"
    "  [ok  ] gitconfig  credential.helper = capability helper (required)\n"
    "  [ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> "
    "https://github.com/ present (required)\n"
)
EXPIRED_LINE = "[FAIL] env        7/7 keys expiry=expired (required)"
FRESH_LINE = "[ok  ] env        7/7 keys (required)"
GITCONFIG_TEXT = (
    "[credential]\n"
    "\thelper = !cred-git-helper\n"
    '[url "https://code.stickland.top/v1/cred/v1/git/git/github/"]\n'
    "\tinsteadOf = https://github.com/\n"
)
EXPIRED_TOKEN = "cbt_expired-fixture-0001"
RENEWED_TOKEN = "cbt_renewed-fake-token-0002"
BOOTSTRAP_TOKEN = "cbt_bootstrap-fake-token-0003"
FIXED_NOW = datetime(2026, 12, 17, 12, 0, 0, tzinfo=timezone.utc)


def _fixed_env(**overrides: str) -> dict[str, str]:
    env = {
        "BRIDGE_CRED_URL": "https://code.stickland.top/v1/cred",
        "BRIDGE_CRED_TOKEN": EXPIRED_TOKEN,
        "BRIDGE_CRED_EXPIRES": "2026-12-17T00:00:00Z",
        "BRIDGE_CRED_MAX_EXPIRES": "2026-12-17T06:00:00Z",
        "BRIDGE_CRED_ID": "cap-expired-1",
        "BRIDGE_CRED_LANE": "lane-expired",
        "BRIDGE_CRED_LEASE": "lease-expired",
    }
    env.update({k: str(v) for k, v in overrides.items()})
    return env


FAKE_BRIDGE = r'''#!/usr/bin/env python3
import json, os, sys
from datetime import datetime, timezone

CFG_PATH = os.environ.get("FAKE_BRIDGE_CFG", "")
LOG = os.environ.get("FAKE_BRIDGE_LOG", "")
HOME = os.environ.get("HOME", "/root")
MAPPING = json.loads(os.environ.get("FAKE_HOME_MAP", "{}") or "{}")
ROOT = MAPPING.get(HOME, HOME)
URL = os.environ.get("BRIDGE_CRED_URL", "")
args = sys.argv[1:]
try:
    cfg = json.loads(open(CFG_PATH, "r", encoding="utf-8").read()) if CFG_PATH and os.path.isfile(CFG_PATH) else {}
except Exception:
    cfg = {}


def log_call():
    if not LOG:
        return
    rec = {
        "argv": args,
        "home_env": HOME,
        "root": ROOT,
        "has_token_env": bool(os.environ.get("BRIDGE_CRED_TOKEN")),
        "has_lease_env": bool(os.environ.get("BRIDGE_CRED_LEASE")),
        "expires": os.environ.get("BRIDGE_CRED_EXPIRES", ""),
        "bootstrap_flag": os.environ.get("BRIDGE_CRED_LEASE_BOOTSTRAP", ""),
    }
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, sort_keys=True) + "\n")


log_call()

if args[:1] == ["--version"]:
    print("bridge 4c29f40")
    sys.exit(0)

if args[:3] == ["cred", "lease", "renew"]:
    rc = int(cfg.get("renew_rc", 0) or 0)
    if rc:
        sys.stderr.write(str(cfg.get("renew_stderr") or "renew failed") + "\n")
        sys.exit(rc)
    print(json.dumps({
        "expires_at": cfg.get("renew_expires", "2099-01-01T00:00:00Z"),
        "max_expires_at": cfg.get("renew_max_expires", "2099-01-02T00:00:00Z"),
        "id": cfg.get("renew_id", ""),
        "token": cfg.get("renew_token", ""),
        "url": cfg.get("renew_url", ""),
        "renew_count": 1,
    }, sort_keys=True))
    sys.exit(0)

if args[:3] == ["cred", "lease", "bootstrap"]:
    rc = int(cfg.get("bootstrap_rc", 0) or 0)
    if rc:
        sys.stderr.write(str(cfg.get("bootstrap_stderr") or "bootstrap failed") + "\n")
        sys.exit(rc)
    pairs = {
        "BRIDGE_CRED_URL": cfg.get("bootstrap_url", URL),
        "BRIDGE_CRED_TOKEN": cfg.get("bootstrap_token", "cbt_bootstrap-fake-token-0003"),
        "BRIDGE_CRED_EXPIRES": cfg.get("bootstrap_expires", "2099-01-01T00:00:00Z"),
        "BRIDGE_CRED_MAX_EXPIRES": cfg.get("bootstrap_max_expires", "2099-01-02T00:00:00Z"),
        "BRIDGE_CRED_ID": cfg.get("bootstrap_id", "cap-bootstrap-2"),
        "BRIDGE_CRED_LANE": cfg.get("bootstrap_lane", os.environ.get("BRIDGE_CRED_LANE", "lane-expired")),
        "BRIDGE_CRED_LEASE": cfg.get("bootstrap_lease", os.environ.get("BRIDGE_CRED_LEASE", "lease-expired")),
    }
    for k in (
        "BRIDGE_CRED_URL", "BRIDGE_CRED_TOKEN", "BRIDGE_CRED_EXPIRES",
        "BRIDGE_CRED_MAX_EXPIRES", "BRIDGE_CRED_ID", "BRIDGE_CRED_LANE",
        "BRIDGE_CRED_LEASE",
    ):
        print(f"{k}={pairs[k]}")
    print(json.dumps({"env": "stdout"}))
    sys.exit(0)

if args[:2] == ["cred", "install"]:
    rc = int(cfg.get("install_rc", 0) or 0)
    if rc:
        sys.stderr.write(str(cfg.get("install_stderr") or "install failed") + "\n")
        sys.exit(rc)
    if not URL:
        sys.exit(0)
    os.makedirs(ROOT, exist_ok=True)
    cfg_path = os.path.join(ROOT, ".gitconfig")
    rewrite_prefix = URL.rstrip("/") + "/v1/git/git/github/"
    text = (
        "[credential]\n"
        "\thelper = !cred-git-helper\n"
        f'[url "{rewrite_prefix}"]\n'
        "    insteadOf = https://github.com/\n"
    )
    with open(cfg_path, "w", encoding="utf-8") as f:
        f.write(text)
    sys.exit(0)

if args[:2] == ["cred", "doctor"]:
    expires = os.environ.get("BRIDGE_CRED_EXPIRES", "")
    fresh = False
    try:
        parsed = datetime.fromisoformat(expires.replace("Z", "+00:00"))
        fresh = parsed > datetime.now(timezone.utc)
    except Exception:
        fresh = False
    cfg_path = os.path.join(ROOT, ".gitconfig")
    text = ""
    if os.path.isfile(cfg_path):
        try:
            text = open(cfg_path, "r", encoding="utf-8").read()
        except OSError:
            text = ""
    rewrite_prefix = URL.rstrip("/") + "/v1/git/git/github/"
    git_ok = (
        "helper = !cred-git-helper" in text
        and ("insteadOf = https://github.com/" in text)
        and (rewrite_prefix in text)
    )
    if not fresh:
        print("bridge 4c29f40 credential plane mode=full (ready=false)")
        print("  features: dispatch-env,git-helper,lease")
        print("  [FAIL] env        7/7 keys expiry=expired (required)")
        print("  [ok  ] helpers    helper+lease present (required)")
        print("  [ok  ] gitconfig  credential.helper = capability helper (required)")
        sys.exit(1)
    if not git_ok:
        print("bridge 4c29f40 credential plane mode=full (ready=false)")
        print("  [FAIL] gitconfig  missing helper/rewrite (required)")
        sys.exit(1)
    print("bridge 4c29f40 credential plane mode=full (ready=true)")
    print("  features: dispatch-env,git-helper,lease")
    print("  [ok  ] env        7/7 keys (required)")
    print("  [ok  ] helpers    helper+lease present (required)")
    print("  [ok  ] gitconfig  credential.helper = capability helper (required)")
    print("  [ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> https://github.com/ present (required)")
    sys.exit(0)

sys.stderr.write("unknown bridge subcommand\n")
sys.exit(2)
'''


class FakeBridge:
    def __init__(self, base: Path, cfg: dict | None = None) -> None:
        self.base = Path(base)
        self.bin_dir = self.base / "fakebin"
        self.bin_dir.mkdir(parents=True, exist_ok=True)
        self.bridge = self.bin_dir / "bridge"
        self.bridge.write_text(FAKE_BRIDGE, encoding="utf-8")
        self.bridge.chmod(0o755)
        self.sha = hashlib.sha256(self.bridge.read_bytes()).hexdigest()
        for name in ("cred-git-helper", "cred-lease"):
            tool = self.bin_dir / name
            tool.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            tool.chmod(0o755)
        self.cfg_path = self.base / "fake-bridge-cfg.json"
        self.log_path = self.base / "fake-bridge-calls.jsonl"
        self.set_cfg(cfg or {})

    def set_cfg(self, cfg: dict) -> None:
        self.cfg_path.write_text(json.dumps(cfg, sort_keys=True), encoding="utf-8")
        self.log_path.write_text("", encoding="utf-8")

    def calls(self, prefix: list[str]) -> list[dict]:
        if not self.log_path.exists():
            return []
        out = []
        for line in self.log_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            rec = json.loads(line)
            if rec.get("argv", [])[: len(prefix)] == prefix:
                out.append(rec)
        return out

    def save_env(self, _unused=None) -> None:
        os.environ["FAKE_BRIDGE_CFG"] = str(self.cfg_path)
        os.environ["FAKE_BRIDGE_LOG"] = str(self.log_path)
        os.environ["PATH"] = str(self.bin_dir) + os.pathsep + os.environ.get("PATH", "")


class CredTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        tracked = (
            *gc.CAPABILITY_KEYS,
            gc.CAPABILITY_ENV,
            gc.LEASE_ENV_FILE_ENV,
            gc.LEASE_BOOTSTRAP_ENV,
            *gc.LEASE_SPEC_ENVS,
            "FAKE_BRIDGE_CFG",
            "FAKE_BRIDGE_LOG",
            "FAKE_HOME_MAP",
            "GIT_CRED_SESSION_HOMES",
            "PATH",
        )
        self._saved_env = {k: os.environ.get(k) for k in tracked}
        for key in tracked:
            if key != "PATH":
                os.environ.pop(key, None)
        gc.reset_renew_backoff()

    def tearDown(self) -> None:
        gc.reset_renew_backoff()
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def _run_refresh_script(
        self, fake: FakeBridge, env_extra: dict[str, str] | None = None
    ) -> tuple[subprocess.CompletedProcess[str], dict, dict[str, Path]]:
        mapped_root = self.base / "mapped-root"
        mapped_tmp = self.base / "mapped-tmp"
        mapped_root.mkdir(exist_ok=True)
        mapped_tmp.mkdir(exist_ok=True)
        env = dict(os.environ)
        env.update(env_extra or {})
        env["FAKE_HOME_MAP"] = json.dumps(
            {"/root": str(mapped_root), "/tmp": str(mapped_tmp)}
        )
        env["GIT_CRED_SESSION_HOMES"] = "('/root', '/tmp')"
        script = gc.refresh_code(
            bridge_url="",
            bridge_sha256=fake.sha,
            bridge_install_path=str(fake.bridge),
            install_dir=str(self.base / "install"),
            expected_version="",
        )
        proc = subprocess.run(
            [sys.executable, "-c", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        report = None
        for line in proc.stdout.splitlines():
            if line.startswith("__CRED_REFRESH__ "):
                report = json.loads(line[len("__CRED_REFRESH__ ") :].strip())
        self.assertIsNotNone(report, proc.stdout + "\n" + proc.stderr)
        return proc, report, {"/root": mapped_root, "/tmp": mapped_tmp}


class ExpiredCapabilityReproTest(CredTestBase):
    def test_doctor_excerpt_records_expiry_expired(self):
        self.assertIn(EXPIRED_LINE, EXPIRED_DOCTOR_EXCERPT)
        self.assertIn("ready=false", EXPIRED_DOCTOR_EXCERPT)

    def test_expired_capability_enters_freshness_renewal_path(self):
        self.assertTrue(hasattr(gc, "ensure_fresh"))
        self.assertEqual(
            gc.freshness(_fixed_env(), now=FIXED_NOW), "expired"
        )
        near = _fixed_env(
            BRIDGE_CRED_EXPIRES=(FIXED_NOW + timedelta(seconds=240)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
            BRIDGE_CRED_MAX_EXPIRES=(FIXED_NOW + timedelta(hours=6)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        )
        self.assertEqual(gc.freshness(near, now=FIXED_NOW), "near_expiry")
        future = _fixed_env(
            BRIDGE_CRED_EXPIRES=(FIXED_NOW + timedelta(hours=2)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
            BRIDGE_CRED_MAX_EXPIRES=(FIXED_NOW + timedelta(hours=6)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        )
        self.assertEqual(gc.freshness(future, now=FIXED_NOW), "fresh")

    def test_real_bridge_doctor_expired_fixture_rc1_then_fresh_rc0(self):
        bridge = Path("/usr/local/bin/bridge")
        if not bridge.is_file():
            self.skipTest("no /usr/local/bin/bridge")
        home = self.base / "real-doctor-home"
        home.mkdir()
        (home / ".gitconfig").write_text(GITCONFIG_TEXT, encoding="utf-8")
        base = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(home),
        }
        expired = base | _fixed_env()
        proc1 = subprocess.run(
            [str(bridge), "cred", "doctor", "-capability-only", "-no-broker"],
            env=expired,
            capture_output=True,
            text=True,
            timeout=60,
        )
        out1 = proc1.stdout + proc1.stderr
        self.assertEqual(proc1.returncode, 1, out1)
        self.assertIn(EXPIRED_LINE, out1)
        self.assertIn("ready=false", out1)
        self.assertIn("[ok  ] broker-remote", out1)
        fresh = base | _fixed_env(
            BRIDGE_CRED_EXPIRES="2099-01-01T00:00:00Z",
            BRIDGE_CRED_MAX_EXPIRES="2099-01-02T00:00:00Z",
        )
        proc2 = subprocess.run(
            [str(bridge), "cred", "doctor", "-capability-only", "-no-broker"],
            env=fresh,
            capture_output=True,
            text=True,
            timeout=60,
        )
        out2 = proc2.stdout + proc2.stderr
        self.assertEqual(proc2.returncode, 0, out2)
        self.assertIn(FRESH_LINE, out2)
        self.assertIn("ready=true", out2)

    def test_refresh_script_expired_fixture_reproduces_doctor_failure(self):
        fake = FakeBridge(self.base)
        fake.save_env()
        proc, report, _homes = self._run_refresh_script(fake, _fixed_env())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(report["ok"], report)
        self.assertEqual(report["reason"], "cred_doctor_failed")
        self.assertFalse(report["doctor"]["ok"])
        self.assertIn("expiry=expired", report["doctor"]["output"])
        self.assertIn("expiry=expired", proc.stdout)

    def test_expired_renews_then_refresh_code_doctor_rc0_dual_home(self):
        fake = FakeBridge(self.base, {})
        fake.save_env()
        env = _fixed_env()
        out = gc.ensure_fresh(
            env, bridge_bin=str(fake.bridge), now=FIXED_NOW
        )
        self.assertTrue(out["renewed"])
        self.assertEqual(out["action"], "renew")
        self.assertEqual(out["pairs"]["BRIDGE_CRED_EXPIRES"], "2099-01-01T00:00:00Z")
        self.assertEqual(env["BRIDGE_CRED_EXPIRES"], "2099-01-01T00:00:00Z")
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        renew_call = fake.calls(["cred", "lease", "renew"])[0]
        self.assertTrue(renew_call["has_token_env"])
        self.assertNotIn(EXPIRED_TOKEN, fake.log_path.read_text(encoding="utf-8"))
        proc, report, homes = self._run_refresh_script(fake, env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(report["ok"], report)
        self.assertTrue(report["doctor"]["ok"], report)
        self.assertTrue(report["doctor"]["homes"]["/root"]["ok"])
        self.assertTrue(report["doctor"]["homes"]["/tmp"]["ok"])
        installs = fake.calls(["cred", "install"])
        doctors = fake.calls(["cred", "doctor"])
        self.assertEqual([c["home_env"] for c in installs], ["/root", "/tmp"])
        self.assertEqual([c["home_env"] for c in doctors], ["/root", "/tmp"])
        self.assertTrue(all(c["has_token_env"] for c in installs + doctors))
        for home in homes.values():
            text = (home / ".gitconfig").read_text(encoding="utf-8")
            self.assertIn("helper = !cred-git-helper", text)
            self.assertIn("/v1/cred/v1/git/git/github/", text)
            self.assertIn("insteadOf = https://github.com/", text)
        self.assertNotIn(EXPIRED_TOKEN, proc.stdout)
        self.assertNotIn(EXPIRED_TOKEN, proc.stderr)

    def test_fresh_capability_does_not_renew(self):
        fake = FakeBridge(self.base, {})
        fake.save_env()
        future = _fixed_env(
            BRIDGE_CRED_EXPIRES="2099-01-01T00:00:00Z",
            BRIDGE_CRED_MAX_EXPIRES="2099-01-02T00:00:00Z",
        )
        out = gc.ensure_fresh(
            future, bridge_bin=str(fake.bridge), now=FIXED_NOW
        )
        self.assertFalse(out["renewed"])
        self.assertEqual(out["action"], "none")
        self.assertEqual(out["state"], "fresh")
        self.assertEqual(fake.calls(["cred", "lease", "renew"]), [])
        self.assertEqual(fake.calls(["cred", "lease", "bootstrap"]), [])

    def test_near_expiry_renews_before_expired(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_expires": (FIXED_NOW + timedelta(hours=2)).strftime(
                    "%Y-%m-%dT%H:%M:%SZ"
                ),
                "renew_max_expires": (FIXED_NOW + timedelta(hours=6)).strftime(
                    "%Y-%m-%dT%H:%M:%SZ"
                ),
            },
        )
        fake.save_env()
        near = _fixed_env(
            BRIDGE_CRED_EXPIRES=(FIXED_NOW + timedelta(seconds=240)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
            BRIDGE_CRED_MAX_EXPIRES=(FIXED_NOW + timedelta(hours=6)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        )
        out = gc.ensure_fresh(near, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        self.assertTrue(out["renewed"])
        self.assertEqual(out["state"], "fresh")
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)

    def test_renew_failure_clear_reason_redaction_and_backoff(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_rc": 2,
                "renew_stderr": "cred-lease: renewal refused: token="
                + EXPIRED_TOKEN,
            },
        )
        fake.save_env()
        env = _fixed_env()
        with self.assertRaises(gc.CapabilityRenewFailed) as ctx:
            gc.ensure_fresh(env, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        exc = ctx.exception
        msg = str(exc)
        self.assertEqual(exc.error_code, gc.CAPABILITY_RENEW_FAILED_CODE)
        self.assertIn("既有 renew/重签失败", msg)
        self.assertIn("renew rc=2", msg)
        self.assertIn("renewal refused", msg)
        self.assertIn("declaration_file_missing", msg)
        self.assertIn("[REDACTED]", msg)
        self.assertNotIn(EXPIRED_TOKEN, msg)
        self.assertNotIn(EXPIRED_TOKEN, exc.reason)
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        # 退避窗口内（30s）不再打 CLI，明确报退避。
        with self.assertRaises(gc.CapabilityRenewFailed) as ctx2:
            gc.ensure_fresh(
                env,
                bridge_bin=str(fake.bridge),
                now=FIXED_NOW + timedelta(seconds=5),
            )
        self.assertIn("退避中", str(ctx2.exception))
        self.assertIn("retry_in=", str(ctx2.exception))
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        self.assertEqual(fake.calls(["cred", "lease", "bootstrap"]), [])
        # 退避过期后允许重试。
        fake.set_cfg(
            {
                "renew_expires": "2099-01-01T00:00:00Z",
                "renew_max_expires": "2099-01-02T00:00:00Z",
            }
        )
        out = gc.ensure_fresh(
            env,
            bridge_bin=str(fake.bridge),
            now=FIXED_NOW + timedelta(seconds=31),
        )
        self.assertTrue(out["renewed"])
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)

    def test_renew_failure_falls_back_to_bootstrap_new_seven_values(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_rc": 2,
                "renew_stderr": "cred-lease: renewal refused",
                "bootstrap_token": BOOTSTRAP_TOKEN,
                "bootstrap_id": "cap-bootstrap-2",
            },
        )
        fake.save_env()
        spec = self.base / "lease-dispatch.json"
        spec.write_text('{"lease":"lease-expired"}', encoding="utf-8")
        env = _fixed_env(BRIDGE_CRED_DECLARATION_FILE=str(spec))
        out = gc.ensure_fresh(env, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        self.assertTrue(out["renewed"])
        self.assertEqual(out["action"], "bootstrap")
        self.assertEqual(out["pairs"]["BRIDGE_CRED_TOKEN"], BOOTSTRAP_TOKEN)
        self.assertEqual(out["pairs"]["BRIDGE_CRED_ID"], "cap-bootstrap-2")
        self.assertEqual(out["pairs"]["BRIDGE_CRED_EXPIRES"], "2099-01-01T00:00:00Z")
        self.assertEqual(env["BRIDGE_CRED_TOKEN"], BOOTSTRAP_TOKEN)
        self.assertEqual(len(fake.calls(["cred", "lease", "renew"])), 1)
        boots = fake.calls(["cred", "lease", "bootstrap"])
        self.assertEqual(len(boots), 1)
        argv = boots[0]["argv"]
        self.assertIn("-spec", argv)
        self.assertIn(str(spec), argv)
        self.assertIn("-broker-url", argv)
        self.assertIn("https://code.stickland.top/v1/cred", argv)
        self.assertIn("-print-env", argv)
        self.assertNotIn(EXPIRED_TOKEN, " ".join(argv))
        self.assertNotIn(BOOTSTRAP_TOKEN, " ".join(argv))
        log_text = fake.log_path.read_text(encoding="utf-8")
        self.assertNotIn(EXPIRED_TOKEN, log_text)
        self.assertNotIn(BOOTSTRAP_TOKEN, log_text)
        self.assertTrue(boots[0]["has_token_env"])

    def test_bootstrap_failure_reports_clear_redacted_reason(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_rc": 2,
                "renew_stderr": "cred-lease: renewal refused",
                "bootstrap_rc": 2,
                "bootstrap_stderr": "cred-lease: bootstrap denied token="
                + BOOTSTRAP_TOKEN,
            },
        )
        fake.save_env()
        spec = self.base / "lease-dispatch.json"
        spec.write_text('{"lease":"lease-expired"}', encoding="utf-8")
        env = _fixed_env(BRIDGE_CRED_DECLARATION_FILE=str(spec))
        with self.assertRaises(gc.CapabilityRenewFailed) as ctx:
            gc.ensure_fresh(env, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        msg = str(ctx.exception)
        self.assertIn("renew rc=2", msg)
        self.assertIn("bootstrap rc=2", msg)
        self.assertIn("bootstrap denied", msg)
        self.assertIn("[REDACTED]", msg)
        self.assertNotIn(BOOTSTRAP_TOKEN, msg)
        self.assertNotIn(EXPIRED_TOKEN, msg)
        self.assertEqual(len(fake.calls(["cred", "lease", "bootstrap"])), 1)

    def test_renew_response_may_update_token_and_id_if_bridge_provides_them(self):
        fake = FakeBridge(
            self.base,
            {
                "renew_token": RENEWED_TOKEN,
                "renew_id": "cap-renewed-2",
                "renew_expires": "2099-01-01T00:00:00Z",
                "renew_max_expires": "2099-01-02T00:00:00Z",
            },
        )
        fake.save_env()
        env = _fixed_env()
        out = gc.ensure_fresh(env, bridge_bin=str(fake.bridge), now=FIXED_NOW)
        self.assertTrue(out["renewed"])
        self.assertEqual(out["pairs"]["BRIDGE_CRED_TOKEN"], RENEWED_TOKEN)
        self.assertEqual(out["pairs"]["BRIDGE_CRED_ID"], "cap-renewed-2")

    def test_collect_prefers_newer_lane_env_over_stale_complete_process_env(self):
        lane_env = self.base / "lane.env"
        newer = _fixed_env(
            BRIDGE_CRED_TOKEN=RENEWED_TOKEN,
            BRIDGE_CRED_EXPIRES="2099-01-01T00:00:00Z",
            BRIDGE_CRED_MAX_EXPIRES="2099-01-02T00:00:00Z",
        )
        lane_env.write_text(
            "\n".join(f"{k}={v}" for k, v in newer.items()) + "\n",
            encoding="utf-8",
        )
        env = _fixed_env(**{gc.LEASE_ENV_FILE_ENV: str(lane_env)})
        out = gc.collect(env)
        self.assertEqual(out["BRIDGE_CRED_TOKEN"], RENEWED_TOKEN)
        self.assertEqual(out["BRIDGE_CRED_EXPIRES"], "2099-01-01T00:00:00Z")

    def test_ensure_fresh_uses_newer_lane_env_without_renew(self):
        fake = FakeBridge(self.base, {})
        fake.save_env()
        lane_env = self.base / "lane.env"
        newer = _fixed_env(
            BRIDGE_CRED_TOKEN=RENEWED_TOKEN,
            BRIDGE_CRED_EXPIRES="2099-01-01T00:00:00Z",
            BRIDGE_CRED_MAX_EXPIRES="2099-01-02T00:00:00Z",
        )
        lane_env.write_text(
            "\n".join(f"{k}={v}" for k, v in newer.items()) + "\n",
            encoding="utf-8",
        )
        env = _fixed_env(**{gc.LEASE_ENV_FILE_ENV: str(lane_env)})
        out = gc.ensure_fresh(env, now=FIXED_NOW, bridge_bin=str(fake.bridge))
        self.assertFalse(out["renewed"])
        self.assertTrue(out["updated"])
        self.assertEqual(out["action"], "lane_env")
        self.assertEqual(out["state"], "fresh")
        self.assertEqual(out["pairs"]["BRIDGE_CRED_TOKEN"], RENEWED_TOKEN)
        self.assertEqual(fake.calls(["cred", "lease", "renew"]), [])
        self.assertEqual(fake.calls(["cred", "lease", "bootstrap"]), [])


if __name__ == "__main__":
    unittest.main()
