#!/usr/bin/env python3
"""Kaggle bootstrap 自生成 pi-acp-pkg.mjs wrapper 确定性测试。

背景：Kaggle bootstrap 只下载 /work/pi-acp-pkg.cjs，不生成未被清单声明的
/work/pi-acp-pkg.mjs；bridge 会话前 stat 该 mjs 缺失即 fail-closed，落到
未人工 prep 的租约全部在 initialize 前失败。魔搭
``harness/modelscope_lease.py`` 的 ``PI_ACP_MJS_SOURCE`` 已有同款 335B
createRequire wrapper（shebang + 加载 cjs + export default，0755）。

本文件覆盖：
(a) cjs 就绪后 mjs 生成且 mode 755、内容含 createRequire 与目标 cjs 路径；
(b) mjs 已存在且内容一致时幂等不重写（inode/mtime 不变），权限漂移时只修 mode；
(c) cjs 缺失 / sha 不符 / 下载失败 / 生成失败时不生成 mjs 且 bootstrap 硬失败；
(d) 默认渲染内容与魔搭模板逐字一致（335B 钉住，防复制漂移）；
(e) 清单无 pi-acp-pkg 条目但默认 cjs 已在位时补齐 mjs。

全部离线：download 被替换为本地假下载，无网络、无 sleep/retry/Skip。
Kaggle bootstrap 是单文件独立 script kernel（script.py 直接运行，kernel
侧无 harness 包可 import），故 wrapper 源码为逐字副本并由 (d) 钉住。
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import stat
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]
PAYLOAD = b"module.exports = {v: 1};\n"
PAYLOAD_SHA = hashlib.sha256(PAYLOAD).hexdigest()
BAD_SHA = "0" * 64

EXPECTED_DEFAULT_MJS = (
    "#!/usr/bin/env node\n"
    "// 由 modelscope bootstrap 生成：pi-acp-pkg 是 CJS bundle，\n"
    '// 直接作 .mjs 运行会报 "require is not defined"，故用 createRequire 加载。\n'
    "import { createRequire } from 'node:module';\n"
    "\n"
    "const require = createRequire(import.meta.url);\n"
    "const pkg = require('/work/pi-acp-pkg.cjs');\n"
    "\n"
    "export default pkg;\n"
)


@pytest.fixture
def boot() -> ModuleType:
    path = ROOT / "kaggle" / "bootstrap.py"
    spec = importlib.util.spec_from_file_location("kaggle_bootstrap_pi_acp_mjs", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _mode(path: Path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def _fake_download(payload: bytes = PAYLOAD):
    calls: list[tuple[str, str]] = []

    def fake(url: str, dest: str, timeout: int = 600) -> str:
        calls.append((url, dest))
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(payload)
        return hashlib.sha256(payload).hexdigest()

    fake.calls = calls  # type: ignore[attr-defined]
    return fake


def _manifest(
    tmp_path: Path,
    *,
    sha: str = PAYLOAD_SHA,
    dest: Path | None = None,
    name: str = "pi-acp-pkg",
) -> tuple[dict, Path, Path, Path]:
    """返回 (doc, cjs_dest, cache_dir, manifest_path)。"""
    cjs = dest or (tmp_path / "work" / "pi-acp-pkg.cjs")
    cache_dir = tmp_path / "cache"
    manifest_path = tmp_path / "state" / "manifest.json"
    doc = {
        "version": 1,
        "cache_dir": str(cache_dir),
        "manifest_path": str(manifest_path),
        "artifacts": [
            {
                "name": name,
                "kind": "file",
                "url": "https://invalid.example.invalid/pi-acp-pkg.cjs",
                "sha256": sha,
                "dest": str(cjs),
                "required": True,
            }
        ],
    }
    return doc, cjs, cache_dir, manifest_path


def _run_artifacts(boot: ModuleType, monkeypatch, doc: dict) -> dict:
    monkeypatch.setenv("BRIDGE_ARTIFACTS_JSON", json.dumps(doc))
    monkeypatch.delenv("BRIDGE_ARTIFACTS_URL", raising=False)
    return boot.ensure_artifacts()


def _manifest_state(manifest_path: Path) -> dict:
    return json.loads(manifest_path.read_text(encoding="utf-8"))["artifacts"]


# —— (d) 逐字钉住：默认渲染 == 魔搭模板渲染 == 335B 字面量 ——


def test_default_wrapper_source_is_verbatim_modelscope_335b(boot: ModuleType) -> None:
    assert boot.PI_ACP_PKG_CJS == "/work/pi-acp-pkg.cjs"
    assert boot.PI_ACP_PKG_MJS == "/work/pi-acp-pkg.mjs"
    rendered = boot.PI_ACP_MJS_SOURCE.replace("@@CJS@@", boot.PI_ACP_PKG_CJS)
    assert rendered == EXPECTED_DEFAULT_MJS
    assert len(rendered.encode("utf-8")) == 335

    ms_text = (ROOT / "harness" / "modelscope_lease.py").read_text(encoding="utf-8")
    match = re.search(r'PI_ACP_MJS_SOURCE = """(.*?)"""', ms_text, re.S)
    assert match is not None, "魔搭模板中未找到 PI_ACP_MJS_SOURCE"
    ms_rendered = match.group(1).replace("@@CJS@@", "/work/pi-acp-pkg.cjs")
    assert ms_rendered == rendered, "Kaggle wrapper 与魔搭 PI_ACP_MJS_SOURCE 漂移"


# —— (a) cjs 下载+sha 通过后生成 mjs（755、createRequire、目标路径）——


def test_download_generates_executable_mjs_wrapper(
    boot: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    doc, cjs, _cache, _manifest_path = _manifest(tmp_path)
    fake = _fake_download()
    monkeypatch.setattr(boot, "download", fake)

    results = _run_artifacts(boot, monkeypatch, doc)

    assert results == {"pi-acp-pkg": "downloaded"}
    assert len(fake.calls) == 1  # type: ignore[attr-defined]
    assert cjs.read_bytes() == PAYLOAD
    mjs = tmp_path / "work" / "pi-acp-pkg.mjs"
    assert mjs.is_file()
    assert _mode(mjs) == 0o755
    content = mjs.read_text(encoding="utf-8")
    assert content.startswith("#!/usr/bin/env node\n")
    assert "import { createRequire } from 'node:module';" in content
    assert "createRequire(import.meta.url)" in content
    assert "require('%s')" % cjs in content
    assert "export default pkg;" in content
    # 与默认渲染仅路径不同：把 tmp 路径换回默认路径应逐字相等。
    assert content.replace(str(cjs), "/work/pi-acp-pkg.cjs") == EXPECTED_DEFAULT_MJS


def test_cached_cjs_also_generates_wrapper(
    boot: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    doc, cjs, _cache, _manifest_path = _manifest(tmp_path)
    cjs.parent.mkdir(parents=True, exist_ok=True)
    cjs.write_bytes(PAYLOAD)

    def boom(*_args, **_kwargs):
        raise AssertionError("cached 路径不该下载")

    monkeypatch.setattr(boot, "download", boom)
    results = _run_artifacts(boot, monkeypatch, doc)
    assert results == {"pi-acp-pkg": "cached"}
    mjs = cjs.with_suffix(".mjs")
    assert mjs.is_file() and _mode(mjs) == 0o755
    assert "createRequire" in mjs.read_text(encoding="utf-8")


# —— (b) 幂等：内容一致不重写；mode 漂移只修权限不重写 ——


def test_wrapper_idempotent_no_rewrite_and_mode_repair(
    boot: ModuleType, tmp_path: Path
) -> None:
    work = tmp_path / "work"
    work.mkdir()
    cjs = work / "pi-acp-pkg.cjs"
    cjs.write_bytes(PAYLOAD)
    mjs = work / "pi-acp-pkg.mjs"

    assert boot.ensure_pi_acp_mjs_wrapper(str(cjs), str(mjs)) == str(mjs)
    first = os.stat(mjs)
    content1 = mjs.read_text(encoding="utf-8")

    # 第二次：内容一致 -> 不重写（inode 与 mtime_ns 均不变）。
    assert boot.ensure_pi_acp_mjs_wrapper(str(cjs), str(mjs)) == str(mjs)
    second = os.stat(mjs)
    assert (second.st_ino, second.st_mtime_ns) == (first.st_ino, first.st_mtime_ns)
    assert mjs.read_text(encoding="utf-8") == content1
    assert _mode(mjs) == 0o755

    # 历史 0644 残留：内容不变，仅补执行位，仍不重写。
    os.chmod(mjs, 0o644)
    boot.ensure_pi_acp_mjs_wrapper(str(cjs), str(mjs))
    repaired = os.stat(mjs)
    assert (repaired.st_ino, repaired.st_mtime_ns) == (first.st_ino, first.st_mtime_ns)
    assert _mode(mjs) == 0o755


def test_wrapper_rewrites_stale_content(
    boot: ModuleType, tmp_path: Path
) -> None:
    cjs = tmp_path / "pi-acp-pkg.cjs"
    cjs.write_bytes(PAYLOAD)
    mjs = tmp_path / "pi-acp-pkg.mjs"
    mjs.write_text("stale\n", encoding="utf-8")
    os.chmod(mjs, 0o644)
    boot.ensure_pi_acp_mjs_wrapper(str(cjs), str(mjs))
    content = mjs.read_text(encoding="utf-8")
    assert not content.startswith("stale")
    assert content.startswith("#!/usr/bin/env node\n")
    assert "require('%s')" % cjs in content
    assert _mode(mjs) == 0o755


# —— (c) 缺失/sha 不符/生成失败：不生成 mjs 且硬失败 ——


def test_wrapper_missing_cjs_raises_and_creates_nothing(
    boot: ModuleType, tmp_path: Path
) -> None:
    cjs = tmp_path / "absent" / "pi-acp-pkg.cjs"
    mjs = tmp_path / "absent" / "pi-acp-pkg.mjs"
    with pytest.raises(RuntimeError) as exc:
        boot.ensure_pi_acp_mjs_wrapper(str(cjs), str(mjs))
    assert "不存在" in str(exc.value)
    assert not mjs.exists()


def test_sha_mismatch_hard_fails_without_mjs(
    boot: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    doc, cjs, _cache, manifest_path = _manifest(tmp_path, sha=BAD_SHA)
    monkeypatch.setattr(boot, "download", _fake_download())

    with pytest.raises(SystemExit) as exc:
        _run_artifacts(boot, monkeypatch, doc)
    assert exc.value.code == 1

    out = capsys.readouterr().out
    assert "__KAGGLE_ERROR__" in out
    assert "fatal-sha-mismatch" in out
    assert "expected=%s" % BAD_SHA in out
    assert "actual=%s" % PAYLOAD_SHA in out

    mjs = cjs.with_suffix(".mjs")
    assert not mjs.exists(), "sha 不符不得生成 mjs"
    assert not cjs.exists(), "sha 不符的载荷不得落到 dest"
    assert _manifest_state(manifest_path)["pi-acp-pkg"].startswith("fatal-sha-mismatch")


def test_download_failure_hard_fails_without_mjs(
    boot: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    doc, cjs, _cache, manifest_path = _manifest(tmp_path)

    def boom(url: str, dest: str, timeout: int = 600) -> str:
        raise OSError("fake network down")

    monkeypatch.setattr(boot, "download", boom)
    with pytest.raises(SystemExit) as exc:
        _run_artifacts(boot, monkeypatch, doc)
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "__KAGGLE_ERROR__" in out and "fatal-" in out
    assert not cjs.exists()
    assert not cjs.with_suffix(".mjs").exists()
    assert _manifest_state(manifest_path)["pi-acp-pkg"].startswith("fatal-")


def test_wrapper_generation_failure_hard_fails(
    boot: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    doc, cjs, _cache, manifest_path = _manifest(tmp_path)
    # mjs 落点预置为目录：os.replace(file -> dir) 确定性失败（无需权限技巧）。
    mjs_dir = cjs.with_suffix(".mjs")
    mjs_dir.mkdir(parents=True)
    monkeypatch.setattr(boot, "download", _fake_download())

    with pytest.raises(SystemExit) as exc:
        _run_artifacts(boot, monkeypatch, doc)
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "__KAGGLE_ERROR__" in out
    assert "fatal-pi-acp-mjs" in out
    assert cjs.read_bytes() == PAYLOAD, "cjs 已下载，仅 wrapper 生成失败"
    assert not mjs_dir.is_file()
    assert _manifest_state(manifest_path)["pi-acp-pkg"].startswith("fatal-pi-acp-mjs")


# —— (e) 无 pi-acp-pkg 条目但默认 cjs 在位时补齐 ——


def test_missing_row_but_default_cjs_present_generates_wrapper(
    boot: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    cjs = tmp_path / "work" / "pi-acp-pkg.cjs"
    cjs.parent.mkdir(parents=True)
    cjs.write_bytes(PAYLOAD)
    mjs = tmp_path / "work" / "pi-acp-pkg.mjs"
    monkeypatch.setattr(boot, "PI_ACP_PKG_CJS", str(cjs))
    monkeypatch.setattr(boot, "PI_ACP_PKG_MJS", str(mjs))

    other = tmp_path / "other.bin"
    doc = {
        "version": 1,
        "cache_dir": str(tmp_path / "cache"),
        "manifest_path": str(tmp_path / "state" / "manifest.json"),
        "artifacts": [
            {
                "name": "other-tool",
                "kind": "file",
                "url": "https://invalid.example.invalid/other",
                "sha256": hashlib.sha256(b"other").hexdigest(),
                "dest": str(other),
                "required": False,
            }
        ],
    }

    def fake_other(url: str, dest: str, timeout: int = 600) -> str:
        Path(dest).write_bytes(b"other")
        return hashlib.sha256(b"other").hexdigest()

    monkeypatch.setattr(boot, "download", fake_other)
    results = _run_artifacts(boot, monkeypatch, doc)
    assert results == {"other-tool": "downloaded"}
    assert mjs.is_file() and _mode(mjs) == 0o755
    assert "require('%s')" % cjs in mjs.read_text(encoding="utf-8")
