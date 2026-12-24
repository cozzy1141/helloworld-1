#!/usr/bin/env python3
"""jscpd-style duplicate-block baseline (shadow first). Stdlib only.
Normalized-line shingles (min_lines window) hashed across .go files.
Shadow default: report only rc0. --enforce --max-dup-pct N: rc1 over.
--baseline F: dup_pct growth >0.5pt or clusters grow -> rc1 REGRESSION.
Missing root/baseline -> rc2 UNKNOWN (never fake green)."""
import argparse, hashlib, json, os, re, sys
SKIP = {".git", "vendor", "node_modules"}

def norm(line):
    line = re.sub(r"//.*", "", line)
    return re.sub(r"\s+", "", line)

def scan(root, min_lines, include_tests):
    files, windows = 0, {}
    total_lines = 0
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d not in SKIP and not d.startswith(".")]
        for fn in sorted(fns):
            if not fn.endswith(".go"): continue
            if fn.endswith("_test.go") and not include_tests: continue
            path = os.path.join(dp, fn); rel = os.path.relpath(path, root)
            try: lines = open(path, errors="replace").read().splitlines()
            except OSError: continue
            files += 1
            normed = [(i + 1, norm(l)) for i, l in enumerate(lines)]
            normed = [(n, l) for n, l in normed if l and l not in ("{", "}", ")", "}()")]
            total_lines += len(normed)
            for i in range(len(normed) - min_lines + 1):
                chunk = "\n".join(l for _, l in normed[i:i + min_lines])
                h = hashlib.sha256(chunk.encode()).hexdigest()[:16]
                windows.setdefault(h, []).append((rel, normed[i][0]))
    clusters, dup_lines = [], 0
    for h, occ in windows.items():
        distinct = {(f, ln) for f, ln in occ}
        files_in = {f for f, _ in distinct}
        if len(distinct) >= 2 and len(files_in) >= 2:
            clusters.append({"hash": h, "occurrences": sorted(distinct)[:10],
                             "count": len(distinct)})
            dup_lines += (len(distinct) - 1) * min_lines
    clusters.sort(key=lambda c: -c["count"])
    return {"files": files, "code_lines": total_lines,
            "dup_clusters": len(clusters), "dup_lines_est": dup_lines,
            "dup_pct": round(100.0 * dup_lines / total_lines, 3) if total_lines else 0.0,
            "top_clusters": clusters[:20]}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=".")
    ap.add_argument("--min-lines", type=int, default=8)
    ap.add_argument("--include-tests", action="store_true")
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--max-dup-pct", type=float, default=5.0)
    ap.add_argument("--baseline"); ap.add_argument("--write-baseline")
    a = ap.parse_args()
    if not os.path.isdir(a.root):
        print(json.dumps({"verdict": "UNKNOWN", "reason": "root missing"})); return 2
    r = scan(a.root, a.min_lines, a.include_tests)
    r["mode"] = "enforce" if a.enforce else "shadow"
    if a.write_baseline:
        json.dump({k: r[k] for k in ("files", "code_lines", "dup_clusters", "dup_pct")},
                  open(a.write_baseline, "w"), indent=1)
        r["verdict"] = "BASELINE_WRITTEN"
    elif a.baseline:
        if not os.path.isfile(a.baseline):
            print(json.dumps({"verdict": "UNKNOWN", "reason": "baseline missing"})); return 2
        b = json.load(open(a.baseline))
        r["baseline"] = b
        if r["dup_pct"] > b["dup_pct"] + 0.5 or r["dup_clusters"] > b["dup_clusters"]:
            r["verdict"] = "REGRESSION"; print(json.dumps(r)); return 1
        r["verdict"] = "PASS"
    elif a.enforce and r["dup_pct"] > a.max_dup_pct:
        r["verdict"] = "OVER_THRESHOLD"; print(json.dumps(r)); return 1
    else:
        r["verdict"] = "SHADOW" if not a.enforce else "PASS"
    print(json.dumps(r)); return 0

if __name__ == "__main__": sys.exit(main())
