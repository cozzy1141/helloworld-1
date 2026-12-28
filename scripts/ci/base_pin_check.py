#!/usr/bin/env python3
"""Verify docker.yml BRIDGE_BASE_IMAGE pin is full digest and GHCR manifest reachable."""
import re,sys,urllib.request,json,pathlib
s=pathlib.Path(".github/workflows/docker.yml").read_text()
m=re.findall(r"BRIDGE_BASE_IMAGE=ghcr\.io/([\w-]+)/bridge-acp-base@(sha256:[0-9a-f]{64})",s)
assert m and len(set(m))==1, f"pin missing/inconsistent: {m}"
owner,digest=m[0]
tok=json.load(urllib.request.urlopen(f"https://ghcr.io/token?service=ghcr.io&scope=repository:{owner}/bridge-acp-base:pull"))["token"]
req=urllib.request.Request(f"https://ghcr.io/v2/{owner}/bridge-acp-base/manifests/{digest}",headers={"Authorization":f"Bearer {tok}","Accept":"application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json"})
r=urllib.request.urlopen(req); assert r.status==200
print(f"PASS pin {owner}/bridge-acp-base@{digest} manifest 200 x{len(m)}")
