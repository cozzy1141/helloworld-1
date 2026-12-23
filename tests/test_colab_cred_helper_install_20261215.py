#!/usr/bin/env python3
"""bridge credtools shim 安装 / 降级 / readiness / 日志限频测试。

覆盖 2026-12-15 修复：
1. bridge 二进制 sha 校验（cached 或 downloaded）后必须调用
   `<bridge_bin> cred install -dir /usr/local/bin`；
2. 旧 bridge 无 cred 子命令（非零退出）只记 degraded 日志，不硬失败；
3. capability 模式下 readiness 要求 helper 存在于 PATH 或
   /usr/local/bin/cred-git-helper；缺 helper 时 gitcred 注入仍 fail-closed，
   doctor -capability-only -no-broker 非零只记明确日志；
4. 同 lease 同错误 capability 注入失败日志限频（保留首次完整错误），
   窗口到期/恢复给汇总。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import gitcred_capability as gc  # noqa: E402
import provider_bootstrap as pb  # noqa: E402
import scheduler as sch  # noqa: E402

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


class FakeSubprocess:
    def __init__(
        self,
        *,
        install_rc: int = 0,
        install_stderr: str = "",
        doctor_rc: int = 0,
        doctor_stderr: str = "",
    ) -> None:
        self.install_rc = install_rc
        self.install_stderr = install_stderr
        self.doctor_rc = doctor_rc
        self.doctor_stderr = doctor_stderr
        self.calls: list[dict] = []

    def run(self, argv, **kwargs):
        argv = list(argv)
        self.calls.append({"argv": argv, "kwargs": kwargs})
        if "install" in argv:
            return SimpleNamespace(
                returncode=self.install_rc, stdout="", stderr=self.install_stderr
            )
        if "doctor" in argv:
            return SimpleNamespace(
                returncode=self.doctor_rc, stdout="", stderr=self.doctor_stderr
            )
        return SimpleNamespace(returncode=0, stdout="", stderr="")


class NoHelperShutil:
    """只替换 which；其余属性转发真实 shutil。"""

    def __init__(self) -> None:
        self.copyfileobj = shutil.copyfileobj

    @staticmethod
    def which(_name):
        return None


def _colab_defs(tmp_path: Path) -> dict:
    script = ct._BOOTSTRAP_TEMPLATE.split("\nassert_cpu()\n", 1)[0]
    script = re.sub(r"@@([A-Z0-9_]+)@@", lambda m: repr(""), script)
    ns: dict = {"__name__": "bootstrap_fake"}
    exec(compile(script, "<colab-bootstrap-defs>", "exec"), ns)  # noqa: S102
    ns["ARTIFACT_CACHE"] = str(tmp_path / "cache")
    ns["ARTIFACT_MANIFEST"] = str(tmp_path / "manifest.json")
    return ns


def _kernel_defs(tmp_path: Path, *, capability: bool = False) -> dict:
    spec = pb.BootstrapSpec(
        provider="kaggle",
        name="kaggle",
        profile="kernel-blocking",
        git_cred_capability=capability,
    )
    rendered = pb.render_kernel_blocking(spec, {"artifacts": []})
    script = rendered.split("\ndef main()\n", 1)[0]
    ns: dict = {"__name__": "kernel_bootstrap_fake"}
    exec(compile(script, "<kernel-blocking-defs>", "exec"), ns)  # noqa: S102
    ns["ROOTS"] = str(tmp_path / "roots")
    return ns


def _marker(output: str, prefix: str) -> dict:
    for line in output.splitlines():
        if line.startswith(prefix):
            return json.loads(line[len(prefix) :].strip())
    raise AssertionError(f"missing marker {prefix!r} in output:\n{output}")


def _write_bridge(path: Path, payload: bytes = b"bridge-new-bytes") -> tuple[str, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return str(path), hashlib.sha256(payload).hexdigest()


# —— 1) 校验/下载后调用 cred install ——


@pytest.mark.parametrize("cached", [True, False])
def test_ensure_bridge_runs_cred_install_after_verification(
    tmp_path: Path, capsys, cached: bool
) -> None:
    payload = b"bridge-new-bytes"
    sha = hashlib.sha256(payload).hexdigest()
    bridge_bin = tmp_path / "bin" / "bridge"
    ns = _kernel_defs(tmp_path)
    ns["BRIDGE_BIN"] = str(bridge_bin)
    ns["BRIDGE_URL"] = "https://example.invalid/dl/bridge/" + sha
    ns["BRIDGE_SHA"] = sha
    ns["GIT_CRED_CAPABILITY"] = False
    if cached:
        bridge_bin.parent.mkdir(parents=True, exist_ok=True)
        bridge_bin.write_bytes(payload)
    else:
        def fake_download(url: str, dest: str) -> str:
            path = Path(dest)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)
            return sha

        ns["download"] = fake_download
    fake = FakeSubprocess(install_rc=0)
    ns["subprocess"] = fake

    assert ns["ensure_bridge"]() == ("cached" if cached else "downloaded")
    assert bridge_bin.read_bytes() == payload
    install_calls = [c for c in fake.calls if "install" in c["argv"]]
    assert [c["argv"] for c in install_calls] == [
        [str(bridge_bin), "cred", "install", "-dir", "/usr/local/bin"],
        [str(bridge_bin), "cred", "install", "-dir", "/usr/local/bin"],
    ]
    assert [c["kwargs"]["env"]["HOME"] for c in install_calls] == ["/root", "/tmp"]
    for call in install_calls:
        env = call["kwargs"]["env"]
        assert env.get("BRIDGE_CRED_URL", "").startswith("http")
        assert env.get("BRIDGE_CRED_DIRECT_FETCH") == "1"
    out = capsys.readouterr().out
    state = _marker(out, "__BRIDGE_CRED_INSTALL__")
    assert state["state"] == "installed" and state["rc"] == 0
    assert state["dir"] == "/usr/local/bin"
    assert "__BRIDGE_ERROR__" not in out


def test_colab_ensure_bridge_also_runs_cred_install_after_cached(
    tmp_path: Path, capsys
) -> None:
    bridge_bin = tmp_path / "bin" / "bridge"
    path, sha = _write_bridge(bridge_bin)
    ns = _colab_defs(tmp_path)
    ns["BRIDGE_BIN"] = path
    ns["BRIDGE_SHA"] = sha
    ns["BRIDGE_URL"] = ""
    ns["GIT_CRED_CAPABILITY"] = False
    fake = FakeSubprocess(install_rc=0)
    ns["subprocess"] = fake

    assert ns["ensure_bridge"]() == "cached"
    assert [c["argv"] for c in fake.calls] == [
        [path, "cred", "install", "-dir", "/usr/local/bin"],
        [path, "cred", "install", "-dir", "/usr/local/bin"],
    ]
    assert [c["kwargs"]["env"]["HOME"] for c in fake.calls] == ["/root", "/tmp"]
    state = _marker(capsys.readouterr().out, "__BRIDGE_CRED_INSTALL__")
    assert state["state"] == "installed"
    assert state["homes"]["/root"]["state"] == "installed"
    assert state["homes"]["/tmp"]["state"] == "installed"


# —— 2) 旧二进制无 cred 子命令：降级不硬失败；helper 缺失 fail-closed ——


def test_old_bridge_without_cred_subcommand_degrades_and_doctor_logs(
    tmp_path: Path, capsys, monkeypatch
) -> None:
    bridge_bin = tmp_path / "bin" / "bridge"
    path, sha = _write_bridge(bridge_bin)
    ns = _kernel_defs(tmp_path, capability=True)
    ns["BRIDGE_BIN"] = path
    ns["BRIDGE_SHA"] = sha
    ns["BRIDGE_URL"] = ""
    ns["GIT_CRED_CAPABILITY"] = True
    missing_helper = tmp_path / "missing" / "cred-git-helper"
    ns["GIT_CRED_CAPABILITY_HELPER_PATH"] = str(missing_helper)
    ns["shutil"] = NoHelperShutil()
    fake = FakeSubprocess(
        install_rc=1,
        install_stderr='Error: unknown command "cred" for "bridge"\n',
        doctor_rc=2,
        doctor_stderr='Error: unknown command "cred" for "bridge"\n',
    )
    ns["subprocess"] = fake

    # ensure_bridge 不抛 SystemExit，也不打印 __BRIDGE_ERROR__。
    assert ns["ensure_bridge"]() == "cached"
    out = capsys.readouterr().out
    assert "__BRIDGE_ERROR__" not in out
    install = _marker(out, "__BRIDGE_CRED_INSTALL__")
    assert install["state"] == "degraded"
    assert install["reason"] == "cred-subcommand-unavailable"
    assert install["rc"] == 1
    assert "bridge cred install degraded" in out
    readiness = _marker(out, "__BRIDGE_CRED_READINESS__")
    assert readiness["mode"] == "capability"
    assert readiness["ready"] is False
    assert readiness["helper_found"] is False
    assert "needs cred-git-helper" in readiness["error"]
    assert "gitcred capability readiness failed" in out
    doctor = _marker(out, "__BRIDGE_CRED_DOCTOR__")
    assert doctor["ok"] is False and doctor["state"] == "failed" and doctor["rc"] == 2
    assert doctor["failed_home"] == "/root"
    assert doctor["failed_homes"] == ["/root", "/tmp"]
    assert "gitcred capability doctor failed" in out
    assert [c["argv"] for c in fake.calls] == [
        [path, "cred", "install", "-dir", "/usr/local/bin"],
        [path, "cred", "install", "-dir", "/usr/local/bin"],
        [path, "cred", "doctor", "-capability-only", "-no-broker"],
        [path, "cred", "doctor", "-capability-only", "-no-broker"],
    ]
    assert [c["kwargs"]["env"]["HOME"] for c in fake.calls] == [
        "/root",
        "/tmp",
        "/root",
        "/tmp",
    ]
    # 2026-12-17: doctor 失败需带脱敏诊断输出（不再整段吞掉）。
    assert "unknown command" in doctor["output"]

    # helper 缺失时 gitcred 注入本身仍 fail-closed（不回退 PAT）。
    for key, value in CRED_ENV.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(RuntimeError, match="needs cred-git-helper"):
        ns["ensure_git_cred_capability"](homes=(str(tmp_path / "home"),))


def test_helper_readiness_accepts_path_or_installed_file(tmp_path: Path, capsys) -> None:
    bridge_bin = tmp_path / "bin" / "bridge"
    path, sha = _write_bridge(bridge_bin)
    ns = _kernel_defs(tmp_path, capability=True)
    ns["BRIDGE_BIN"] = path
    ns["BRIDGE_SHA"] = sha
    ns["GIT_CRED_CAPABILITY"] = True
    ns["subprocess"] = FakeSubprocess(install_rc=0, doctor_rc=0)

    # PATH 命中优先。
    res = ns["ensure_bridge_cred_shims"](
        bridge_bin=path,
        capability=True,
        which=lambda name: "/opt/lane/bin/cred-git-helper",
        helper_path=str(tmp_path / "absent-cred-git-helper"),
    )
    assert res["readiness"]["ready"] is True
    assert res["readiness"]["helper_path"] == "/opt/lane/bin/cred-git-helper"
    assert res["doctor"]["ok"] is True

    # PATH 未命中时接受 /usr/local/bin/cred-git-helper（测试注入同路径文件）。
    helper = tmp_path / "cred-git-helper"
    helper.write_text("#!/bin/sh\n", encoding="utf-8")
    res2 = ns["ensure_bridge_cred_shims"](
        bridge_bin=path,
        capability=True,
        which=lambda name: None,
        helper_path=str(helper),
    )
    assert res2["readiness"]["ready"] is True
    assert res2["readiness"]["helper_path"] == str(helper)
    out = capsys.readouterr().out
    assert "__BRIDGE_CRED_DOCTOR__" in out
    assert "gitcred capability doctor failed" not in out


# —— 渲染顺序/单一实现：provider 先装 shim 再做 capability 校验 ——


def test_provider_rendered_main_orders_bridge_install_before_capability() -> None:
    spec = pb.BootstrapSpec(
        provider="kaggle",
        name="kaggle",
        profile="kernel-blocking",
        git_cred_capability=True,
    )
    rendered = pb.render_kernel_blocking(spec, {"artifacts": []})
    assert rendered.count("def ensure_bridge_cred_shims(") == 1
    assert "['cred', 'install', '-dir', install_dir]" in rendered or (
        '["cred", "install", "-dir", install_dir]' in rendered
    )
    assert "\ndef main(" in rendered
    main_tail = rendered.split("\ndef main(", 1)[1]
    assert main_tail.index("bridge_state = ensure_bridge()") < main_tail.index(
        "if GIT_CRED_CAPABILITY:"
    )
    assert main_tail.count("bridge_state = ensure_bridge()") == 1


def test_colab_template_reuses_shared_shim_installer_once() -> None:
    assert ct._BOOTSTRAP_TEMPLATE.count("_BRIDGE_CRED_SHIMS_TEMPLATE") == 0
    assert ct._BOOTSTRAP_TEMPLATE.count("def ensure_bridge_cred_shims(") == 1
    # colab 原有顺序：ensure_bridge 在 gitcred capability 分支之前。
    script = ct._BOOTSTRAP_TEMPLATE
    assert script.index("bridge_state = ensure_bridge()") < script.index(
        "if GIT_CRED_CAPABILITY:"
    )


def test_vm_systemd_shell_has_nonfatal_cred_install_and_doctor(tmp_path: Path) -> None:
    spec = pb.BootstrapSpec(provider="prized", name="prized-a")
    script = pb.render_vm_systemd_install(spec)
    assert '"$BRIDGE_BIN" cred install -dir /usr/local/bin' in script
    assert '"$BRIDGE_BIN" cred doctor -capability-only -no-broker' in script
    assert "bridge cred install degraded" in script
    assert "gitcred capability doctor failed" in script
    path = tmp_path / "install.sh"
    path.write_text(script, encoding="utf-8")
    bash = shutil.which("bash")
    if bash:
        import subprocess

        r = subprocess.run([bash, "-n", str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr


# —— 3) capability 注入失败日志限频 ——


class CapRuntime:
    def __init__(self) -> None:
        self.fail = True
        self.error = "capability boom"
        self.execs: list[str] = []

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        self.execs.append(code)
        if CAPABILITY_MARKER in code:
            if self.fail:
                return "", self.error, 1
            return (
                CAPABILITY_MARKER
                + " "
                + json.dumps(
                    {
                        "mode": "capability",
                        "keys": sorted(gc.CAPABILITY_KEYS),
                        "helper": "!cred-git-helper",
                        "helper_found": True,
                        "configs": [],
                        "scrub": {"removed": [], "absent": [], "helper_unset": []},
                    },
                    sort_keys=True,
                ),
                "",
                0,
            )
        return "", "", 0


def _capability_manager(tmp_path: Path, rt: CapRuntime, clock: list[float]) -> el.LeaseManager:
    store = sch.StateStore(tmp_path / "state.json")
    cfg = el.LeaseConfig(
        gitcred_capability=True,
        workspace_src_root=str(tmp_path),
        sync_workspace=False,
    )
    return el.LeaseManager(
        store,
        token_for=lambda slug: "account-token-placeholder",
        config=cfg,
        execute_code=rt.execute_code,
        now=lambda: clock[0],
    )


def test_capability_failure_logs_are_rate_limited_and_keep_first_error(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    for key, value in CRED_ENV.items():
        monkeypatch.setenv(key, value)
    rt = CapRuntime()
    clock = [1000.0]
    mgr = _capability_manager(tmp_path, rt, clock)
    live = {
        "proxy_url": "https://proxy.invalid",
        "proxy_token": "proxy-token-placeholder",
        "access_token": "account-token-placeholder",
        "kernel_id": "kernel-1",
        "endpoint": "m-s-1",
    }
    caplog.set_level(logging.ERROR, logger=el.logger.name)
    try:
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr._inject_gitcred_capability("lease-rate-1", live)
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr._inject_gitcred_capability("lease-rate-1", live)
        lines = [
            r.getMessage()
            for r in caplog.records
            if "gitcred_capability_failed" in r.getMessage()
        ]
        assert len(lines) == 1
        assert "RuntimeError: capability rc=1 capability boom" in lines[0]
        assert "suppressed=" not in lines[0]

        # 同 lease 不同错误立即放行（不互相压制）。
        rt.error = "different failure"
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr._inject_gitcred_capability("lease-rate-1", live)
        lines = [
            r.getMessage()
            for r in caplog.records
            if "gitcred_capability_failed" in r.getMessage()
        ]
        assert len(lines) == 2
        assert "different failure" in lines[1]

        # 窗口到期：同错放行并带 suppressed/occurrences/outage_s 汇总。
        rt.error = "capability boom"
        clock[0] += el.CAPABILITY_FAILURE_LOG_WINDOW_S + 1.0
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr._inject_gitcred_capability("lease-rate-1", live)
        lines = [
            r.getMessage()
            for r in caplog.records
            if "gitcred_capability_failed" in r.getMessage()
        ]
        assert len(lines) == 3
        assert "suppressed=1" in lines[2]
        assert "occurrences=3" in lines[2]
        assert "outage_s=3601" in lines[2]
        assert "RuntimeError: capability rc=1 capability boom" in lines[2]
    finally:
        mgr.shutdown()


def test_capability_failure_recovers_and_resets_rate_limit(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    for key, value in CRED_ENV.items():
        monkeypatch.setenv(key, value)
    rt = CapRuntime()
    clock = [2000.0]
    mgr = _capability_manager(tmp_path, rt, clock)
    live = {
        "proxy_url": "https://proxy.invalid",
        "proxy_token": "proxy-token-placeholder",
        "access_token": "account-token-placeholder",
        "kernel_id": "kernel-1",
        "endpoint": "m-s-1",
    }
    caplog.set_level(logging.INFO, logger=el.logger.name)
    try:
        for _ in range(2):
            with pytest.raises(el.GitCredCapabilityMissing):
                mgr._inject_gitcred_capability("lease-recover-1", live)
        clock[0] += 60.0
        rt.fail = False
        assert mgr._inject_gitcred_capability("lease-recover-1", live) is True
        recovered = [
            r.getMessage()
            for r in caplog.records
            if "gitcred_capability_recovered" in r.getMessage()
        ]
        assert len(recovered) == 1
        assert "suppressed=1" in recovered[0]
        assert "occurrences=2" in recovered[0]
        assert "outage_s=60" in recovered[0]

        # 恢复后再次失败重新算首次，完整错误立即上报。
        rt.fail = True
        with pytest.raises(el.GitCredCapabilityMissing):
            mgr._inject_gitcred_capability("lease-recover-1", live)
        failed = [
            r.getMessage()
            for r in caplog.records
            if "gitcred_capability_failed" in r.getMessage()
        ]
        assert len(failed) == 2
        assert "capability boom" in failed[-1]
        assert "suppressed=" not in failed[-1]
    finally:
        mgr.shutdown()
