#!/usr/bin/env python3
"""Artifact manifest sha 一致性校验器（PLAN §0:28 artifact/spawn P0 本地切片）。

背景：kaggle artifact sha mismatch 曾致 spawn 失败，靠临时 override
（~/.config/bridge/artifacts.json 对齐旧版）绕行。override 是债不是解：
本门把 mismatch 无 override 判 FAIL，有效 override 单列 WARN，过期或
缺 reason/expiry 的 override 判 FAIL，sha 格式非法/缺失判 UNKNOWN
（禁填 0、禁判 PASS）。

输入 manifest 行：artifact/embedded_sha/expected_sha/source/override，
override 时另带 override_reason + override_expiry（epoch 秒）。
rc：PASS=0 / FAIL=1 / WARN=2 / UNKNOWN=3，取最严 FAIL>UNKNOWN>WARN>PASS。
CLI：stdin 或文件读 JSON 行列表，--now 可选，输出 JSON verdict。
"""
import argparse
import json
import re
import sys
import time

RC_PASS, RC_FAIL, RC_WARN, RC_UNKNOWN = 0, 1, 2, 3
_SHA_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def _norm_sha(v):
    if not isinstance(v, str) or not _SHA_RE.match(v.strip()):
        return None
    return v.strip().lower()


def evaluate(rows, now=None):
    now = int(time.time()) if now is None else now
    failures, warnings, unknowns = [], [], []
    if not rows:
        return {"verdict": "UNKNOWN", "rc": RC_UNKNOWN,
                "failures": [], "warnings": [],
                "unknowns": [{"reason": "empty manifest"}]}
    for r in rows:
        name = r.get("artifact") if isinstance(r, dict) else None
        if not isinstance(r, dict) or not name:
            unknowns.append({"artifact": name, "reason": "missing artifact name"})
            continue
        embedded = _norm_sha(r.get("embedded_sha"))
        expected = _norm_sha(r.get("expected_sha"))
        if embedded is None or expected is None:
            unknowns.append({"artifact": name,
                             "reason": "sha missing or malformed",
                             "embedded_sha": r.get("embedded_sha"),
                             "expected_sha": r.get("expected_sha")})
            continue
        if embedded == expected:
            continue
        if not r.get("override"):
            failures.append({"artifact": name, "reason": "sha mismatch, no override",
                             "embedded_sha": embedded, "expected_sha": expected,
                             "source": r.get("source")})
            continue
        reason = r.get("override_reason")
        expiry = r.get("override_expiry")
        if not reason or not isinstance(expiry, (int, float)):
            failures.append({"artifact": name,
                             "reason": "override missing reason/expiry"})
        elif expiry <= now:
            failures.append({"artifact": name, "reason": "override expired",
                             "override_expiry": expiry, "now": now})
        else:
            warnings.append({"artifact": name, "reason": "sha mismatch under override",
                             "override_reason": reason,
                             "override_expiry": expiry})
    if failures:
        verdict, rc = "FAIL", RC_FAIL
    elif unknowns:
        verdict, rc = "UNKNOWN", RC_UNKNOWN
    elif warnings:
        verdict, rc = "WARN", RC_WARN
    else:
        verdict, rc = "PASS", RC_PASS
    return {"verdict": verdict, "rc": rc, "failures": failures,
            "warnings": warnings, "unknowns": unknowns,
            "checked": len(rows)}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("path", nargs="?", help="JSON 行列表文件，缺省 stdin")
    ap.add_argument("--now", type=int, default=None)
    args = ap.parse_args(argv)
    text = open(args.path).read() if args.path else sys.stdin.read()
    rows = json.loads(text)
    if isinstance(rows, dict):
        rows = rows.get("artifacts") or rows.get("rows") or []
    result = evaluate(rows, now=args.now)
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main())
