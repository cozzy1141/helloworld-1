#!/usr/bin/python3
"""Read-only validator for the retention surface manifest.

The manifest is data: it registers the five legacy hand-installed retention
cron surfaces plus the unified retention watermark/exit/owner facts.  This
checker never installs, removes or edits a cron/systemd unit; it only proves
that the manifest still matches the repo's schedule sources and the single
policy file.

Exit codes: 0 = manifest matches, 2 = mismatch/missing manifest.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
DEFAULT_MANIFEST = os.path.join(HERE, "retention-surface-manifest.json")
DEFAULT_POLICY = os.path.join(HERE, "disk-retention-policy.json")
DEFAULT_CONVERGE = os.path.join(HERE, "retention-converge.sh")
SCHEMA = "bridge-retention-surface-manifest/v1"
ENV_LINE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
CRON_NAME_RE = re.compile(r"bridge-[a-z0-9-]+")


class CheckError(Exception):
    pass


def load_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except OSError as exc:
        raise CheckError("cannot read %s: %s" % (path, exc))
    except ValueError as exc:
        raise CheckError("invalid JSON in %s: %s" % (path, exc))


def converge_cron_names(path):
    """Return the five cron.d basenames named by retention-converge.sh."""
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError as exc:
        raise CheckError("cannot read %s: %s" % (path, exc))
    for line in lines:
        stripped = line.strip()
        if not stripped.startswith("CRONS="):
            continue
        names = CRON_NAME_RE.findall(stripped)
        # The CRONS assignment is a single line of five cron.d writers.
        if len(names) != 5:
            raise CheckError(
                "retention-converge.sh CRONS line has %d names, expected 5: %r"
                % (len(names), names))
        return names
    raise CheckError("retention-converge.sh has no CRONS assignment")


def active_schedule_lines(path):
    """Non-comment, non-environment lines that cron would actually schedule."""
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError as exc:
        raise CheckError("cannot read cron source %s: %s" % (path, exc))
    active = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if ENV_LINE_RE.match(stripped):
            continue
        active.append(stripped)
    return active


def require(cond, message):
    if not cond:
        raise CheckError(message)


def check(manifest_path, policy_path, converge_path):
    manifest = load_json(manifest_path)
    policy = load_json(policy_path)
    names = converge_cron_names(converge_path)

    require(manifest.get("schema") == SCHEMA,
            "manifest schema is %r, expected %r"
            % (manifest.get("schema"), SCHEMA))
    require(manifest.get("repo") == "bridge", "manifest repo must be bridge")
    require(manifest.get("changes_live_cron_behavior") is False,
            "manifest must declare changes_live_cron_behavior=false")

    owner = manifest.get("owner") or {}
    shadow = policy.get("shadow") or {}
    require(owner.get("primary") == shadow.get("owner"),
            "manifest owner.primary does not match policy shadow.owner")

    watermark = manifest.get("watermark") or {}
    policy_watermark = policy.get("watermark") or {}
    for key in ("low_below_gib", "critical_below_gib"):
        require(watermark.get(key) == policy_watermark.get(key),
                "manifest watermark.%s=%r does not match policy %r"
                % (key, watermark.get(key), policy_watermark.get(key)))
    require(bool(watermark.get("mode")),
            "manifest watermark.mode is required")

    exit_doc = manifest.get("exit") or {}
    require(exit_doc.get("hard_date") == shadow.get("exit_date"),
            "manifest exit.hard_date=%r does not match policy shadow.exit_date=%r"
            % (exit_doc.get("hard_date"), shadow.get("exit_date")))
    for key in ("review_date", "managed_schedule_removal", "rollback",
                "keeper_condition"):
        require(bool(exit_doc.get(key)),
                "manifest exit.%s is required" % key)

    apply_gate = manifest.get("apply_gate") or {}
    policy_gate = policy.get("apply_gate") or {}
    require(apply_gate.get("ack") == policy_gate.get("ack"),
            "manifest apply_gate.ack does not match policy apply_gate.ack")
    require(apply_gate.get("env") == policy_gate.get("ack_env"),
            "manifest apply_gate.env does not match policy apply_gate.ack_env")

    entries = manifest.get("legacy_hand_crons")
    require(isinstance(entries, list) and len(entries) == 5,
            "manifest legacy_hand_crons must contain exactly 5 entries")
    by_name = {}
    for entry in entries:
        name = entry.get("name")
        require(isinstance(name, str) and name, "entry name is required")
        require(name not in by_name, "duplicate entry %s" % name)
        by_name[name] = entry
    require(sorted(by_name) == sorted(names),
            "manifest entries %r do not match retention-converge.sh %r"
            % (sorted(by_name), sorted(names)))

    for name in names:
        entry = by_name[name]
        for key in ("installed_path", "repo_source", "owner",
                    "watermark_role", "exit", "control_plane_state"):
            require(isinstance(entry.get(key), str) and entry.get(key),
                    "%s.%s is required" % (name, key))
        require(entry["installed_path"] == "/etc/cron.d/" + name,
                "%s installed_path must be /etc/cron.d/%s"
                % (name, name))
        source = os.path.join(REPO_ROOT, entry["repo_source"])
        require(os.path.isfile(source),
                "%s repo_source does not exist: %s"
                % (name, entry["repo_source"]))
        active = active_schedule_lines(source)
        require(entry.get("repo_active_schedule_lines") == len(active),
                "%s repo_active_schedule_lines=%r, actual %d"
                % (name, entry.get("repo_active_schedule_lines"), len(active)))
        for line in active:
            require("--apply" not in line,
                    "%s has an active destructive --apply line: %s"
                    % (name, line))
        require(entry.get("destructive_apply") is False,
                "%s must declare destructive_apply=false" % name)

    return {
        "schema": SCHEMA,
        "manifest": os.path.relpath(manifest_path, HERE),
        "legacy_hand_crons": len(entries),
        "converge_names": names,
        "watermark": {
            "low_below_gib": watermark["low_below_gib"],
            "critical_below_gib": watermark["critical_below_gib"],
            "mode": watermark["mode"],
        },
        "exit": {
            "hard_date": exit_doc["hard_date"],
            "review_date": exit_doc["review_date"],
        },
        "owner": owner["primary"],
        "changes_live_cron_behavior": False,
        "result": "PASS",
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", default=DEFAULT_MANIFEST)
    parser.add_argument("--policy", default=DEFAULT_POLICY)
    parser.add_argument("--converge", default=DEFAULT_CONVERGE)
    parser.add_argument("--json", action="store_true",
                        help="print the checked summary as JSON")
    args = parser.parse_args(argv)
    try:
        summary = check(args.manifest, args.policy, args.converge)
    except CheckError as exc:
        print("retention-surface-check: FAIL: %s" % exc, file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(summary, sort_keys=True))
    else:
        print("retention-surface-check: PASS")
        print("  manifest: %s" % summary["manifest"])
        print("  legacy hand crons: %d (%s)"
              % (summary["legacy_hand_crons"],
                 ", ".join(summary["converge_names"])))
        print("  watermark: low<%.1fGiB critical<%.1fGiB (%s)"
              % (summary["watermark"]["low_below_gib"],
                 summary["watermark"]["critical_below_gib"],
                 summary["watermark"]["mode"]))
        print("  exit: hard=%s review=%s"
              % (summary["exit"]["hard_date"],
                 summary["exit"]["review_date"]))
        print("  owner: %s" % summary["owner"])
        print("  changes_live_cron_behavior: false")
    return 0


if __name__ == "__main__":
    sys.exit(main())
