#!/usr/bin/python3
"""Reference reader for the lane inbox (LANE-NOTIFY-INBOX).

The inbox is a *hint channel*, not a source of truth:

  ~/.local/state/bridge/lane-inbox/<lane_id>/<seq>-<kind>-<ts>.json

Written by the `lane_notify` MCP tool (deploy/codeg-mcp-workspace.py) and,
optionally later, by the acp-remote marker tap. This module implements the
reader convention documented in docs/lane-notify-inbox.md so keeper /
supervisor crons (and tests) share one interpretation:

  * one event per file, sequence numbers are per lane, starting at 1;
  * duplicate seq (two files with the same seq) => keep the first, warn;
  * missing seq inside [1, max] => gap warning (a lost event);
  * unseen cursor lives in <lane_dir>/.keeper-seen.json (opt-in --commit);
  * a `done` event is only a claim: it is downgraded to `unknown` when the
    branch/commit fields are missing, and to `blocked` when tasks.jsonl has an
    error_code / non-zero exit for the event's trace. Facts still come from
    git ls-remote, receipts and tasks.jsonl — never from the summary text.

CLI:

    python3 deploy/lane_inbox.py                     # JSON report, no writes
    python3 deploy/lane_inbox.py --commit            # advance seen cursors
    python3 deploy/lane_inbox.py --lane my-lane --json
"""
import argparse
import json
import os
import re
import sys
import time

EVENT_RE = re.compile(r"^(\d+)-([a-z]+)-(\d{8}T\d{6}Z)\.json$")
KINDS = ("start", "milestone", "done", "blocked")
SEEN_FILE = ".keeper-seen.json"

DEFAULT_ROOT = os.path.join(os.path.expanduser("~"), ".local", "state",
                            "bridge", "lane-inbox")
DEFAULT_TASKS = os.path.join(os.path.expanduser("~"), ".local", "state",
                             "bridge", "tasks.jsonl")


def list_lanes(root):
    try:
        names = os.listdir(root)
    except OSError:
        return []
    return sorted(n for n in names
                  if not n.startswith(".") and os.path.isdir(os.path.join(root, n)))


def load_lane(root, lane_id):
    """Load one lane directory: events, duplicates, gaps, malformed files."""
    lane_dir = os.path.join(root, lane_id)
    events, duplicates, malformed = [], [], []
    by_seq = {}
    try:
        names = sorted(os.listdir(lane_dir))
    except OSError:
        names = []
    for name in names:
        if name.startswith("."):
            continue
        path = os.path.join(lane_dir, name)
        m = EVENT_RE.match(name)
        if not m:
            if name.endswith(".json"):
                malformed.append({"file": name, "reason": "bad filename"})
            continue
        seq, kind = int(m.group(1)), m.group(2)
        try:
            with open(path, "r", encoding="utf-8") as f:
                doc = json.load(f)
        except Exception as exc:
            malformed.append({"file": name, "reason": "%s: %s" %
                              (type(exc).__name__, exc)})
            continue
        if not isinstance(doc, dict):
            malformed.append({"file": name, "reason": "not a JSON object"})
            continue
        if doc.get("seq") not in (None, seq) or doc.get("kind") not in (None, kind):
            malformed.append({"file": name,
                              "reason": "filename/payload seq-kind mismatch"})
            continue
        if kind not in KINDS:
            malformed.append({"file": name, "reason": "unknown kind %r" % kind})
            continue
        event = dict(doc)
        event.setdefault("lane_id", lane_id)
        event["seq"] = seq
        event["kind"] = kind
        event["_file"] = name
        event["_path"] = path
        event["_file_ts"] = m.group(3)
        if seq in by_seq:
            duplicates.append({"seq": seq, "kept": by_seq[seq]["_file"],
                               "ignored": name})
            continue
        by_seq[seq] = event
    events = [by_seq[k] for k in sorted(by_seq)]
    max_seq = max(by_seq) if by_seq else 0
    gaps = [i for i in range(1, max_seq + 1) if i not in by_seq]
    return {
        "lane_id": lane_id,
        "dir": lane_dir,
        "events": events,
        "duplicates": duplicates,
        "gaps": gaps,
        "malformed": malformed,
    }


def seen_key(event):
    return "%s|%s" % (event.get("external_id") or event.get("lane_id") or "",
                      event.get("seq"))


def load_seen(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            doc = json.load(f)
        seen = doc.get("seen") if isinstance(doc, dict) else None
        if isinstance(seen, list):
            return set(str(x) for x in seen)
    except Exception:
        pass
    return set()


def save_seen(path, seen):
    payload = {"updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
               "seen": sorted(seen)}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def load_tasks(path):
    """Index tasks.jsonl by trace (last record wins)."""
    idx = {}
    if not path or not os.path.exists(path):
        return idx
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    doc = json.loads(line)
                except Exception:
                    continue
                if not isinstance(doc, dict):
                    continue
                trace = doc.get("trace")
                if trace:
                    idx[str(trace)] = doc
    except OSError:
        pass
    return idx


def classify(event, tasks=None):
    """Return (decision, reason). decision: board|done|blocked|unknown."""
    kind = event.get("kind")
    tasks = tasks or {}
    if kind in ("start", "milestone"):
        return "board", "progress event"
    if kind == "blocked":
        return "blocked", (event.get("summary") or "lane reported blocked")[:300]
    if kind != "done":
        return "unknown", "unknown kind %r" % (kind,)
    branch = event.get("branch") or ""
    commit = event.get("commit") or ""
    if not branch or not commit:
        return "unknown", "done event lacks branch/commit; verify with git ls-remote"
    trace = event.get("trace") or ""
    rec = tasks.get(trace) if trace else None
    if rec:
        code = rec.get("error_code") or ""
        if code:
            return "blocked", "tasks.jsonl error_code=%s (inbox said done)" % code
        if rec.get("phase") == "end" and rec.get("exit_code") not in (0, None):
            return "blocked", "tasks.jsonl exit_code=%s (inbox said done)" % \
                rec.get("exit_code")
    return "done", "claim only: verify branch %s commit %s" % (branch, commit[:12])


def scan(root=None, lanes=None, tasks_path=None, commit=False):
    root = root or DEFAULT_ROOT
    tasks = load_tasks(tasks_path or DEFAULT_TASKS)
    wanted = list(lanes) if lanes else list_lanes(root)
    report = {"root": root, "tasks": tasks_path or DEFAULT_TASKS,
              "lanes": {}, "unseen": [], "warnings": []}
    for lane_id in wanted:
        info = load_lane(root, lane_id)
        seen_path = os.path.join(info["dir"], SEEN_FILE)
        seen = load_seen(seen_path)
        new_keys = set()
        for event in info["events"]:
            key = seen_key(event)
            if key in seen:
                continue
            decision, reason = classify(event, tasks)
            report["unseen"].append({
                "lane_id": lane_id,
                "seq": event["seq"],
                "kind": event["kind"],
                "external_id": event.get("external_id") or "",
                "marker": event.get("marker") or "",
                "summary": event.get("summary") or "",
                "branch": event.get("branch") or "",
                "commit": event.get("commit") or "",
                "decision": decision,
                "reason": reason,
                "file": event["_file"],
            })
            new_keys.add(key)
        if info["gaps"]:
            report["warnings"].append({
                "lane_id": lane_id, "type": "seq-gap",
                "missing": info["gaps"],
                "hint": "an event was lost; cross-check turn-retry.log/tasks.jsonl",
            })
        for dup in info["duplicates"]:
            report["warnings"].append(dict(dup, lane_id=lane_id,
                                           type="duplicate-seq"))
        for bad in info["malformed"]:
            report["warnings"].append(dict(bad, lane_id=lane_id,
                                           type="malformed-event"))
        if commit and new_keys:
            save_seen(seen_path, seen | new_keys)
        report["lanes"][lane_id] = {
            "count": len(info["events"]),
            "gaps": info["gaps"],
            "duplicates": info["duplicates"],
            "malformed": info["malformed"],
        }
    return report


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--root", default=DEFAULT_ROOT)
    ap.add_argument("--lane", action="append", default=None)
    ap.add_argument("--tasks", default=DEFAULT_TASKS)
    ap.add_argument("--commit", action="store_true",
                    help="advance .keeper-seen.json cursors")
    ap.add_argument("--json", action="store_true", default=True)
    args = ap.parse_args(argv)
    report = scan(args.root, args.lane, args.tasks, args.commit)
    sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
