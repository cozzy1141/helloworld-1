#!/usr/bin/env python3
"""push 派发契约解析: before..sha diff 新增 tasks/*.md -> task_id/task_ref.

bridge 派发器 push tasks/<dispatch_id>.md 到 agent 分支触发 session
workflow; dispatch_id = task_id + "-" + 8hex. 任务书 frontmatter/首行
task_id 优先, 否则由文件名剥 8hex 后缀还原. 无 tasks 变更 found=false,
workflow 回退 canary-task.md 兼容旧行为. 输出写 $GITHUB_OUTPUT.
"""
import argparse
import os
import re
import subprocess
import sys

TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
FRONTMATTER_RE = re.compile(r"^task_id:\s*(\S+)\s*$", re.M)
DISPATCH_SUFFIX_RE = re.compile(r"-[0-9a-f]{8}$")


def parse_task_id(content, task_ref):
    m = FRONTMATTER_RE.search(content or "")
    if m and TASK_ID_RE.match(m.group(1)):
        return m.group(1)
    stem = os.path.basename(task_ref)
    if stem.endswith(".md"):
        stem = stem[:-3]
    stem = DISPATCH_SUFFIX_RE.sub("", stem)
    return stem if TASK_ID_RE.match(stem) else ""


def pick_latest(items):
    """items: [(path, commit_ts)] -> 最新 path (多文件其余由 bridge 串行)."""
    if not items:
        return ""
    return max(items, key=lambda x: (x[1], x[0]))[0]


def _git(workspace, *args):
    return subprocess.check_output(
        ["git", "-C", workspace, *args], text=True).strip()


def changed_tasks(workspace, before, sha):
    if before and set(before) != {"0"}:
        try:
            out = _git(workspace, "diff", "--name-only", "--diff-filter=AM",
                       f"{before}..{sha}", "--", "tasks/")
            return [p for p in out.splitlines() if p.endswith(".md")]
        except subprocess.CalledProcessError:
            pass  # before 不可达 (force/浅克隆) 回退 HEAD commit
    out = _git(workspace, "diff-tree", "--root", "--no-commit-id",
               "--name-only", "-r", "--diff-filter=AM", sha, "--", "tasks/")
    return [p for p in out.splitlines() if p.endswith(".md")]


def resolve(workspace, before, sha):
    paths = changed_tasks(workspace, before, sha)
    if not paths:
        return {"found": "false", "task_id": "", "task_ref": ""}
    items = []
    for p in paths:
        try:
            ts = int(_git(workspace, "log", "-1", "--format=%ct", sha, "--", p))
        except (subprocess.CalledProcessError, ValueError):
            ts = 0
        items.append((p, ts))
    task_ref = pick_latest(items)
    try:
        with open(os.path.join(workspace, task_ref)) as f:
            content = f.read(8192)
    except OSError:
        content = ""
    task_id = parse_task_id(content, task_ref)
    if not task_id:
        return {"found": "false", "task_id": "", "task_ref": ""}
    return {"found": "true", "task_id": task_id, "task_ref": task_ref}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", default=".")
    ap.add_argument("--before", default="")
    ap.add_argument("--sha", default="")
    a = ap.parse_args()
    out = resolve(a.workspace, a.before, a.sha or "HEAD")
    print(" ".join(f"{k}={v}" for k, v in out.items()))
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a") as f:
            for k, v in out.items():
                f.write(f"{k}={v}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
