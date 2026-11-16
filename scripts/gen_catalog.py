#!/usr/bin/env python3
"""从 models.dev (https://models.dev/api.json) 重建前端模型目录 catalog-data-v3.js。

背景：one-agent 前端通过 `import("./catalog-data-v3.js?v=085b779a")` 动态加载模型能力目录，
用于给模型标注 caps(tools/vision/reasoning)、limits(context/output)、label。该文件是构建期
由 models.dev 数据生成的静态快照，需随前端资源一起部署（曾因漏传导致线上 404）。

产物格式（与前端 src/index-e293f269eb.js 中的 sy()/ny()/ty() 严格对齐）：
    export const DATA = {
      "<规范化 model id>": [contextWindow, maxOutput, flags, label],
      ...
    }
    flags bitmask: 1=tool_call, 2=vision(image input), 4=reasoning

key 规范化逻辑复刻自前端 ty()：
    lowercase -> 去地域前缀 -> 取 '/' 最后一段 -> 取 ':' 前 -> 取 '@' 前

用法：
    python3 scripts/gen_catalog.py                      # 下载最新 models.dev 数据生成
    python3 scripts/gen_catalog.py --input /path/api.json  # 用本地快照生成
"""
import argparse
import json
import os
import re
import urllib.request

MODELS_DEV_URL = "https://models.dev/api.json"
OUT = os.path.join(os.path.dirname(__file__), "..", "public", "assets", "catalog-data-v3.js")

HEADER = """// catalog-data-v3.js
// Auto-generated model capability catalog sourced from models.dev (https://models.dev).
// Consumed by the web app via `import("./catalog-data-v3.js")` to annotate model caps/limits.
// Format: { normalizedModelId: [contextWindow, maxOutput, flags, label] }
//   flags bitmask: 1 = tool_call, 2 = vision(image input), 4 = reasoning
// Regenerate with: python3 scripts/gen_catalog.py
"""


def ty(value):
    """复刻前端 ty() 规范化。"""
    e = str(value or "").lower().strip()
    e = re.sub(r"^(?:us|eu|apac|global|jp|uk)\.[a-z0-9_-]+\.", "", e)
    e = e.split("/").pop() or e
    e = e.split(":")[0]
    e = e.split("@")[0]
    return e


def flags_for(m):
    f = 0
    if m.get("tool_call"):
        f |= 1
    if "image" in ((m.get("modalities") or {}).get("input") or []):
        f |= 2
    if m.get("reasoning"):
        f |= 4
    return f


def value_for(m):
    lim = m.get("limit") or {}
    return [lim.get("context") or 0, lim.get("output") or 0, flags_for(m), m.get("name") or ""]


def score(m):
    """同一规范化 key 冲突时，取信息最全者。"""
    lim = m.get("limit") or {}
    return (flags_for(m).bit_count(), lim.get("context") or 0, len(m.get("name") or ""))


def build(data):
    best = {}
    for _pid, provider in data.items():
        for mid, m in (provider.get("models") or {}).items():
            raw = str(m.get("id") or mid)
            k = ty(raw)
            if not k:
                continue
            if k not in best or score(m) > score(best[k][1]):
                best[k] = (raw, m)
    out = {k: value_for(m) for k, (_raw, m) in best.items()}
    return {k: out[k] for k in sorted(out)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", help="本地 models.dev api.json 路径；不传则联网下载")
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    if args.input:
        data = json.load(open(args.input, encoding="utf-8"))
    else:
        req = urllib.request.Request(MODELS_DEV_URL, headers={"User-Agent": "one-agent-catalog-gen/1"})
        with urllib.request.urlopen(req, timeout=120) as r:
            data = json.loads(r.read().decode("utf-8"))

    out = build(data)
    payload = json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    with open(args.out, "w", encoding="utf-8") as f:
        f.write(HEADER + "export const DATA = " + payload + ";\n")

    print(f"models: {len(out)}  bytes: {os.path.getsize(args.out)}  out: {args.out}")


if __name__ == "__main__":
    main()
