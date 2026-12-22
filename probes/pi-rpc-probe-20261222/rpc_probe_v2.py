#!/usr/bin/env python3
"""Bare pi --mode rpc probe: stopReason=length, set_model mid-session, get_state during long tool run.

v2: agent_settled matched only after the prompt mark; auto-retry disabled; model candidate
fallback; mid-stream get_state as supplementary evidence. Never prints credential values.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time

PI = os.environ.get("PI_BIN", "/usr/local/bin/pi")
OUT = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(OUT, "raw-rpc-v2.jsonl")
SUMMARY = os.path.join(OUT, "summary-v2.json")
ERRLOG = os.path.join(OUT, "stderr-v2.log")

SECRET_KEY = re.compile(r"(?i)^(api[_-]?key|apikey|authorization|bearer|password|secret|access[_-]?token|refresh[_-]?token|credential)$")
SECRET_VAL = re.compile(r"(?i)(sk-[A-Za-z0-9_\-]{8,}|bearer\s+[A-Za-z0-9._\-]{8,})")

CANDIDATES = os.environ.get(
    "PROBE_CANDIDATES",
    "gemini-3.5-flash-lite,laguna-xs-2.1,glm-4.5-flash,deepseek-v4.1-flash,nemotron-3.5-lightning",
).split(",")


def sanitize(obj):
    if isinstance(obj, dict):
        return {k: ("<redacted>" if SECRET_KEY.match(k) else sanitize(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize(v) for v in obj]
    if isinstance(obj, str):
        return SECRET_VAL.sub("<redacted>", obj)
    return obj


class Rpc:
    def __init__(self):
        args = [
            PI, "--mode", "rpc", "--no-session",
            "--no-extensions", "--no-skills", "--no-prompt-templates",
            "--no-context-files", "--no-mcp",
        ]
        self.cwd = os.path.join(OUT, "pi-cwd")
        os.makedirs(self.cwd, exist_ok=True)
        self.proc = subprocess.Popen(
            args, cwd=self.cwd,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0,
        )
        self.records = []
        self.cond = threading.Condition()
        self.sent = []
        self.stderr_lines = []
        self.raw = open(RAW, "wb")
        self._seq = 0
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self):
        for line in self.proc.stdout:
            ts = time.monotonic()
            self.raw.write(line)
            self.raw.flush()
            try:
                rec = json.loads(line)
            except Exception:
                rec = {"_unparsed": line.decode("utf-8", "replace")}
            with self.cond:
                self.records.append((ts, rec))
                self.cond.notify_all()

    def _read_stderr(self):
        for line in self.proc.stderr:
            with self.cond:
                self.stderr_lines.append(line.decode("utf-8", "replace").rstrip())
                self.cond.notify_all()

    def send(self, cmd):
        cmd = dict(cmd)
        self._seq += 1
        cmd.setdefault("id", "probe-%d" % self._seq)
        ts = time.monotonic()
        self.sent.append((ts, cmd))
        self.proc.stdin.write(json.dumps(cmd, ensure_ascii=False).encode() + b"\n")
        self.proc.stdin.flush()
        return cmd["id"]

    def mark(self):
        with self.cond:
            return len(self.records)

    def wait_since(self, idx, pred, timeout, desc):
        deadline = time.monotonic() + timeout
        with self.cond:
            while True:
                for i in range(idx, len(self.records)):
                    ts, rec = self.records[i]
                    if pred(rec):
                        return ts, rec
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("timeout waiting for %s" % desc)
                self.cond.wait(remaining)

    def response_since(self, idx, rid, timeout=120):
        return self.wait_since(idx, lambda r: r.get("type") == "response" and r.get("id") == rid,
                               timeout, "response %s" % rid)

    def response(self, rid, timeout=120):
        return self.response_since(0, rid, timeout)

    def since(self, idx):
        with self.cond:
            return list(self.records[idx:])

    def shutdown(self):
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            return self.proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            try:
                return self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                return self.proc.wait(timeout=15)


def assistant_message_end(recs):
    for ts, rec in recs:
        if rec.get("type") == "message_end" and isinstance(rec.get("message"), dict) \
                and rec["message"].get("role") == "assistant":
            return ts, rec["message"]
    return None, None


def assistant_view(msg):
    if not msg:
        return None
    keep = ("role", "provider", "model", "responseModel", "stopReason", "rawStopReason",
            "errorMessage", "usage", "content", "timestamp")
    return sanitize({k: msg.get(k) for k in keep if k in msg})


def run_prompt(rpc, message, wait_timeout, mid_stream_state=False):
    idx = rpc.mark()
    t0 = time.monotonic()
    rid = rpc.send({"type": "prompt", "message": message})
    out = {"prompt_command": {"type": "prompt", "message": message}}
    try:
        ts, resp = rpc.response_since(idx, rid, 60)
        out.update(accepted=resp.get("success"), accepted_data=sanitize(resp.get("data")),
                   accepted_ms=round((ts - t0) * 1000, 1), error=resp.get("error"))
    except TimeoutError as e:
        out["accepted_timeout"] = str(e)
        return out
    if mid_stream_state:
        try:
            s_idx = rpc.mark()
            t1 = time.monotonic()
            sid = rpc.send({"type": "get_state"})
            sts, sresp = rpc.response_since(s_idx, sid, 120)
            st = sresp.get("data") or {}
            out["get_state_mid_stream"] = {
                "latency_ms": round((sts - t1) * 1000, 1),
                "success": sresp.get("success"),
                "isStreaming": st.get("isStreaming"),
                "model_id": (st.get("model") or {}).get("id"),
            }
        except TimeoutError as e:
            out["get_state_mid_stream"] = {"timeout": str(e)}
    try:
        ts2, settled = rpc.wait_since(idx, lambda r: r.get("type") == "agent_settled",
                                     wait_timeout, "agent_settled")
        mts, msg = assistant_message_end(rpc.since(idx))
        out.update(settled_ms=round((ts2 - t0) * 1000, 1), aborted=settled.get("aborted"),
                   assistant=assistant_view(msg))
    except TimeoutError as e:
        out["settled_timeout"] = str(e)
        mts, msg = assistant_message_end(rpc.since(idx))
        out["assistant"] = assistant_view(msg)
    return out


def main():
    rpc = Rpc()
    summary = {
        "pi_version": subprocess.run([PI, "--version"], capture_output=True, text=True).stdout.strip(),
        "cwd": rpc.cwd,
        "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "candidates": CANDIDATES,
        "probes": {},
    }

    def note(name, obj):
        summary["probes"][name] = obj
        print("[probe] %s %s" % (name, json.dumps(obj, ensure_ascii=False)[:400]), flush=True)

    try:
        idx = rpc.mark()
        rid = rpc.send({"type": "set_auto_retry", "enabled": False})
        ts, resp = rpc.response_since(idx, rid, 30)
        note("set_auto_retry_false", {"command": {"type": "set_auto_retry", "enabled": False},
                                      "success": resp.get("success"), "data": sanitize(resp.get("data"))})

        # --- P0: get_state while idle (normal) ---
        idx = rpc.mark()
        t0 = time.monotonic()
        rid = rpc.send({"type": "get_state"})
        ts, resp = rpc.response_since(idx, rid, 30)
        note("get_state_idle", {"command": {"type": "get_state"},
                                "latency_ms": round((ts - t0) * 1000, 1),
                                "success": resp.get("success"), "data": sanitize(resp.get("data"))})

        # --- model inventory ---
        idx = rpc.mark()
        rid = rpc.send({"type": "get_available_models"})
        ts, resp = rpc.response_since(idx, rid, 30)
        models = (resp.get("data") or {}).get("models") or []
        note("available_models", {"count": len(models),
                                  "models": [{"id": m.get("id"), "provider": m.get("provider")} for m in models]})

        # --- P1: set_model mid-session + real call, candidate fallback ---
        p1 = {"attempts": []}
        working = None
        for cand in CANDIDATES:
            idx = rpc.mark()
            t0 = time.monotonic()
            rid = rpc.send({"type": "set_model", "provider": "gptload", "modelId": cand})
            ts, resp = rpc.response_since(idx, rid, 60)
            attempt = {"model": cand, "set_model_command": {"type": "set_model", "provider": "gptload",
                                                           "modelId": cand},
                       "set_model_success": resp.get("success"), "set_model_error": resp.get("error"),
                       "set_model_latency_ms": round((ts - t0) * 1000, 1),
                       "set_model_data": sanitize(resp.get("data"))}
            real = run_prompt(rpc, "Reply with exactly the token PROBE-MODEL-OK and nothing else.", 180)
            attempt["real_call"] = real
            asst = real.get("assistant") or {}
            ok = asst.get("stopReason") not in (None, "error", "aborted")
            attempt["call_ok"] = ok
            p1["attempts"].append(attempt)
            if ok:
                working = cand
                p1["working_model"] = cand
                p1["working_assistant"] = asst
                break
        note("set_model_mid_session", p1)

        # --- P2: get_state during a long bash tool run ---
        idx = rpc.mark()
        t0 = time.monotonic()
        bid = rpc.send({"type": "bash", "command": "sleep 30; echo LONG-BASH-DONE"})
        time.sleep(2.0)
        t1 = time.monotonic()
        sid = rpc.send({"type": "get_state"})
        p2 = {"command": {"type": "bash", "command": "sleep 30; echo LONG-BASH-DONE"}}
        try:
            ts, resp = rpc.response_since(idx, sid, 30)
            st = resp.get("data") or {}
            p2.update(get_state_latency_ms=round((ts - t1) * 1000, 1), get_state_success=resp.get("success"),
                      resolved_before_bash_finished=(ts - t0) < 30,
                      isStreaming=st.get("isStreaming"), model_id=(st.get("model") or {}).get("id"))
        except TimeoutError as e:
            p2.update(get_state_latency_ms=None, timeout=str(e), resolved_before_bash_finished=False)
        bts, bresp = rpc.response_since(idx, bid, 120)
        p2.update(bash_total_ms=round((bts - t0) * 1000, 1), bash_success=bresp.get("success"),
                  bash_exitCode=(bresp.get("data") or {}).get("exitCode"),
                  bash_output_tail=((bresp.get("data") or {}).get("output") or "")[-80:])
        note("get_state_during_long_bash", p2)

        # --- P3: stopReason length via constructed long output ---
        p3 = {"attempts": []}
        models_to_try = ([working] if working else []) + ["subq-savant-1.4-free"]
        for model in models_to_try:
            if not model:
                continue
            if working != model:
                idx = rpc.mark()
                rid = rpc.send({"type": "set_model", "provider": "gptload", "modelId": model})
                rpc.response_since(idx, rid, 60)
            for attempt_no in (1, 2):
                msg = ("Stress test. Output the decimal integers starting at 1 in increasing order, "
                       "separated by single spaces, with no other text and no line breaks. "
                       "Do not stop before 100000. Length is the goal; keep going.")
                if attempt_no == 2:
                    msg = ("Repeat the exact line 'probe-length-test-0123456789' 5000 times, one per line, "
                           "and nothing else. This is a context-length stress test; do not stop early.")
                real = run_prompt(rpc, msg, 600, mid_stream_state=True)
                asst = real.get("assistant") or {}
                p3["attempts"].append({"model": model, "attempt": attempt_no,
                                       "stopReason": asst.get("stopReason"),
                                       "rawStopReason": asst.get("rawStopReason"),
                                       "responseModel": asst.get("responseModel"),
                                       "provider": asst.get("provider"),
                                       "model_field": asst.get("model"),
                                       "usage": asst.get("usage"),
                                       "settled_ms": real.get("settled_ms"),
                                       "get_state_mid_stream": real.get("get_state_mid_stream"),
                                       "errorMessage": asst.get("errorMessage"),
                                       "output_chars": len(json.dumps(asst.get("content")))})
                if asst.get("stopReason") == "length":
                    break
            if any(a.get("stopReason") == "length" for a in p3["attempts"]):
                break
        note("stop_reason_length", p3)

    finally:
        rc = rpc.shutdown()
        summary["pi_exit_code"] = rc
        summary["stderr_tail"] = sanitize(rpc.stderr_lines[-40:])
        with open(SUMMARY, "w") as f:
            json.dump(sanitize(summary), f, indent=2, ensure_ascii=False)
        with open(ERRLOG, "w") as f:
            f.write("\n".join(sanitize(rpc.stderr_lines)) + "\n")
        print("[probe] pi exit rc=%s; summary=%s" % (rc, SUMMARY), flush=True)


if __name__ == "__main__":
    main()
