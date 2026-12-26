#!/usr/bin/env python3
"""Keeper/deploy auto-call hook for trunk caller. Default OFF (shadow opt-in).
Call points: keeper train assembly -> `trunk_hook.py train <event.json>`;
deploy completion -> `trunk_hook.py deploy <event.json>`.
Rollback: unset TRUNK_CALLER_ENABLED (or =0). Never executes git/FF/deploy."""
import json, os, subprocess, sys
CALLER = os.environ.get("TRUNK_CALLER_PATH", os.path.join(os.path.dirname(os.path.abspath(__file__)), "trunk_caller.py"))
def enabled(env): return env.get("TRUNK_CALLER_ENABLED","").strip().lower() in ("1","true","yes","on")
def main(argv):
    if len(argv)!=3 or argv[1] not in ("train","deploy"):
        print(json.dumps({"verdict":"UNKNOWN","reason":"usage: trunk_hook.py train|deploy <event.json>"})); return 2
    if not enabled(os.environ):
        print(json.dumps({"verdict":"UNKNOWN","action":"HOOK_DISABLED","mode":os.environ.get("TRUNK_CALLER_MODE","shadow"),"note":"default off; set TRUNK_CALLER_ENABLED=1 TRUNK_CALLER_MODE=shadow"})); return 0
    if os.environ.get("TRUNK_CALLER_MODE","shadow")!="shadow":
        print(json.dumps({"verdict":"UNKNOWN","action":"HOOK_HOLD","reason":"only shadow mode wired"})); return 3
    r=subprocess.run([sys.executable,CALLER,argv[1],argv[2]],capture_output=True,text=True)
    sys.stdout.write(r.stdout); sys.stderr.write(r.stderr); return r.returncode
if __name__=="__main__": sys.exit(main(sys.argv))
