#!/usr/bin/env python3
"""executor Go 工具链补缺回归（2026-12-15 EXECUTOR-GO-TOOLCHAIN-0118）。

背景：先行版 EXECUTOR-GO-TOOLCHAIN-1808（ab7e55a，已随 integration3/4
合入基线 1016ea9）把 Go 1.27.5 预装进根镜像层 + vm-systemd +
kernel-blocking + Colab lease 四落点，但审计发现仍漏：

1. kaggle/bootstrap.py（单文件独立 bootstrap，与 colab 同语义的主
   路径之一，chromium deps 也是五落点含 kaggle）零 Go 引用、无
   __BRIDGE_GO__ 证据行--kaggle 租约仍需每路临时自拉工具链。
2. colab/kernel 两份 python ensure_go 下载写固定路径
   /tmp/<tarball> 且直接解压进最终目录：同机并发 bootstrap 会互相
   覆写，中断留下半成品树还会被版本命中误判 cached。本轮改会话隔离
   mkdtemp 下载 + staging 解压校验后原子 rename。
3. vm-systemd install_go 在 set -euo pipefail 下 tar/version
   行未加守卫，失败整脚本退出而非降级--本轮同样走 staging 且全程
   if ! 守卫、return 0 降级。
4. 管理面 doctor（admin_app.check_optional_deps）不报 Go；根镜像
   不烘 verify 脚本。本轮 doctor 加 go 探测（降级 missing）、镜像
   COPY scripts/verify_go_toolchain.sh 到 /usr/local/bin。

版本单点不变（1.27.5，与 bridge go.mod 的 go 1.27 线对齐）；本文件把
kaggle 落点纳入防漂移契约并实跑 fake-tarball 的隔离安装/缓存/降级。
全部离线（fake tarball 现场构建，不打 go.dev）。
"""

from __future__ import annotations

import hashlib
import importlib.util
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

PIN = pb.DEFAULT_GO_VERSION
KAGGLE_BOOTSTRAP = ROOT / "kaggle" / "bootstrap.py"


def _load_kaggle_module(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """以隔离 GO_PREFIX 加载 kaggle 单文件 bootstrap（main 有 guard 不跑副作用）。"""
    monkeypatch.setenv("BRIDGE_GO_PREFIX", str(tmp_path / "lib"))
    monkeypatch.setenv("BRIDGE_GO_LINK_DIR", str(tmp_path / "bin"))
    monkeypatch.delenv("BRIDGE_GO_VERSION", raising=False)
    monkeypatch.delenv("BRIDGE_GO", raising=False)
    spec = importlib.util.spec_from_file_location(
        "kaggle_bootstrap_gotool0118", KAGGLE_BOOTSTRAP
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _fake_go_tarball(version: str) -> bytes:
    """构建 go<ver>.linux-<arch>.tar.gz 形状的 fake 包：仅 bin/go(+gofmt) 桩脚本。"""
    buf = io.BytesIO()
    script = (
        "#!/bin/sh\n"
        'if [ "$1" = "version" ]; then echo "go version go%s linux/amd64"; '
        "else echo fake-go; fi\n" % version
    )
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, body in (
            ("go/bin/go", script),
            ("go/bin/gofmt", script),
        ):
            info = tarfile.TarInfo(name)
            data = body.encode()
            info.size = len(data)
            info.mode = 0o755
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def _fn_segment(text: str, marker: str) -> str:
    start = text.index(marker)
    m = re.search(r"\n(?:[ \t]*\n)+def ", text[start:])
    end = start + m.start() if m else len(text)
    return text[start:end]


# —— kaggle 落点：pin 契约 + 证据行 + 降级口径 ——


def test_kaggle_go_pin_matches_single_point():
    text = KAGGLE_BOOTSTRAP.read_text(encoding="utf-8")

    def env_default(env_name: str) -> str:
        m = re.search(env_name + r'"\s*,\s*"([^"]+)"', text)
        assert m, "kaggle bootstrap missing env default for " + env_name
        return m.group(1)

    assert env_default("BRIDGE_GO_VERSION") == PIN
    assert env_default("BRIDGE_GO_SHA256_AMD64") == pb.DEFAULT_GO_SHA256_AMD64
    assert env_default("BRIDGE_GO_SHA256_ARM64") == pb.DEFAULT_GO_SHA256_ARM64
    assert 'os.environ.get("BRIDGE_GO_PREFIX", "/usr/local/lib")' in text
    assert 'os.environ.get("BRIDGE_GO", "1")' in text


def test_kaggle_bootstrap_emits_bridge_go_before_serve():
    text = KAGGLE_BOOTSTRAP.read_text(encoding="utf-8")
    compile(text, "<kaggle-bootstrap>", "exec")
    assert "def ensure_go()" in text
    assert "https://go.dev/dl/" in text
    assert "unavailable:" in text  # 降级口径
    fn = _fn_segment(text, "def ensure_go()")
    assert "fail(" not in fn  # Go 失败绝不拖垮租约启动
    assert 'os.environ["GOTOOLCHAIN"] = "local"' in fn
    assert 'emit("__BRIDGE_GO__", ensure_go())' in text
    assert text.index('emit("__BRIDGE_GO__", ensure_go())') < text.index(
        "pid = start_bridge_with_retry(token)"
    )
    assert "__BRIDGE_GO__ installed:" in text  # docstring 证据行清单


# —— 会话隔离 + staging 原子安装（colab / kernel / kaggle 三份 python 同构）——


def test_python_ensure_go_copies_use_session_isolation():
    colab_code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    kernel_code = pb.render_kernel_blocking(
        pb.BootstrapSpec(provider="prized", name="p1", profile="kernel-blocking")
    )
    kaggle_text = KAGGLE_BOOTSTRAP.read_text(encoding="utf-8")
    for label, code in (("colab", colab_code), ("kernel", kernel_code), ("kaggle", kaggle_text)):
        fn = _fn_segment(code, "def ensure_go()")  # 只查 go 函数段（node 段另有口径）
        assert 'tempfile.mkdtemp(prefix="bridge-go-%s-"' in fn, label
        assert '".go%s-staging-"' in fn, label
        assert "os.rename(staging, root)" in fn, label
        assert '"/tmp/" + tarball' not in fn, label  # 旧固定路径已消除
        assert "dest.startswith(staging + os.sep)" in fn, label  # tar 越界守卫


def test_vm_install_go_staging_and_guarded_tar():
    script = pb.render_vm_systemd_install(pb.BootstrapSpec(provider="prized", name="p1"))
    fn_start = script.index("install_go() {")
    fn_end = script.index("\n}\n", fn_start)
    fn = script[fn_start:fn_end]
    assert "mktemp -d" in fn
    assert ".staging.XXXXXX" in fn
    assert "if ! tar -xzf" in fn  # set -e 下 tar 失败也降级 return 0
    assert "degraded" in fn and "exit 1" not in fn
    assert "/tmp/${tarball}" not in script


def test_docker_surfaces_use_mktemp_download_dir():
    text = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert 'tmpdir="$(mktemp -d)"' in text
    assert '"/tmp/${tarball}"' not in text
    dockerfile = pb.render_docker(pb.BootstrapSpec(provider="prized", name="p1"))["Dockerfile"]
    assert "tmpdir=$(mktemp -d)" in dockerfile
    assert "/tmp/${tarball}" not in dockerfile


def test_root_image_bakes_verify_script():
    text = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY scripts/verify_go_toolchain.sh /usr/local/bin/verify-go-toolchain" in text
    assert "/usr/local/bin/verify-go-toolchain" in text
    assert (ROOT / "scripts" / "verify_go_toolchain.sh").is_file()


# —— kaggle ensure_go 实跑：fake tarball 安装 → 缓存命中 → 降级 ——


@pytest.fixture
def fake_go_env(tmp_path, monkeypatch):
    """隔离前缀 + fake go9.9.9 tarball；用 9.9.9 让 host 真 go 版本不干扰 cache 判定。"""
    mod = _load_kaggle_module(tmp_path, monkeypatch)
    blob = _fake_go_tarball("9.9.9")
    sha = hashlib.sha256(blob).hexdigest()
    mod.GO_VERSION = "9.9.9"
    mod.GO_SHA256_AMD64 = sha
    mod.GO_SHA256_ARM64 = sha
    monkeypatch.setattr(shutil, "which", lambda name, path=None: None)

    def fake_download(url, dest, timeout=600):
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(blob)
        assert url.endswith(".linux-amd64.tar.gz") or url.endswith(".linux-arm64.tar.gz")
        return sha

    monkeypatch.setattr(mod, "download", fake_download)
    # GO_PREFIX/GO_LINK_DIR 全在 tmp_path 内，fixture 不碰系统 /usr/local/bin/go
    yield mod, tmp_path


def test_kaggle_ensure_go_installs_then_caches(fake_go_env):
    mod, tmp_path = fake_go_env
    assert mod.ensure_go() == "installed:9.9.9"
    root = tmp_path / "lib" / "go9.9.9"
    install_bin = root / "bin" / "go"
    assert install_bin.is_file()
    r = subprocess.run([str(install_bin), "version"], capture_output=True, text=True)
    assert "go9.9.9" in r.stdout
    # staging 已 rename 走、下载 tmp 已自清：前缀下无残留 staging 目录
    assert not list((tmp_path / "lib").glob(".go9.9.9-staging-*"))
    assert os.environ.get("GOTOOLCHAIN") == "local"
    assert mod.ensure_go() == "cached:9.9.9"


def test_kaggle_ensure_go_degrades_on_download_failure(fake_go_env, monkeypatch):
    mod, tmp_path = fake_go_env

    def boom(url, dest, timeout=600):
        raise OSError("network down")

    monkeypatch.setattr(mod, "download", boom)
    state = mod.ensure_go()
    assert state.startswith("unavailable:")
    assert not (tmp_path / "lib" / "go9.9.9").exists()  # 半成品不落最终目录
    lib = tmp_path / "lib"
    assert not list(lib.glob(".go9.9.9-staging-*")) if lib.exists() else True


def test_kaggle_ensure_go_rejects_sha_mismatch(fake_go_env, monkeypatch):
    mod, tmp_path = fake_go_env
    monkeypatch.setattr(mod, "download", lambda url, dest, timeout=600: "0" * 64)
    assert mod.ensure_go() == "unavailable:sha-mismatch"
    assert not (tmp_path / "lib" / "go9.9.9").exists()


def test_kaggle_ensure_go_disabled(fake_go_env, monkeypatch):
    mod, _ = fake_go_env
    monkeypatch.setattr(mod, "GO_ENABLED", False)
    assert mod.ensure_go() == "disabled"


# —— doctor 证据行：check_optional_deps 报 go 版本 / missing 降级 ——


def test_doctor_reports_go_missing_without_path(monkeypatch):
    import admin_app as aa

    monkeypatch.setenv("PATH", "")
    deps = aa.check_optional_deps()
    assert deps["go"].startswith("missing")


def test_doctor_reports_go_version_when_present(tmp_path, monkeypatch):
    import admin_app as aa

    bindir = tmp_path / "bin"
    bindir.mkdir()
    fake = bindir / "go"
    fake.write_text("#!/bin/sh\necho 'go version go1.27.5 linux/amd64'\n")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(bindir))
    deps = aa.check_optional_deps()
    assert deps["go"] == "go version go1.27.5 linux/amd64"
