#!/usr/bin/env python3
"""wsync 四仓 provisioning 判定器 (PLAN §0:23).

输入租约 workspace 探针行，逐仓判定 ready/missing_dir/broken_git/
head_mismatch/url_mismatch；缺口给修复动作与 clone tier 建议
（merge 绑定仓 full，其余 partial）。探针缺字段 UNKNOWN，不填假值。
rc: PASS=0 FAIL=1 UNKNOWN=3.
"""
import json
import sys

DEFAULT_REPOS = ["bridge", "colab-lab", "okx", "newapi"]
REQUIRED = ("repo", "dir_exists", "git_exists", "head_sha", "expected_head",
            "origin_url", "push_url", "expected_origin_url", "expected_push_url")


def _judge(row):
    if not row["dir_exists"]:
        return "missing_dir"
    if not row["git_exists"]:
        return "broken_git"
    if row["head_sha"] != row["expected_head"]:
        return "head_mismatch"
    if (row["origin_url"] != row["expected_origin_url"]
            or row["push_url"] != row["expected_push_url"]):
        return "url_mismatch"
    return "ready"


def evaluate(rows, expected_repos=None, merge_repos=None):
    expected = list(expected_repos or DEFAULT_REPOS)
    merge_repos = set(merge_repos or ())
    if not rows:
        return {"verdict": "UNKNOWN", "rc": 3, "repos": [], "gaps": [],
                "reason": "no probe rows"}
    by_repo = {}
    for row in rows:
        if not isinstance(row, dict) or any(k not in row for k in REQUIRED):
            return {"verdict": "UNKNOWN", "rc": 3, "repos": [], "gaps": [],
                    "reason": f"probe row missing fields: {row!r}"[:200]}
        by_repo[row["repo"]] = row
    repos, gaps = [], []
    for repo in expected:
        tier = "full" if repo in merge_repos else "partial"
        row = by_repo.get(repo)
        status = "missing_dir" if row is None else _judge(row)
        entry = {"repo": repo, "status": status}
        repos.append(entry)
        if status != "ready":
            gaps.append({**entry, "clone_tier": tier,
                         "action": f"provision {repo} clone tier={tier} then re-probe"})
    if gaps:
        return {"verdict": "FAIL", "rc": 1, "repos": repos, "gaps": gaps}
    return {"verdict": "PASS", "rc": 0, "repos": repos, "gaps": []}


def main(argv=None):
    data = json.load(sys.stdin)
    if isinstance(data, dict):
        result = evaluate(data.get("rows") or [], data.get("expected_repos"),
                          data.get("merge_repos"))
    else:
        result = evaluate(data)
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main())
