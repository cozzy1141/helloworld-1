#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P1/B · 从 pi-ai dist/providers/data 确定性生成 provider compat 表。

产物：43 个 provider JSON（逐模型保留上游数据，可深比较）、index.json（逐文件
字节数 + sha256）、embedded.json（每个 provider+api 的字段众数 defaults + 模型
差异 override + known 模型清单）。

用法：
  python3 scripts/gen_provider_compat_p1.py \
      --src node_modules/@earendil-works/pi-ai/dist/providers/data \
      --out public/assets/providers/compat
"""
import argparse
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlparse

SCHEMA_VERSION = 2


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def dumps(obj) -> bytes:
    return (json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def version_from(src: Path) -> str:
    """从 node_modules 向上找 pi-ai/package.json，取真实版本号（不写时间戳）。"""
    p = src
    for _ in range(8):
        cand = p / "package.json"
        if cand.exists():
            try:
                name = json.loads(cand.read_text(encoding="utf-8")).get("name", "")
                if "pi-ai" in name:
                    return str(json.loads(cand.read_text(encoding="utf-8")).get("version", "unknown"))
            except Exception:
                pass
        p = p.parent
    return "unknown"


def canon(v):
    return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def modal(values):
    """字段众数；平票时按规范化 JSON 字典序取最小，保证确定性。"""
    c = Counter(canon(v) for v in values)
    best = sorted(c.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    return json.loads(best)


def build(src: Path, out: Path):
    files = sorted(f for f in src.glob("*.json") if not f.name.startswith("."))
    if len(files) < 1:
        raise SystemExit(f"[FAIL] {src} 中没有 provider JSON")

    version = version_from(src)
    out.mkdir(parents=True, exist_ok=True)
    provider_files = {}
    models_total = compat_total = 0
    apis = set()
    host_votes = defaultdict(Counter)
    embedded = {
        "schemaVersion": SCHEMA_VERSION,
        "source": f"@earendil-works/pi-ai@{version}",
        "providers": {},
        "hosts": {},
        "ambiguousHosts": {},
        "apis": [],
        "stats": {},
    }

    for f in files:
        provider_id = f.stem
        data = json.loads(f.read_text(encoding="utf-8"))
        raw = dumps(data)
        (out / f.name).write_bytes(raw)
        provider_files[f.name] = {"bytes": len(raw), "sha256": sha256(raw)}

        pe = {}
        for api, models in sorted(data.items()):
            if not isinstance(models, dict):
                continue
            apis.add(api)
            compat_fields = defaultdict(list)
            entries = {}
            for mid, model in sorted(models.items()):
                models_total += 1
                if not isinstance(model, dict):
                    continue
                compat = model.get("compat")
                if isinstance(compat, dict):
                    compat_total += 1
                    for k, v in compat.items():
                        compat_fields[k].append(v)
                url = model.get("baseUrl")
                if url:
                    host = (urlparse(str(url)).hostname or "").lower()
                    if host:
                        host_votes[host][provider_id] += 1
                entries[mid] = compat if isinstance(compat, dict) else {}
            defaults = {k: modal(v) for k, v in sorted(compat_fields.items())}
            overrides = {}
            for mid, compat in sorted(entries.items()):
                diff = {k: v for k, v in compat.items()
                        if k not in defaults or canon(v) != canon(defaults[k])}
                if diff:
                    overrides[mid] = diff
            pe[api] = {
                "defaults": defaults,
                "overrides": overrides,
                "known": sorted(entries.keys()),
            }
        embedded["providers"][provider_id] = pe

    for host, votes in sorted(host_votes.items()):
        ranked = sorted(votes.items(), key=lambda kv: (-kv[1], kv[0]))
        embedded["hosts"][host] = ranked[0][0]
        if len(ranked) > 1:
            embedded["ambiguousHosts"][host] = [pid for pid, _ in ranked]

    embedded["apis"] = sorted(apis)
    embedded["stats"] = {
        "providers": len(files),
        "models": models_total,
        "compat": compat_total,
        "apis": len(apis),
        "hosts": len(embedded["hosts"]),
        "ambiguousHosts": len(embedded["ambiguousHosts"]),
        "sourceVersion": version,
    }
    embedded_bytes = dumps(embedded)
    (out / "embedded.json").write_bytes(embedded_bytes)

    index = {
        "schemaVersion": SCHEMA_VERSION,
        "source": f"@earendil-works/pi-ai@{version}",
        "stats": embedded["stats"],
        "files": dict(sorted({
            **provider_files,
            "embedded.json": {"bytes": len(embedded_bytes), "sha256": sha256(embedded_bytes)},
        }.items())),
    }
    (out / "index.json").write_bytes(dumps(index))
    print(f"[OK] providers={len(files)} models={models_total} compat={compat_total} "
          f"apis={len(apis)} hosts={len(embedded['hosts'])} source=pi-ai@{version}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="node_modules/@earendil-works/pi-ai/dist/providers/data")
    ap.add_argument("--out", default="public/assets/providers/compat")
    args = ap.parse_args()
    return build(Path(args.src), Path(args.out))


if __name__ == "__main__":
    raise SystemExit(main())
