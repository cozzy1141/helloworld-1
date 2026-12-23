#!/usr/bin/env python3
"""抽样统计 pi 会话转录里工具结果的字节占比。

用途：量化“工具结果在转录/回传中占比”，按工具名与内容类型（文本/图片
base64/其它）拆开，并统计大结果分布。只读文件，不修改任何东西。

用法：
  python3 scripts/toolresult-share.py [--dir DIR ...] [--top N]

默认目录：$BRIDGE_REMOTE_SESSION_DIR 或 /tmp/.pi/agent/sessions。
"""
import argparse
import collections
import glob
import json
import os
import sys


def default_dirs():
    d = os.environ.get("BRIDGE_REMOTE_SESSION_DIR") or "/tmp/.pi/agent/sessions"
    return [d]


def block_bytes(block):
    return len(json.dumps(block, ensure_ascii=False, separators=(",", ":")).encode())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", action="append", help="会话目录（可多次）")
    ap.add_argument("--glob", default="*.jsonl", help="文件名匹配（默认 *.jsonl）")
    ap.add_argument("--top", type=int, default=10, help="最大工具结果条数")
    ap.add_argument("--bucket", type=int, default=16 << 10, help="大结果阈值（默认 16KiB）")
    args = ap.parse_args()

    files = []
    for d in args.dir or default_dirs():
        files += glob.glob(os.path.join(d, args.glob))
    files = sorted(set(files))
    if not files:
        print("no session files found", file=sys.stderr)
        return 1

    total = 0
    role_bytes = collections.Counter()
    role_count = collections.Counter()
    tool_bytes = collections.Counter()
    tool_count = collections.Counter()
    block_bytes_by_type = collections.Counter()
    block_count_by_type = collections.Counter()
    big_by_type = collections.Counter()
    images = 0
    sizes = []

    for path in files:
        with open(path, "rb") as fh:
            for line in fh:
                total += len(line)
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                msg = rec.get("message") or {}
                role = msg.get("role")
                if not role:
                    continue
                role_bytes[role] += len(line)
                role_count[role] += 1
                if role != "toolResult":
                    continue
                name = msg.get("toolName") or "?"
                content = msg.get("content")
                blocks = content if isinstance(content, list) else [
                    {"type": "text", "text": str(content)}]
                result_bytes = 0
                for b in blocks:
                    if not isinstance(b, dict):
                        continue
                    btype = b.get("type", "?")
                    n = block_bytes(b)
                    result_bytes += n
                    block_bytes_by_type[btype] += n
                    block_count_by_type[btype] += 1
                    if btype == "image":
                        images += 1
                    if n >= args.bucket:
                        big_by_type[btype] += 1
                tool_bytes[name] += result_bytes
                tool_count[name] += 1
                sizes.append((result_bytes, name, os.path.basename(path)))

    sizes.sort(reverse=True)
    print(f"files={len(files)} total_bytes={total}")
    print("role_bytes:", dict(role_bytes))
    print("role_count:", dict(role_count))
    if total:
        print(f"toolResult_share_of_transcript={100.0 * role_bytes['toolResult'] / total:.1f}%")
    print("toolResult_bytes_by_tool:", dict(tool_bytes))
    print("toolResult_count_by_tool:", dict(tool_count))
    print("toolResult_block_bytes_by_type:", dict(block_bytes_by_type))
    print("toolResult_block_count_by_type:", dict(block_count_by_type))
    print(f"image_blocks={images}")
    print(f"blocks>={args.bucket}B_by_type:", dict(big_by_type))
    print(f"tool_results>={args.bucket}B:",
          sum(1 for s, _, _ in sizes if s >= args.bucket), f"of {len(sizes)}")
    print(f"top{args.top}:")
    for s, name, f in sizes[:args.top]:
        print(f"  {s:>9}  {name:<8} {f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
