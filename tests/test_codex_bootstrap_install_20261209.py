#!/usr/bin/env python3
"""codex-acp 常驻 bootstrap 安装回归测试（静态渲染级，不联网、不装包）。

覆盖 vm-systemd / kernel-blocking / docker / Colab lease 四条 bootstrap：
pin 常量、字段默认值、隔离前缀安装命令、幂等检查先于 npm、秘密不进渲染产物。
"""

from __future__ import annotations

import io
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

PIN = "@agentclientprotocol/codex-acp@2.12.0"
INSTALL = "install --prefix /work/codexacp --no-audit --no-fund"


def _vm_spec(**kw):
    return pb.BootstrapSpec(provider="prized", name="p1", **kw)


def test_pins_and_defaults_are_shared():
    assert PIN == pb.DEFAULT_CODEX_ACP_PACKAGE == el.DEFAULT_CODEX_ACP_PACKAGE
    assert "/work/codexacp" == pb.DEFAULT_CODEX_ACP_PREFIX == el.DEFAULT_CODEX_ACP_PREFIX
    spec = _vm_spec()
    assert spec.codex_package == PIN and spec.codex_enabled is True
    cfg = el.LeaseConfig()
    assert cfg.codex_package == PIN and cfg.codex_enabled is True
    assert pb.codex_version_from_package(PIN) == "2.12.0"
    assert el._codex_version_from_package(PIN) == "2.12.0"
    pub = spec.public()
    assert pub["codex_package"] == PIN and pub["codex_enabled"] is True
    assert pub["codex_version"] == "2.12.0"


def test_invalid_codex_package_rejected_by_lease_config():
    with pytest.raises(ValueError):
        el.LeaseConfig(codex_package="@agentclientprotocol/codex-acp@latest; rm -rf /")


def test_vm_systemd_install_command_and_idempotency():
    script = pb.render_vm_systemd_install(_vm_spec())
    assert "CODEX_PACKAGE=" + repr(PIN) in script
    assert "CODEX_ENABLED='1'" in script
    assert 'npm install --prefix /work/codexacp --no-audit --no-fund "$CODEX_PACKAGE"' in script
    # 现有 pi 安装不受影响
    assert 'npm install -g --prefix /usr/local "$PI_PACKAGE"' in script
    # 幂等：版本一致直接返回，npm 只在之后调用
    cached = script.index('if [ -f "$CODEX_DIST" ]')
    npm = script.index("npm install --prefix /work/codexacp")
    assert cached < npm
    assert "install_codex_acp" in script  # 函数被主流程调用

    bash = shutil.which("bash")
    if bash:
        path = Path("/tmp/codex-bootstrap-install-test.sh")
        path.write_text(script)
        r = subprocess.run([bash, "-n", str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr

    off = pb.render_vm_systemd_install(_vm_spec(codex_enabled=False))
    assert "CODEX_ENABLED='0'" in off


def test_kernel_blocking_install_command_and_adapter_required():
    rendered = pb.render_kernel_blocking(_vm_spec(profile="kernel-blocking"))
    compile(rendered, "<codex-kernel-blocking>", "exec")
    assert "CODEX_ACP_PACKAGE = " + repr(PIN) in rendered
    assert INSTALL in rendered
    assert "__BRIDGE_CODEX_ACP__" in rendered
    assert '"codex-acp"' in rendered  # ADAPTER_ARTIFACT_NAMES
    cached = rendered.index('if os.path.exists(dist):')
    npm = rendered.index('cmd = "%s install --prefix /work/codexacp')
    assert cached < npm
    assert '"i", "-g", "--prefix", "/usr/local", PI_PACKAGE' in rendered  # pi 路径保留


def test_docker_install_command():
    files = pb.render_docker(_vm_spec(profile="docker"))
    dockerfile = files["Dockerfile"]
    assert INSTALL in dockerfile
    assert PIN in dockerfile
    assert "RUN npm install -g --prefix /usr/local" in dockerfile  # pi 保留


def test_colab_lease_bootstrap_install_command():
    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    compile(code, "<codex-colab-bootstrap>", "exec")
    assert "CODEX_ACP_PACKAGE = " + repr(PIN) in code
    assert "CODEX_ENABLED = True" in code
    assert INSTALL in code and PIN in code
    assert "__BRIDGE_CODEX_ACP__" in code
    assert "codex_state = install_codex_acp(node_version)" in code
    assert "CODEX_GPTLOAD_API_KEY" not in code  # 网关 key 绝不进 cell
    cached = code.index("if os.path.exists(dist):")
    npm = code.index('r = sh("%s install --prefix /work/codexacp')
    assert cached < npm
    assert 'i -g --prefix /usr/local %s" % (npm, PI_PACKAGE)' in code  # pi 保留

    off = el.build_bootstrap(el.LeaseConfig(codex_enabled=False), "relay-token-sentinel")
    assert "CODEX_ENABLED = False" in off


def test_colab_template_adapter_names_include_codex():
    assert '"claude-agent-acp", "pi-acpinator", "codex-acp"' in ct._BOOTSTRAP_TEMPLATE


def _colab_defs() -> dict:
    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "codex_colab_defs"}
    exec(compile(script, "<codex-colab-defs>", "exec"), ns)  # noqa: S102
    return ns


def _fake_install_env(ns: dict, version: str):
    calls: list[str] = []

    class FakePath:
        @staticmethod
        def exists(path) -> bool:
            p = str(path)
            return p == "/usr/local/bin/npm" or "codex-acp" in p

    class FakeOS:
        path = FakePath()

    ns["os"] = FakeOS()
    ns["open"] = lambda *_a, **_k: io.StringIO('{"version": "%s"}' % version)
    ns["sh"] = lambda cmd, timeout=600: (
        calls.append(cmd) or SimpleNamespace(returncode=0, stdout="", stderr="")
    )
    return calls


def test_install_codex_acp_skips_npm_when_version_cached():
    ns = _colab_defs()
    calls = _fake_install_env(ns, "2.12.0")
    assert ns["install_codex_acp"]("22.19.0") == "cached:2.12.0"
    assert calls == []  # 幂等：版本一致零 npm 开销


def test_install_codex_acp_runs_pinned_npm_when_version_stale():
    ns = _colab_defs()
    calls = _fake_install_env(ns, "2.11.0")
    assert ns["install_codex_acp"]("22.19.0") == "installed:2.12.0"
    assert len(calls) == 1 and INSTALL in calls[0] and PIN in calls[0]


def test_install_codex_acp_disabled_does_not_run_npm():
    ns = _colab_defs()
    calls = _fake_install_env(ns, "2.11.0")
    ns["CODEX_ENABLED"] = False
    assert ns["install_codex_acp"]("22.19.0") == "disabled"
    assert calls == []
