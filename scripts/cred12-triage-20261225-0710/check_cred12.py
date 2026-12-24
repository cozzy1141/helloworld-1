#!/usr/bin/env python3
"""cred12批三/delta 分诊自检: 句柄齐全才绿。"""
import hashlib, json, sys
from pathlib import Path
HF = Path.home()/"workspace/goals/bridge-colab/hidden_files"
def sha(p): return hashlib.sha256(Path(p).read_bytes()).hexdigest()
def main(queue_path=None):
    q = json.loads(Path(queue_path or HF/"keeper-state/push-queue.json").read_text())
    entries = {e.get("包名"): e for e in q["queue"]}
    errs = []
    e = entries.get("cred12批三/delta")
    if not e: errs.append("queue entry cred12批三/delta missing")
    elif e.get("状态") != "held_red": errs.append(f"state changed: {e.get('状态')} (re-triage needed)")
    if entries.get("cred12批一", {}).get("状态") != "held_red_superseded":
        errs.append("cred12批一 not superseded as recorded")
    checks = [
        (HF/"cred12b23-replay-20261225.tgz", "ab8cce916970f879883107abbc3b3034d04a399338924ac971cea7f1ba449fd2"),
        (Path.home()/"workspace/tmp-cred12-merged3/cred12-batch3-files.tgz", "4c100592ae66db7cb80f509a06d4a76eb7e66a240a61fa4e96c45f8da5a8be14"),
        (Path.home()/"workspace/tmp-cred12-delta-2118/cred12-delta-3files.tgz", "76005182c2db795062e653bd1075f95665d22de3172da87746dbfc45f37c5fc0"),
    ]
    for p, want in checks:
        if not p.exists(): errs.append(f"missing {p}")
        elif sha(p) != want: errs.append(f"sha mismatch {p}")
    if errs:
        print("FAIL", *errs, sep="\n"); return 1
    print("OK held_red_not_superseded replay_pack_ready ab8cce91 delta_separate 76005182")
    return 0
if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else None))
