#!/usr/bin/env python3
"""Call sites for trunk_caller: train assembly + deploy completion.

keeper/merge invokes (single writer, ssh/beta lock holder only):
  python3 trunk_hook.py train --push-queue P --task-table T \
      [--env-file ~/.config/bridge/trunk-caller.env] [--states queued] \
      [--evidence E.json] [--event-id train-YYYYMMDD-HHMMSS-<suffix>]
  python3 trunk_hook.py deploy --deployed-sha SHA --signals S.json ...

- Env file is actually loaded (allowlist ENABLED/MODE only): the prod env
  file previously had no consumer, so shadow could never run. REAL is
  stripped from every source; MODE must be shadow (caller fail-closed).
- Event JSON goes to a private temp file (no fixed /tmp race), table
  sha256s are captured before judging and passed as CAS expectations, so
  a keeper write between read and writeback aborts instead of clobbering.
- No constant event_id: omitted -> caller generates train-<ts>-<input12>.
Exit mirrors caller: PASS 0 / FAIL 1 / UNKNOWN 3.
"""
import argparse, hashlib, json, os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ALLOW = ("TRUNK_CALLER_ENABLED", "TRUNK_CALLER_MODE")


def load_env_file(path, env):
    if not path:
        return env
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() in ALLOW:  # REAL / anything else never imported
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def sha256_file(path):
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except OSError:
        return None


def run_caller(kind, event, task_table, push_queue, env_file=None, expected=None):
    fd, ev = tempfile.mkstemp(prefix=f"trunk-hook-{kind}-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(event, f, ensure_ascii=False)
        env = load_env_file(env_file, dict(os.environ))
        env.pop("TRUNK_CALLER_REAL", None)  # REAL never on via hook
        cmd = [sys.executable, os.path.join(HERE, "trunk_caller.py"), kind,
               "--event", ev, "--task-table-out", task_table,
               "--push-queue-out", push_queue]
        for path, sha in (expected or {}).items():
            cmd += ["--expect-sha256", f"{path}={sha or 'null'}"]
        return subprocess.run(cmd, env=env).returncode
    finally:
        try:
            os.unlink(ev)
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="kind", required=True)
    for kind in ("train", "deploy"):
        p = sub.add_parser(kind)
        p.add_argument("--push-queue", required=True)
        p.add_argument("--task-table", required=True)
        p.add_argument("--event-id", default=None)
        p.add_argument("--env-file", default=None)
        p.add_argument("--repo", default="bridge")
        p.add_argument("--owner", default=None)
        p.add_argument("--deadline", default=None)
        if kind == "train":
            p.add_argument("--states", default="queued")
            p.add_argument("--evidence", default=None,
                           help="evidence overlay JSON (labelled simulated unless runner-true)")
            p.add_argument("--limit", type=int, default=0)
        else:
            p.add_argument("--deployed-sha", required=True)
            p.add_argument("--signals", required=True)
    a = ap.parse_args()
    expected = {a.task_table: sha256_file(a.task_table),
                a.push_queue: sha256_file(a.push_queue)}
    event = {"repo": a.repo, "owner": a.owner, "deadline": a.deadline}
    if a.event_id:
        event["event_id"] = a.event_id
    if a.kind == "train":
        event.update({"push_queue": json.load(open(a.push_queue)),
                      "task_table": json.load(open(a.task_table)),
                      "states": [s for s in a.states.split(",") if s],
                      "limit": a.limit})
        if a.evidence:
            event["evidence"] = json.load(open(a.evidence))
    else:
        event.update({"deployed_sha": a.deployed_sha,
                      "signals": json.load(open(a.signals))})
    return run_caller(a.kind, event, a.task_table, a.push_queue,
                      env_file=a.env_file, expected=expected)


if __name__ == "__main__":
    sys.exit(main())
