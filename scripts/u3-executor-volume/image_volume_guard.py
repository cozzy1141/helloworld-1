#!/usr/bin/env python3
"""CNB 构建后 executor 镜像体积增量守卫（U3 §3.2 深度格）。

与 u3-executor-image 区别：那包守 Dockerfile/rootfs 静态预算
(go450/chromium550/合计900MB)；本包守构建产物镜像相对基线的
delta、层数、最大层定位，超预算红并给瘦身清单。

输入 JSON（docker image inspect + history 或 manifest 归一化）：
  {"size_bytes": int, "layers": [{"digest","size_bytes","created_by"}]}
缺基线 fail-closed（missing != 0）。
"""
import argparse, json, sys

MB = 1024 * 1024
# 单层软上限：超过即点名进瘦身清单（与静态预算对齐）
LAYER_SOFT_MB = {"go": 450, "chromium": 550}

def _mb(n): return round(n / MB)

def evaluate(baseline, current, delta_budget_mb=150, max_layers=40):
    failures = []
    if not baseline or not current:
        return {"ok": False, "failures": ["missing baseline or current image (fail-closed)"],
                "delta_mb": None, "layer_count": None, "largest_layer": None}
    delta_mb = _mb(current["size_bytes"] - baseline["size_bytes"])
    layers = current.get("layers") or []
    if delta_mb > delta_budget_mb:
        failures.append(f"delta {delta_mb}MB > budget {delta_budget_mb}MB")
    if len(layers) > max_layers:
        failures.append(f"layers {len(layers)} > max {max_layers}")
    largest = None
    if layers:
        top = max(layers, key=lambda l: l.get("size_bytes", 0))
        largest = {"digest": top.get("digest"), "size_mb": _mb(top.get("size_bytes", 0)),
                   "created_by": top.get("created_by", "")}
    return {"ok": not failures, "failures": failures, "delta_mb": delta_mb,
            "layer_count": len(layers), "largest_layer": largest,
            "current_mb": _mb(current["size_bytes"]), "baseline_mb": _mb(baseline["size_bytes"])}

def slimming_advice(current):
    adv = []
    for l in sorted(current.get("layers") or [], key=lambda x: -x.get("size_bytes", 0)):
        cmd, size = (l.get("created_by") or "").lower(), _mb(l.get("size_bytes", 0))
        if "go" in cmd and size > LAYER_SOFT_MB["go"] * 0.6:
            adv.append(f"go layer {size}MB: 整拷 /usr/local/go 过大 -> 只拷 bin+pkg/tool 或 strip, "
                       f"testdata/doc 不入镜像, 或拆独立 go 层共享缓存")
        if "chromium" in cmd and size > LAYER_SOFT_MB["chromium"] * 0.6:
            adv.append(f"chromium layer {size}MB: apk --no-cache + 拆 deps 层, "
                       f"删 locales/swiftshader, 或 headless-shell 替代全量 chromium")
    if not adv:
        adv.append("slim: 无单层超软上限, 查层数与重复拷贝 (COPY 后又 rm 不减体积, 须同层清理)")
    else:
        adv.insert(0, "slim 清单 (按层体积降序):")
    return adv

def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--baseline", required=True)
    p.add_argument("--current", required=True)
    p.add_argument("--delta-budget-mb", type=int, default=150)
    p.add_argument("--max-layers", type=int, default=40)
    a = p.parse_args(argv)
    try:
        baseline = json.load(open(a.baseline)); current = json.load(open(a.current))
    except Exception as e:
        print(f"FAIL load: {e}"); return 2
    r = evaluate(baseline, current, a.delta_budget_mb, a.max_layers)
    print(json.dumps(r, ensure_ascii=False))
    if not r["ok"]:
        for line in slimming_advice(current): print(line)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
