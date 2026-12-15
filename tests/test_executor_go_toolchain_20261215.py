#!/usr/bin/env python3
"""executor Go 工具链预装回归（2026-12-15 EXECUTOR-GO-TOOLCHAIN-1808）。

背景：5213/5214/5215 三路租约 which go 为空、bridge go.mod 需 go 1.27，
每路各自往 tmp 拉 go1.27.5 才能跑测试。本 lane 把与 bridge go.mod 对齐的
Go 版本预装进 lane 执行环境：

* docker / 根 Dockerfile：镜像层预装（构建期装死，启动零下载）；
* vm-systemd / kernel-blocking / Colab lease：bootstrap 缓存安装到
  /usr/local/lib/go<ver>（版本命中即跳过；失败降级不拖垮既有 units）。

版本单点 = provider_bootstrap.DEFAULT_GO_VERSION；executor_lease、
根 Dockerfile ARG、scripts/verify_go_toolchain.sh 四处对齐由本测试钉死。
全部离线；仅 verify 脚本的实跑一节需要宿主已有 go（无 go 时该节 skip，
契约断言照常跑）。实跑证据见 reports/executor-go-toolchain-20261215.md。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

PIN = "1.27.5"
AMD64_SHA = "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91"
ARM64_SHA = "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb"
DOCKERFILE = ROOT / "Dockerfile"
VERIFY_SCRIPT = ROOT / "scripts" / "verify_go_toolchain.sh"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _bash_n(script: str, name: str) -> None:
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("no bash on this host")
    path = Path(f"/tmp/go-toolchain-{name}.sh")
    path.write_text(script, encoding="utf-8")
    r = subprocess.run([bash, "-n", str(path)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


# —— 单点定义与四处防漂移 ——


def test_go_version_single_point_pinned_to_bridge_line():
    assert pb.DEFAULT_GO_VERSION == PIN
    assert PIN.startswith("1.27.")
    assert pb.DEFAULT_GO_SHA256_AMD64 == AMD64_SHA and SHA256_RE.match(AMD64_SHA)
    assert pb.DEFAULT_GO_SHA256_ARM64 == ARM64_SHA and SHA256_RE.match(ARM64_SHA)
    assert pb.validate_go_version(PIN) == PIN
    assert pb.go_tarball_name(PIN, "amd64") == f"go{PIN}.linux-amd64.tar.gz"
    assert pb.go_tarball_name(PIN, "arm64") == f"go{PIN}.linux-arm64.tar.gz"
    with pytest.raises(ValueError):
        pb.validate_go_version("1.27")  # 补丁号缺失不合法
    with pytest.raises(ValueError):
        pb.validate_go_version(f"{PIN}; rm -rf /")  # 注入面拒绝
    with pytest.raises(ValueError):
        pb.go_tarball_name(PIN, "386")


def test_go_pin_four_surfaces_agree():
    assert el.DEFAULT_GO_VERSION == pb.DEFAULT_GO_VERSION == PIN
    assert el.DEFAULT_GO_SHA256_AMD64 == pb.DEFAULT_GO_SHA256_AMD64
    assert el.DEFAULT_GO_SHA256_ARM64 == pb.DEFAULT_GO_SHA256_ARM64
    text = DOCKERFILE.read_text(encoding="utf-8")
    assert re.search(rf"^ARG GO_VERSION={re.escape(PIN)}$", text, re.M)
    assert f"ARG GO_SHA256_AMD64={AMD64_SHA}" in text
    assert f"ARG GO_SHA256_ARM64={ARM64_SHA}" in text
    for other in re.findall(r"go1\.27\.\d+", text):
        assert other == f"go{PIN}", text
    script = VERIFY_SCRIPT.read_text(encoding="utf-8")
    assert re.search(rf'EXPECTED="\$\{{1:-{re.escape(PIN)}\}}"', script)
    spec = pb.BootstrapSpec(provider="prized", name="p1")
    assert spec.go_version == PIN and spec.go_enabled is True
    assert spec.public()["go_version"] == PIN
    cfg = el.LeaseConfig()
    assert cfg.go_version == PIN and cfg.go_enabled is True
    with pytest.raises(ValueError):
        el.LeaseConfig(go_version="latest")
    with pytest.raises(ValueError):
        el.LeaseConfig(go_sha256_amd64="xyz")
    with pytest.raises(ValueError):
        pb.BootstrapSpec(provider="prized", name="p1", go_version="1.27")


# —— 根 Dockerfile：镜像层预装 ——


def test_root_dockerfile_preinstalls_go_in_image_layer():
    text = DOCKERFILE.read_text(encoding="utf-8")
    assert "https://go.dev/dl/${tarball}" in text
    assert "sha256sum -c" in text
    assert "/usr/local/lib/go${GO_VERSION}" in text
    assert 'ln -sfn "/usr/local/lib/go${GO_VERSION}/bin/go" /usr/local/bin/go' in text
    assert "go version | grep -q" in text  # 构建期自证版本
    assert "ENV GOTOOLCHAIN=local" in text
    assert text.startswith("# colab-lab")
    assert "FROM python:3.11-slim" in text
    assert "COPY executor.yaml ./" in text
    assert 'ENTRYPOINT ["/usr/local/bin/entrypoint"]' in text


# —— provider_bootstrap 三条渲染路径 ——


def _spec(**kw):
    return pb.BootstrapSpec(provider="prized", name="p1", **kw)


def test_vm_systemd_install_go_idempotent_and_degraded():
    script = pb.render_vm_systemd_install(_spec())
    assert f"GO_VERSION='{PIN}'" in script
    assert f"GO_SHA256_AMD64='{AMD64_SHA}'" in script
    assert "install_go()" in script
    assert "go.dev/dl/${tarball}" in script
    assert "sha256sum -c" in script
    assert "--strip-components=1" in script
    assert "/usr/local/bin/go" in script
    # 幂等在前：install_go 函数段内版本命中检查出现在下载之前
    # （脚本前面 install_node 也有 curl，须限定函数段比较）。
    fn_start = script.index("install_go() {")
    fn_end = script.index("\n}\n", fn_start)
    fn_seg = script[fn_start:fn_end]
    assert fn_seg.index('if [ "$have" = "go${GO_VERSION}" ]') < fn_seg.index('curl -fsSL "$url"')
    assert "\ninstall_go\n" in script
    assert "install_node" in script and "npm install -g --prefix /usr/local" in script
    assert "systemctl restart" in script
    fn = script[script.index("install_go() {") : script.index("\n}\n", script.index("install_go() {"))]
    assert "degraded" in fn and "exit 1" not in fn
    _bash_n(script, "vm")
    off = pb.render_vm_systemd_install(_spec(go_enabled=False))
    assert "GO_ENABLED='0'" in off
    assert "GOTOOLCHAIN=local" in pb.render_env_template(_spec())
    assert "GOTOOLCHAIN" not in pb.render_env_template(_spec(go_enabled=False))


def test_kernel_blocking_ensure_go_compiles_and_degrades():
    rendered = pb.render_kernel_blocking(_spec(profile="kernel-blocking"))
    compile(rendered, "<go-kernel>", "exec")
    assert f"GO_VERSION = '{PIN}'" in rendered
    assert f"GO_SHA256_AMD64 = '{AMD64_SHA}'" in rendered
    assert "def ensure_go():" in rendered
    assert "https://go.dev/dl/" in rendered
    assert "unavailable:" in rendered  # 降级口径：异常转状态串，不 raise
    assert 'print("__BRIDGE_GO__", go_state' in rendered
    assert "go_state = ensure_go()" in rendered
    assert "heartbeat" in rendered and "ensure_node" in rendered
    off = pb.render_kernel_blocking(_spec(profile="kernel-blocking", go_enabled=False))
    assert "GO_ENABLED = False" in off


def test_render_docker_go_image_layer():
    files = pb.render_docker(_spec(profile="docker"))
    dockerfile = files["Dockerfile"]
    assert f"ARG GO_VERSION={PIN}" in dockerfile
    assert f"ARG GO_SHA256_AMD64={AMD64_SHA}" in dockerfile
    assert "go.dev/dl/${tarball}" in dockerfile
    assert "sha256sum -c" in dockerfile
    assert "go version | grep -q" in dockerfile
    assert "ENV GOTOOLCHAIN=local" in dockerfile
    assert "RUN npm install -g --prefix /usr/local" in dockerfile
    assert "COPY bridge /usr/local/bin/bridge" in dockerfile
    off = pb.render_docker(_spec(profile="docker", go_enabled=False))["Dockerfile"]
    assert "GO_VERSION" not in off and "go.dev" not in off


# —— Colab 租约主路径（executor_lease + colab_templates，5213-5215 来源路径）——


def test_colab_lease_bootstrap_preinstalls_go():
    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    compile(code, "<go-colab-bootstrap>", "exec")
    assert f"GO_VERSION = '{PIN}'" in code
    assert f"GO_SHA256_AMD64 = '{AMD64_SHA}'" in code
    assert "GO_ENABLED = True" in code
    assert "def ensure_go():" in code
    assert "https://go.dev/dl/" in code
    assert "unavailable:" in code  # 降级不 fail（不走 fail()）
    fn = code[code.index("def ensure_go():") : code.index("\n\ndef ", code.index("def ensure_go():"))]
    assert "fail(" not in fn
    assert "go_state = ensure_go()" in code
    assert 'print("__BRIDGE_GO__", go_state)' in code
    assert 'env["GOTOOLCHAIN"] = "local"' in code
    assert "__EXECUTOR_UNITS__" in code
    assert code.index("go_state = ensure_go()") < code.index("pid = start_bridge()")
    assert "def ensure_go():" in ct._BOOTSTRAP_TEMPLATE
    assert "GO_VERSION = @@GO_VERSION@@" in ct._BOOTSTRAP_TEMPLATE
    off = el.build_bootstrap(el.LeaseConfig(go_enabled=False), "relay-token-sentinel")
    assert "GO_ENABLED = False" in off
    compile(off, "<go-colab-off>", "exec")


# —— verify 脚本：结构 + 本机 go 实跑（临时模块 go test）——


def test_verify_script_shape():
    assert VERIFY_SCRIPT.is_file()
    script = VERIFY_SCRIPT.read_text(encoding="utf-8")
    _bash_n(script, "verify")
    assert "command -v go" in script
    assert "go test ./..." in script
    assert "GOTOOLCHAIN=local" in script
    assert "mktemp -d" in script


@pytest.mark.skipif(shutil.which("go") is None, reason="host has no go toolchain; run with go1.27.5 on PATH")
def test_verify_script_runs_temp_module_go_test():
    r = subprocess.run(
        ["bash", str(VERIFY_SCRIPT)],
        capture_output=True, text=True, timeout=300,
        env={**os.environ, "GOTOOLCHAIN": "local"},
    )
    assert r.returncode == 0, r.stdout + r.stderr
    assert f"go{PIN}" in r.stdout
    assert "ok" in r.stdout and "TestAdd" in r.stdout
    bad = subprocess.run(
        ["bash", str(VERIFY_SCRIPT), "0.0.1"],
        capture_output=True, text=True, timeout=60,
    )
    assert bad.returncode != 0
    assert "mismatch" in (bad.stdout + bad.stderr)
