#!/usr/bin/env python3
"""chromium deps 预装确定性测试（tests/test_chromium_deps.py）。

8 用例：假 ldconfig/apt-get（PATH 注入的 python 假脚本）不触网，覆盖
全在零 apt / 缺失装 base 整表 / base 失败换 t64 整表（rc+尾部错误落日志）/
仍缺 missing 明细 / BRIDGE_CHROMIUM_DEPS=0 关闭 / 五落点清单同值 /
MARKER 与调用顺序 / vm-systemd bash 版同语义且指纹与 python 同值。
"""

from __future__ import annotations

import hashlib
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

FAKE_LDCONFIG = '''#!/usr/bin/env python3
import os, sys
from pathlib import Path
state = Path(os.environ["FAKE_STATE_DIR"])
with open(state / "calls.log", "a") as f:
    f.write("ldconfig " + " ".join(sys.argv[1:]) + "\\n")
libs = (state / "libs.txt").read_text().splitlines()
if (state / "installed").exists():
    print("\\n".join(libs))
else:
    missing = set((state / "missing.txt").read_text().splitlines()) if (state / "missing.txt").exists() else set()
    print("\\n".join(x for x in libs if x not in missing))
'''

FAKE_APT = '''#!/usr/bin/env python3
import os, sys
from pathlib import Path
state = Path(os.environ["FAKE_STATE_DIR"])
with open(state / "calls.log", "a") as f:
    f.write(Path(sys.argv[0]).name + " " + " ".join(sys.argv[1:]) + "\\n")
if len(sys.argv) > 1 and sys.argv[1] == "update":
    sys.exit(0)
mode = os.environ.get("FAKE_APT_MODE", "ok_install")
if mode == "base_fail_t64_ok" and "libasound2" in sys.argv:
    print("E: base sentinel failure libasound2", file=sys.stderr)
    sys.exit(3)
if mode == "ok_install" or (mode == "base_fail_t64_ok" and "libasound2t64" in sys.argv):
    (state / "installed").write_text("1\\n")
sys.exit(0)
'''


def make_env(tmp_path, monkeypatch, *, installed=False, missing=("libgbm.so.1", "libnss3.so"), apt_mode="ok_install"):
    state = tmp_path / "state"
    bindir = tmp_path / "bin"
    state.mkdir(parents=True, exist_ok=True)
    bindir.mkdir(parents=True, exist_ok=True)
    (state / "libs.txt").write_text("\n".join(pb.CHROMIUM_DEPS_LIBS) + "\n")
    (state / "missing.txt").write_text("\n".join(missing) + ("\n" if missing else ""))
    if installed:
        (state / "installed").write_text("1\n")
    for name, body in (("ldconfig", FAKE_LDCONFIG), ("apt-get", FAKE_APT)):
        p = bindir / name
        p.write_text(body)
        p.chmod(p.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    cache = tmp_path / "chromium-deps.sha256"
    monkeypatch.setenv("PATH", str(bindir) + os.pathsep + "/usr/bin:/bin")
    monkeypatch.setenv("FAKE_STATE_DIR", str(state))
    monkeypatch.setenv("FAKE_APT_MODE", apt_mode)
    monkeypatch.setenv("BRIDGE_CHROMIUM_DEPS_CACHE", str(cache))
    monkeypatch.delenv("BRIDGE_CHROMIUM_DEPS", raising=False)
    return state, cache


def exec_block():
    ns = {"subprocess": subprocess, "os": os, "hashlib": hashlib, "sys": sys}
    exec(pb._chromium_deps_python_block(), ns)
    return ns


def expected_fingerprint():
    joined = "".join(x + "\n" for x in pb.CHROMIUM_DEPS_LIBS + pb.CHROMIUM_DEPS_PACKAGES + pb.CHROMIUM_DEPS_PACKAGES_T64)
    return hashlib.sha256(joined.encode()).hexdigest()


def calls(state):
    log = state / "calls.log"
    return log.read_text().splitlines() if log.exists() else []


def test_all_libs_present_cached_zero_apt(tmp_path, monkeypatch):
    state, cache = make_env(tmp_path, monkeypatch, installed=True, missing=())
    ns = exec_block()
    assert ns["ensure_chromium_deps"]() == "cached:all-libs-present"
    assert all(not c.startswith("apt-get") for c in calls(state))
    assert cache.read_text() == expected_fingerprint() + "\n"


def test_missing_libs_installs_base_table(tmp_path, monkeypatch):
    state, cache = make_env(tmp_path, monkeypatch, installed=False, apt_mode="ok_install")
    ns = exec_block()
    assert ns["ensure_chromium_deps"]() == "installed:all-libs-present"
    installs = [c for c in calls(state) if " install " in c]
    assert len(installs) == 1
    toks = installs[0].split("apt-get install -y --no-install-recommends ", 1)[1].split()
    assert tuple(toks) == pb.CHROMIUM_DEPS_PACKAGES
    assert "libatk1.0-0" in toks and "libasound2" in toks and "libglib2.0-0" in toks
    assert cache.read_text() == expected_fingerprint() + "\n"


def test_base_fail_fallback_t64_table(tmp_path, monkeypatch, capsys):
    state, cache = make_env(tmp_path, monkeypatch, installed=False, apt_mode="base_fail_t64_ok")
    ns = exec_block()
    assert ns["ensure_chromium_deps"]() == "installed:all-libs-present"
    out = capsys.readouterr().out
    assert "chromium-deps apt base failed rc=3" in out
    assert "base sentinel failure" in out
    installs = [c for c in calls(state) if " install " in c]
    assert len(installs) == 2
    toks2 = installs[1].split("apt-get install -y --no-install-recommends ", 1)[1].split()
    assert tuple(toks2) == pb.CHROMIUM_DEPS_PACKAGES_T64
    assert "libasound2t64" in toks2 and "libglib2.0-0t64" in toks2 and "libasound2" not in toks2
    assert cache.exists()


def test_still_missing_reports_missing_libs(tmp_path, monkeypatch):
    state, cache = make_env(tmp_path, monkeypatch, installed=False, apt_mode="ok_no_install")
    ns = exec_block()
    assert ns["ensure_chromium_deps"]() == "missing:libgbm.so.1,libnss3.so"
    assert not cache.exists()


def test_disabled_env_zero_skips_everything(tmp_path, monkeypatch):
    state, cache = make_env(tmp_path, monkeypatch, installed=False)
    monkeypatch.setenv("BRIDGE_CHROMIUM_DEPS", "0")
    ns = exec_block()
    assert ns["ensure_chromium_deps"]() == "disabled"
    assert calls(state) == []
    assert not cache.exists()


def _py_tuples(text):
    out = {}
    for name in ("CHROMIUM_DEPS_LIBS", "CHROMIUM_DEPS_PACKAGES", "CHROMIUM_DEPS_PACKAGES_T64"):
        m = re.search(name + r" = \(\n(.*?)\n\)", text, re.S)
        assert m, name
        out[name] = tuple(re.findall(r'"([^"]+)"', m.group(1)))
    return out


def _bash_tuples(text):
    out = {}
    for name in ("CHROMIUM_DEPS_LIBS", "CHROMIUM_DEPS_PACKAGES", "CHROMIUM_DEPS_PACKAGES_T64"):
        m = re.search(name + r"=\(\n(.*?)\n\)", text, re.S)
        assert m, name
        out[name] = tuple(re.findall(r"'([^']+)'", m.group(1)))
    return out


def test_five_landing_points_same_lists():
    expect = {
        "CHROMIUM_DEPS_LIBS": pb.CHROMIUM_DEPS_LIBS,
        "CHROMIUM_DEPS_PACKAGES": pb.CHROMIUM_DEPS_PACKAGES,
        "CHROMIUM_DEPS_PACKAGES_T64": pb.CHROMIUM_DEPS_PACKAGES_T64,
    }
    # 1 colab template
    assert _py_tuples(ct._BOOTSTRAP_TEMPLATE) == expect
    # 2 kaggle module
    assert _py_tuples((ROOT / "kaggle/bootstrap.py").read_text()) == expect
    # 3 kernel-blocking rendered python
    spec = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_KERNEL_BLOCKING)
    assert _py_tuples(pb.render_kernel_blocking(spec, {"artifacts": []})) == expect
    # 4 vm-systemd rendered bash
    spec_vm = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_VM_SYSTEMD)
    vm = pb.render_vm_systemd_install(spec_vm, {"artifacts": [], "cache_dir": "/tmp/x"})
    assert _bash_tuples(vm) == expect
    # 5 docker bake: base || t64
    spec_d = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_DOCKER)
    dockerfile = pb.render_docker(spec_d)["Dockerfile"]
    m = re.search(r"RUN \(apt-get update && apt-get install -y --no-install-recommends ([^)]+)\) \|\| \(apt-get update && apt-get install -y --no-install-recommends ([^)]+)\)", dockerfile)
    assert m, dockerfile
    assert tuple(m.group(1).split()) == pb.CHROMIUM_DEPS_PACKAGES
    assert tuple(m.group(2).split()) == pb.CHROMIUM_DEPS_PACKAGES_T64


def test_markers_and_call_order():
    tpl = ct._BOOTSTRAP_TEMPLATE
    assert "def ensure_chromium_deps():" in tpl
    assert tpl.find("executor_state = run_executor_units(node_version)") < tpl.find('print("__BRIDGE_CHROMIUM_DEPS__", ensure_chromium_deps()') < tpl.find("pid = start_bridge()")
    kg = (ROOT / "kaggle/bootstrap.py").read_text()
    assert "def ensure_chromium_deps():" in kg
    assert 'emit("__BRIDGE_CHROMIUM_DEPS__", ensure_chromium_deps())' in kg
    assert kg.rfind("def main") < kg.find('emit("__BRIDGE_CHROMIUM_DEPS__"', kg.rfind("def main"))
    spec = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_KERNEL_BLOCKING)
    kernel = pb.render_kernel_blocking(spec, {"artifacts": []})
    assert "def ensure_chromium_deps():" in kernel
    assert kernel.find("codex_state = ensure_codex_acp(node)") < kernel.find('print("__BRIDGE_CHROMIUM_DEPS__", ensure_chromium_deps()')
    spec_vm = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_VM_SYSTEMD)
    vm = pb.render_vm_systemd_install(spec_vm, {"artifacts": [], "cache_dir": "/tmp/x"})
    assert "ensure_chromium_deps() {" in vm
    assert "\ninstall_codex_acp\nensure_chromium_deps\nensure_bridge\n" in vm


def test_vm_bash_block_same_semantics_and_fingerprint(tmp_path, monkeypatch):
    state, cache = make_env(tmp_path, monkeypatch, installed=False, apt_mode="ok_install")
    spec_vm = pb.BootstrapSpec(provider="prized", name="prized-a", profile=pb.PROFILE_VM_SYSTEMD)
    vm = pb.render_vm_systemd_install(spec_vm, {"artifacts": [], "cache_dir": "/tmp/x"})
    m = re.search(r"# __CHROMIUM_DEPS_BASH_BEGIN__.*?# __CHROMIUM_DEPS_BASH_END__", vm, re.S)
    assert m
    script = tmp_path / "chrom.sh"
    script.write_text("#!/usr/bin/env bash\nset -uo pipefail\n" + m.group(0) + "\nensure_chromium_deps\n")
    r = subprocess.run(["bash", str(script)], capture_output=True, text=True,
                        env={**os.environ, "PATH": os.environ["PATH"]})
    assert r.returncode == 0, r.stderr
    assert "__BRIDGE_CHROMIUM_DEPS__ installed:all-libs-present" in r.stdout
    assert cache.read_text() == expected_fingerprint() + "\n"
