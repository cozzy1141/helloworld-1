#!/usr/bin/env python3
"""tasks/attempts 状态迁移校验器（PLAN §0:25 任务系统定版本地切片）。

防丢弃四结构落到校验面：
- unrepresentable：非法迁移在迁移表外，一律拒绝（illegal_transition）。
- expiry-must-transition：running 无心跳超 TTL 仍停原地 = expiry_not_transitioned。
- freeze-generates-successor：settled 超时未 merged 且无 successor attempt
  = freeze_no_successor（冻结必须生成 successor，不许静默沉底）。
- reconciliation-must-balance：每 task 终态唯一、attempt 序号链连续，
  丢 attempt / 双终态 = imbalance / duplicate_terminal。

输入事件行：task_id / attempt_id / from / to / ts（秒），可选 heartbeat_ts、
successor_of。from=None 表示创建（只能 -> pending）。
输出 verdict PASS/FAIL/UNKNOWN + 违规清单；rc 0/1/3（空输入 UNKNOWN）。
"""

from __future__ import annotations

import json
import re
import sys

STATES = {
    "pending", "running", "parked", "settled", "merged",
    "deployed", "done", "blocked", "dead_letter",
}
TERMINAL = {"done", "dead_letter"}

TRANSITIONS = {
    None: {"pending"},
    "pending": {"running", "blocked", "dead_letter"},
    "running": {"parked", "settled", "blocked", "dead_letter"},
    "parked": {"running", "blocked", "dead_letter"},
    "blocked": {"pending", "running", "dead_letter"},
    "settled": {"merged", "running", "dead_letter"},  # running = successor 接手
    "merged": {"deployed", "dead_letter"},
    "deployed": {"done"},
    "done": set(),
    "dead_letter": set(),
}


def _ordinal(attempt_id):
    if isinstance(attempt_id, int):
        return attempt_id
    m = re.search(r"(\d+)$", str(attempt_id))
    return int(m.group(1)) if m else None


def validate(events, now=None, settle_ttl=3600, heartbeat_ttl=1800):
    if not events:
        return {"verdict": "UNKNOWN", "rc": 3, "violations": [],
                "reason": "empty event stream"}
    violations = []

    def add(vtype, task_id, detail):
        violations.append({"type": vtype, "task_id": task_id, "detail": detail})

    by_task = {}
    for e in events:
        by_task.setdefault(e.get("task_id"), []).append(e)

    for task_id, evs in by_task.items():
        evs = sorted(evs, key=lambda e: e.get("ts", 0))
        prev_to = None
        terminal_count = 0
        attempts_seen = []          # 首次出现顺序的 attempt_id
        settled_at = None           # 最近一次进入 settled 的 ts
        settled_attempt = None
        last_ts = None
        last_heartbeat = None
        current = None

        for e in evs:
            frm, to, ts = e.get("from"), e.get("to"), e.get("ts")
            attempt = e.get("attempt_id")
            if task_id is None or attempt is None or to not in STATES or ts is None:
                add("malformed", task_id, f"bad event {e!r}")
                continue
            if attempt not in attempts_seen:
                attempts_seen.append(attempt)
            succ_of = e.get("successor_of")
            if succ_of is not None and succ_of not in attempts_seen and succ_of != attempt:
                add("imbalance", task_id,
                    f"successor_of={succ_of!r} references unknown attempt")
            if terminal_count and prev_to in TERMINAL:
                add("after_terminal", task_id,
                    f"event {frm}->{to} after terminal {prev_to}")
            if frm != prev_to and not (prev_to is None and frm is None):
                # 首事件 prev_to=None 时 frm 须为 None；其后须与上一 to 连续
                if prev_to is not None or frm is not None:
                    add("discontinuity", task_id,
                        f"from={frm!r} != previous to={prev_to!r}")
            if to not in TRANSITIONS.get(frm, set()):
                add("illegal_transition", task_id, f"{frm!r} -> {to!r} not allowed")
            if to in TERMINAL:
                terminal_count += 1
            if to == "settled":
                settled_at, settled_attempt = ts, attempt
            if to in ("merged", "done", "dead_letter"):
                settled_at = None
            if frm == "settled" and to == "running" and attempt != settled_attempt:
                settled_at = None  # successor 已生成
            prev_to = to
            current = to
            last_ts = ts
            hb = e.get("heartbeat_ts")
            if hb is not None:
                last_heartbeat = max(last_heartbeat or hb, hb)

        if terminal_count > 1:
            add("duplicate_terminal", task_id,
                f"{terminal_count} terminal transitions, must be exactly one")

        # reconciliation: attempt 序号链连续
        ordinals = [o for o in (_ordinal(a) for a in attempts_seen) if o is not None]
        if len(ordinals) == len(attempts_seen) and ordinals:
            expected = list(range(min(ordinals), max(ordinals) + 1))
            if sorted(set(ordinals)) != expected:
                add("imbalance", task_id,
                    f"attempt ordinals {sorted(set(ordinals))} != contiguous {expected}")

        if now is not None:
            if current == "settled" and settled_at is not None \
                    and now - settled_at > settle_ttl:
                add("freeze_no_successor", task_id,
                    f"settled at {settled_at}, {now - settled_at}s > ttl {settle_ttl}, "
                    "no merged and no successor attempt")
            if current == "running":
                last_alive = max(last_ts or 0, last_heartbeat or 0)
                if now - last_alive > heartbeat_ttl:
                    add("expiry_not_transitioned", task_id,
                        f"running since {last_ts}, last heartbeat {last_heartbeat}, "
                        f"{now - last_alive}s > ttl {heartbeat_ttl}, must transition")

    verdict = "FAIL" if violations else "PASS"
    return {"verdict": verdict, "rc": 1 if violations else 0,
            "violations": violations,
            "tasks": len(by_task)}


def main(argv):
    raw = open(argv[1]).read() if len(argv) > 1 else sys.stdin.read()
    payload = json.loads(raw)
    if isinstance(payload, list):
        payload = {"events": payload}
    result = validate(
        payload.get("events") or [],
        now=payload.get("now"),
        settle_ttl=payload.get("settle_ttl", 3600),
        heartbeat_ttl=payload.get("heartbeat_ttl", 1800),
    )
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv))
