#!/usr/bin/env python3
"""Independent black-box acceptance for trunk shadow feeding.

Copies the two tables into a temp dir (originals never written, sha256
asserted before/after), runs evidence_audit + trunk_hook train (env-file
fixture ENABLED=1/MODE=shadow/REAL=1) + hold_check as subprocesses, and
asserts: originals unchanged, every pre-existing queue entry preserved
verbatim, exactly one namespaced shadow entry appended, task row blocked
(not ready), REAL stripped, verdict HOLD iff evidence incomplete.
This is package/isolation evidence only -- never a production true row.
"""
import argparse, hashlib, json, os, shutil, subprocess, sys, tempfile
from pathlib import Path
HERE = Path(__file__).resolve().parent

def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()

def run(cmd, env):
    p = subprocess.run(cmd, capture_output=True, text=True, env=env)
    return p.returncode, p.stdout, p.stderr

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--push-queue", required=True)
    ap.add_argument("--task-table", required=True)
    ap.add_argument("--states", default="queued")
    ap.add_argument("--out", help="write acceptance JSON here")
    a = ap.parse_args(argv)
    checks = []
    def chk(name, ok, detail=""):
        checks.append({"check": name, "ok": bool(ok), "detail": str(detail)[:300]})
    before = {a.push_queue: sha(a.push_queue), a.task_table: sha(a.task_table)}
    env = {k: v for k, v in os.environ.items() if not k.startswith("TRUNK_CALLER")}
    with tempfile.TemporaryDirectory(prefix="trunk-shadow-accept-") as d:
        d = Path(d)
        pq, tt = d / "push-queue.json", d / "task-table.json"
        shutil.copyfile(a.push_queue, pq); shutil.copyfile(a.task_table, tt)
        orig_queue = json.loads(pq.read_text())["queue"]
        (d / "trunk-caller.env").write_text(
            "TRUNK_CALLER_ENABLED=1\nTRUNK_CALLER_MODE=shadow\nTRUNK_CALLER_REAL=1\n")
        rc, out, err = run([sys.executable, str(HERE / "evidence_audit.py"),
                            "--push-queue", str(pq), "--task-table", str(tt),
                            "--states", a.states, "--out", str(d / "audit.json")], env)
        audit = json.loads((d / "audit.json").read_text())
        chk("audit_ran", rc in (0, 3), out + err)
        rc, out, err = run([sys.executable, str(HERE / "trunk_hook.py"), "train",
                            "--push-queue", str(pq), "--task-table", str(tt),
                            "--env-file", str(d / "trunk-caller.env"),
                            "--states", a.states], env)
        result = json.loads(out) if out.strip() else {}
        (d / "result.json").write_text(json.dumps(result, ensure_ascii=False))
        chk("hook_exit_matches_verdict",
            rc == {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}.get(result.get("verdict")), rc)
        chk("env_file_consumed_not_disabled",
            "caller_disabled" not in result.get("reasons", []), result.get("reasons"))
        chk("real_stripped", result.get("real_requested") is False)
        if audit["complete"] < audit["total"] or not audit["total"]:
            chk("incomplete_evidence_holds",
                (result.get("verdict"), result.get("action")) == ("UNKNOWN", "SHADOW_HOLD"),
                result.get("missing_evidence"))
        rc2, out2, err2 = run([sys.executable, str(HERE / "hold_check.py"),
                               "--result", str(d / "result.json")], env)
        chk("hold_check_ok", rc2 == 0, out2 + err2)
        new_queue = json.loads(pq.read_text())["queue"]
        chk("preexisting_queue_preserved_verbatim",
            new_queue[:len(orig_queue)] == orig_queue)
        chk("one_namespaced_shadow_entry_appended",
            len(new_queue) == len(orig_queue) + 1
            and str(new_queue[-1].get("包名", "")).startswith("trunk-shadow:train:")
            and new_queue[-1].get("状态") in ("shadow_pass", "shadow_fail", "shadow_hold"),
            new_queue[-1].get("包名") if new_queue else None)
        rows = [t for t in json.loads(tt.read_text())["tasks"]
                if str(t.get("id", "")).startswith("trunk-shadow:")]
        chk("task_row_blocked_not_ready",
            len(rows) == 1 and rows[0].get("状态") == "blocked", rows[:1])
        summary = {"audit_total": audit["total"], "audit_complete": audit["complete"],
                   "per_field": {k: f"{v['present']}/{v['total']}"
                                 for k, v in audit["per_field"].items()},
                   "verdict": result.get("verdict"), "action": result.get("action"),
                   "event_id": result.get("event_id"), "句柄": result.get("句柄"),
                   "missing_evidence_count": len(result.get("missing_evidence") or [])}
    chk("originals_unchanged",
        all(sha(p) == s for p, s in before.items()))
    out = {"ok": all(c["ok"] for c in checks), "checks": checks, **summary,
           "production_true_row": False,
           "note": "isolated copy feeding only; 包绿/隔离绿不算真行"}
    if a.out:
        Path(a.out).write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0 if out["ok"] else 3

if __name__ == "__main__":
    sys.exit(main())
