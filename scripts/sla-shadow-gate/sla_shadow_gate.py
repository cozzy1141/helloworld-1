#!/usr/bin/env python3
"""PLAN §0:21 anti-abandonment gate: merged-deploy SLA + shadow registry expiry.

Pure local decision logic. Wiring (bridge DB rows in, owner tick reap out)
belongs to the main session.

Rules:
- merged awaiting deploy: >2h warn, >6h escalate.
- settled/merged >24h: forced three-choice decision (deploy/abandon/extend),
  must carry an owner; missing owner/fields -> UNKNOWN, never silent.
- shadow past exit_date without a binary verdict: expiry decision item;
  extend-once may be used once, a second extend is rejected and the choices
  narrow to cutover/rollback.
rc: 0 no action / 2 warn / 1 escalate-or-decision / 3 UNKNOWN present.
"""

from __future__ import annotations

import json
import sys

HOUR = 3600
WARN_S = 2 * HOUR
ESCALATE_S = 6 * HOUR
DECISION_S = 24 * HOUR
TASK_STATES = {"settled", "merged", "deployed"}
EXPIRY_ACTIONS = {"cutover", "rollback", "extend-once"}
BINARY_VERDICTS = {"PASS", "FAIL"}


def _unknown(subject: str, reason: str) -> dict:
    return {"kind": "unknown", "subject": subject, "reason": reason}


def _eval_task(row: dict, now: float) -> dict | None:
    tid = row.get("task_id")
    if not tid or row.get("state") not in TASK_STATES or row.get("state_since_ts") is None:
        return _unknown(str(tid or "?"), "missing task_id/state/state_since_ts or bad state")
    if row["state"] == "deployed":
        return None
    age = now - float(row["state_since_ts"])
    if age < 0:
        return _unknown(tid, "state_since_ts in the future")
    if age > DECISION_S:
        if not row.get("owner"):
            return _unknown(tid, "settled/merged >24h but no owner for three-choice decision")
        return {
            "kind": "decision",
            "subject": tid,
            "state": row["state"],
            "age_h": round(age / HOUR, 2),
            "choices": ["deploy", "abandon", "extend"],
            "owner": row["owner"],
        }
    if row["state"] == "merged" and age > ESCALATE_S:
        return {"kind": "escalate", "subject": tid, "age_h": round(age / HOUR, 2),
                "owner": row.get("owner")}
    if row["state"] == "merged" and age > WARN_S:
        return {"kind": "warn", "subject": tid, "age_h": round(age / HOUR, 2),
                "owner": row.get("owner")}
    return None


def _eval_shadow(row: dict, now: float) -> dict | None:
    name = row.get("name")
    if (not name or row.get("exit_date") is None or not row.get("exit_criteria")
            or row.get("expiry_action") not in EXPIRY_ACTIONS):
        return _unknown(str(name or "?"), "missing name/exit_date/exit_criteria/expiry_action")
    if row.get("verdict") in BINARY_VERDICTS:
        return None
    if now <= float(row["exit_date"]):
        return None
    action = {
        "kind": "shadow_expiry",
        "subject": name,
        "expiry_action": row["expiry_action"],
        "exit_criteria": row["exit_criteria"],
        "verdict": row.get("verdict"),
    }
    if row["expiry_action"] == "extend-once" and int(row.get("extend_count") or 0) >= 1:
        action["extend_rejected"] = True
        action["choices"] = ["cutover", "rollback"]
    return action


def evaluate(tasks: list, shadows: list, now: float) -> dict:
    actions = []
    for row in tasks or []:
        a = _eval_task(row, now)
        if a:
            actions.append(a)
    for row in shadows or []:
        a = _eval_shadow(row, now)
        if a:
            actions.append(a)
    kinds = {a["kind"] for a in actions}
    if "unknown" in kinds:
        rc = 3
    elif kinds & {"escalate", "decision", "shadow_expiry"}:
        rc = 1
    elif "warn" in kinds:
        rc = 2
    else:
        rc = 0
    return {"rc": rc, "actions": actions}


def main() -> int:
    payload = json.load(sys.stdin)
    result = evaluate(payload.get("tasks", []), payload.get("shadows", []),
                      float(payload["now"]))
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    raise SystemExit(main())
