#!/usr/bin/env python3
"""Content-hash per binary/image for skip-build+retag (fail-open).

hash(bin) over: toolchain env, go.mod/go.sum blob ids, dependency package
files (git blob ids via ls-tree, no content read), embed files.
hash(image) over contained binary hashes + Dockerfile + extra paths.
Any error -> caller must fail-open (build all). Shadow mode default in CI.
"""
import hashlib, json, os, subprocess, sys

BINARIES = ["bridge","a2a-server","cred-lease","cred-git-helper","cred-key","cred-broker","acp-remote"]
IMAGES = {
 "relay": (["bridge"], []),
 "executor": (["bridge","cred-lease","cred-git-helper"], []),
 "lane": (["bridge","cred-lease","cred-git-helper"], []),
 "control": (["bridge","a2a-server","cred-key","cred-broker","cred-lease","acp-remote"],
             ["scripts/trunk","deploy"]),
}
FIXED = "GOOS=linux GOARCH=amd64 CGO_ENABLED=0 ldflags=-s -w"

def run(*a):
    return subprocess.check_output(a, text=True).strip()

def blob_ids():
    out = run("git","ls-tree","-r","HEAD")
    m = {}
    for line in out.splitlines():
        meta, path = line.split("\t",1)
        m[path] = meta.split()[2]
    return m

def deps(cmd):
    # local packages only: Dir under repo root
    root = os.getcwd()
    out = run("go","list","-deps","-f","{{.Dir}}|{{join .EmbedFiles \",\"}}",f"./cmd/{cmd}")
    files = []
    for line in out.splitlines():
        d, _, embeds = line.partition("|")
        if not d.startswith(root):
            continue
        rel = os.path.relpath(d, root)
        for f in sorted(os.listdir(d)):
            if f.endswith((".go",".s",".h",".c")) and not f.endswith("_test.go"):
                files.append(os.path.join(rel,f))
        for e in embeds.split(","):
            if e:
                files.append(os.path.join(rel,e))
    return sorted(set(files))

def main():
    blobs = blob_ids()
    go_ver = run("go","version")
    bin_hash = {}
    for b in BINARIES:
        h = hashlib.sha256()
        h.update(f"{go_ver}\n{FIXED}\n".encode())
        for p in ["go.mod","go.sum"] + deps(b):
            h.update(f"{p} {blobs.get(p,'MISSING')}\n".encode())
        bin_hash[b] = h.hexdigest()
    images = {}
    for img,(bins,extra) in IMAGES.items():
        h = hashlib.sha256()
        for b in bins:
            h.update(f"{b} {bin_hash[b]}\n".encode())
        h.update(f"Dockerfile {blobs.get('deploy/docker/Dockerfile','MISSING')}\n".encode())
        for prefix in extra:
            for p in sorted(blobs):
                if p.startswith(prefix+"/") or p == prefix:
                    h.update(f"{p} {blobs[p]}\n".encode())
        images[img] = h.hexdigest()
    print(json.dumps({"binaries":bin_hash,"images":images},indent=1,sort_keys=True))

if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # fail-open signal
        print(json.dumps({"error":str(e),"fail_open":True}))
        sys.exit(0)
