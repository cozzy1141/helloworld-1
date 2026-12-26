#!/usr/bin/env python3
"""队列非空拉构建租约的供给判定器 (c-supply, 基于 colab-build-queue
supply_pull.py + SUPPLY.md 推进). Pure stdlib. 术语 session.

Usage: python3 supply_pull.py <input.json>   ("-" reads stdin)

Input JSON (all fields optional in shape; gates decide what is required):
  {"deployed_image": "...", "expected_image": "...",
   "queue": {"depth": n, "busy": n, "active_leases": n,
             "pending_creates": n, "max_leases": n=4},
   "budget": {"remaining": n, "backoff_remaining_s": n,
              "retry_after_s": n, "window_reset_after_s": n,
              "fail_streak": n},
   "actions": [{"action": "ensure_lease"|"wait"|"release_lease",
                "count": n, "retry_after": n}],
   "activated": {"activated": bool, "endpoint_present": bool,
                 "stage": "activated", "backend": "<name>",
                 "error_code": "none", "duration_s": n},
   "events": [{"event": "onboard"|"offboard", "backend": "<name>",
               "ts": n, "error_code": "...", "state": "..."}],
   "register": {"ack": "OK <name>", "agents_before": n,
                "agents_after": n, "heartbeat_fresh": true},
   "snapshots": [{"ts": t, "frames_in": n, "frames_out": n}, ...],
   "release": {"session_refcount": n}}

Output JSON: {"verdict", "decision", "classification", "counts",
"retry_after_s", "backoff_next_s", "steps": [{"name","status","detail"}],
"successor"}.

Verdict / exit code, precedence BLOCKED > FAIL > UNKNOWN > PASS:
  BLOCKED / 2  deployed_image != expected_image or missing/empty, or
               unreadable/non-object input. Fail-closed: successor is
               the deploy-image sequence only, no lease pull issued.
  FAIL    / 1  measured evidence of a wrong move or a dead pull:
               ensure while queue empty / deficit covered / over
               deficit-or-budget (over_pull), ensure during budget
               exhaustion or backoff (ensure_during_wait), pull on
               unmeasured budget, 1s death (vault_mirror /
               one_second_death / unobservable_fast_fail when the
               error_code is missing -- dead cause unobservable is
               FAIL, never UNKNOWN), activated=false, activated=true
               contradicted by endpoint/stage/error_code, ack name
               != activated backend, register present-but-wrong,
               frames flat/decreasing, release with session
               refcount > 0.
  UNKNOWN / 3  unmeasured or not-yet: queue/budget/activated/register/
               frames evidence missing or null (counts stay null,
               never filled with 0), budget/backoff wait (decision=
               wait, retry_after_s floored so a 0 retry_after cannot
               spin), deficit>0 with budget OK but no ensure issued
               yet (decision=pull), release without measured
               session refcount.
  PASS    / 0  decision=pull with activated handle + register three
               handles + frames growth all verified; decision=hold
               when depth=0 or deficit covered and no ensure issued;
               decision=release with session_refcount measured 0.

Queue math (SPEC): desired = depth>0 ? min(max_leases, busy+depth)
: busy; deficit = max(0, desired - (active_leases+pending_creates)).
Pending (issued, not yet activated) counts toward have, so a second
tick does not double-pull and burn create budget.
Budget/backoff (SPEC): creates capped per window, failed creates
exponential backoff 30s base cap 900s (backoff_next_s from
fail_streak); wait retry_after is floored at 30s when budget is
exhausted and every measured retry hint is 0.
"""
import json
import math
import sys
from datetime import datetime, timezone

EXIT = {"PASS": 0, "FAIL": 1, "BLOCKED": 2, "UNKNOWN": 3}
DEATH_MAX_S = 2          # onboard->offboard within this = 1s-type death
BACKOFF_BASE_S = 30
BACKOFF_CAP_S = 900
RETRY_FLOOR_S = 30       # wait with retry_after=0 must not spin tick
DEFAULT_MAX_LEASES = 4   # SPEC config default, not a measurement
_EMPTY_CODES = {"", "null", "none", "unknown", "0", "-"}
_MISSING = object()


def _step(name, status, detail):
    return {"name": name, "status": status, "detail": detail}


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) \
        and math.isfinite(v)


def _count(v):
    """Measured non-negative integer count, else None (never 0-filled)."""
    if _is_number(v) and v >= 0 and float(v).is_integer():
        return int(v)
    return None


def _seconds(v):
    """Measured non-negative seconds, else None."""
    return float(v) if _is_number(v) and v >= 0 else None


def _clean(v):
    if v is None:
        return None
    return int(v) if float(v).is_integer() else round(v, 3)


def _get(obj, aliases, fallback=None):
    """First present alias in obj, else in fallback dict, else _MISSING."""
    for src in (obj, fallback):
        if isinstance(src, dict):
            for key in aliases:
                if key in src:
                    return src[key]
    return _MISSING


def _ts_value(v):
    if _is_number(v):
        return float(v)
    if isinstance(v, str):
        try:
            dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    return None


def _code(v):
    """Meaningful error_code string, else None (none/unknown = missing)."""
    if isinstance(v, str) and v.strip().lower() not in _EMPTY_CODES:
        return v.strip()
    return None


def _classify_code(code, stage=None):
    text = f"{code or ''} {stage or ''}".lower()
    if "vault" in text or "mirror" in text:
        return "vault_mirror"
    if code and "budget" in code.lower():
        return "budget_insufficient"
    return None


# ---------------------------------------------------------------- parsing

def _parse_queue(data):
    q = data.get("queue") if isinstance(data.get("queue"), dict) else {}
    depth = _count(_get(q, ("depth", "queue_depth"), data))
    busy = _count(_get(q, ("busy",), data))
    active = _count(_get(q, ("active_leases", "active"), data))
    pending = _count(_get(q, ("pending_creates", "pending"), data))
    raw_max = _get(q, ("max_leases",), data)
    if raw_max is _MISSING:
        max_leases = DEFAULT_MAX_LEASES
    else:
        max_leases = _count(raw_max)
        if max_leases is not None and max_leases <= 0:
            max_leases = None
    measured = None not in (depth, busy, active, pending, max_leases)
    desired = deficit = None
    if measured:
        desired = min(max_leases, busy + depth) if depth > 0 else busy
        deficit = max(0, desired - (active + pending))
    missing = [name for name, v in
               (("depth", depth), ("busy", busy),
                ("active_leases", active), ("pending_creates", pending),
                ("max_leases", max_leases)) if v is None]
    return {"depth": depth, "busy": busy, "active": active,
            "pending": pending, "max_leases": max_leases,
            "desired": desired, "deficit": deficit, "missing": missing}


def _parse_actions(data):
    ensure = release = 0
    wait_retry = None
    seen = []
    actions = data.get("actions")
    if isinstance(actions, list):
        for a in actions:
            if not isinstance(a, dict):
                continue
            kind = a.get("action")
            seen.append(str(kind))
            count = _count(a.get("count", 1))
            if kind == "ensure_lease" and count:
                ensure += count
            elif kind == "release_lease" and count:
                release += count
            elif kind == "wait":
                wait_retry = _seconds(_get(a, ("retry_after",
                                                "retry_after_s")))
    return {"ensure": ensure, "release": release,
            "wait_retry": wait_retry, "seen": seen}


def _parse_budget(data, wait_retry):
    b = data.get("budget") if isinstance(data.get("budget"), dict) else {}
    remaining = _count(_get(b, ("remaining", "budget_remaining"), data))
    if remaining is None:
        cap = _count(b.get("max_creates_per_window"))
        used = _count(b.get("creates_in_window"))
        if cap is not None and used is not None:
            remaining = max(0, cap - used)
    streak = _count(b.get("fail_streak"))
    backoff = _seconds(_get(b, ("backoff_remaining_s", "backoff_s")))
    if backoff is None:
        until = _ts_value(b.get("backoff_until_ts"))
        now = _ts_value(_get(b, ("now_ts",), data))
        if until is not None and now is not None:
            backoff = max(0.0, until - now)
    if backoff is None and wait_retry:
        backoff = wait_retry
    if backoff is None and streak == 0:
        backoff = 0.0
    retry = _seconds(_get(b, ("retry_after_s", "retry_after")))
    if retry is None:
        retry = wait_retry
    window_reset = _seconds(b.get("window_reset_after_s"))
    backoff_next = None
    if streak is not None:
        backoff_next = 0 if streak == 0 else min(
            BACKOFF_CAP_S, BACKOFF_BASE_S * 2 ** (streak - 1))
    return {"remaining": remaining, "backoff": backoff, "retry": retry,
            "window_reset": window_reset, "streak": streak,
            "backoff_next": backoff_next,
            "measured": remaining is not None and backoff is not None}


# ------------------------------------------------------- activated / death

def _event_death(events):
    """Return (death|None, uncertain_bool).

    death = (backend, delta_s|None, error_code|None) for an
    onboard->offboard pair of the same backend within DEATH_MAX_S,
    an offboard carrying duration <= DEATH_MAX_S, or an adjacent
    no-ts pair (1s-type). A pairable-but-untimable pair is uncertain.
    """
    if not isinstance(events, list):
        return None, False
    last_onboard = {}
    uncertain = False
    for idx, e in enumerate(events):
        if not isinstance(e, dict):
            uncertain = True
            continue
        kind = e.get("event") or e.get("type")
        bid = e.get("backend") or e.get("name")
        if kind == "onboard":
            if bid is None:
                uncertain = True
            else:
                last_onboard[bid] = (idx, _ts_value(e.get("ts")))
        elif kind == "offboard":
            code = _code(e.get("error_code"))
            dur = _seconds(_get(e, ("duration_s", "duration_seconds")))
            if dur is None:
                ms = _seconds(e.get("duration_ms"))
                dur = ms / 1000.0 if ms is not None else None
            prior = last_onboard.pop(bid, None) if bid else None
            if dur is not None and dur <= DEATH_MAX_S:
                return (bid, dur, code), uncertain
            if prior is None:
                continue
            prior_idx, prior_ts = prior
            ts = _ts_value(e.get("ts"))
            if prior_ts is not None and ts is not None:
                delta = ts - prior_ts
                if 0 <= delta <= DEATH_MAX_S:
                    return (bid, delta, code), uncertain
                if delta < 0:
                    uncertain = True
            elif idx - prior_idx == 1:
                return (bid, None, code), uncertain
            else:
                uncertain = True
    return None, uncertain


def _activated_gate(data):
    """(status, classification, detail, backend_name)."""
    act = data.get("activated")
    act = act if isinstance(act, dict) else None
    death, uncertain = _event_death(data.get("events"))
    if death is not None:
        bid, delta, code = death
        if code is None and act is not None:
            code = _code(act.get("error_code"))
        stage = act.get("stage") if act else None
        cls = _classify_code(code, stage)
        if cls is None:
            cls = "one_second_death" if code else "unobservable_fast_fail"
        when = f"within {_clean(delta)}s" if delta is not None \
            else "adjacent onboard->offboard without ts (1s-type)"
        return ("FAIL", cls,
                f"1s death: backend {bid} onboard->offboard {when}, "
                f"error_code={code!r}", bid)
    if act is None:
        detail = "activated handle missing (null, not false)"
        if uncertain:
            detail += "; events onboard/offboard timing unverifiable"
        return "UNKNOWN", None, detail, None
    backend = act.get("backend") or act.get("name")
    backend = backend if isinstance(backend, str) and backend else None
    code = _code(act.get("error_code"))
    stage = act.get("stage")
    dur = _seconds(_get(act, ("duration_s", "duration_seconds")))
    if dur is None:
        ms = _seconds(act.get("duration_ms"))
        dur = ms / 1000.0 if ms is not None else None
    flag = act.get("activated")
    if flag is False:
        cls = _classify_code(code, stage)
        if cls is None and dur is not None and dur <= DEATH_MAX_S:
            cls = "one_second_death" if code else "unobservable_fast_fail"
        return ("FAIL", cls or "not_activated",
                f"activated=false backend={backend!r} stage={stage!r} "
                f"error_code={act.get('error_code')!r} "
                f"duration_s={_clean(dur)}", backend)
    if flag is not True:
        return ("UNKNOWN", None,
                f"activated={flag!r} unmeasured (null is not false)",
                backend)
    # activated=true must agree with endpoint/stage/error_code/backend.
    endpoint = act.get("endpoint_present")
    if endpoint is False or (stage is not None and stage != "activated") \
            or code is not None \
            or (dur is not None and dur <= DEATH_MAX_S):
        return ("FAIL", "activated_inconsistent",
                f"activated=true contradicted: endpoint_present="
                f"{endpoint!r} stage={stage!r} "
                f"error_code={act.get('error_code')!r} "
                f"duration_s={_clean(dur)}", backend)
    unknown = [name for name, v in
               (("endpoint_present", endpoint), ("stage", stage),
                ("backend", backend)) if v is None]
    raw_code = act.get("error_code")
    if not (isinstance(raw_code, str)
            and raw_code.strip().lower() == "none"):
        # Missing/placeholder ("unknown"/""/null) is unmeasured, never
        # the success value "none"; a meaningful code already FAILed
        # as inconsistent above.
        unknown.append("error_code")
    if unknown:
        return ("UNKNOWN", None,
                f"activated handle incomplete, unmeasured: {unknown}",
                backend)
    if uncertain:
        return ("UNKNOWN", None,
                "activated handle present but events onboard/offboard "
                "timing unverifiable (possible hidden 1s death)", backend)
    return ("PASS", None,
            f"activated backend={backend} endpoint_present=true "
            f"stage=activated error_code=none", backend)


def _register_gate(data, backend):
    """(status, detail). Missing/null = UNKNOWN; present-wrong = FAIL."""
    reg = data.get("register")
    if not isinstance(reg, dict):
        return "UNKNOWN", "register handles missing (null, not 0)"
    fails, unknowns = [], []
    ack = reg.get("ack")
    ack_name = None
    if ack is None:
        unknowns.append("ack missing")
    elif isinstance(ack, str) and (ack == "OK" or ack.startswith("OK ")):
        ack_name = ack[3:].strip() or None
    else:
        fails.append(f"ack must be 'OK <name>' (got {ack!r})")
    before, after = reg.get("agents_before"), reg.get("agents_after")
    if not (_is_number(before) and _is_number(after)):
        unknowns.append(f"agents_before/after unmeasured "
                        f"(before={before!r} after={after!r})")
    elif after <= before:
        fails.append(f"agents_after must exceed agents_before "
                     f"(before={before:g} after={after:g})")
    heartbeat = reg.get("heartbeat_fresh")
    if heartbeat is None:
        unknowns.append("heartbeat_fresh missing")
    elif heartbeat is not True:
        fails.append(f"heartbeat_fresh must be true (got {heartbeat!r})")
    if ack_name is not None and backend is not None \
            and ack_name != backend:
        fails.append(f"ack name {ack_name!r} != activated backend "
                     f"{backend!r}")
    elif ack is not None and ack_name is None and backend is not None \
            and not fails:
        unknowns.append("ack 'OK' carries no name; backend match "
                        "unverifiable")
    if fails:
        return "FAIL", "; ".join(fails + unknowns)
    if unknowns:
        return "UNKNOWN", "; ".join(unknowns)
    return ("PASS",
            f"ack OK {ack_name}, agents {before:g}->{after:g}, "
            "heartbeat fresh")


def _frames_gate(data):
    snaps = data.get("snapshots")
    if not isinstance(snaps, list) or len(snaps) < 2:
        return ("UNKNOWN",
                "need >=2 snapshots to prove frame growth "
                f"(got {len(snaps) if isinstance(snaps, list) else snaps!r})")
    ts = [_ts_value(s.get("ts")) if isinstance(s, dict) else None
          for s in snaps]
    totals = [s["frames_in"] + s["frames_out"]
              if isinstance(s, dict) and _is_number(s.get("frames_in"))
              and _is_number(s.get("frames_out")) else None
              for s in snaps]
    problems = []
    if any(t is None for t in ts):
        problems.append(f"snapshot ts missing/unparseable: {ts}")
    elif any(b <= a for a, b in zip(ts, ts[1:])):
        problems.append(f"snapshot ts not strictly increasing: {ts}")
    if any(t is None for t in totals):
        problems.append(f"frames_in/frames_out missing/non-numeric: {totals}")
    elif snaps[-1]["frames_in"] < snaps[0]["frames_in"] \
            or snaps[-1]["frames_out"] < snaps[0]["frames_out"]:
        problems.append("frames counter decreased (reset or wrong source)")
    elif totals[-1] <= totals[0]:
        problems.append(f"frames_in+frames_out not growing: "
                        f"first={totals[0]:g} last={totals[-1]:g}")
    if problems:
        return "FAIL", "; ".join(problems)
    return ("PASS", f"{len(snaps)} snapshots, ts increasing, "
                    f"frames_in+frames_out {totals[0]:g}->{totals[-1]:g}")


# ---------------------------------------------------------------- evaluate

def evaluate(data):
    """Return (output_dict, exit_code). Pure; CLI wraps file I/O."""
    if not isinstance(data, dict):
        counts = {"queue_depth": None, "busy": None, "active_leases": None,
                  "pending_creates": None, "desired": None,
                  "deficit": None, "budget_remaining": None}
        return _out("BLOCKED", "blocked", "image_not_deployed", counts,
                    None, None,
                    [_step("input", "BLOCKED",
                           "input is not a JSON object")],
                    "部署镜像序: 1) supply a valid JSON input object with "
                    "deployed_image/expected_image; 2) deploy the "
                    "expected image; 3) re-run supply_pull. Fail-closed: "
                    "no lease pull issued.")

    queue = _parse_queue(data)
    actions = _parse_actions(data)
    budget = _parse_budget(data, actions["wait_retry"])
    counts = {"queue_depth": queue["depth"], "busy": queue["busy"],
              "active_leases": queue["active"],
              "pending_creates": queue["pending"],
              "desired": queue["desired"], "deficit": queue["deficit"],
              "budget_remaining": budget["remaining"]}
    steps = []

    def finish(verdict, decision, classification, successor,
               retry_after=None):
        return _out(verdict, decision, classification, counts,
                    _clean(retry_after), budget["backoff_next"],
                    steps, successor)

    # Gate 1 (fail-closed): deployed image must be the expected image.
    deployed, expected = data.get("deployed_image"), data.get("expected_image")
    if not (isinstance(deployed, str) and deployed) \
            or not (isinstance(expected, str) and expected) \
            or deployed != expected:
        steps.append(_step("image", "BLOCKED",
                           f"deployed_image={deployed!r} "
                           f"expected_image={expected!r}"))
        steps.append(_step("supply", "SKIPPED",
                           "fail-closed: image gate not passed"))
        return finish(
            "BLOCKED", "blocked", "image_not_deployed",
            f"部署镜像序: 1) deploy expected image {expected!r} "
            f"(deployed is {deployed!r}); 2) verify deployed_image == "
            f"expected_image == {expected!r} by readback; 3) re-run "
            "supply_pull. Fail-closed: no lease pull issued until the "
            "image gate passes.")
    steps.append(_step("image", "PASS",
                       f"deployed == expected == {deployed}"))

    # Definitive death / not-activated evidence outranks UNKNOWN counts.
    act_status, act_cls, act_detail, backend = _activated_gate(data)
    pull_attempted = actions["ensure"] > 0 \
        or isinstance(data.get("activated"), dict) \
        or bool(data.get("events"))
    if act_status == "FAIL" and pull_attempted:
        steps.append(_step("activated", "FAIL", act_detail))
        return finish("FAIL", "pull", act_cls,
                      _death_successor(act_cls, budget))

    # Gate 2: queue measurement (UNKNOWN counts stay null, never 0).
    if queue["missing"]:
        steps.append(_step("queue", "UNKNOWN",
                           f"unmeasured queue fields: {queue['missing']} "
                           "(null, not 0)"))
        return finish(
            "UNKNOWN", "unknown", None,
            f"measure queue fields {queue['missing']} from provider/"
            "queue truth (missing is UNKNOWN, never fill 0), then "
            "re-run supply_pull; no lease pull issued on unmeasured "
            "queue.")
    steps.append(_step(
        "queue", "PASS",
        f"depth={queue['depth']} busy={queue['busy']} "
        f"active={queue['active']} pending={queue['pending']} "
        f"desired={queue['desired']} deficit={queue['deficit']}"))

    # Gate 3: no deficit -> hold (or release when fully idle).
    if queue["deficit"] == 0:
        if actions["ensure"] > 0:
            steps.append(_step(
                "action", "FAIL",
                f"ensure_lease count={actions['ensure']} issued with "
                f"depth={queue['depth']} deficit=0 (over-pull burns "
                "create budget)"))
            return finish(
                "FAIL", "hold", "over_pull",
                "stop issuing ensure while deficit=0; queue empty or "
                "covered means hold/release only, then re-run "
                "supply_pull.")
        if actions["release"] > 0:
            return _release(data, queue, actions, steps, finish)
        steps.append(_step("action", "PASS",
                           "deficit=0 and no ensure issued: hold"))
        return finish(
            "PASS", "hold", None,
            "none: queue empty or deficit covered, hold; pull only "
            "when depth>0 creates a deficit.")

    # Gate 4: deficit>0 -- budget/backoff decides wait vs pull.
    wait_cls = None
    if budget["remaining"] == 0:
        wait_cls = "budget_exhausted"
    elif budget["backoff"]:
        wait_cls = "backoff"
    if wait_cls:
        hints = [v for v in (budget["retry"], budget["backoff"],
                             budget["window_reset"]
                             if budget["remaining"] == 0 else None)
                 if v is not None]
        retry = max(hints) if hints else 0
        floored = retry <= 0
        if floored:
            retry = RETRY_FLOOR_S
        steps.append(_step(
            "budget", "UNKNOWN",
            f"{wait_cls}: remaining={budget['remaining']} "
            f"backoff_remaining_s={_clean(budget['backoff'])} "
            f"retry_after_s={_clean(retry)}"
            + (" (floored, 0 would spin tick)" if floored else "")))
        if actions["ensure"] > 0:
            steps.append(_step(
                "action", "FAIL",
                f"ensure_lease count={actions['ensure']} issued during "
                f"{wait_cls}"))
            return finish(
                "FAIL", "wait", "ensure_during_wait",
                f"stop ensure during {wait_cls}; wait "
                f"retry_after_s={_clean(retry)}, re-tick, and only "
                "pull when budget/backoff clears.",
                retry_after=retry)
        return finish(
            "UNKNOWN", "wait", wait_cls,
            f"wait retry_after_s={_clean(retry)} then re-tick; deficit="
            f"{queue['deficit']} stays visible, no ensure until "
            "budget/backoff clears (blind retry only burns creates).",
            retry_after=retry)
    if not budget["measured"]:
        steps.append(_step(
            "budget", "UNKNOWN",
            f"budget unmeasured: remaining={budget['remaining']} "
            f"backoff_remaining_s={_clean(budget['backoff'])} "
            "(null, not 0)"))
        if actions["ensure"] > 0:
            return finish(
                "FAIL", "pull", "budget_unmeasured_pull",
                "stop pulling on unmeasured budget; measure remaining "
                "creates + backoff first (UNKNOWN is not 0 and not "
                "unlimited), then re-run supply_pull.")
        return finish(
            "UNKNOWN", "unknown", None,
            "measure budget remaining + backoff_remaining_s (missing "
            "is UNKNOWN, never fill 0), then re-run supply_pull; no "
            "lease pull issued on unmeasured budget.")
    steps.append(_step(
        "budget", "PASS",
        f"remaining={budget['remaining']} backoff_remaining_s="
        f"{_clean(budget['backoff'])} fail_streak={budget['streak']}"))

    expected_pull = min(queue["deficit"], budget["remaining"])
    if actions["ensure"] == 0:
        steps.append(_step(
            "action", "UNKNOWN",
            f"deficit={queue['deficit']} budget ok but no ensure_lease "
            f"issued (actions={actions['seen']})"))
        return finish(
            "UNKNOWN", "pull", None,
            f"issue ensure_lease count={expected_pull} (first canary "
            "may cap at 1), record_create_result on outcome, then "
            "collect activated + register + frames handles and re-run "
            "supply_pull.")
    if actions["ensure"] > expected_pull:
        steps.append(_step(
            "action", "FAIL",
            f"ensure_lease count={actions['ensure']} exceeds "
            f"min(deficit={queue['deficit']}, "
            f"budget_remaining={budget['remaining']})={expected_pull}"))
        return finish(
            "FAIL", "pull", "over_pull",
            f"cap ensure at count={expected_pull}; over-pull burns "
            "create budget and leases, then re-run supply_pull.")
    steps.append(_step("action", "PASS",
                       f"ensure_lease count={actions['ensure']} within "
                       f"deficit/budget cap {expected_pull}"))

    # Gate 5: pull issued -> activated + register + frames handles.
    steps.append(_step("activated", act_status, act_detail))
    reg_status, reg_detail = _register_gate(data, backend)
    steps.append(_step("register", reg_status, reg_detail))
    frames_status, frames_detail = _frames_gate(data)
    steps.append(_step("frames", frames_status, frames_detail))
    statuses = (act_status, reg_status, frames_status)
    if "FAIL" in statuses:
        return finish(
            "FAIL", "pull", act_cls if act_status == "FAIL" else None,
            "investigate the failed handle above (activated/register/"
            "frames), record_create_result(false) into backoff if the "
            "create failed, re-collect handles, then re-run "
            "supply_pull.")
    if "UNKNOWN" in statuses:
        missing = [name for name, s in
                   (("activated", act_status), ("register", reg_status),
                    ("frames", frames_status)) if s == "UNKNOWN"]
        return finish(
            "UNKNOWN", "pull", None,
            f"collect missing handles {missing} (activated句柄/"
            "REGISTER三句柄/双快照frames; missing is UNKNOWN, never "
            "fill 0/false), then re-run supply_pull.")
    return finish(
        "PASS", "pull", None,
        "none: supply pull verified (queue deficit, budget, activated "
        "handle, register handles, frame growth); continue monitoring "
        "heartbeat/frames and record_create_result(true).")


def _release(data, queue, actions, steps, finish):
    if queue["depth"] > 0 or queue["busy"] > 0 or queue["active"] == 0:
        steps.append(_step(
            "action", "FAIL",
            f"release_lease issued while depth={queue['depth']} "
            f"busy={queue['busy']} active={queue['active']}"))
        return finish(
            "FAIL", "hold", "release_while_busy",
            "do not release while queue/busy non-zero; hold until "
            "depth=0 and busy=0 past grace, then re-run supply_pull.")
    rel = data.get("release") if isinstance(data.get("release"), dict) \
        else {}
    refcount = _count(_get(rel, ("session_refcount", "refcount",
                                 "serving_refcount"), data))
    if refcount is None:
        steps.append(_step(
            "release", "UNKNOWN",
            "session refcount unmeasured (null, not 0); depth=busy=0 "
            "proves no build occupancy, not no session occupancy"))
        return finish(
            "UNKNOWN", "release", None,
            "measure session refcount for the lease(s) before release "
            "(missing is UNKNOWN, never fill 0), then re-run "
            "supply_pull.")
    if refcount > 0:
        steps.append(_step("release", "FAIL",
                           f"session_refcount={refcount} > 0"))
        return finish(
            "FAIL", "release", "release_refcount_nonzero",
            "do not release a lease still holding sessions; wait for "
            "refcount=0 or release only build-marked leases.")
    steps.append(_step("release", "PASS",
                       "depth=busy=0, session_refcount=0"))
    return finish("PASS", "release", None,
                  "none: release verified idle with session_refcount=0.")


def _death_successor(cls, budget):
    backoff = budget["backoff_next"]
    wait = f" backoff_next_s={backoff};" if backoff else ""
    if cls == "vault_mirror":
        return ("vault mirror death: verify the vault mirror fail-open "
                "fix is inside the deployed image by readback before "
                "any new pull; do not blind-retry ensure (each retry "
                f"burns create budget and dies the same way);{wait} "
                "record_create_result(false), then one canary pull and "
                "re-run supply_pull.")
    if cls == "unobservable_fast_fail":
        return ("1s death with no error_code: dead cause unobservable "
                "is FAIL, not UNKNOWN; add error_code/error_class to "
                "the ensure terminal row first, do not blind-retry;"
                f"{wait} record_create_result(false), then one canary "
                "pull and re-run supply_pull.")
    if cls == "budget_insufficient":
        return ("activated=false on budget_insufficient: wait for "
                "budget reset / raise create budget decision, do not "
                f"blind-retry;{wait} re-run supply_pull after budget "
                "readback.")
    return (f"pull died ({cls}): read error_code, do not blind-retry "
            f"ensure;{wait} record_create_result(false), fix the named "
            "stage, then one canary pull and re-run supply_pull.")


def _out(verdict, decision, classification, counts, retry_after,
         backoff_next, steps, successor):
    return {"verdict": verdict, "decision": decision,
            "classification": classification, "counts": counts,
            "retry_after_s": retry_after, "backoff_next_s": backoff_next,
            "steps": steps, "successor": successor}, EXIT[verdict]


def main(argv):
    if len(argv) != 2:
        out, code = evaluate(None)
        print(json.dumps(out, ensure_ascii=False))
        return code
    try:
        if argv[1] == "-":
            data = json.load(sys.stdin)
        else:
            with open(argv[1], encoding="utf-8") as fh:
                data = json.load(fh)
    except (OSError, ValueError) as exc:
        out, code = evaluate(None)
        out["steps"] = [_step("input", "BLOCKED",
                              f"cannot read JSON input: {exc}")]
        print(json.dumps(out, ensure_ascii=False))
        return code
    out, code = evaluate(data)
    print(json.dumps(out, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
