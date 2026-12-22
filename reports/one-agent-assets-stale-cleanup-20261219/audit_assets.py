#!/usr/bin/env python3
"""Read-only inventory/closure audit for one-agent public assets.

Builds a reference graph by scanning every text file under a public root for
the basenames of all files present there, then computes closures from explicit
entries. Conservative: any textual mention is an edge (may over-keep, never
under-keep). Never writes to the source tree.
"""
import argparse
import hashlib
import json
import os
import re
import sys

BINARY_EXT = {".ico", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ttf"}


def list_files(root):
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            out.append(rel)
    return sorted(out)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_graph(root, files):
    """Map relpath -> set(referenced relpaths) using basename mentions."""
    by_base = {}
    for rel in files:
        by_base.setdefault(os.path.basename(rel), []).append(rel)
    # longest first so 'a.js' does not shadow 'xx-a.js' inside a match
    bases = sorted(by_base, key=len, reverse=True)
    pattern = re.compile("|".join(re.escape(b) for b in bases)) if bases else None
    graph = {rel: set() for rel in files}
    for rel in files:
        if os.path.splitext(rel)[1].lower() in BINARY_EXT:
            continue
        full = os.path.join(root, rel)
        try:
            with open(full, "r", encoding="utf-8", errors="ignore") as f:
                text = f.read()
        except OSError:
            continue
        if not pattern:
            continue
        for m in set(pattern.findall(text)):
            for target in by_base.get(m, []):
                if target != rel:
                    graph[rel].add(target)
    return graph


def closure(graph, entry):
    if entry not in graph:
        raise SystemExit(f"entry not found: {entry}")
    seen = {entry}
    stack = [entry]
    while stack:
        cur = stack.pop()
        for nxt in sorted(graph[cur]):
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen


def roots_of(graph, subset):
    incoming = {n: set() for n in subset}
    for src in subset:
        for dst in graph[src]:
            if dst in subset and dst != src:
                incoming[dst].add(src)
    return sorted(n for n in subset if not incoming[n])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True, help="public root (contains index.html)")
    ap.add_argument("--entry", action="append", default=[], help="entry relpath, repeatable")
    ap.add_argument("--out", help="write JSON evidence here")
    ap.add_argument("--label", default="main")
    args = ap.parse_args()

    root = os.path.abspath(args.root)
    files = list_files(root)
    graph = build_graph(root, files)
    entries = args.entry or ["index.html"]
    closures = {e: sorted(closure(graph, e)) for e in entries}

    # every maximal wave3 closure present in this root
    wave3 = [f for f in files if f.startswith("assets/wave3-app-")]
    wroots = roots_of(graph, wave3)
    wclosures = {r: sorted(closure(graph, r)) for r in wroots}

    incoming = {f: [] for f in files}
    for src, dsts in graph.items():
        for dst in dsts:
            incoming[dst].append(src)

    inventory = {}
    for rel in files:
        full = os.path.join(root, rel)
        st = os.stat(full)
        inventory[rel] = {
            "size": st.st_size,
            "sha256": sha256(full),
            "referenced_by": sorted(incoming[rel]),
        }

    result = {
        "label": args.label,
        "root": root,
        "file_count": len(files),
        "entries": entries,
        "closures": {e: {"count": len(v), "files": v} for e, v in closures.items()},
        "wave3_roots": wroots,
        "wave3_closures": {r: {"count": len(v), "files": v} for r, v in wclosures.items()},
        "inventory": inventory,
    }
    text = json.dumps(result, indent=2, ensure_ascii=False)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(json.dumps({
        "label": args.label,
        "file_count": len(files),
        "closures": {e: len(v) for e, v in closures.items()},
        "wave3_roots": wroots,
        "wave3_closure_sizes": {r: len(v) for r, v in wclosures.items()},
    }, indent=2))


if __name__ == "__main__":
    main()
