#!/usr/bin/env python3
"""Real HTTP smoke for the rebased assets lane.

Serves public/ with ThreadingHTTPServer, computes the conservative wave3
reference closures from the committed assets, then GETs the union of all
wave3 closures plus every local entry referenced by index.html/logs.html.
Stale names removed on beta must answer 404.
"""
import argparse
import hashlib
import re
import threading
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Names deleted by the original 2026-12-19 lane. They must stay absent.
DELETED_SAMPLES = [
    "wave3-app-BZUnn3qe.js",
    "wave3-app-anthropic-messages-C1tXVG-4.js",
    "wave3-app-classifier-shared-B-bWC2Tz.js",
    "wave3-app-client-TztknZZ0.js",
    "wave3-app-github-copilot-headers-DJz8daDq.js",
    "wave3-app-google-generative-ai-8j36H4iY.js",
    "wave3-app-node.browser-CW9JMCPE.js",
    "wave3-app-node.browser-JjWe8nZZ.js",
    "wave3-app-openai-completions-C88tp7fT.js",
    "wave3-app-openai-decisions-6h-ynDK8.js",
    "wave3-app-openai-prompt-cache-h_V5PL7P.js",
    "wave3-app-openai-responses-BzwsQaaP.js",
    "wave3-app-openrouter-images-e8kVR47-.js",
    "wave3-app-provider-retry-CYnCh6O4.js",
    "wave3-app-transform-messages-BAjXbwET.js",
    "wave3-app-typesafe-system-one-CfS6aosh.js",
]


def build_graph(assets: Path):
    names = sorted((p.name for p in assets.iterdir() if p.is_file()), key=len, reverse=True)
    pat = re.compile("|".join(re.escape(n) for n in names))
    graph = {}
    for name in names:
        data = (assets / name).read_text(errors="ignore")
        graph[name] = set(pat.findall(data)) - {name}
    return graph


def closure(graph, entry):
    seen, stack = set(), [entry]
    while stack:
        n = stack.pop()
        if n in seen:
            continue
        seen.add(n)
        stack.extend(graph.get(n, ()))
    return frozenset(seen)


def html_refs(path: Path):
    text = path.read_text(errors="ignore")
    refs = set()
    for m in re.finditer(r'(?:src|href)="([^"]+)"', text):
        ref = m.group(1)
        if ref.startswith("/") and not ref.startswith("//"):
            refs.add(ref.lstrip("/"))
    return refs


def get(base, rel):
    url = base + "/" + rel
    try:
        with urllib.request.urlopen(url, timeout=60) as r:
            body = r.read()
            return r.status, body
    except urllib.error.HTTPError as e:
        return e.code, b""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--public", default="public")
    args = ap.parse_args()
    public = Path(args.public).resolve()
    assets = public / "assets"

    handler = lambda *a, **kw: SimpleHTTPRequestHandler(*a, directory=str(public), **kw)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}"

    graph = build_graph(assets)
    wave3 = sorted(p.name for p in assets.glob("wave3-app-*.js"))
    groups = {}
    for entry in wave3:
        groups.setdefault(closure(graph, entry), []).append(entry)
    big = [c for c in groups if len(c) > 1]
    union = frozenset().union(*big) if big else frozenset()
    live = None
    index = public / "index.html"
    for tag in re.findall(r"<script[^>]*>", index.read_text(errors="ignore")):
        if 'type="module"' in tag:
            m = re.search(r'src="([^"]+)"', tag)
            if m:
                live = Path(m.group(1)).name
                break

    failures = []
    print(f"server={base} public={public}")
    for page in ("index.html", "logs.html"):
        status, body = get(base, page)
        print(f"GET /{page} -> {status} bytes={len(body)}")
        if status != 200:
            failures.append(page)

    refs = sorted(html_refs(index) | html_refs(public / "logs.html"))
    for rel in refs:
        status, body = get(base, rel)
        print(f"GET /{rel} -> {status} bytes={len(body)}")
        if status != 200:
            failures.append(rel)

    missing = []
    for name in sorted(union):
        status, body = get(base, f"assets/{name}")
        if status != 200:
            missing.append(name)
    print(f"live_entry={live} live_closure={len(closure(graph, live)) if live else 0} "
          f"closure_sets={len(big)} union={len(union)}")
    print(f"all_union_200={not missing} missing={missing}")
    failures.extend(missing)

    entry_status, entry_body = get(base, f"assets/{live}")
    print(f"LIVE GET /assets/{live} -> {entry_status} bytes={len(entry_body)} "
          f"sha256={hashlib.sha256(entry_body).hexdigest()}")
    if entry_status != 200:
        failures.append(live)

    deleted_bad = []
    for name in DELETED_SAMPLES:
        status, _ = get(base, f"assets/{name}")
        print(f"DELETED GET /assets/{name} -> {status}")
        if status != 404:
            deleted_bad.append(name)
    print(f"deleted_all_404={not deleted_bad} not_404={deleted_bad}")
    failures.extend(deleted_bad)

    httpd.shutdown()
    print(f"SMOKE_RC={0 if not failures else 1} failures={failures}")
    raise SystemExit(0 if not failures else 1)


if __name__ == "__main__":
    main()
