"""pi-acp ensure 失败分类守卫: errclass + 重试上限 + 告警去重.
背景: 12-23 manifest期望sha与源仓不符致 ensure 必失败87次, 无分类/无上限/告警风暴.
与 u3-piacp-guard 区别: 那包守 publish 前置三门; 本包守 ensure 运行时失败处置.
"""
import re

MAX_ATTEMPTS = {"sha_mismatch":0, "override_conflict":0, "download_failed":3, "unknown":1, "ok":0}

def classify(ev):
    if ev.get("ensure_rc")==0:
        return "ok"
    err=(ev.get("error") or "").lower()
    exp, act = ev.get("expected_sha"), ev.get("actual_sha")
    if exp and act and exp!=act:
        return "sha_mismatch"
    if "sha" in err and ("mismatch" in err or "不符" in err or "expected" in err):
        return "sha_mismatch"
    if ev.get("override_present") or "override" in err:
        return "override_conflict"
    hs=ev.get("http_status")
    if (isinstance(hs,int) and hs>=400) or re.search(r"timeout|connection|fetch|download|dns|tls|403|404|5\d\d", err):
        return "download_failed"
    return "unknown"

def retry_decision(errclass, attempt):
    cap=MAX_ATTEMPTS.get(errclass,0)
    retry = attempt<=cap
    return {"retry":retry, "errclass":errclass, "attempt":attempt,
            "backoff_s": min(300, 5*(2**(attempt-1))) if retry else 0,
            "reason": "within_cap" if retry else "cap_exceeded_fail_closed"}

class AlertDedup:
    def __init__(self, window_s=3600):
        self.window_s=window_s; self._seen={}; self.suppressed=0
    def should_alert(self, errclass, key, now):
        k=(errclass,key)
        last=self._seen.get(k)
        if last is not None and now-last<self.window_s:
            self.suppressed+=1; return False
        self._seen[k]=now; return True

def evaluate(events):
    """事件序列判定: 同errclass连发超重试上限=retry_storm FAIL; 告警按(errclass,actual_sha)去重."""
    dedup=AlertDedup(); alerts=0; reasons=[]; counts={}
    for i,ev in enumerate(events):
        cls=classify(ev)
        if cls=="ok":
            counts={}; continue
        counts[cls]=counts.get(cls,0)+1
        if counts[cls] > MAX_ATTEMPTS.get(cls,0)+1 and "retry_storm" not in reasons:
            reasons.append("retry_storm")
        if dedup.should_alert(cls, ev.get("actual_sha") or ev.get("error") or "", now=ev.get("ts", i)):
            alerts+=1
    return {"verdict":"FAIL" if reasons else "PASS", "reasons":reasons,
            "alerts":alerts, "suppressed":dedup.suppressed, "counts":counts}
