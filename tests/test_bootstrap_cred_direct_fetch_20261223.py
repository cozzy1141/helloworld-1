#!/usr/bin/env python3
"""2026-12-23 直连凭据 bootstrap：colab/kaggle 模板 direct-fetch 形态。

BRIDGE_CRED_DIRECT_FETCH=1 时 bridge cred install 写的是
pushInsteadOf + credential.https://github.com.helper=!cred-git-helper --direct
（不再把 github https 导流到 broker）。serve 必须透传该 flag，否则内核里
cred install 又被 spawn 重写成 broker 形态。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import provider_bootstrap as pb  # noqa: E402
import workspace_provision as wp  # noqa: E402


def _provider_text() -> str:
    spec = pb.BootstrapSpec(
        provider="kaggle",
        name="kaggle",
        profile="kernel-blocking",
        git_cred_capability=True,
    )
    return pb.render_kernel_blocking(spec, {"artifacts": []})


def test_colab_bootstrap_uses_direct_fetch_shape() -> None:
    text = ct._BOOTSTRAP_TEMPLATE
    assert 'GIT_CRED_CAPABILITY_HELPER = "!cred-git-helper --direct"' in text
    # 只写 pushInsteadOf；存量 github https insteadOf 必须被 unset。
    assert '"url.%s.pushInsteadOf" % rewrite_prefix' in text
    assert '"url.%s.insteadOf" % rewrite_prefix,\n                            "https://github.com/"' not in text
    assert 'env["BRIDGE_CRED_DIRECT_FETCH"] = "1"' in text
    assert '"-env-passthrough", "BRIDGE_CRED_DIRECT_FETCH"' in text


def test_provider_bootstrap_uses_direct_fetch_shape() -> None:
    text = _provider_text()
    spec = pb.BootstrapSpec(provider="kaggle", name="kaggle", profile="kernel-blocking")
    argv = pb.build_serve_argv(spec)
    idx = argv.index("-env-passthrough")
    assert argv[idx + 1] == "BRIDGE_CRED_DIRECT_FETCH"
    assert '"url.%s.pushInsteadOf" % rewrite_prefix' in text
    assert '"url.%s.insteadOf" % rewrite_prefix,\n                            "https://github.com/"' not in text
    # kernel 路径的 cred install/doctor 走 _bridge_cred_subprocess，
    # serve 侧显式设 flag 并透传。
    assert 'env["BRIDGE_CRED_DIRECT_FETCH"] = "1"' in text


def test_vm_systemd_install_cred_lines_use_direct_fetch() -> None:
    spec = pb.BootstrapSpec(provider="colab", name="colab", profile="vm-systemd")
    text = pb.render_vm_systemd_install(spec, {"artifacts": []})
    install_lines = [ln for ln in text.splitlines() if "cred install -dir" in ln]
    doctor_lines = [ln for ln in text.splitlines() if "cred doctor -capability-only" in ln]
    assert install_lines and all("BRIDGE_CRED_DIRECT_FETCH=1" in ln for ln in install_lines)
    assert doctor_lines and all("BRIDGE_CRED_DIRECT_FETCH=1" in ln for ln in doctor_lines)


def test_workspace_provision_uses_direct_fetch_shape() -> None:
    assert wp.CAPABILITY_HELPER == "!cred-git-helper --direct"
