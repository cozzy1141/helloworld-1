#!/usr/bin/env python3
"""Real static-server HTTP smoke for one-agent public/.

Starts a real ThreadingHTTPServer on 127.0.0.1:<ephemeral>, serves --public,
fetches index.html/logs.html, follows every referenced /assets JS/CSS
transitively, and verifies every entry/closure resource returns 200.
Also checks the two beta-shared chunks return 200 and sampled deleted files 404.
"""
import argparse
import functools
import hashlib
import http.server
import os
import re
import threading
import urllib.error
import urllib.request

ASSET_REF = re.compile(r'(?:src|href)="(/[^"]+)"')
# only real path-shaped references: ./x.js, /assets/x.js, ./dir/x.json
ASSET_PATH_REF = re.compile(r'(?:\./|/assets/)([A-Za-z0-9_.@+-]+(?:/[A-Za-z0-9_.@+-]+)*\.(?:js|css|json|wasm))')
DELETED_SAMPLES = [
    "wave3-app-BZUnn3qe.js",
    "wave3-app-client-TztknZZ0.js",
    "wave3-app-google-generative-ai-8j36H4iY.js",
    "wave3-app-node.browser-CW9JMCPE.js",
]
KEPT = [
    "wave3-app-openrouter-cost-Dn0t07DV.js",
    "wave3-app-sanitize-unicode-cmozpu7l.js",
]


def get(base, path):
    url = base + path
    try:
        with urllib.request.urlopen(url, timeout=20) as r:
            body = r.read()
            return r.status, body
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--public", default="public")
    args = ap.parse_args()
    public = os.path.abspath(args.public)

    assets = []
    for dirpath, _dirs, files in os.walk(os.path.join(public, "assets")):
        for fn in files:
            full = os.path.join(dirpath, fn)
            assets.append(os.path.relpath(full, os.path.join(public, "assets")).replace(os.sep, "/"))
    asset_set = set(assets)
    top_level = {a for a in asset_set if "/" not in a}

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=public)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    base = f"http://127.0.0.1:{port}"
    print(f"server={base} public={public}")

    seen = set()
    queue = []
    entry_refs = {}
    for entry in ("/index.html", "/logs.html"):
        status, body = get(base, entry)
        print(f"GET {entry} -> {status} bytes={len(body)}")
        assert status == 200, (entry, status)
        text = body.decode("utf-8", "ignore")
        refs = sorted(set(ASSET_REF.findall(text)))
        entry_refs[entry] = refs
        queue.extend(refs)

    all_ok = True
    unresolved = set()
    while queue:
        path = queue.pop(0)
        if path in seen:
            continue
        seen.add(path)
        status, body = get(base, path)
        sha = hashlib.sha256(body).hexdigest() if status == 200 else "-"
        print(f"GET {path} -> {status} bytes={len(body)} sha256={sha}")
        if status != 200:
            all_ok = False
            continue
        if path.endswith((".js", ".css", ".json")):
            text = body.decode("utf-8", "ignore")
            for ref in sorted(set(ASSET_PATH_REF.findall(text))):
                if ref in asset_set:
                    resolved = ref
                elif os.path.basename(ref) in top_level:
                    resolved = os.path.basename(ref)
                else:
                    unresolved.add(ref)  # text mention that is not a real asset
                    continue
                queue.append("/assets/" + resolved)

    for name in KEPT:
        status, body = get(base, "/assets/" + name)
        print(f"KEPT GET /assets/{name} -> {status} bytes={len(body)}")
        all_ok = all_ok and status == 200
    for name in DELETED_SAMPLES:
        status, _body = get(base, "/assets/" + name)
        print(f"DELETED GET /assets/{name} -> {status}")
        all_ok = all_ok and status == 404

    missing = []
    for path in sorted(seen):
        status, _ = get(base, path)
        if status != 200:
            missing.append(path)
    closure_assets = sorted(p for p in seen if p.startswith("/assets/"))
    print(f"entry_refs={entry_refs}")
    print(f"unresolved_text_refs={sorted(unresolved)} (not real assets; excluded from closure)")
    print(f"closure_assets={len(closure_assets)} traversed={len(seen)} all_200={all_ok and not missing} missing={missing}")
    httpd.shutdown()
    if not all_ok or missing:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
