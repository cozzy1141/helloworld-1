#!/usr/bin/env python3
"""发车认领单生成器：push-queue merged 包 -> deploy claim ticket.

缺 beta 头/镜像句柄标 UNKNOWN 不编造。flag 从 merged 包文本提取 BRIDGE_*，
逐项生成启用清单（flag/canary/rollback）。截止=生成+30min，过期升P0。
"""
import argparse
import json
import re
import sys
from datetime import datetime, timedelta, timezone

FLAG_RE = re.compile(r"BRIDGE_[A-Z0-9_]{3,}")


def build_claim(queue_doc, beta_sha, now, owner):
    queue = queue_doc.get("queue") or []
    merged = [e for e in queue if "merged" in str(e.get("状态", ""))]
    flags = {}
    for e in merged:
        for tok in FLAG_RE.findall(json.dumps(e, ensure_ascii=False)):
            if tok.endswith("_"):
                continue
            flags.setdefault(tok, e.get("包名", "?"))
    checklist = [
        {"flag": f, "from_package": pkg,
         "canary": "翻前回读现值→翻转→真行回读（flag readback+true row）",
         "rollback": "flag 回原值并复核"}
        for f, pkg in sorted(flags.items())
    ]
    if not merged:
        verdict = "NO_MERGED"
    elif not beta_sha:
        verdict = "UNKNOWN"
    else:
        verdict = "CLAIM_READY"
    return {
        "verdict": verdict,
        "repo": "bridge",
        "beta_sha": beta_sha or "UNKNOWN",
        "image_tag_shape": f"sha-{beta_sha[:8]}" if beta_sha else "UNKNOWN",
        "merged_count": len(merged),
        "merged_packages": [e.get("包名") for e in merged],
        "enable_checklist": checklist,
        "canary": "health门(healthy/true rows/flag readback/fatal=0) PASS才enable；effect门为启用后验收",
        "rollback": "回滚上一镜像 sha 并复核 healthy；flag 逐项回原值",
        "owner": owner,
        "generated_at": now.isoformat(),
        "deadline": (now + timedelta(minutes=30)).isoformat(),
        "expiry": "过期升P0点名 owner",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--queue", required=True)
    ap.add_argument("--beta-sha", default=None,
                    help="现 beta 头（ls-remote 实证后填；缺省 UNKNOWN）")
    ap.add_argument("--owner", default="主会话")
    args = ap.parse_args()
    with open(args.queue, encoding="utf-8") as f:
        doc = json.load(f)
    now = datetime.now(timezone(timedelta(hours=8)))
    claim = build_claim(doc, args.beta_sha, now, args.owner)
    print(json.dumps(claim, ensure_ascii=False, indent=1))
    return {"CLAIM_READY": 0, "NO_MERGED": 2, "UNKNOWN": 3}[claim["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
