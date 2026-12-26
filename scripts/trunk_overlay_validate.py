#!/usr/bin/env python3
"""Enqueue gate: candidate must carry head_sha (40hex) + repo-root overlay paths.
Usage: trunk_overlay_validate.py <candidate.json>  rc0 ok / rc3 hold / rc2 usage.
Never invents evidence: missing fields -> HOLD with named gaps."""
import json, re, sys
def main(argv):
    if len(argv)!=2:
        print(json.dumps({"verdict":"UNKNOWN","reason":"usage: trunk_overlay_validate.py <candidate.json>"})); return 2
    try: c=json.load(open(argv[1]))
    except Exception as e:
        print(json.dumps({"verdict":"UNKNOWN","reason":f"unreadable candidate: {e}"})); return 2
    gaps=[]
    hs=str(c.get("head_sha",""))
    if not re.fullmatch(r"[0-9a-f]{40}",hs): gaps.append("head_sha_missing_or_not_40hex")
    paths=c.get("overlay_paths") or c.get("files") or []
    if not paths: gaps.append("overlay_paths_empty")
    for p in paths:
        if p.startswith("/") or ".." in p.split("/"): gaps.append(f"overlay_path_not_repo_root:{p}")
    if gaps:
        print(json.dumps({"verdict":"HOLD","action":"ENQUEUE_HOLD","gaps":gaps})); return 3
    print(json.dumps({"verdict":"PASS","head_sha":hs,"overlay_paths":len(paths)})); return 0
if __name__=="__main__": sys.exit(main(sys.argv))
