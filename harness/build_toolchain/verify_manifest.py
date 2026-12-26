#!/usr/bin/env python3
"""toolchain.json 校验：离线结构/一致性 + 可选 --online 上游校验源对账。

离线：schema、五工具齐全、pin 版本出现在 url、sha256 形态、https +
host 白名单、双 arch（pnpm any）、probe expect 含版本、内嵌清单不漂移。
在线：逐工具回上游官方校验源比对 sha256（go dl json / node SHASUMS256 /
crane·ko checksums.txt / pnpm registry integrity+实下载验 sha256）。
升版流程：改 toolchain.json -> 本脚本 --online 全绿 -> 重新内嵌
（ensure_toolchain.py 的 EMBEDDED_MANIFEST）-> 跑 tests。
"""
import argparse, pathlib, base64, hashlib, json, os, re, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ALLOWED_HOSTS = {"go.dev", "dl.google.com", "github.com",
                 "nodejs.org", "registry.npmjs.org"}
REQUIRED_TOOLS = ["go", "crane", "ko", "node", "pnpm"]
SHA_RE = re.compile(r"^[0-9a-f]{64}$")


def _get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def check_offline(manifest, embedded=None):
    errs = []
    if manifest.get("schema") != 1:
        errs.append("schema != 1")
    names = [t["name"] for t in manifest.get("tools", [])]
    if names != REQUIRED_TOOLS:
        errs.append(f"tools {names} != {REQUIRED_TOOLS}")
    for t in manifest.get("tools", []):
        ver = t["version"].lstrip("v")
        if ver not in t["probe"]["expect"]:
            errs.append(f"{t['name']}: probe expect {t['probe']['expect']!r} lacks version")
        if not t["bins"]:
            errs.append(f"{t['name']}: no bins")
        archs = set(t["artifacts"])
        if archs not in ({"amd64", "arm64"}, {"any"}):
            errs.append(f"{t['name']}: archs {archs}")
        for arch, a in t["artifacts"].items():
            if not SHA_RE.match(a["sha256"]):
                errs.append(f"{t['name']}/{arch}: bad sha256")
            for url in [a["url"]] + list(a.get("mirrors") or []):
                if not url.startswith("https://"):
                    errs.append(f"{t['name']}/{arch}: non-https {url}")
                host = url.split("/")[2]
                if host not in ALLOWED_HOSTS:
                    errs.append(f"{t['name']}/{arch}: host {host} not allowlisted")
                if ver not in url:
                    errs.append(f"{t['name']}/{arch}: version {ver} not in {url}")
            if not isinstance(a.get("size"), int) or a["size"] <= 0:
                errs.append(f"{t['name']}/{arch}: size missing")
    bundle = manifest.get("bundle") or {}
    if bool(bundle.get("url")) != bool(bundle.get("sha256")):
        errs.append("bundle url/sha256 must be both set or both null")
    if bundle.get("sha256") and not SHA_RE.match(bundle["sha256"]):
        errs.append("bundle: bad sha256")
    if embedded is not None and embedded != manifest:
        errs.append("embedded manifest drifted from toolchain.json")
    return errs


def _checksums_map(text):
    out = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and SHA_RE.match(parts[0]):
            out[parts[1]] = parts[0]
    return out


def check_online(manifest):
    """返回 (errs, notes)。只读上游校验源；pnpm 实下载 1.3MB 验双哈希。"""
    errs, notes = [], []
    by_name = {t["name"]: t for t in manifest["tools"]}

    go = by_name["go"]
    rels = json.loads(_get("https://go.dev/dl/?mode=json&include=all"))
    files = {f["filename"]: f["sha256"] for r in rels for f in r["files"]}
    for arch, a in go["artifacts"].items():
        fn = os.path.basename(a["url"])
        if files.get(fn) != a["sha256"]:
            errs.append(f"go/{arch}: upstream {files.get(fn)} != pin {a['sha256']}")
        else:
            notes.append(f"go/{arch} ok")

    node = by_name["node"]
    sums = _checksums_map(_get(
        f"https://nodejs.org/dist/{node['version']}/SHASUMS256.txt").decode())
    for arch, a in node["artifacts"].items():
        fn = os.path.basename(a["url"])
        if sums.get(fn) != a["sha256"]:
            errs.append(f"node/{arch}: upstream {sums.get(fn)} != pin")
        else:
            notes.append(f"node/{arch} ok")

    for name, repo in [("crane", "google/go-containerregistry"),
                       ("ko", "ko-build/ko")]:
        t = by_name[name]
        sums = _checksums_map(_get(
            f"https://github.com/{repo}/releases/download/"
            f"{t['version']}/checksums.txt").decode())
        for arch, a in t["artifacts"].items():
            fn = os.path.basename(a["url"])
            if sums.get(fn) != a["sha256"]:
                errs.append(f"{name}/{arch}: upstream {sums.get(fn)} != pin")
            else:
                notes.append(f"{name}/{arch} ok")

    pnpm = by_name["pnpm"]
    meta = json.loads(_get(f"https://registry.npmjs.org/pnpm/{pnpm['version']}"))
    dist = meta["dist"]
    data = _get(dist["tarball"])
    sha256 = hashlib.sha256(data).hexdigest()
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
    art = pnpm["artifacts"]["any"]
    if integrity != dist["integrity"]:
        errs.append("pnpm: registry integrity mismatch on download")
    if sha256 != art["sha256"] or len(data) != art["size"]:
        errs.append(f"pnpm: sha256/size {sha256}/{len(data)} != pin")
    else:
        notes.append("pnpm ok (integrity+sha256+size)")
    return errs, notes


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default=os.path.join(HERE, "toolchain.json"))
    ap.add_argument("--online", action="store_true", help="回上游校验源对账")
    a = ap.parse_args(argv)
    manifest = json.loads(pathlib.Path(a.manifest).read_text())
    sys.path.insert(0, HERE)
    import ensure_toolchain
    errs = check_offline(manifest, embedded=ensure_toolchain.EMBEDDED_MANIFEST)
    notes = []
    if a.online and not errs:
        e2, notes = check_online(manifest)
        errs += e2
    for n in notes:
        print("OK ", n)
    for e in errs:
        print("ERR", e)
    print("PASS" if not errs else f"FAIL {len(errs)}")
    return 0 if not errs else 1


if __name__ == "__main__":
    sys.exit(main())
