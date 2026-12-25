#!/usr/bin/env python3
"""Read-only disk growth-rate sampler (dual-snapshot diff SLO).

Stdlib only. Never writes to sampled trees; the only writes are the
snapshot/diff/report outputs the caller explicitly asks for.

Sources: df (statvfs), session-git, transcripts, executor-telemetry
(active + segment dirs), bridge-db family (.db / .db-wal / .bak*),
docker (directory walk or inventory JSON).

UNKNOWN != 0: a missing/unconfigured/unreadable source yields
status="unknown", bytes=null, files=null. An existing empty directory
is a measured 0. A missing retention heartbeat yields
reclaimed_bytes=null, never 0. Windows < 60s are marked unreliable
and growth/day is null (no extrapolation).

Reclaimed basis: the observed delta is already net of retention
reclaim (reclaimed bytes are gone from the second snapshot), so
net_growth_bytes = delta + reclaimed recovers the pre-reclaim gross
growth over the window. Without a heartbeat it is UNKNOWN (null).

Verdicts: growth/day above a positive threshold -> FAIL; missing
sample or unreliable window -> UNKNOWN; otherwise PASS. A threshold
of 0 means unlimited. overall = worst verdict (FAIL > UNKNOWN > PASS).
Exit codes for diff/report: PASS=0, FAIL=1, UNKNOWN=2.
"""
import argparse
import datetime
import glob
import json
import os
import sys

SOURCES = ["df", "session-git", "transcripts", "executor-telemetry",
           "bridge-db", "docker"]
# df is the whole filesystem; including it in the total would double
# count every other source.
TOTAL_SOURCES = [s for s in SOURCES if s != "df"]
MIN_WINDOW_SECONDS = 60

# Built-in threshold registry. 0 = unlimited: no finite cap is invented
# before a measured baseline exists; every entry carries its source and
# review trigger. Override with --policy JSON:
#   {"thresholds": {"<source>": {"growth_bytes_per_day": N,
#                                 "source": "...", "review_trigger": "..."}}}
DEFAULT_THRESHOLDS = {
    name: {"growth_bytes_per_day": 0,
           "source": "builtin default: unlimited until a measured "
                     "baseline exists (no estimated cap)",
           "review_trigger": "set a finite threshold after >=7d of "
                             "dual-snapshot growth samples"}
    for name in SOURCES
}


def iso(epoch):
    return datetime.datetime.fromtimestamp(
        epoch, datetime.timezone.utc).isoformat()


def unknown(reason, sampled_at, paths=None):
    return {"status": "unknown", "bytes": None, "files": None,
            "sampled_at": sampled_at, "paths": paths or [],
            "reason": reason}


def walk_bytes(path):
    """Apparent bytes + file count under path; symlinks not followed.

    A symlink contributes its own lstat size and counts as one file.
    Raises OSError if path itself cannot be stat'ed.
    """
    st = os.lstat(path)
    if not os.path.isdir(path) or os.path.islink(path):
        return st.st_size, 1
    total, count = 0, 0
    for dirpath, dirnames, filenames in os.walk(path, followlinks=False):
        # Do not descend into symlinked dirs; count the link itself.
        for name in list(dirnames):
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                dirnames.remove(name)
                try:
                    total += os.lstat(full).st_size
                    count += 1
                except OSError:
                    pass
        for name in filenames:
            try:
                total += os.lstat(os.path.join(dirpath, name)).st_size
                count += 1
            except OSError:
                # Vanished mid-walk (live tree): skip, do not fail sample.
                pass
    return total, count


def sample_paths(paths, sampled_at):
    """Sum walk_bytes over paths; any missing path -> UNKNOWN."""
    if not paths:
        return unknown("not configured", sampled_at)
    total, count = 0, 0
    for path in paths:
        try:
            b, n = walk_bytes(path)
        except OSError as exc:
            return unknown("unreadable: %s" % exc, sampled_at, paths)
        total += b
        count += n
    return {"status": "ok", "bytes": total, "files": count,
            "sampled_at": sampled_at, "paths": list(paths)}


def sample_df(path, sampled_at):
    if not path:
        return unknown("not configured", sampled_at)
    try:
        v = os.statvfs(path)
    except OSError as exc:
        return unknown("statvfs failed: %s" % exc, sampled_at, [path])
    total = v.f_blocks * v.f_frsize
    free = v.f_bfree * v.f_frsize
    return {"status": "ok", "bytes": total - free,
            "files": v.f_files - v.f_ffree,
            "total_bytes": total, "free_bytes": free,
            "avail_bytes": v.f_bavail * v.f_frsize,
            "sampled_at": sampled_at, "paths": [path]}


def bridge_db_family(db_path):
    """Files of the bridge.db family: .db, .db-wal, .db-shm, .bak*."""
    if not db_path:
        return []
    candidates = [db_path, db_path + "-wal", db_path + "-shm"]
    candidates += sorted(glob.glob(glob.escape(db_path) + ".bak*"))
    stem, _ = os.path.splitext(db_path)
    candidates += sorted(glob.glob(glob.escape(stem) + ".bak*"))
    seen, out = set(), []
    for path in candidates:
        if path not in seen and os.path.lexists(path):
            seen.add(path)
            out.append(path)
    return out


def sample_bridge_db(db_path, sampled_at):
    if not db_path:
        return unknown("not configured", sampled_at)
    if not os.path.lexists(db_path):
        return unknown("bridge.db not found: %s" % db_path,
                       sampled_at, [db_path])
    return sample_paths(bridge_db_family(db_path), sampled_at)


def sample_docker(path, inventory, sampled_at):
    if inventory:
        try:
            with open(inventory) as fh:
                doc = json.load(fh)
            b = None
            for key in ("bytes", "total_bytes", "size_bytes"):
                if isinstance(doc.get(key), (int, float)):
                    b = int(doc[key])
                    break
            n = doc.get("files", doc.get("count"))
            if b is None:
                return unknown("inventory has no bytes field",
                               sampled_at, [inventory])
            return {"status": "ok", "bytes": b,
                    "files": int(n) if isinstance(n, (int, float)) else None,
                    "sampled_at": sampled_at, "paths": [inventory],
                    "via": "inventory"}
        except (OSError, ValueError) as exc:
            return unknown("inventory unreadable: %s" % exc,
                           sampled_at, [inventory])
    if path:
        return sample_paths([path], sampled_at)
    return unknown("no docker path or inventory configured", sampled_at)


def take_snapshot(args):
    import time
    epoch = args.now_epoch if args.now_epoch is not None else time.time()
    sampled_at = iso(epoch)
    sources = {
        "df": sample_df(args.df_path, sampled_at),
        "session-git": sample_paths(
            [args.session_git] if args.session_git else [], sampled_at),
        "transcripts": sample_paths(
            [args.transcripts] if args.transcripts else [], sampled_at),
        "executor-telemetry": sample_paths(
            args.executor_telemetry or [], sampled_at),
        "bridge-db": sample_bridge_db(args.bridge_db, sampled_at),
        "docker": sample_docker(args.docker_path, args.docker_inventory,
                                sampled_at),
    }
    return {"schema": "bridge-disk-growth-snapshot/v1",
            "sampled_at": sampled_at, "sampled_at_epoch": epoch,
            "sources": sources}


def load_thresholds(policy_path):
    thresholds = {k: dict(v) for k, v in DEFAULT_THRESHOLDS.items()}
    if policy_path:
        with open(policy_path) as fh:
            doc = json.load(fh)
        for name, entry in (doc.get("thresholds") or {}).items():
            if name in thresholds and isinstance(entry, dict):
                thresholds[name].update(entry)
    return thresholds


def read_reclaimed(heartbeat_path):
    """reclaimed_bytes from a retention heartbeat/summary JSON.

    Returns None (UNKNOWN) when the file or field is absent/invalid;
    never fabricates 0.
    """
    if not heartbeat_path:
        return None
    try:
        with open(heartbeat_path) as fh:
            doc = json.load(fh)
    except (OSError, ValueError):
        return None
    # dry-run heartbeat reclaimed_bytes is planned, not actual
    # (disk-retention.py summary): only mode=apply counts; absent mode
    # (plain summary fixture) is accepted, explicit non-apply is UNKNOWN.
    mode = doc.get("mode") or (doc.get("summary") or {}).get("mode")
    if mode is not None and mode != "apply":
        return None
    for candidate in (doc, doc.get("summary") or {}):
        value = candidate.get("reclaimed_bytes")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
    return None


def diff_snapshots(before, after, thresholds, reclaimed):
    window = after["sampled_at_epoch"] - before["sampled_at_epoch"]
    unreliable = window < MIN_WINDOW_SECONDS
    sources = {}
    for name in SOURCES:
        b = (before.get("sources") or {}).get(name) or {}
        a = (after.get("sources") or {}).get(name) or {}
        threshold = thresholds[name]
        entry = {"threshold": threshold, "unreliable": unreliable}
        if b.get("status") != "ok" or a.get("status") != "ok" \
                or b.get("bytes") is None or a.get("bytes") is None:
            entry.update(delta_bytes=None, growth_bytes_per_day=None,
                         verdict="UNKNOWN",
                         reason="sample missing in before and/or after "
                                "snapshot (UNKNOWN, not 0)")
        else:
            delta = a["bytes"] - b["bytes"]
            entry["delta_bytes"] = delta
            entry["delta_files"] = (
                a["files"] - b["files"]
                if isinstance(a.get("files"), int)
                and isinstance(b.get("files"), int) else None)
            if unreliable:
                entry.update(growth_bytes_per_day=None, verdict="UNKNOWN",
                             reason="window %.1fs < %ds: unreliable, "
                                    "growth/day not extrapolated"
                                    % (window, MIN_WINDOW_SECONDS))
            else:
                growth = delta / window * 86400
                entry["growth_bytes_per_day"] = growth
                limit = threshold.get("growth_bytes_per_day") or 0
                entry["verdict"] = ("FAIL" if limit > 0 and growth > limit
                                    else "PASS")
        sources[name] = entry

    known = [n for n in TOTAL_SOURCES
             if sources[n]["delta_bytes"] is not None]
    partial = sum(sources[n]["delta_bytes"] for n in known)
    if len(known) == len(TOTAL_SOURCES):
        total_delta = partial
    else:
        total_delta = None  # partial sum is not a total; UNKNOWN != 0
    total = {
        "delta_bytes": total_delta,
        "partial_delta_bytes": partial,
        "known_sources": known,
        "missing_sources": [n for n in TOTAL_SOURCES if n not in known],
        "excludes": ["df (whole filesystem; would double count)"],
        "net_growth_bytes": (total_delta + reclaimed
                             if total_delta is not None
                             and reclaimed is not None else None),
        "net_growth_bytes_per_day": (
            (total_delta + reclaimed) / window * 86400
            if total_delta is not None and reclaimed is not None
            and not unreliable else None),
    }
    verdicts = [sources[n]["verdict"] for n in SOURCES]
    overall = ("FAIL" if "FAIL" in verdicts
               else "UNKNOWN" if "UNKNOWN" in verdicts else "PASS")
    return {
        "schema": "bridge-disk-growth-diff/v1",
        "before_sampled_at": before.get("sampled_at"),
        "after_sampled_at": after.get("sampled_at"),
        "window_seconds": window,
        "unreliable": unreliable,
        "sources": sources,
        "total": total,
        "reclaimed_bytes": reclaimed,
        "reclaimed_basis": (
            "observed delta is already net of retention reclaim, so "
            "net_growth = delta + reclaimed recovers pre-reclaim gross "
            "growth; heartbeat missing/invalid => reclaimed UNKNOWN "
            "(null), never 0"),
        "overall": overall,
    }


def fmt(value):
    if value is None:
        return "UNKNOWN"
    if isinstance(value, float):
        return "%.1f" % value
    return str(value)


def render_report(diff, frames, frames_at, eth, eth_at):
    lines = [
        "# Disk growth SLO report",
        "",
        "window: %s -> %s (%.0fs%s); overall: %s" % (
            diff["before_sampled_at"], diff["after_sampled_at"],
            diff["window_seconds"],
            ", unreliable <60s" if diff["unreliable"] else "",
            diff["overall"]),
        "",
        "| 栏 | 值 | 来源/时刻 | verdict |",
        "|---|---|---|---|",
        "| frames | %s | %s | %s |" % (
            fmt(frames), frames_at or "no input",
            "UNKNOWN" if frames is None else "measured"),
        "| eth | %s | %s | %s |" % (
            ("%s MiB/min" % eth) if eth is not None else "UNKNOWN",
            eth_at or "no input",
            "UNKNOWN" if eth is None else "measured"),
    ]
    for name in SOURCES:
        e = diff["sources"][name]
        lines.append("| 增速 %s | delta=%s B, %s B/day | snapshot diff | %s |"
                     % (name, fmt(e["delta_bytes"]),
                        fmt(e["growth_bytes_per_day"]), e["verdict"]))
    t = diff["total"]
    lines.append("| 增速 total (excl. df) | delta=%s B, net=%s B, "
                 "reclaimed=%s B | snapshot diff + retention heartbeat | %s |"
                 % (fmt(t["delta_bytes"]), fmt(t["net_growth_bytes"]),
                    fmt(diff["reclaimed_bytes"]), diff["overall"]))
    lines.append("")
    lines.append("reclaimed 口径: " + diff["reclaimed_basis"])
    return "\n".join(lines) + "\n"


def load_json(path):
    with open(path) as fh:
        return json.load(fh)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("snapshot", help="write a JSON snapshot (read-only)")
    p.add_argument("--out", required=True)
    p.add_argument("--df-path", default="/")
    p.add_argument("--session-git")
    p.add_argument("--transcripts")
    p.add_argument("--executor-telemetry", action="append",
                   help="repeatable: active dir + segment dirs")
    p.add_argument("--bridge-db")
    p.add_argument("--docker-path")
    p.add_argument("--docker-inventory")
    p.add_argument("--now-epoch", type=float,
                   help="override sample time (tests/fixtures)")

    for name in ("diff", "report"):
        p = sub.add_parser(name)
        p.add_argument("before")
        p.add_argument("after")
        p.add_argument("--heartbeat",
                       help="retention heartbeat/summary JSON")
        p.add_argument("--policy", help="threshold policy JSON")
        if name == "diff":
            p.add_argument("--out", help="also write diff JSON here")
        else:
            p.add_argument("--frames", type=int)
            p.add_argument("--frames-at")
            p.add_argument("--eth-mib-min", type=float)
            p.add_argument("--eth-at")

    args = parser.parse_args(argv)
    if args.cmd == "snapshot":
        snap = take_snapshot(args)
        with open(args.out, "w") as fh:
            json.dump(snap, fh, indent=2, sort_keys=True)
            fh.write("\n")
        print(json.dumps({"out": args.out,
                          "sampled_at": snap["sampled_at"],
                          "sources": {k: v["status"] for k, v
                                      in snap["sources"].items()}}))
        return 0

    before, after = load_json(args.before), load_json(args.after)
    diff = diff_snapshots(before, after, load_thresholds(args.policy),
                          read_reclaimed(args.heartbeat))
    rc = {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}[diff["overall"]]
    if args.cmd == "diff":
        text = json.dumps(diff, indent=2, sort_keys=True)
        if args.out:
            with open(args.out, "w") as fh:
                fh.write(text + "\n")
        print(text)
    else:
        sys.stdout.write(render_report(
            diff, args.frames, args.frames_at,
            args.eth_mib_min, args.eth_at))
    return rc


if __name__ == "__main__":
    sys.exit(main())
