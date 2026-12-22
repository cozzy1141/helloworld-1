#!/usr/bin/env python3
"""Deterministic length probe: temporary agent-dir with maxTokens=48 forces provider finish_reason=length.

Bare pi --mode rpc against the normal gptload provider; only the output cap is test-constructed.
Reuses sanitizers from rpc_probe_v2. Credentials are copied to the temp agent dir, never printed.
"""
import json
import os
import subprocess
import threading
import time

import rpc_probe_v2 as base

OUT = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(OUT, "raw-length.jsonl")
SUMMARY = os.path.join(OUT, "summary-length.json")
AGENT_DIR = "/tmp/pi-probe-agent"


def main():
    args = [
        base.PI, "--mode", "rpc", "--no-session",
        "--agent-dir", AGENT_DIR,
        "--provider", "gptload", "--model", "gemini-3.5-flash-lite",
        "--no-extensions", "--no-skills", "--no-prompt-templates",
        "--no-context-files", "--no-mcp", "--no-tools",
    ]
    cwd = os.path.join(OUT, "pi-cwd")
    os.makedirs(cwd, exist_ok=True)
    proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, bufsize=0)
    summary = {"command_argv": args[:1] + ["<options>"], "agent_dir": AGENT_DIR,
               "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "probes": {}}
    records = []
    cond = threading.Condition()
    raw = open(RAW, "wb")

    def reader():
        for line in proc.stdout:
            ts = time.monotonic()
            raw.write(line)
            raw.flush()
            try:
                rec = json.loads(line)
            except Exception:
                rec = {"_unparsed": line.decode("utf-8", "replace")}
            with cond:
                records.append((ts, rec))
                cond.notify_all()

    threading.Thread(target=reader, daemon=True).start()
    seq = [0]

    def send(cmd):
        seq[0] += 1
        cmd = dict(cmd, id="len-%d" % seq[0])
        proc.stdin.write(json.dumps(cmd).encode() + b"\n")
        proc.stdin.flush()
        return cmd["id"], time.monotonic(), len(records)

    def wait(idx, pred, timeout, desc):
        deadline = time.monotonic() + timeout
        with cond:
            while True:
                for i in range(idx, len(records)):
                    ts, rec = records[i]
                    if pred(rec):
                        return ts, rec
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(desc)
                cond.wait(rem)

    def response(rid, idx, timeout=60):
        return wait(idx, lambda r: r.get("type") == "response" and r.get("id") == rid, timeout, rid)

    try:
        rid, t0, idx = send({"type": "get_state"})
        ts, resp = response(rid, idx)
        st = resp.get("data") or {}
        summary["probes"]["get_state_before"] = {
            "latency_ms": round((ts - t0) * 1000, 1), "success": resp.get("success"),
            "model": base.sanitize(st.get("model")), "thinkingLevel": st.get("thinkingLevel"),
            "isStreaming": st.get("isStreaming")}

        msg = ("Count upward from 1, one integer per line, and never stop. "
               "This is an output-length stress test.")
        rid, t0, idx = send({"type": "prompt", "message": msg})
        ts, resp = response(rid, idx)
        out = {"prompt_command": {"type": "prompt", "message": msg},
               "accepted": resp.get("success"), "accepted_data": base.sanitize(resp.get("data")),
               "accepted_ms": round((ts - t0) * 1000, 1)}
        try:
            ts2, settled = wait(idx, lambda r: r.get("type") == "agent_settled", 300, "agent_settled")
            mts, m = base.assistant_message_end(records[idx:])
            out.update(settled_ms=round((ts2 - t0) * 1000, 1), aborted=settled.get("aborted"),
                       assistant=base.assistant_view(m),
                       content_head=(json.dumps(m.get("content"))[:200] if m else None),
                       content_tail=(json.dumps(m.get("content"))[-200:] if m else None))
        except TimeoutError as e:
            out["timeout"] = str(e)
        summary["probes"]["length_probe"] = out
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass
        try:
            rc = proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            proc.terminate()
            rc = proc.wait(timeout=15)
        summary["pi_exit_code"] = rc
        err = proc.stderr.read().decode("utf-8", "replace").splitlines()[-20:]
        summary["stderr_tail"] = base.sanitize(err)
        with open(SUMMARY, "w") as f:
            json.dump(base.sanitize(summary), f, indent=2, ensure_ascii=False)
        print("[length-probe] pi exit rc=%s; summary=%s" % (rc, SUMMARY), flush=True)
        print(json.dumps(summary["probes"]["length_probe"].get("assistant", {}), ensure_ascii=False)[:500],
              flush=True)


if __name__ == "__main__":
    main()
