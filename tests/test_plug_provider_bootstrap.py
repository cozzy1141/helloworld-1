#!/usr/bin/env python3
"""通用 bootstrap 渲染/部署测试：vm-systemd / kernel-blocking / docker。

断言重点：渲染产物含共享契约的 register 路由、serve 命令、Node 22、
pi 版本、artifacts sha256 校验、systemd 自启重启；秘密永不进渲染产物
与命令串，只走 write_file 字节通道；install.sh 过 bash -n 与 shellcheck。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import provider_bootstrap as pb  # noqa: E402

TOKEN = "relay-token-sentinel-DO-NOT-LEAK"
NONCE = "nonce-sentinel-DO-NOT-LEAK"


class FakeChannel:
    def __init__(self, rc: int = 0) -> None:
        self.rc = rc
        self.runs: list[tuple[str, float]] = []
        self.writes: list[tuple[str, bytes, int]] = []

    def run(self, script: str, *, timeout_s: float = 600):
        self.runs.append((script, timeout_s))
        return self.rc, "ok-bash-output", ""

    def write_file(self, path: str, data: bytes, mode: int = 0o600) -> None:
        self.writes.append((path, bytes(data), mode))

    def find_write(self, suffix: str):
        for path, data, mode in self.writes:
            if path.endswith(suffix):
                return data, mode
        return None


def make_spec(**kw) -> pb.BootstrapSpec:
    kw.setdefault("provider", "prized")
    kw.setdefault("name", "prized-a")
    return pb.BootstrapSpec(**kw)


# —— 共享契约 ——


def test_register_url_route():
    assert pb.register_url("prized") == "wss://code.stickland.top/v1/tunnel/register-prized"
    assert pb.register_url("ssh") == "wss://code.stickland.top/v1/tunnel/register-ssh"


def test_spec_defaults_match_contract():
    spec = make_spec()
    assert spec.relay_url.endswith("/register-prized")
    assert spec.suspend_ttl == "2h"
    assert spec.roots == "/work,/tmp"
    assert pb.pi_version_from_package(spec.pi_package) == "1.8.0"
    assert spec.profile == pb.PROFILE_VM_SYSTEMD


def test_pi_version_extraction_shared_with_executor_lease():
    assert pb.pi_version_from_package("@earendil-works/pi-coding-agent@1.8.0") == "1.8.0"
    assert pb.pi_version_from_package("pi") == ""
    executor_lease = pytest.importorskip("executor_lease", reason="executor_lease import deps")
    # 抽取后两处同源：存量 1.8.0 口径不变
    assert executor_lease._pi_version_from_package("@earendil-works/pi-coding-agent@1.8.0") == "1.8.0"
    assert executor_lease._pi_version_from_package("pi") == ""


def test_spec_validation():
    with pytest.raises(ValueError):
        pb.BootstrapSpec(provider="BAD_UPPER", name="x")
    with pytest.raises(ValueError):
        pb.BootstrapSpec(provider="prized", name="x; rm -rf /")
    with pytest.raises(ValueError):
        make_spec(profile="nope")
    with pytest.raises(ValueError):
        make_spec(token_delivery="nonce-claim")  # 缺 claim_url


# —— vm-systemd 渲染 ——


def test_systemd_unit_shape():
    unit = pb.render_systemd_unit(make_spec())
    assert "Restart=always" in unit
    assert "WantedBy=multi-user.target" in unit
    assert "EnvironmentFile=/etc/bridge-executor-prized-a.env" in unit
    assert "-connect wss://code.stickland.top/v1/tunnel/register-prized" in unit
    assert "-name prized-a" in unit
    assert "-roots /work,/tmp" in unit
    assert "-session-suspend-ttl 2h" in unit
    assert TOKEN not in unit


def test_vm_systemd_install_script_contents():
    script = pb.render_vm_systemd_install(make_spec())
    # Node 22 + npm 装 pi
    assert "node-v${NODE_VERSION}-linux-${arch}.tar.xz" in script or "nodejs.org/dist" in script
    assert "npm install -g --prefix /usr/local" in script
    assert "1.8.0" in script
    # artifacts sha256 校验落盘：清单里每个工件的 url+sha 都应出现
    manifest = json.loads((ROOT / "harness" / "artifacts-colab.json").read_text())
    for art in manifest["artifacts"]:
        assert art["sha256"] in script, art["name"]
        assert art["url"] in script, art["name"]
    assert "sha256sum -c" in script
    # ensure_roots /work + systemd 启用重启
    assert "mkdir -p" in script and "/work" in script
    assert "systemctl daemon-reload" in script
    assert "systemctl enable" in script
    assert "systemctl restart" in script
    assert TOKEN not in script and NONCE not in script


def test_rendered_bundle_has_no_secrets():
    bundle = pb.render_bootstrap(make_spec())
    joined = "\n".join(bundle.files.values())
    assert TOKEN not in joined and NONCE not in joined
    assert pb.ENV_TOKEN_PLACEHOLDER in joined  # env 模板只有占位符


def test_install_script_bash_syntax_and_shellcheck():
    script = pb.render_vm_systemd_install(make_spec())
    path = Path("/tmp/plug-provider-install-test.sh")
    path.write_text(script)
    bash = shutil.which("bash")
    if bash:
        r = subprocess.run([bash, "-n", str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
    shellcheck = shutil.which("shellcheck")
    if shellcheck:
        r = subprocess.run([shellcheck, str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stdout + r.stderr


def test_install_script_nonce_claim_variant_shellcheck():
    spec = pb.BootstrapSpec(
        provider="ssh",
        name="home1",
        token_delivery="nonce-claim",
        claim_url="https://control.example.invalid/v1/executor/claim",
    )
    script = pb.render_vm_systemd_install(spec)
    assert "claim" in script and NONCE not in script
    path = Path("/tmp/plug-provider-install-nonce-test.sh")
    path.write_text(script)
    bash = shutil.which("bash")
    if bash:
        r = subprocess.run([bash, "-n", str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
    shellcheck = shutil.which("shellcheck")
    if shellcheck:
        r = subprocess.run([shellcheck, str(path)], capture_output=True, text=True)
        assert r.returncode == 0, r.stdout + r.stderr


# —— kernel-blocking / docker 渲染 ——


def test_kernel_blocking_render_compiles_and_blocks():
    spec = pb.BootstrapSpec(provider="kaggle", name="kaggle", profile="kernel-blocking")
    rendered = pb.render_kernel_blocking(spec)
    compile(rendered, "<kernel-blocking>", "exec")  # 语法必须成立
    assert "register-kaggle" in rendered
    assert "heartbeat" in rendered  # 保活心跳（现行语义）
    assert "systemctl" not in rendered
    assert TOKEN not in rendered


def test_docker_render():
    spec = pb.BootstrapSpec(provider="ssh", name="home1", profile="docker")
    files = pb.render_docker(spec)
    assert files["Dockerfile"].startswith("FROM node:22")
    assert "register-ssh" in files["entrypoint.sh"]
    assert "bridge serve" in files["entrypoint.sh"]


# —— 部署：秘密只走 write_file ——


def test_deploy_file_mode_token_only_in_write_file():
    channel = FakeChannel()
    spec = make_spec()
    summary = pb.deploy(spec, channel, token=TOKEN)
    written = channel.find_write(".env")
    assert written is not None
    data, mode = written
    assert TOKEN.encode() in data
    assert mode == 0o600
    for script, _t in channel.runs:
        assert TOKEN not in script
    assert TOKEN not in json.dumps(summary, ensure_ascii=False)


def test_deploy_nonce_claim_mode():
    channel = FakeChannel()
    spec = pb.BootstrapSpec(
        provider="ssh",
        name="home1",
        token_delivery="nonce-claim",
        claim_url="https://control.example.invalid/v1/executor/claim",
    )
    summary = pb.deploy(spec, channel, nonce=NONCE)
    written = channel.find_write(".env.nonce")
    assert written is not None
    data, mode = written
    assert NONCE.encode() in data and mode == 0o600
    for script, _t in channel.runs:
        assert NONCE not in script
        assert TOKEN not in script
    assert NONCE not in json.dumps(summary, ensure_ascii=False)


def test_deploy_requires_secret():
    with pytest.raises(ValueError):
        pb.deploy(make_spec(), FakeChannel())
    spec = pb.BootstrapSpec(
        provider="ssh",
        name="home1",
        token_delivery="nonce-claim",
        claim_url="https://control.example.invalid/v1/executor/claim",
    )
    with pytest.raises(ValueError):
        pb.deploy(spec, FakeChannel())
