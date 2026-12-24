#!/usr/bin/env python3
"""U2 gate suite: one aggregate rc over all U2 judge gates.

Convention (verified against the packages):
- mode "stdin":     evidence JSON piped to the gate's stdin
                    (slo/broker-invariant/cred-bytes/folder/sla-shadow/
                     three-rates/task-sm/transition/artifact/wsync/
                     cred-window/tunnel)
- mode "argv_file": evidence path passed as argv[1] (shadow-exit, trace)
- mode "none":      library-only, no CLI (parked) -> NO_CLI, counts UNKNOWN

Evidence dir holds one <gate>.json per gate. Missing file -> NO_EVIDENCE.
Gate crash/timeout/unexpected rc -> UNKNOWN (isolated, suite never crashes).
Aggregate severity: FAIL(1) > UNKNOWN(3) > WARN(2) > PASS(0);
NO_EVIDENCE/NO_CLI count as UNKNOWN. Missing evidence never passes.

Usage: gate_suite.py <evidence_dir> [--only name,name] [--timeout s]
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HF = Path(__file__).resolve().parent.parent  # hidden_files/

def _g(name, pkg, module, mode="stdin"):
    return {"name": name, "module": str(HF / pkg / module),
            "mode": mode, "evidence": f"{name}.json"}

REGISTRY = [
    _g("shadow-exit", "u2-section0-20261225-0303", "shadow_exit_gate.py", "argv_file"),
    _g("slo", "u2-slo-gate-20261225-0340", "slo_gate.py"),
    _g("broker-invariant", "u2-broker-invariant-20261225-0425", "broker_invariant_gate.py"),
    _g("cred-bytes", "u2-cred-bytes-20261225-0355", "cred_bytes_report.py"),
    _g("folder-breaker", "u2-folder-breaker-20261225-0440", "folder_breaker.py"),
    _g("trace", "u2-trace-gate-20261225-0440", "trace_gate.py", "argv_file"),
    _g("sla-shadow", "u2-sla-shadow-20261225-0455", "sla_shadow_gate.py"),
    _g("three-rates", "u2-three-rates-20261225-0455", "three_rates_gate.py"),
    _g("task-sm", "u2-task-sm-20261225-0510", "task_sm.py"),
    _g("transition", "u2-transition-kernel-20261225-0510", "transition_kernel.py"),
    _g("artifact-sha", "u2-artifact-sha-20261225-0525", "artifact_sha_gate.py"),
    _g("wsync", "u2-wsync-gate-20261225-0525", "wsync_gate.py"),
    _g("cred-window", "u2-cred-window-20261225-0540", "cred_window.py"),
    _g("tunnel", "u2-tunnel-gate-20261225-0540", "tunnel_gate.py"),
    _g("parked", "u2-parked-20261225-0410", "parked.py", "none"),
]

RC_VERDICT = {0: "PASS", 1: "FAIL", 2: "WARN", 3: "UNKNOWN"}
SEVERITY = {"FAIL": 3, "UNKNOWN": 2, "NO_EVIDENCE": 2, "NO_CLI": 2,
            "WARN": 1, "PASS": 0}
VERDICT_RC = {3: 1, 2: 3, 1: 2, 0: 0}


def run_gate(entry, evidence_dir: Path, timeout=10) -> dict:
    base = {"name": entry["name"], "evidence": entry["evidence"]}
    if entry["mode"] == "none":
        return {**base, "verdict": "NO_CLI", "rc": 3,
                "detail": "library-only gate, no CLI"}
    ev = Path(evidence_dir) / entry["evidence"]
    if not ev.exists():
        return {**base, "verdict": "NO_EVIDENCE", "rc": 3,
                "detail": f"missing {ev.name}"}
    if not Path(entry["module"]).exists():
        return {**base, "verdict": "UNKNOWN", "rc": 3,
                "detail": "gate module missing"}
    cmd = [sys.executable, entry["module"]]
    stdin_data = None
    if entry["mode"] == "argv_file":
        cmd.append(str(ev))
    else:
        stdin_data = ev.read_bytes()
    try:
        proc = subprocess.run(cmd, input=stdin_data, capture_output=True,
                              timeout=timeout)
    except subprocess.TimeoutExpired:
        return {**base, "verdict": "UNKNOWN", "rc": 3,
                "detail": f"timeout {timeout}s"}
    except OSError as exc:
        return {**base, "verdict": "UNKNOWN", "rc": 3, "detail": str(exc)}
    verdict = RC_VERDICT.get(proc.returncode)
    # A crashed gate exits 1 like FAIL; real verdicts print JSON on stdout.
    try:
        json.loads(proc.stdout.decode(errors="replace").strip() or "null")
        stdout_is_json = proc.stdout.strip() != b""
    except ValueError:
        stdout_is_json = False
    if verdict is None or not stdout_is_json:
        tail = proc.stderr.decode(errors="replace").strip().splitlines()
        return {**base, "verdict": "UNKNOWN", "rc": 3,
                "detail": f"gate rc={proc.returncode} "
                          f"{tail[-1] if tail else ''}"[:200]}
    return {**base, "verdict": verdict, "rc": proc.returncode,
            "detail": proc.stdout.decode(errors="replace").strip()[:200]}


def run_suite(registry, evidence_dir, timeout=10):
    gates = [run_gate(e, Path(evidence_dir), timeout) for e in registry]
    worst = max((SEVERITY[g["verdict"]] for g in gates), default=2)
    rc = VERDICT_RC[worst]
    counts = {}
    for g in gates:
        counts[g["verdict"]] = counts.get(g["verdict"], 0) + 1
    return {"gates": gates, "counts": counts, "rc": rc}, rc


def main(argv):
    if len(argv) < 2:
        print("usage: gate_suite.py <evidence_dir> [--only a,b] "
              "[--timeout s]", file=sys.stderr)
        return 3
    registry, timeout = REGISTRY, 10
    if "--only" in argv:
        names = set(argv[argv.index("--only") + 1].split(","))
        registry = [e for e in registry if e["name"] in names]
    if "--timeout" in argv:
        timeout = int(argv[argv.index("--timeout") + 1])
    out, rc = run_suite(registry, argv[1], timeout)
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
