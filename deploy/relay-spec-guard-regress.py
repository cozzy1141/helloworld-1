#!/usr/bin/env python3
"""Bad-spec injection regression + baseline/candidate bilateral reconciliation.

Runs entirely against a fake docker/curl shim; it never touches a real daemon.
No timed waits, no repeated attempts, no omitted cases, no relaxed assertions.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
GUARD = ROOT / "deploy" / "relay-spec-guard.py"
SPEC = ROOT / "deploy" / "watchdog" / "canonical" / "relay-rebuild-spec.json"

FAKE_DOCKER = r'''#!/bin/sh
set -eu
TMP="__TMP__"
STATE="$TMP/state.json"
CMD="${1:-}"
case "$CMD" in
  inspect)
    [ "${2:-}" = "bridge-relay" ] || { echo "unexpected inspect target: ${2:-}" >&2; exit 90; }
    /bin/cat "$STATE"
    /bin/cat "$TMP/inspect_rc" 2>/dev/null || true
    ;;
  ps)
    /bin/echo "fake-ps-bridge-relay"
    ;;
  rm)
    [ "${2:-}" = "-f" ] && [ "${3:-}" = "bridge-relay" ] || { echo "unexpected rm" >&2; exit 90; }
    /bin/echo '{"Config":{},"HostConfig":{},"Image":"","_exists":false,"_inspect_rc":1}' > "$STATE"
    ;;
  run)
    shift
    /bin/echo "$@" >> "$TMP/run-args.txt"
    user=""; home=""; envs=""; network=""; restart=""; init=false; entrypoint=""; image=""; cmd=""; compose=false
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --user) user="$2"; shift 2 ;;
        --network) network="$2"; shift 2 ;;
        --restart) restart="$2"; shift 2 ;;
        --init) init=true; shift ;;
        --entrypoint) entrypoint="$2"; shift 2 ;;
        -e) case "$2" in HOME=*) home="${2#HOME=}" ;; esac; envs="$envs${envs:+|}$2"; shift 2 ;;
        -v|--health-cmd|--health-interval|--health-timeout|--health-retries|--health-start-period|--tmpfs|--cap-drop|--security-opt|--pids-limit|--stop-timeout) shift 2 ;;
        -d|--read-only) shift ;;
        --name) shift 2 ;;
        *) if [ -z "$image" ]; then image="$1"; else cmd="$cmd $1"; fi; shift ;;
      esac
    done
    /usr/bin/python3 - "$STATE" "$user" "$home" "$envs" "$network" "$restart" "$init" "$entrypoint" "$image" "$cmd" <<'PY'
import json, sys
p, user, home, envs, network, restart, init, entrypoint, image, cmd = sys.argv[1:]
doc = {
  "Config": {
    "User": user,
    "Env": [e for e in envs.split("|") if e],
    "Entrypoint": [entrypoint],
    "Cmd": cmd.split(),
    "Labels": {},
    "Healthcheck": {"Test": ["CMD", "/usr/local/bin/healthcheck"]},
    "Image": image,
  },
  "HostConfig": {
    "NetworkMode": network,
    "RestartPolicy": {"Name": restart},
    "Init": init == "true",
    "ReadonlyRootfs": True,
    "PidsLimit": 256,
    "StopTimeout": 15,
    "Binds": [
      "/home/collin/.config/bridge:/home/bridge/.config/bridge:ro",
      "/home/collin/.local/state/bridge:/home/bridge/.local/state/bridge:rw",
    ],
    "Tmpfs": ["/tmp"],
    "CapDrop": ["ALL"],
    "SecurityOpt": ["no-new-privileges:true"],
  },
  "Image": image,
  "_exists": True,
  "_inspect_rc": 0,
}
open(p, "w").write(json.dumps(doc))
PY
    ;;
  exec)
    [ "${2:-}" = "bridge-relay" ] || exit 90
    /usr/bin/python3 - "$STATE" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
env = dict(e.split("=", 1) for e in doc["Config"]["Env"] if "=" in e)
if doc["Config"].get("User") != "1000:1000":
    print("UID=" + str(doc["Config"].get("User")) + " want=1000")
    raise SystemExit(2)
if env.get("HOME") != "/home/bridge":
    print("HOME=" + repr(env.get("HOME")) + " want=/home/bridge")
    raise SystemExit(3)
if not doc.get("_token_ok", True):
    print("token_file under /home/bridge/.config/bridge not readable")
    raise SystemExit(4)
print("UID=1000 HOME=/home/bridge token_file=OK")
PY
    ;;
  *) echo "unsupported fake docker cmd: $CMD" >&2; exit 90 ;;
esac
'''

FAKE_CURL = r'''#!/bin/sh
set -eu
TMP="__TMP__"
/bin/echo "$*" >> "$TMP/curl-args.txt"
code=$(/bin/cat "$TMP/curl_mode" 2>/dev/null || /bin/echo 200)
/bin/echo "$code"
[ "$code" = "200" ]
'''


def write_text(path: Path, text: str, mode: int = 0o644) -> None:
    path.write_text(text, encoding="utf-8")
    path.chmod(mode)


def good_state() -> dict[str, Any]:
    return {
        "Config": {
            "User": "1000:1000",
            "Env": ["HOME=/home/bridge", "RELAY_HEALTH_PORTS=18881"],
            "Entrypoint": ["/usr/local/bin/entrypoint"],
            "Cmd": ["relay"],
            "Labels": {},
            "Healthcheck": {"Test": ["CMD", "/usr/local/bin/healthcheck"]},
            "Image": "ghcr.io/stickland1101/bridge-relay:latest",
        },
        "HostConfig": {
            "NetworkMode": "host",
            "RestartPolicy": {"Name": "unless-stopped"},
            "Init": True,
            "ReadonlyRootfs": True,
            "PidsLimit": 256,
            "StopTimeout": 15,
            "Binds": [
                "/home/collin/.config/bridge:/home/bridge/.config/bridge:ro",
                "/home/collin/.local/state/bridge:/home/bridge/.local/state/bridge:rw",
            ],
            "Tmpfs": ["/tmp"],
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges:true"],
        },
        "Image": "ghcr.io/stickland1101/bridge-relay:latest",
        "_exists": True,
        "_inspect_rc": 0,
        "_token_ok": True,
    }


def drift_state() -> dict[str, Any]:
    doc = good_state()
    # Reproduces the known bad rebuild shape: root, no HOME, compose-managed labels.
    doc["Config"]["User"] = "root"
    doc["Config"]["Env"] = ["RELAY_HEALTH_PORTS=19000,19001"]
    doc["Config"]["Labels"] = {
        "com.docker.compose.project": "bridge",
        "com.docker.compose.service": "relay",
    }
    doc["Config"]["Entrypoint"] = ["/usr/local/bin/bridge"]
    doc["Config"]["Cmd"] = ["control"]
    doc["HostConfig"]["NetworkMode"] = "bridge"
    doc["HostConfig"]["RestartPolicy"]["Name"] = "no"
    doc["HostConfig"]["Init"] = False
    doc["Config"]["Image"] = "bridge-relay:local"
    doc["Image"] = "bridge-relay:local"
    return doc


def set_state(tmp: Path, state: dict[str, Any]) -> None:
    (tmp / "state.json").write_text(json.dumps(state), encoding="utf-8")
    rc_file = tmp / "inspect_rc"
    if rc_file.exists():
        rc_file.unlink()


def guard_env(tmp: Path, spec_override: Path | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env.update({
        "RELAY_SPEC_GUARD_DOCKER": str(tmp / "docker"),
        "RELAY_SPEC_GUARD_CURL": str(tmp / "curl"),
        "RELAY_SPEC_GUARD_TEST_MODE": "1",
    })
    if spec_override is not None:
        env["RELAY_SPEC_GUARD_SPEC_OVERRIDE"] = str(spec_override)
    else:
        env.pop("RELAY_SPEC_GUARD_SPEC_OVERRIDE", None)
    return env


def invoke_guard(tmp: Path, mode: str, spec_override: Path | None = None,
                 extra: list[str] | None = None) -> tuple[int, str, str]:
    cmd = [sys.executable, str(GUARD), mode]
    if spec_override is not None:
        cmd += ["--spec", str(spec_override)]
    cmd += ["--evidence-dir", str(tmp / "evidence")]
    cmd += extra or []
    return subprocess.run(cmd, text=True, capture_output=True, env=guard_env(tmp, spec_override), check=False).returncode, "", ""


def capture_guard(tmp: Path, mode: str, spec_override: Path | None = None,
                  extra: list[str] | None = None,
                  manual: bool = False) -> tuple[int, str, str]:
    cmd = [sys.executable, str(GUARD), mode]
    if spec_override is not None:
        cmd += ["--spec", str(spec_override)]
    cmd += ["--evidence-dir", str(tmp / "evidence")]
    cmd += extra or []
    env = guard_env(tmp, spec_override)
    if manual:
        env["RELAY_SPEC_GUARD_MANUAL_BYPASS"] = "1"
    proc = subprocess.run(cmd, text=True, capture_output=True, env=env, check=False)
    return proc.returncode, proc.stdout, proc.stderr


def mutated_spec(tmp: Path, name: str, mutate, prefix: str = "bad") -> Path:
    data = json.loads(SPEC.read_text(encoding="utf-8"))
    mutate(data)
    path = tmp / f"{prefix}-{name}.json"
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return path


def inject_missing_home(d: dict[str, Any]) -> None:
    d["env"].pop("HOME", None)


def inject_root_user(d: dict[str, Any]) -> None:
    d["runtime"]["user"] = "0:0"


def inject_compose_path(d: dict[str, Any]) -> None:
    d["build_source"] = "compose"
    d["compose_file"] = "compose.relay.yml"


def inject_agent_url_without_port(d: dict[str, Any]) -> None:
    """默认端口集只有 18881，却多探一个 18880（agent 组未声明）。"""
    d["probes"]["health_urls"].append("http://127.0.0.1:18880/v1/health")


def inject_agent_only_port(d: dict[str, Any]) -> None:
    """18880 单端口既非默认 colab-only，也非完整的 agent 恢复组合。"""
    d["env"]["RELAY_HEALTH_PORTS"] = "18880"
    d["probes"]["health_urls"] = ["http://127.0.0.1:18880/v1/health"]


def enable_agent_group(d: dict[str, Any]) -> None:
    """显式恢复 agent 组：ports 与 health_urls 同时改回 18880,18881。"""
    d["env"]["RELAY_HEALTH_PORTS"] = "18880,18881"
    d["probes"]["health_urls"] = ["http://127.0.0.1:18880/v1/health",
                                  "http://127.0.0.1:18881/v1/health"]


def legacy_accepts(_spec: dict[str, Any]) -> bool:
    """Baseline behavior: pre-guard ad-hoc path never rejected a spec."""
    return True


def line(label: str, ok: bool, detail: str = "") -> None:
    print(f"[{'PASS' if ok else 'FAIL'}] {label}{(' :: ' + detail) if detail else ''}")
    if not ok:
        raise AssertionError(label)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="relay-spec-guard-regress-"))
    write_text(tmp / "docker", FAKE_DOCKER.replace("__TMP__", str(tmp)), 0o755)
    write_text(tmp / "curl", FAKE_CURL.replace("__TMP__", str(tmp)), 0o755)
    (tmp / "curl_mode").write_text("200", encoding="utf-8")
    run_args = tmp / "run-args.txt"
    curl_args = tmp / "curl-args.txt"
    evidence = tmp / "evidence"

    cases = [
        ("missing_HOME", inject_missing_home, "env.HOME"),
        ("user_root", inject_root_user, "runtime.user"),
        ("compose_path", inject_compose_path, "compose"),
        ("agent_url_without_port", inject_agent_url_without_port, "probes.health_urls"),
        ("agent_only_port", inject_agent_only_port, "env.RELAY_HEALTH_PORTS"),
    ]

    bilateral_baseline_fail: set[str] = set()
    bilateral_candidate_fail: set[str] = set()

    print("=== BAD-SPEC INJECTION ===")
    for name, mutate, needle in cases:
        spec_path = mutated_spec(tmp, name, mutate)
        baseline_accepts = legacy_accepts(json.loads(spec_path.read_text(encoding="utf-8")))
        baseline_ok = not baseline_accepts
        rc, stdout, stderr = capture_guard(tmp, "plan", spec_override=spec_path)
        candidate_ok = rc != 0
        combined = stdout + stderr
        line(f"candidate rejects {name}", candidate_ok and needle in combined,
             f"baseline_rc={0 if baseline_ok else 1} candidate_rc={rc}")
        print(f"BILATERAL case={name} baseline_rc={0 if baseline_ok else 1} candidate_rc={rc}")
        if not baseline_ok:
            bilateral_baseline_fail.add(name)
        if not candidate_ok:
            bilateral_candidate_fail.add(name)

    print("=== DRIFT SELF-HEAL ===")
    set_state(tmp, drift_state())
    rc, stdout, stderr = capture_guard(tmp, "guard")
    snapshots = sorted(evidence.glob("*-bridge-relay-inspect.json")) if evidence.exists() else []
    run_count = len(run_args.read_text(encoding="utf-8").splitlines()) if run_args.exists() else 0
    line("drift guard self-heals", rc == 0, f"rc={rc} stderr={stderr.strip()[:160]}")
    line("old inspect snapshot retained", bool(snapshots), f"snapshots={[p.name for p in snapshots]}")
    line("canonical docker run issued once", run_count == 1, f"run_count={run_count}")
    line("compose path absent from run args",
         run_args.exists() and "compose.relay.yml" not in run_args.read_text(encoding="utf-8"))

    print("=== NO-DRIFT PATH ===")
    if run_args.exists():
        run_args.unlink()
    set_state(tmp, good_state())
    rc, stdout, stderr = capture_guard(tmp, "guard")
    run_count = len(run_args.read_text(encoding="utf-8").splitlines()) if run_args.exists() else 0
    line("good container passes guard", rc == 0, f"rc={rc}")
    line("good container not rebuilt", run_count == 0, f"run_count={run_count}")

    print("=== PROBE FAILURE (EACH PORT PROBED ONCE) ===")
    if curl_args.exists():
        curl_args.unlink()
    (tmp / "curl_mode").write_text("500", encoding="utf-8")
    set_state(tmp, good_state())
    rc, stdout, stderr = capture_guard(tmp, "guard")
    curl_count = len(curl_args.read_text(encoding="utf-8").splitlines()) if curl_args.exists() else 0
    line("probe failure is fatal", rc != 0, f"rc={rc}")
    line("default health set probed once (18881 only)", curl_count == 1, f"curl_calls={curl_count}")
    line("default spec does not expect agent port",
         not any("18880" in ln for ln in curl_args.read_text(encoding="utf-8").splitlines())
         if curl_args.exists() else False)

    print("=== AGENT GROUP EXPLICIT RE-ENABLE ===")
    enabled_spec = mutated_spec(tmp, "agent_enabled", enable_agent_group, prefix="spec")
    rc, stdout, stderr = capture_guard(tmp, "plan", spec_override=enabled_spec)
    line("agent-enabled spec accepted", rc == 0 and "RELAY_HEALTH_PORTS=18880,18881" in stdout,
         f"rc={rc}")
    (tmp / "curl_mode").write_text("200", encoding="utf-8")
    set_state(tmp, good_state())
    if curl_args.exists():
        curl_args.unlink()
    rc, stdout, stderr = capture_guard(tmp, "probe", spec_override=enabled_spec)
    curl_count = len(curl_args.read_text(encoding="utf-8").splitlines()) if curl_args.exists() else 0
    curls = curl_args.read_text(encoding="utf-8") if curl_args.exists() else ""
    line("agent-enabled probe checks both ports",
         rc == 0 and curl_count == 2 and "18880" in curls and "18881" in curls,
         f"rc={rc} curl_calls={curl_count}")

    print("=== MANUAL BYPASS MARKER ===")
    rc_no, _, err_no = capture_guard(tmp, "manual-plan")
    rc_yes, out_yes, err_yes = capture_guard(
        tmp, "manual-plan", extra=["--manual-bypass", "OPS-20261211-TEST"], manual=True
    )
    line("manual fallback rejected without marker", rc_no != 0 and "MANUAL-BYPASS-REJECT" in err_no,
         f"rc={rc_no}")
    line("manual fallback accepted with explicit marker", rc_yes == 0 and "MANUAL-BYPASS-ACK" in err_yes,
         f"rc={rc_yes}")

    baseline_rc = 1 if bilateral_baseline_fail else 0
    candidate_rc = 1 if bilateral_candidate_fail else 0
    baseline_only = sorted(bilateral_baseline_fail - bilateral_candidate_fail)
    candidate_only = sorted(bilateral_candidate_fail - bilateral_baseline_fail)
    print("=== BILATERAL RECONCILIATION ===")
    print(f"BILATERAL baseline_rc={baseline_rc} candidate_rc={candidate_rc}")
    print(f"BILATERAL baseline_failures={sorted(bilateral_baseline_fail)}")
    print(f"BILATERAL candidate_failures={sorted(bilateral_candidate_fail)}")
    print(f"SYMMETRIC_DIFF baseline_only={baseline_only} candidate_only={candidate_only}")
    line("bilateral diff is baseline-only", baseline_rc != 0 and candidate_rc == 0
         and baseline_only == sorted(c[0] for c in cases) and candidate_only == [])

    print(f"REGRESSION-ARTIFACTS tmp={tmp}")
    print("REGRESSION-OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
