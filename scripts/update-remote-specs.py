#!/usr/bin/env python3
"""用 dist/acp-remote.tar.gz 的 sha256 重渲染 9 个 codeg remote spec。

事实源只有一个：dist/acp-remote.tar.gz（或等价的 dist/acp-remote.b64）。
- spec.binary["linux-x86_64"].sha256 直接取该 tarball 的 sha256；
- version 仅在 sha 变化时 +0.0.1（patch 位加一）；sha 没变则不动 version，
  因此 `make specs` 可以反复执行而不会重复 bump；
- 只改这两个字段，保留原有 key 顺序 / 1 空格缩进 / 文件权限，原子替换；
- --check 只校验不写文件，用于 CI / 部署前断言。

用法：
  python3 scripts/update-remote-specs.py [--dist dist] [--spec-dir DIR] [--check]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

SPEC_IDS = (
    "antigravity-remote",
    "claude-remote",
    "codebuddy-remote",
    "codex-remote",
    "command-code-remote",
    "opencode-remote",
    "pi-remote",
    "qoder-cn-remote",
    "qoder-remote",
)
SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def bump_patch(version: str) -> str:
    """0.1.6 -> 0.1.7；只接受三段数字版本号。"""
    m = SEMVER.match(version or "")
    if not m:
        raise ValueError(f"非法 spec version: {version!r}（期望 X.Y.Z）")
    return f"{m.group(1)}.{m.group(2)}.{int(m.group(3)) + 1}"


def tarball_sha(dist: Path) -> str:
    archive = dist / "acp-remote.tar.gz"
    if not archive.is_file():
        raise FileNotFoundError(f"缺少 {archive}，请先执行 make dist")
    sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    b64 = dist / "acp-remote.b64"
    if b64.is_file():
        import base64

        decoded = base64.b64decode("".join(b64.read_text().split()), validate=True)
        if hashlib.sha256(decoded).hexdigest() != sha:
            raise ValueError(f"{b64} 与 {archive} 内容不一致")
    return sha


def spec_path(spec_dir: Path, sid: str) -> Path:
    return spec_dir / f"custom-agent-{sid}.json"


def atomic_write_json(path: Path, data: dict) -> None:
    """保持原权限，原子替换；1 空格缩进与线上 spec 一致。"""
    mode = stat.S_IMODE(path.stat().st_mode)
    text = json.dumps(data, ensure_ascii=False, indent=1) + "\n"
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dist", default="dist", help="dist 目录（默认 dist）")
    ap.add_argument(
        "--spec-dir",
        default=os.path.join(os.path.expanduser("~"), ".local", "state", "bridge"),
        help="spec 目录（默认 ~/.local/state/bridge）",
    )
    ap.add_argument("--check", action="store_true", help="只校验，不修改文件")
    args = ap.parse_args()

    dist = Path(args.dist).expanduser().resolve()
    spec_dir = Path(args.spec_dir).expanduser().resolve()
    try:
        sha = tarball_sha(dist)
    except (OSError, ValueError) as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        return 2

    print(f"tarball sha256={sha}  ({dist / 'acp-remote.tar.gz'})")
    failures: list[str] = []
    missing = [sid for sid in SPEC_IDS if not spec_path(spec_dir, sid).is_file()]
    if missing:
        print(f"FAIL 缺少 spec: {', '.join(missing)} (dir={spec_dir})", file=sys.stderr)
        return 3

    changed = 0
    for sid in SPEC_IDS:
        path = spec_path(spec_dir, sid)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            platform = data["spec"]["binary"]["linux-x86_64"]
            old_sha = platform.get("sha256", "")
            old_version = data.get("version", "")
            if old_sha == sha:
                # 已经收敛：幂等，不再 bump。
                new_version = old_version
                action = "unchanged"
            else:
                new_version = bump_patch(old_version)
                action = "update"
                if args.check:
                    failures.append(f"{sid}: sha {old_sha[:12]} != {sha[:12]}")
                else:
                    platform["sha256"] = sha
                    data["version"] = new_version
                    atomic_write_json(path, data)
                    changed += 1
            print(
                f"{action:9s} {sid:22s} version={old_version}->{new_version}  "
                f"sha={old_sha[:12]}->{sha[:12]}"
            )
        except (OSError, ValueError, KeyError, TypeError) as exc:
            failures.append(f"{sid}: {exc}")

    if failures:
        for line in failures:
            print(f"FAIL {line}", file=sys.stderr)
        return 4

    # 写后复核：9/9 必须与 tarball 一致。
    bad: list[str] = []
    for sid in SPEC_IDS:
        data = json.loads(spec_path(spec_dir, sid).read_text(encoding="utf-8"))
        got = data["spec"]["binary"]["linux-x86_64"].get("sha256")
        if got != sha:
            bad.append(f"{sid}: sha={got}")
        if not SEMVER.match(data.get("version", "")):
            bad.append(f"{sid}: version={data.get('version')}")
    if bad:
        for line in bad:
            print(f"FAIL verify {line}", file=sys.stderr)
        return 5

    print(f"OK specs={len(SPEC_IDS)}/9 changed={changed} sha256={sha}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
