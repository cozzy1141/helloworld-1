#!/usr/bin/env python3
"""Trunk caller (local, offline, stdlib only; session terminology).

The missing caller for the already-built pieces. Production wiring calls
this at the two moments that previously had nobody calling the judges:

- train assembly  -> handle_train_candidate(): combination-gate shadow
  judge (trunk-fanout-20261225/b-combination-gate, reused as the single
  truth,判定逻辑不重写). Accepts either a ready gate_input, or the real
  push-queue + task-table shape (+ optional evidence overlay), which is
  fed through trunk-shadow1-20261225/b-implement/shadow_runner
  (extract_train/run_shadow, itself reusing the same gate judge).
- deploy event    -> handle_deploy_event(): canary probe
  (trunk-fanout-20261225/c-canary). Accepts pre-collected signals, or a
  canary_config whose wired sources are collected then judged.

Results are written back as task-table rows / push-queue entries
(write_results, atomic replace, upsert by id/包名, other rows and
top-level fields preserved).

Shadow / fail-closed contract:
- applied / ff_executed / pushed / enable_executed are ALWAYS False.
  This package never executes git/FF/push/deploy/enable/rollback.
- TRUNK_CALLER_ENABLED default off: caller is a no-op hold
  (UNKNOWN/SHADOW_HOLD, caller_disabled), judges are not run and the
  CLI writes nothing. Set it to 1/true/yes/on to run shadow judging.
- TRUNK_CALLER_REAL default off. Even when on, this package does not
  do a real FF/enable: a would-be PASS is downgraded to
  UNKNOWN/SHADOW_HOLD (real_mode_not_implemented_fail_closed) with the
  nested gate/canary verdict preserved. FAIL stays FAIL.
- UNKNOWN is never filled with 0: unknown counts/shas stay None.
  Missing evidence -> SHADOW_HOLD, never eject, never FF suggestion.
- Push-queue 状态 written here is shadow_pass/shadow_fail/shadow_hold,
  deliberately never "queued", so no existing consumer can pick a
  shadow row up and push it. Task 状态 ready/blocked only (shadow
  PASS is not done: landing != deploy != enable).

CLI exit: PASS 0 / FAIL 1 / UNKNOWN 3 (unified for both events).
"""
import argparse, fcntl, hashlib, importlib.util, json, os, re, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_GATE = HERE / "combination_gate.py"
DEFAULT_CANARY = HERE / "canary_probe.py"
DEFAULT_SHADOW = HERE / "shadow_runner.py"
_TRUTHY = {"1", "true", "yes", "on"}


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _sha256_file(path):
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()
    except OSError:
        return None


EVENT_ID_RE = re.compile(r"^(train|deploy)-\d{8}-\d{4,6}-[A-Za-z0-9][A-Za-z0-9._-]{2,63}$")


class CASConflict(RuntimeError):
    pass


def _switches(env):
    env = os.environ if env is None else env
    mode = str(env.get("TRUNK_CALLER_MODE", "")).strip().lower()
    enabled = str(env.get("TRUNK_CALLER_ENABLED", "")).strip().lower() in _TRUTHY
    # MODE is part of the enable contract (prod env: MODE=shadow). Enabled
    # without explicit shadow mode is fail-closed, never a silent real run.
    return (enabled and mode == "shadow",
            str(env.get("TRUNK_CALLER_REAL", "")).strip().lower() in _TRUTHY,
            mode, enabled)


def _now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _base(kind, event, env):
    enabled, real, mode, enabled_raw = _switches(env)
    event = event if isinstance(event, dict) else {}
    event_id = event.get("event_id") or event.get("train_id") \
        or event.get("deploy_id")
    event_id_present = any(k in event for k in ("event_id", "train_id", "deploy_id"))
    canonical = json.dumps(event, ensure_ascii=False, sort_keys=True,
                           default=str)
    return {
        "kind": kind, "event_id": event_id,
        "event_id_present": event_id_present, "repo": event.get("repo"),
        "verdict": "UNKNOWN", "action": "SHADOW_HOLD", "reasons": [],
        "shadow": True, "applied": False, "ff_executed": False,
        "pushed": False, "enable_executed": False,
        "enabled": enabled, "mode": mode, "enabled_raw": enabled_raw,
        "real_requested": real, "real_executed": False,
        "candidate_count": None, "green_prefix_len": None,
        "eject": [], "rebuild_change_ids": [], "ff_suggestion": None,
        "missing_evidence": [], "simulated_evidence": False,
        "gate": None, "canary": None, "commit": None,
        "input_sha256": hashlib.sha256(canonical.encode()).hexdigest(),
        "judge_sha256": None, "judged_at": _now_iso(),
        "_event": event,
    }


def _finalize(r):
    """Apply REAL fail-closed downgrade, then build table rows."""
    event = r.pop("_event")
    if r["enabled_raw"] and r["mode"] != "shadow":
        r["verdict"], r["action"] = "UNKNOWN", "SHADOW_HOLD"
        r["reasons"] = list(r["reasons"]) + [f"mode_not_shadow:{r['mode'] or 'missing'}"]
        r["eject"], r["ff_suggestion"] = [], None
    if not r["event_id"] and not r.get("event_id_present"):
        # Generated, unique per input; constant defaults (train-hook) made
        # every run upsert over the previous shadow row.
        stamp = r["judged_at"].replace("-", "").replace(":", "")[:15]
        r["event_id"] = (f"{r['kind']}-{stamp[:8]}-{stamp[9:15]}-"
                         f"{r['input_sha256'][:12]}")
        r["event_id_generated"] = True
    elif not (isinstance(r["event_id"], str) and EVENT_ID_RE.match(r["event_id"])
              and r["event_id"].startswith(r["kind"] + "-")):
        r["verdict"], r["action"] = "UNKNOWN", "SHADOW_HOLD"
        r["reasons"] = list(r["reasons"]) + [f"bad_event_id_namespace:{r['event_id']!r}"[:120]]
        r["eject"], r["ff_suggestion"] = [], None
    if r["enabled"] and r["real_requested"] and r["verdict"] == "PASS":
        r["verdict"], r["action"] = "UNKNOWN", "SHADOW_HOLD"
        r["reasons"] = list(r["reasons"]) + \
            ["real_mode_not_implemented_fail_closed"]
    if r["verdict"] == "UNKNOWN":
        if not r["candidate_count"]:
            r["candidate_count"] = None  # UNKNOWN never filled with 0
        r["green_prefix_len"] = None
        r["ff_suggestion"] = None
    handle = f"trunk-caller:{r['kind']}:{r['event_id']}:{r['input_sha256'][:12]}"
    r["句柄"] = handle
    nxt = {
        ("train", "PASS"): "keeper/broker 复核 FF 建议后走现行发车；caller 不执行 FF",
        ("train", "FAIL"): "按 eject 回原 session 修 / 按 next_probe 补前缀整树后重组 train",
        ("train", "UNKNOWN"): "补齐 missing_evidence 后同序重跑 shadow；不 eject",
        ("deploy", "PASS"): "enable 认领单复核 canary 后翻 flag；caller 不 enable",
        ("deploy", "FAIL"): "不 enable；health 红先修，effect 红走回滚认领单",
        ("deploy", "UNKNOWN"): "补齐 canary 证据（缺失≠0）后复测；不 enable",
    }[(r["kind"], r["verdict"])]
    if not r["enabled"]:
        nxt = "TRUNK_CALLER_ENABLED 未开：caller 未运行判定；开 shadow 后重发事件"
    r["task_row"] = {
        "id": f"trunk-shadow:{r['kind']}:{r['event_id']}",
        "任务": f"trunk {r['kind']} shadow 判定 {r['event_id']}",
        # Never "ready": keeper dispatches ready rows; a shadow verdict is
        # evidence for a claim, not dispatchable work (防误派).
        "状态": "blocked",
        "owner": event.get("owner") or "trunk-caller",
        "截止": event.get("deadline"),  # never invented
        "句柄": handle, "验收句柄": handle, "下一步": nxt, "锁": None,
        "kind": r["kind"], "repo": r["repo"],
        "shadow_verdict": r["verdict"], "shadow_action": r["action"],
        "reasons": r["reasons"], "candidate_count": r["candidate_count"],
        "green_prefix_len": r["green_prefix_len"],
        "missing_evidence": r["missing_evidence"],
        "simulated_evidence": r["simulated_evidence"],
        "input_sha256": r["input_sha256"], "judge_sha256": r["judge_sha256"],
        "judged_at": r["judged_at"],
        "shadow": True, "applied": False, "ff_executed": False,
        "pushed": False, "enable_executed": False,
    }
    r["push_entry"] = {
        # Namespaced: raw event_id could equal a real queued package name
        # and the upsert would delete that real entry.
        "包名": f"trunk-shadow:{r['kind']}:{r['event_id']}",
        "状态": {"PASS": "shadow_pass", "FAIL": "shadow_fail",
                 "UNKNOWN": "shadow_hold"}[r["verdict"]],
        "repo": r["repo"], "commit": r["commit"], "head_sha": r["commit"],
        "branch": event.get("branch"), "session_id": event.get("session_id"),
        "owner": event.get("owner") or "trunk-caller",
        "sha256": event.get("package_sha256"),  # tgz sha, never a head sha
        "tgz": event.get("tgz"), "入队时刻": r["judged_at"],
        "原因": ";".join(r["reasons"]) or None,
        "kind": r["kind"], "shadow_verdict": r["verdict"],
        "shadow_action": r["action"], "reasons": r["reasons"],
        "eject": r["eject"], "rebuild_change_ids": r["rebuild_change_ids"],
        "ff_suggestion": r["ff_suggestion"],
        "missing_evidence": r["missing_evidence"],
        "simulated_evidence": r["simulated_evidence"],
        "句柄": handle, "下一步": nxt, "judged_at": r["judged_at"],
        "shadow": True, "applied": False, "ff_executed": False,
        "pushed": False, "enable_executed": False,
    }
    return r


def handle_train_candidate(event, env=None, gate_path=None, shadow_path=None):
    """Train assembled -> combination-gate shadow verdict + table rows."""
    r = _base("train", event, env)
    ev = r["_event"]
    if not r["enabled"]:
        r["reasons"] = ["mode_not_shadow" if r["enabled_raw"] else "caller_disabled"]
        return _finalize(r)
    gate_path = Path(gate_path) if gate_path else DEFAULT_GATE
    r["judge_sha256"] = _sha256_file(gate_path)
    try:
        if isinstance(ev.get("gate_input"), dict) or (
                "candidates" in ev and "prefix_results" in ev):
            gate_input = ev.get("gate_input") or ev
            gate = _load("combination_gate", gate_path).judge(gate_input)
            r.update(verdict=gate["verdict"], action=gate["action"],
                     reasons=list(gate["reasons"]), eject=gate["eject"],
                     rebuild_change_ids=gate["rebuild_change_ids"],
                     ff_suggestion=gate["ff_suggestion"],
                     candidate_count=gate["candidate_count"] or None,
                     green_prefix_len=gate["green_prefix_len"], gate=gate,
                     commit=(gate["ff_suggestion"] or {}).get("to_sha")
                     or gate_input.get("candidate_sha"))
            if gate["verdict"] == "UNKNOWN":
                r["missing_evidence"] = list(gate["reasons"])
        elif isinstance(ev.get("push_queue"), dict):
            shadow = _load("shadow_runner",
                           Path(shadow_path) if shadow_path else DEFAULT_SHADOW)
            train = shadow.extract_train(
                ev["push_queue"], ev.get("task_table") or {},
                states=tuple(ev.get("states") or shadow.DEFAULT_STATES),
                limit=int(ev.get("limit") or 0))
            res = shadow.run_shadow(train, ev.get("evidence"),
                                    gate_path=str(gate_path))
            r.update(verdict=res["verdict"], action=res["action"],
                     reasons=list(res["reasons"]), eject=res["eject"],
                     rebuild_change_ids=res["rebuild_change_ids"],
                     ff_suggestion=res["ff_suggestion"],
                     candidate_count=res["candidate_count"] or None,
                     green_prefix_len=res["green_prefix_len"],
                     missing_evidence=res["missing_evidence"],
                     simulated_evidence=res["simulated_evidence"],
                     gate=res["gate"],
                     commit=(res["ff_suggestion"] or {}).get("to_sha")
                     or (ev.get("evidence") or {}).get("candidate_sha"))
            r["train_counts"] = train["counts"]
            r["train_warnings"] = train["warnings"]
        else:
            r["reasons"] = ["missing_train_evidence"]
            r["missing_evidence"] = ["gate_input|push_queue"]
    except Exception as exc:  # judge/probe failure is UNKNOWN, never PASS/0
        r.update(verdict="UNKNOWN", action="SHADOW_HOLD",
                 reasons=[f"caller_error:{type(exc).__name__}:{exc}"[:300]],
                 eject=[], ff_suggestion=None)
    return _finalize(r)


def handle_deploy_event(event, env=None, canary_path=None):
    """Deploy finished -> canary probe verdict + table rows. No enable."""
    r = _base("deploy", event, env)
    ev = r["_event"]
    r["commit"] = ev.get("deployed_sha") or ev.get("commit")
    if not r["enabled"]:
        r["reasons"] = ["mode_not_shadow" if r["enabled_raw"] else "caller_disabled"]
        return _finalize(r)
    canary_path = Path(canary_path) if canary_path else DEFAULT_CANARY
    r["judge_sha256"] = _sha256_file(canary_path)
    if not r["commit"]:
        r["reasons"] = ["missing_deployed_sha"]
        r["missing_evidence"] = ["deployed_sha"]
        return _finalize(r)
    try:
        canary = _load("canary_probe", canary_path)
        if isinstance(ev.get("canary_config"), dict):
            cfg = ev["canary_config"]
            result = canary.judge(canary.collect(cfg), cfg,
                                  now=ev.get("now"))
        elif isinstance(ev.get("signals"), dict):
            result = canary.judge(ev["signals"], ev.get("config") or {},
                                  now=ev.get("now"))
        else:
            r["reasons"] = ["missing_canary_evidence"]
            r["missing_evidence"] = ["signals|canary_config"]
            return _finalize(r)
        r["canary"] = result
        r["verdict"] = result["overall"]
        # Caller action vocabulary stays shadow; canary action preserved.
        r["action"] = {"PASS": "SHADOW_CANARY_PASS",
                       "FAIL": "SHADOW_CANARY_FAIL",
                       "UNKNOWN": "SHADOW_HOLD"}[result["overall"]]
        r["reasons"] = [f"canary:{result['action']}",
                        f"health:{result['health']['verdict']}",
                        f"effect:{result['effect']['verdict']}"]
        if result["overall"] == "UNKNOWN":
            r["missing_evidence"] = [
                f"{gate}.{name}:{chk['reason']}"
                for gate in ("health", "effect")
                for name, chk in result[gate]["checks"].items()
                if chk["verdict"] == "UNKNOWN"]
    except Exception as exc:  # probe/config failure is UNKNOWN, never 0
        r.update(verdict="UNKNOWN", action="SHADOW_HOLD",
                 reasons=[f"caller_error:{type(exc).__name__}:{exc}"[:300]])
    return _finalize(r)


def _atomic_write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent),
                               prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n"); fh.flush(); os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:  # durability of the rename itself, best effort
        dfd = os.open(str(path.parent), os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


def _load_table(path, key):
    p = Path(path)
    if not p.exists():
        return {key: []}
    data = json.loads(p.read_text(encoding="utf-8"))  # malformed -> raise
    if not isinstance(data, dict) or not isinstance(data.get(key, []), list):
        raise ValueError(f"{path}: expected object with list {key!r}")
    data.setdefault(key, [])
    return data


def _file_sha256(path):
    p = Path(path)
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.exists() else None


def write_results(result, task_table_path=None, push_queue_path=None,
                  expected_sha256=None):
    """Upsert shadow rows under per-file locks, CAS-checked, all-or-nothing.

    expected_sha256: {path: sha256-or-None} captured when the caller read
    the tables; a mismatch (keeper wrote meanwhile) raises CASConflict and
    writes nothing. Both payloads are prepared before either replace; if
    the second replace fails the first file is restored from its snapshot.
    A pre-existing non-shadow row/entry with the shadow id/包名 is refused,
    never overwritten (防误派/误删真实包).
    """
    if not result.get("enabled"):
        raise ValueError("caller_disabled: refusing to write tables")
    targets = [(task_table_path, "tasks", result["task_row"], "id"),
               (push_queue_path, "queue", result["push_entry"], "包名")]
    targets = [t for t in targets if t[0]]
    locks = []
    try:
        for path, _k, _row, _idk in sorted(targets, key=lambda t: str(t[0])):
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            lf = open(str(path) + ".lock", "a+")
            fcntl.flock(lf, fcntl.LOCK_EX)
            locks.append(lf)
        prepared = []
        for path, key, row, idk in targets:
            if expected_sha256 is not None and str(path) in expected_sha256:
                actual = _file_sha256(path)
                if actual != expected_sha256[str(path)]:
                    raise CASConflict(
                        f"cas_conflict:{path}:expected={expected_sha256[str(path)]}"
                        f":actual={actual}")
            data = _load_table(path, key)
            for old in data[key]:
                if isinstance(old, dict) and old.get(idk) == row[idk] \
                        and not old.get("shadow"):
                    raise ValueError(f"refuse_overwrite_non_shadow:{path}:{row[idk]}")
            snapshot = Path(path).read_bytes() if Path(path).exists() else None
            data[key] = [t for t in data[key]
                         if not (isinstance(t, dict) and t.get(idk) == row[idk])]
            data[key].append(row)
            prepared.append((path, data, snapshot))
        done = []
        try:
            for path, data, _snap in prepared:
                _atomic_write_json(path, data)
                done.append(path)
        except BaseException:
            for path, _data, snap in prepared:
                if path in done:  # roll back already-replaced files
                    if snap is None:
                        Path(path).unlink(missing_ok=True)
                    else:
                        fd, tmp = tempfile.mkstemp(dir=str(Path(path).parent))
                        with os.fdopen(fd, "wb") as fh:
                            fh.write(snap); fh.flush(); os.fsync(fh.fileno())
                        os.replace(tmp, path)
            raise
        return [str(p) for p, _d, _s in prepared]
    finally:
        for lf in locks:
            fcntl.flock(lf, fcntl.LOCK_UN); lf.close()

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("train", "deploy"):
        p = sub.add_parser(name)
        p.add_argument("--event", required=True, help="event JSON file")
        p.add_argument("--task-table-out")
        p.add_argument("--push-queue-out")
        p.add_argument("--dry-run", action="store_true",
                       help="judge only, write nothing")
        p.add_argument("--gate", help="path to combination_gate.py")
        p.add_argument("--shadow-runner", help="path to shadow_runner.py")
        p.add_argument("--canary", help="path to canary_probe.py")
        p.add_argument("--expect-sha256", action="append", default=[],
                       help="PATH=SHA256|null captured at read time (CAS)")
    a = ap.parse_args(argv)
    try:
        event = json.loads(Path(a.event).read_text(encoding="utf-8"))
    except Exception as exc:
        print(json.dumps({"verdict": "UNKNOWN", "action": "SHADOW_HOLD",
                          "shadow": True, "applied": False,
                          "ff_executed": False, "pushed": False,
                          "reasons": [f"bad_event:{exc}"[:300]]},
                         ensure_ascii=False))
        return 3
    if a.cmd == "train":
        r = handle_train_candidate(event, gate_path=a.gate,
                                   shadow_path=a.shadow_runner)
    else:
        r = handle_deploy_event(event, canary_path=a.canary)
    if r["enabled"] and not a.dry_run and (a.task_table_out or a.push_queue_out):
        try:
            expected = {}
            for item in a.expect_sha256:
                path, _, sha = item.rpartition("=")
                expected[path] = None if sha == "null" else sha
            r["written"] = write_results(r, a.task_table_out, a.push_queue_out,
                                         expected_sha256=expected or None)
        except Exception as exc:
            r["verdict"], r["action"] = "UNKNOWN", "SHADOW_HOLD"
            r["reasons"] = list(r["reasons"]) + \
                [f"write_failed:{type(exc).__name__}:{exc}"[:300]]
            r["written"] = []
    else:
        r["written"] = []
    print(json.dumps(r, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[r["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
