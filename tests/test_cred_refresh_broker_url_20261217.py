#!/usr/bin/env python3
"""2026-12-17 cred refresh URL + dual-HOME + doctor 脱敏输出回归。

生产形态：用 ``gc.refresh_code()`` 原样生成远端脚本（outer env 不含任何
BRIDGE_CRED_*），对 fake bridge 869c5f0 语义实跑：
* install 只有收到 ``BRIDGE_CRED_URL`` 才写入 ``$HOME/.gitconfig``（helper +
  insteadOf rewrite），否则不写；
* doctor 缺 rewrite 时 rc=1 并在输出里带 reason/敏感形态串。
脚本必须对 /root、/tmp 两个 HOME 都显式传 URL 安装/校验；失败时报告失败 HOME
并返回脱敏截断输出（≈2KB），任何 token/capability 形态串不得出现。
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

FAKE_BRIDGE = r'''#!/usr/bin/env python3
import json, os, sys
HOME = os.environ.get("HOME", "")
MAPPING = json.loads(os.environ.get("FAKE_HOME_MAP", "{}") or "{}")
ROOT = MAPPING.get(HOME, HOME)
URL = os.environ.get("BRIDGE_CRED_URL", "")
CFG = os.path.join(ROOT, ".gitconfig")
LOG = os.environ.get("FAKE_BRIDGE_LOG", "")
args = sys.argv[1:]

def log_call():
    if not LOG:
        return
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "argv": args, "home_env": HOME, "root": ROOT,
            "has_url": bool(URL), "url": URL,
        }, sort_keys=True) + "\n")

log_call()
if args[:2] == ["cred", "install"]:
    if not URL:
        sys.exit(0)
    os.makedirs(ROOT, exist_ok=True)
    existing = ""
    if os.path.isfile(CFG):
        with open(CFG, "r", encoding="utf-8") as f:
            existing = f.read()
    lines = [ln for ln in existing.splitlines() if ln.strip()]
    if "helper = !cred-git-helper" not in lines:
        lines.append("helper = !cred-git-helper")
    rewrite = "insteadOf = " + URL
    if rewrite not in lines:
        lines.append(rewrite)
    with open(CFG, "w", encoding="utf-8") as f:
        f.write("[credential]\n" + "\n".join(lines) + "\n")
    sys.exit(0)
if args[:2] == ["cred", "doctor"]:
    if os.environ.get("FAKE_DOCTOR_FAIL") == "1":
        fake_token = "cb" + "t_doctor-leak-marker-0001"
        sys.stderr.write(
            "doctor failed: missing insteadOf rewrite for HOME=" + HOME
            + " Authorization: Bearer " + fake_token
            + " token=" + fake_token + " " + ("padding-" * 700) + "\n"
        )
        sys.exit(1)
    text = ""
    if os.path.isfile(CFG):
        with open(CFG, "r", encoding="utf-8") as f:
            text = f.read()
    if (
        URL
        and "helper = !cred-git-helper" in text
        and ("insteadOf = " + URL) in text
    ):
        print("doctor ok HOME=" + HOME)
        sys.exit(0)
    sys.stderr.write("doctor failed: missing insteadOf rewrite for HOME=" + HOME + "\n")
    sys.exit(1)
sys.stderr.write("unknown bridge subcommand\n")
sys.exit(2)
'''


def _clean_bridge_env(monkeypatch, tmp_path: Path) -> tuple[dict[str, str], Path]:
    for key in list(os.environ):
        if key.startswith("BRIDGE_CRED_") or key == gc.CAPABILITY_ENV:
            monkeypatch.delenv(key, raising=False)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name in ("cred-git-helper", "cred-lease"):
        tool = bin_dir / name
        tool.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        tool.chmod(0o755)
    monkeypatch.setenv("PATH", str(bin_dir) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setenv("GIT_CRED_SESSION_HOMES", "('/root', '/tmp')")
    return dict(os.environ), bin_dir


def _write_fake_bridge(tmp_path: Path) -> tuple[Path, str]:
    bridge = tmp_path / "fake-bridge"
    bridge.write_text(FAKE_BRIDGE, encoding="utf-8")
    bridge.chmod(0o755)
    return bridge, hashlib.sha256(bridge.read_bytes()).hexdigest()


def _run_refresh_script(
    tmp_path: Path, monkeypatch, *, doctor_fail: bool = False
) -> tuple[subprocess.CompletedProcess[str], dict, dict[str, Path], Path]:
    env, _bin_dir = _clean_bridge_env(monkeypatch, tmp_path)
    bridge, sha = _write_fake_bridge(tmp_path)
    root_home = tmp_path / "mapped-root"
    tmp_home = tmp_path / "mapped-tmp"
    root_home.mkdir()
    tmp_home.mkdir()
    # /tmp lane HOME 既有文件：安装后 mode 不得被改坏。
    existing_tmp_cfg = tmp_home / ".gitconfig"
    existing_tmp_cfg.write_text("[user]\n\tname = lane\n", encoding="utf-8")
    os.chmod(existing_tmp_cfg, 0o640)
    log_path = tmp_path / "bridge-calls.jsonl"
    env["FAKE_HOME_MAP"] = json.dumps({"/root": str(root_home), "/tmp": str(tmp_home)})
    env["FAKE_BRIDGE_LOG"] = str(log_path)
    if doctor_fail:
        env["FAKE_DOCTOR_FAIL"] = "1"
    script = gc.refresh_code(
        bridge_url="",
        bridge_sha256=sha,
        bridge_install_path=str(bridge),
        install_dir=str(tmp_path / "install"),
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
            report = json.loads(line[len("__CRED_REFRESH__ "):].strip())
    assert report is not None, proc.stdout + "\n" + proc.stderr
    return proc, report, {"/root": root_home, "/tmp": tmp_home}, log_path


def test_refresh_code_fake_869c5f0_dual_home_url_and_success(
    tmp_path: Path, monkeypatch
) -> None:
    proc, report, homes, log_path = _run_refresh_script(tmp_path, monkeypatch)
    assert proc.returncode == 0, proc.stderr
    assert report["ok"] is True, report
    assert report["bridge"]["state"] == "cached"
    assert report["install"]["state"] == "installed"
    assert report["install"]["homes"]["/root"]["state"] == "installed"
    assert report["install"]["homes"]["/tmp"]["state"] == "installed"
    assert report["doctor"]["ok"] is True
    assert report["doctor"]["homes"]["/root"]["ok"] is True
    assert report["doctor"]["homes"]["/tmp"]["ok"] is True

    calls = [
        json.loads(line)
        for line in log_path.read_text().splitlines()
        if json.loads(line)["argv"][:1] == ["cred"]
    ]
    assert [(c["argv"][:2], c["home_env"]) for c in calls] == [
        (["cred", "install"], "/root"),
        (["cred", "install"], "/tmp"),
        (["cred", "doctor"], "/root"),
        (["cred", "doctor"], "/tmp"),
    ]
    assert all(c["has_url"] for c in calls)
    assert all(c["url"] == gc.DEFAULT_CRED_BROKER_URL for c in calls)

    for home in homes.values():
        text = (home / ".gitconfig").read_text(encoding="utf-8")
        assert "helper = !cred-git-helper" in text
        assert "insteadOf = " + gc.DEFAULT_CRED_BROKER_URL in text
    tmp_cfg = homes["/tmp"] / ".gitconfig"
    assert stat.S_IMODE(tmp_cfg.stat().st_mode) == 0o640
    assert "name = lane" in tmp_cfg.read_text(encoding="utf-8")


def test_refresh_code_doctor_failure_returns_redacted_truncated_output(
    tmp_path: Path, monkeypatch
) -> None:
    proc, report, _homes, _log = _run_refresh_script(
        tmp_path, monkeypatch, doctor_fail=True
    )
    assert proc.returncode == 0
    assert report["ok"] is False
    assert report["reason"] == "cred_doctor_failed"
    assert report["failed_homes"] == ["/root", "/tmp"]
    doctor = report["doctor"]
    assert doctor["ok"] is False
    assert doctor["failed_home"] == "/root"
    assert doctor["failed_homes"] == ["/root", "/tmp"]
    output = doctor["output"]
    assert "missing insteadOf rewrite" in output
    assert "[REDACTED]" in output
    assert "cbt_doctor-leak-marker-0001" not in output
    assert "cbt_doctor-leak-marker-0001" not in proc.stdout
    assert "cbt_doctor-leak-marker-0001" not in proc.stderr
    assert len(output.encode("utf-8")) <= gc_bridge_limit()
    assert "padding-padding-padding" not in output or "...[truncated]" in output
    # 人类可读日志行同样包含脱敏输出且不含原始 token。
    assert "gitcred capability doctor failed" in proc.stdout
    assert "[REDACTED]" in proc.stdout


def gc_bridge_limit() -> int:
    return 2048


def test_fresh_bootstrap_and_provider_pass_url_and_dual_home_env(
    tmp_path: Path, monkeypatch
) -> None:
    custom = "https://broker.example.test/v1/cred"
    for key in list(os.environ):
        if key.startswith("BRIDGE_CRED_") or key == gc.CAPABILITY_ENV:
            monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("BRIDGE_CRED_URL", custom)

    spec = pb.BootstrapSpec(
        provider="kaggle",
        name="kaggle",
        profile="kernel-blocking",
        git_cred_capability=True,
    )
    rendered = pb.render_kernel_blocking(spec, {"artifacts": []})
    assert f"BRIDGE_CRED_URL = {custom!r}" in rendered
    assert "ensure_bridge_cred_shims(cred_url=BRIDGE_CRED_URL)" in rendered
    compile(rendered, "<fresh-kernel>", "exec")

    colab_code = el.build_bootstrap(el.LeaseConfig(gitcred_capability=True), "tok")
    assert f"BRIDGE_CRED_URL = {custom!r}" in colab_code
    assert "ensure_bridge_cred_shims(cred_url=BRIDGE_CRED_URL)" in colab_code

    vm = pb.render_vm_systemd_install(spec)
    assert f"BRIDGE_CRED_URL='{custom}'" in vm
    assert 'BRIDGE_CRED_URL="$BRIDGE_CRED_URL"' in vm
    assert "for cred_home in /root /tmp" in vm

    class FakeSubprocess:
        def __init__(self) -> None:
            self.calls = []

        def run(self, argv, **kwargs):
            self.calls.append((list(argv), kwargs))
            return SimpleNamespace(returncode=0, stdout="", stderr="")

    script = rendered.split("\ndef main()\n", 1)[0]
    ns = {"__name__": "fresh_bootstrap_defs"}
    exec(compile(script, "<fresh-bootstrap-defs>", "exec"), ns)
    ns["GIT_CRED_CAPABILITY"] = True
    fake = FakeSubprocess()
    ns["subprocess"] = fake
    bridge = tmp_path / "bridge"
    res = ns["ensure_bridge_cred_shims"](
        bridge_bin=str(bridge),
        capability=True,
        which=lambda name: "/bin/cred-git-helper",
    )
    assert res["install"]["state"] == "installed"
    assert res["doctor"]["ok"] is True
    assert len(fake.calls) == 4
    assert [c[1]["env"]["HOME"] for c in fake.calls] == [
        "/root",
        "/tmp",
        "/root",
        "/tmp",
    ]
    assert all(c[1]["env"]["BRIDGE_CRED_URL"] == custom for c in fake.calls)


def test_resolve_cred_url_falls_back_to_canonical_with_warning(caplog) -> None:
    with caplog.at_level("WARNING", logger=gc.logger.name):
        assert gc.resolve_cred_url(environ={}) == gc.DEFAULT_CRED_BROKER_URL
    assert any("BRIDGE_CRED_URL" in rec.getMessage() for rec in caplog.records)
