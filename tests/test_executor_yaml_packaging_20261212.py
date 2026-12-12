#!/usr/bin/env python3
"""executor.yaml 打包回归（20261212 租约认领全失败事故）。

事故：镜像部署后租约反复 failed，last_error=FileNotFoundError: /app/executor.yaml。
根因不是仓库缺文件（executor.yaml 一直 tracked），而是 Dockerfile 只
COPY harness/，没把仓库根的执行端配置拷进镜像；而
executor_lease.default_executor_config() 取 harness/ 的上一级 => /app/executor.yaml。

本测试把"仓库根配置"与"Dockerfile 打包结果"钉成契约，防再次漏打包：
  1. 仓库根 executor.yaml 存在，且能被 executor_loader.load_config 解析；
  2. 默认 profile 引用的 agent/mcp/skill/artifact 清单都在磁盘上；
  3. 配置无凭据（load_config 内置 assert_no_credentials）；
  4. Dockerfile 把 executor.yaml 拷到 *harness 目录的上一级*（= 镜像 WORKDIR）；
  5. .dockerignore 没把 executor.yaml 剔出构建上下文。

全部离线：不联网、不 docker build、不碰真实 /work/.executor。
"""

from __future__ import annotations

import posixpath
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402

CONFIG_PATH = ROOT / "executor.yaml"
MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"
DOCKERFILE = ROOT / "Dockerfile"
DOCKERIGNORE = ROOT / ".dockerignore"


def _config_text() -> str:
    return CONFIG_PATH.read_text(encoding="utf-8")


def _dockerfile_instructions(text: str) -> list[tuple[str, str]]:
    """把 Dockerfile 折成 (指令, 参数) 列表，处理反斜杠续行与注释。"""
    out: list[tuple[str, str]] = []
    buf = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not buf and (not line or line.startswith("#")):
            continue
        if line.endswith("\\"):
            buf += line[:-1].strip() + " "
            continue
        buf += line
        if buf:
            head, _, rest = buf.partition(" ")
            out.append((head.upper(), rest.strip()))
            buf = ""
    if buf:
        head, _, rest = buf.partition(" ")
        out.append((head.upper(), rest.strip()))
    return out


def _image_layout(text: str) -> tuple[str, list[str], list[str]]:
    """返回 (workdir, harness 在镜像内的目录, executor.yaml 在镜像内的目录)。"""
    workdir = "/app"
    harness_dests: list[str] = []
    yaml_dests: list[str] = []
    for name, args in _dockerfile_instructions(text):
        if name == "WORKDIR":
            workdir = _norm(args if args.startswith("/") else workdir + "/" + args)
        elif name != "COPY":
            continue
        elif args.startswith("[") or "--from" in args or "--chown" in args:
            pytest.skip(f"COPY 用了未覆盖的形式，请扩展解析器: COPY {args}")
        else:
            parts = args.split()
            if len(parts) < 2:
                pytest.fail(f"COPY 参数无法解析: COPY {args}")
            srcs, dest = parts[:-1], parts[-1]
            # COPY 的 dest 以 / 结尾（或为 .）即表示“目录”语义。
            dest_dir = _norm(dest if dest.startswith("/") else workdir + "/" + dest)
            for src in srcs:
                base = src.rstrip("/").split("/")[-1]
                if base == "harness":
                    # `COPY harness/ ./harness/` => harness 内容落在 <dest>/harness
                    if posixpath.basename(dest_dir) != "harness":
                        pytest.skip(f"harness 的 COPY 形式未覆盖: COPY {args}")
                    harness_dests.append(dest_dir)
                elif base == "executor.yaml":
                    # 若 dest 以 / 结尾，文件落在该目录内；否则 dest 就是文件名。
                    yaml_dests.append(
                        dest_dir + "/executor.yaml" if dest.endswith("/") or dest == "." else dest_dir
                    )
    return workdir, harness_dests, yaml_dests


def _norm(path: str) -> str:
    """规范化镜像内路径（折叠 // 与 . ，保留前导 /）。"""
    out = posixpath.normpath(path)
    return "/" + out.lstrip("/") if path.startswith("/") else out


# --- 1. 仓库里的配置本身 ---


def test_executor_yaml_tracked_at_repo_root():
    assert CONFIG_PATH.is_file(), "仓库根缺 executor.yaml（执行端租约必需）"
    assert _config_text().strip(), "executor.yaml 为空文件不算修复"


def test_root_config_parses_with_loader():
    doc = ex.load_config(_config_text())
    assert doc["version"] == 1
    assert doc["default_profile"] == "default"
    assert "default" in doc["profiles"]


def test_default_profile_is_pi_plus_artifact_baseline():
    """默认 profile 行为不变：单 pi + 必需 pi-acp-pkg，无 MCP/skill 附加单元。"""
    doc = ex.load_config(_config_text())
    profile = doc["profiles"][doc["default_profile"]]
    assert [u["manifest"] for u in profile["agents"]] == ["agents/pi.json"]
    assert [u["manifest"] for u in profile["artifacts"]] == ["artifacts/pi-acp-pkg.json"]
    assert profile["mcp"] == []
    assert profile["skills"] == []
    assert profile["default_model"].startswith("pi/")


def test_root_config_has_no_credentials():
    data = ex.load_config(_config_text())
    ex.assert_no_credentials(data)  # 显式复跑，失败即带路径报错


def test_every_referenced_manifest_exists_on_disk():
    manifests = ex.collect_manifest_files(
        _config_text(), config_dir=ROOT, manifest_root=MANIFEST_ROOT
    )
    files = manifests.get("files") or {}
    dirs = manifests.get("dirs") or {}
    assert files, "默认配置没解析出任何文件清单，collect_manifest_files 可能失效"
    for rel, text in files.items():
        assert (MANIFEST_ROOT / rel).is_file(), f"镜像里会缺清单文件: {rel}"
        assert text, f"清单 {rel} 为空"
    for rel in dirs:
        assert (MANIFEST_ROOT / rel).is_dir(), f"镜像里会缺清单目录: {rel}"


# --- 2. Dockerfile 必须真的拷进镜像 ---


def test_dockerfile_copies_executor_yaml_next_to_harness():
    text = DOCKERFILE.read_text(encoding="utf-8")
    workdir, harness_dests, yaml_dests = _image_layout(text)
    assert harness_dests, "Dockerfile 没有 COPY harness/，镜像无法运行"
    assert yaml_dests, (
        "Dockerfile 缺 `COPY executor.yaml ./`："
        "default_executor_config() 读 <harness 上一级>/executor.yaml，"
        "镜像里会是 FileNotFoundError: /app/executor.yaml"
    )
    harness_dir = _norm(harness_dests[0])
    yaml_file = _norm(yaml_dests[0])
    yaml_dir = posixpath.dirname(yaml_file)
    assert yaml_dir == posixpath.dirname(harness_dir), (
        f"executor.yaml 落在 {yaml_dir}，但 loader 要的是 harness 上一级 "
        f"{harness_dir.rsplit('/', 1)[0]}"
    )
    assert yaml_dir == _norm(workdir), (
        f"executor.yaml 应落在 WORKDIR={workdir}，实际 {yaml_dir}"
    )


def test_dockerignore_keeps_executor_yaml_in_context():
    if not DOCKERIGNORE.exists():
        return
    patterns = [
        line.strip()
        for line in DOCKERIGNORE.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    offending = [p for p in patterns if p in ("executor.yaml", "*.yaml", "*.yml", "*")]
    assert not offending, f".dockerignore 会把 executor.yaml 剔出构建上下文: {offending}"


# --- 3. 端到端：按 Dockerfile 摆出镜像目录，再让 loader 去读 ---


def test_simulated_image_layout_satisfies_default_executor_config(tmp_path):
    """只拷 Dockerfile 声明要拷的东西，验证 loader 的默认路径真能读到。"""
    text = DOCKERFILE.read_text(encoding="utf-8")
    workdir, _, yaml_dests = _image_layout(text)
    assert yaml_dests, "Dockerfile 缺 COPY executor.yaml"

    # 像素化镜像：WORKDIR/executor.yaml + WORKDIR/harness/
    image_root = tmp_path / "app"
    image_root.mkdir()
    (image_root / "executor.yaml").write_text(_config_text(), encoding="utf-8")
    (image_root / "harness").mkdir()
    (image_root / "harness" / "executor_lease.py").write_text("", encoding="utf-8")
    (image_root / "harness" / "executor").mkdir()
    (image_root / "harness" / "executor" / "manifests").mkdir()

    # 复刻 default_executor_config() 的取值算式（harness/ 的上一级）
    expected = (image_root / "harness" / "executor_lease.py").resolve().parents[1] / "executor.yaml"
    assert expected == image_root / "executor.yaml"
    assert expected.is_file(), "镜像里 loader 的默认路径读不到 executor.yaml"
    ex.load_config(expected.read_text(encoding="utf-8"))
    assert posixpath.dirname(_norm(yaml_dests[0])) == _norm(workdir)


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))
