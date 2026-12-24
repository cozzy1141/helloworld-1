#!/usr/bin/env python3
"""Cred single-window wizard state machine (PLAN §0:30, pure logic).

States: idle -> manifest_issued -> awaiting_github -> code_received ->
key_stored -> install_pending -> installation_discovered -> canary ->
done / failed. `broker_enable` is an action event, legal only at or
after installation_discovered (broker must not enable before install).

evaluate(events) -> {verdict, rc, state, violations}
  PASS rc0: reached done with canary PASS and no violations.
  FAIL rc1: any violation (state mismatch, code replay/expired,
            plaintext key, early enable, done without canary PASS,
            illegal transition).
  UNKNOWN rc3: empty event stream.
  Incomplete (no violation, not done): verdict INCOMPLETE rc2.
"""
from __future__ import annotations

import json
import sys

# event type -> (allowed from states, resulting state or None = unchanged)
TRANSITIONS = {
    "manifest_issued": ({"idle"}, "manifest_issued"),
    "awaiting_github": ({"manifest_issued"}, "awaiting_github"),
    "code_received": ({"awaiting_github"}, "code_received"),
    "key_stored": ({"code_received"}, "key_stored"),
    "install_pending": ({"key_stored"}, "install_pending"),
    "installation_discovered": ({"install_pending"}, "installation_discovered"),
    "canary": ({"installation_discovered", "canary"}, "canary"),
    "done": ({"canary"}, "done"),
    "failed": (None, "failed"),  # legal from any non-terminal state
}
ENABLE_OK_STATES = {"installation_discovered", "canary", "done"}


def evaluate(events):
    if not events:
        return {"verdict": "UNKNOWN", "rc": 3, "state": "idle",
                "violations": ["empty event stream"]}
    state = "idle"
    violations = []
    issued_token = None
    seen_codes = set()
    canary_pass = False

    for ev in events:
        etype = ev.get("type")
        if "plaintext_key" in ev or "private_key" in ev:
            violations.append(
                f"plaintext key material in {etype} event; "
                "key must go straight into keystore ciphertext")
        if etype == "broker_enable":
            if state not in ENABLE_OK_STATES:
                violations.append(
                    f"broker enable before installation discovered (state={state})")
            continue
        if etype not in TRANSITIONS:
            violations.append(f"unknown event type {etype!r} in state {state}")
            continue
        allowed, nxt = TRANSITIONS[etype]
        if state in ("done", "failed"):
            violations.append(f"event {etype} after terminal state {state}")
            continue
        if allowed is not None and state not in allowed:
            # code replay surfaces here too (second code_received), but
            # name it precisely below before falling back to illegal.
            if etype == "code_received" and ev.get("code") in seen_codes:
                violations.append(f"code replay: code {ev.get('code')!r} reused")
            else:
                violations.append(
                    f"illegal transition {etype} from state {state}")
            continue
        if etype == "manifest_issued":
            issued_token = ev.get("state_token")
            if not issued_token:
                violations.append("manifest_issued without state_token")
        elif etype == "code_received":
            if issued_token is None or ev.get("state_token") != issued_token:
                violations.append("state token mismatch on code_received (CSRF guard)")
            code = ev.get("code")
            if code in seen_codes:
                violations.append(f"code replay: code {code!r} reused")
            seen_codes.add(code)
            exp, ts = ev.get("code_expires_at"), ev.get("ts")
            if exp is not None and ts is not None and ts > exp:
                violations.append("code expired before conversion")
        elif etype == "key_stored":
            if not ev.get("key_ref"):
                violations.append("key_stored without keystore key_ref")
        elif etype == "canary":
            canary_pass = ev.get("result") == "PASS"
        elif etype == "done":
            if not canary_pass:
                violations.append("done without canary PASS")
        state = nxt

    if violations:
        return {"verdict": "FAIL", "rc": 1, "state": state,
                "violations": violations}
    if state == "done":
        return {"verdict": "PASS", "rc": 0, "state": state, "violations": []}
    if state == "failed":
        return {"verdict": "FAIL", "rc": 1, "state": state,
                "violations": ["wizard reached failed state"]}
    return {"verdict": "INCOMPLETE", "rc": 2, "state": state,
            "violations": []}


def main(argv):
    events = json.load(sys.stdin) if len(argv) < 2 else json.load(open(argv[1]))
    result = evaluate(events)
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv))
