#!/usr/bin/env python3
"""shadow 退出 12:00/18:00 截止判定运行器: 输入 now, 输出每检查点
pending(>2h)/imminent(<=2h)/overdue 三态 + owner/动作/判据。
rc: 无逾期=0, 有逾期=1。用法: deadline_runner.py [now_iso]"""
import json, sys
from datetime import datetime

CHECKPOINTS = [
 {"id":"instabox-cred","deadline":"2026-12-25T12:00:00+08:00","owner":"主会话",
  "action":"cred 入密钥库认领 (cred://cloud/instabox 可解析)",
  "criteria":"逾期=canary不启动,18:00记FAIL关闭shadow"},
 {"id":"trunk-ruling","deadline":"2026-12-25T12:00:00+08:00","owner":"主会话",
  "action":"trunk 入口二选一裁决写明 (admin-land接线/CLI正式入口)",
  "criteria":"未裁决=续FAIL P0;裁决后接线+一班真走另定截止"},
 {"id":"branch-readback","deadline":"2026-12-25T12:00:00+08:00","owner":"主会话",
  "action":"单路SSH回读 branch-delete GATE/TRUE env,需翻同单翻转+canary",
  "criteria":"enforce态+已合支真删ls-remote=0+未合支被拒=PASS"},
 {"id":"channel-readback","deadline":"2026-12-25T12:00:00+08:00","owner":"主会话",
  "action":"单路SSH deploy-ensure+最近15min decision真行回读",
  "criteria":"真行+router拒绝行同窗对账=PASS,无行=FAIL"},
 {"id":"instabox-final","deadline":"2026-12-25T18:00:00+08:00","owner":"主会话/U3",
  "action":"1路真session二值落账",
  "criteria":"注册+转录双快照增长+turn_end=PASS切流,否则FAIL关闭"},
 {"id":"routing-final","deadline":"2026-12-25T18:00:00+08:00","owner":"主会话/§2.2",
  "action":"生产sched.json dynamic_pools回读+DYN真行",
  "criteria":"dynamic_pools=[colab]+DYN-APPLIED/ROUTE真行=PASS"},
 {"id":"dash-final","deadline":"2026-12-25T18:00:00+08:00","owner":"U1 dash侧聊",
  "action":"applied/diff/per-pool对账+transcripts status真行",
  "criteria":"applied=true+diff收敛+status=ok live>0=PASS"},
]

def evaluate(now_iso):
    now = datetime.fromisoformat(now_iso)
    out = []
    for c in CHECKPOINTS:
        mins = (datetime.fromisoformat(c["deadline"]) - now).total_seconds() / 60
        state = "overdue" if mins < 0 else "imminent" if mins <= 120 else "pending"
        out.append({**c, "state": state, "minutes_left": round(mins)})
    overdue = sum(1 for c in out if c["state"] == "overdue")
    return {"now": now_iso, "checkpoints": out, "overdue_count": overdue,
            "rc": 1 if overdue else 0}

if __name__ == "__main__":
    now = sys.argv[1] if len(sys.argv) > 1 else datetime.now().astimezone().isoformat()
    r = evaluate(now)
    for c in r["checkpoints"]:
        print(f"{c['state']:9} {c['id']:18} deadline={c['deadline']} left={c['minutes_left']}min owner={c['owner']} 动作={c['action']} 判据={c['criteria']}")
    print(f"OVERDUE {r['overdue_count']}")
    sys.exit(r["rc"])
