#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""public/index.html 的模块入口（type="module" 的 /assets/*.js）解析与切换。

为什么单独成文件：CI 的 build-wave3-release.sh 要在构建后把 live 入口指到本次
产出的 wave3-app-[hash].js，而 index.html 里的入口形态不固定（历史是
index-<hash>.js，构建切换后是 wave3-app-[hash].js）。把「找唯一模块入口 -> 改写
src」这段逻辑抽出来，既能被 build 脚本复用，也能被 tests/ 直接覆盖。

用法：
  scripts/wave3_entry.py resolve --index public/index.html
  scripts/wave3_entry.py switch  --index public/index.html --entry wave3-app-abc123.js
  scripts/wave3_entry.py select  --dir <fresh-build-assets-dir>

退出码：0 成功；1 断言失败（0 个或多于 1 个模块入口、入口名不合法、文件缺失）。
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

# 模块入口：同一行里既有 type="module" 又有 src="/assets/<name>.js"。
# 属性顺序不作假设（仓库当前是 type -> crossorigin -> src）。
ENTRY_SRC = re.compile(r'src="/assets/([^"/]+\.js)"')
ENTRY_NAME = re.compile(r'^[A-Za-z0-9._-]+\.js$')


def find_entries(lines: list[str]) -> list[tuple[int, int, int, str]]:
    """返回 [(行号, 文件名起, 文件名止, 文件名)]，只认 type="module" 行里的主 JS。"""
    found = []
    for i, line in enumerate(lines):
        if 'type="module"' not in line:
            continue
        m = ENTRY_SRC.search(line)
        if m:
            found.append((i, m.start(1), m.end(1), m.group(1)))
    return found


def only_entry(lines: list[str], path: Path) -> tuple[int, int, int, str]:
    entries = find_entries(lines)
    if len(entries) != 1:
        raise SystemExit(
            f"expected one module entry (type=\"module\" + src=\"/assets/*.js\") "
            f"in {path}, found {len(entries)}"
        )
    return entries[0]


def read_lines(path: Path) -> list[str]:
    if not path.is_file():
        raise SystemExit(f"index file not found: {path}")
    return path.read_text(encoding="utf-8").splitlines(keepends=True)


def write_lines(path: Path, lines: list[str]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("".join(lines), encoding="utf-8")
    os.replace(tmp, path)


def cmd_resolve(args: argparse.Namespace) -> int:
    path = Path(args.index)
    lines = read_lines(path)
    _, _, _, name = only_entry(lines, path)
    print(name)
    return 0


def cmd_select(args: argparse.Namespace) -> int:
    directory = Path(args.dir)
    if not directory.is_dir():
        raise SystemExit(f"assets directory not found: {directory}")
    marker = args.marker.encode("utf-8")
    matches = []
    for candidate in sorted(directory.iterdir()):
        if not candidate.is_file():
            continue
        if not (candidate.name.startswith("wave3-app-") and candidate.name.endswith(".js")):
            continue
        if marker in candidate.read_bytes():
            matches.append(candidate.name)
    if not matches:
        raise SystemExit(
            f"no wave3-app bundle containing {args.marker!r} in {directory}"
        )
    if len(matches) != 1:
        raise SystemExit(
            f"expected exactly one wave3-app bundle containing {args.marker!r} "
            f"in {directory}, found {len(matches)}: {', '.join(matches)}"
        )
    print(matches[0])
    return 0


def cmd_switch(args: argparse.Namespace) -> int:
    path = Path(args.index)
    entry = args.entry
    if "/" in entry or not ENTRY_NAME.match(entry):
        raise SystemExit(f"entry must be a bare /assets/*.js filename, got: {entry!r}")
    lines = read_lines(path)
    i, start, end, old = only_entry(lines, path)
    line = lines[i]
    lines[i] = line[:start] + entry + line[end:]
    write_lines(path, lines)

    # 回读断言：入口确实指向新 bundle，且仍然只有一个模块入口。
    after = read_lines(path)
    i2, start2, end2, new = only_entry(after, Path(args.index))
    if new != entry:
        raise SystemExit(f"switch verification failed: expected {entry}, found {new}")
    print(f"entry: {old} -> {new}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_resolve = sub.add_parser("resolve", help="打印当前模块入口文件名")
    p_resolve.add_argument("--index", default="public/index.html")
    p_resolve.set_defaults(func=cmd_resolve)

    p_switch = sub.add_parser("switch", help="把模块入口 src 改写为给定 bundle")
    p_switch.add_argument("--index", default="public/index.html")
    p_switch.add_argument("--entry", required=True)
    p_switch.set_defaults(func=cmd_switch)

    p_select = sub.add_parser("select", help="从本次构建目录选出唯一主 bundle")
    p_select.add_argument("--dir", required=True)
    p_select.add_argument("--marker", default="mcp-server-retry")
    p_select.set_defaults(func=cmd_select)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
