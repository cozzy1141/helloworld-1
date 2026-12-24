#!/usr/bin/env python3
"""cas-sweep/base-image 前置就绪判定器（只读 push-queue）。

前置 session-git / image-prune 是 storage-local 包，队列里无同名条目，
以「已 merged 包的文件清单含前置证据文件」为合入证据。queued/held/
superseded 一律不算（前置 merged 才解）。
rc: RELEASABLE=0 / STILL_HELD=1 / UNKNOWN=3（空队列）。
"""
import json
import sys

MERGED = {"merged_S3", "merged_pr85_skip"}
DEFAULT_PREREQS = [
    {"name": "session-git", "evidence_files": ["cmd/acp-remote/session_git_snapshot.go"]},
    {"name": "image-prune", "evidence_files": ["deploy/test_storage_image_prune.py", "deploy/docker/Dockerfile"]},
]


def judge(queue_doc, prereqs=DEFAULT_PREREQS):
    queue = (queue_doc or {}).get("queue") or []
    if not queue:
        return {"verdict": "UNKNOWN", "rc": 3, "gaps": [p["name"] for p in prereqs],
                "evidence": {}, "reason": "empty queue"}
    merged_files = {}
    for e in queue:
        if e.get("状态") in MERGED:
            for f in e.get("文件清单") or []:
                merged_files.setdefault(f, e.get("包名"))
    evidence, gaps = {}, []
    for p in prereqs:
        hit = next((f for f in p["evidence_files"] if f in merged_files), None)
        if hit:
            evidence[p["name"]] = {"file": hit, "via_package": merged_files[hit]}
        else:
            gaps.append(p["name"])
    if gaps:
        return {"verdict": "STILL_HELD", "rc": 1, "gaps": gaps, "evidence": evidence,
                "reason": "prerequisite not merged: " + ",".join(gaps)}
    return {"verdict": "RELEASABLE", "rc": 0, "gaps": [], "evidence": evidence,
            "reason": "all prerequisites merged"}


def main(argv):
    path = argv[1] if len(argv) > 1 else (
        "/home/hatch/workspace/goals/bridge-colab/hidden_files/keeper-state/push-queue.json")
    with open(path, encoding="utf-8") as fh:
        result = judge(json.load(fh))
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv))
