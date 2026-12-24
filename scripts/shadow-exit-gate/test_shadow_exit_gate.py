import json, subprocess, sys
from shadow_exit_gate import evaluate, REGISTRY

NOW="2026-12-25T03:05:00+08:00"
def ev(**kw): return {"now":NOW,"items":kw}
def test_registry_six():
    assert [r["id"] for r in REGISTRY]==["trunk","branch-delete","channel-health","instabox","routing","dash-db"]
def test_current_state_overdue_unknown_is_fail():
    # 12-24三项过截止无二值句柄 -> FAIL升P0; 12-25三项未到期无证据 -> UNKNOWN
    r=evaluate(ev())
    assert r["overall"]=="FAIL" and r["rc"]==1
    by={i["id"]:i for i in r["items"]}
    assert by["trunk"]["state"]=="FAIL" and "overdue" in by["trunk"]["reason"]
    assert by["instabox"]["state"]=="UNKNOWN"
def test_pass_requires_handle():
    r=evaluate(ev(trunk={"verdict":"PASS","handle":""}))
    by={i["id"]:i for i in r["items"]}
    assert by["trunk"]["state"]=="FAIL"  # 过截止+无句柄PASS不算
def test_all_pass_with_handles():
    items={r["id"]:{"verdict":"PASS","handle":f"handle-{r['id']}"} for r in REGISTRY}
    r=evaluate(ev(**items)); assert r["overall"]=="PASS" and r["rc"]==0
def test_fail_verdict_needs_successor():
    items={r["id"]:{"verdict":"PASS","handle":"h"} for r in REGISTRY}
    items["instabox"]={"verdict":"FAIL","handle":"canary-fail-log"}
    r=evaluate(ev(**items)); assert r["overall"]=="UNKNOWN"  # FAIL无owner/新截止=未闭环
    items["instabox"].update(owner="keeper",next_deadline="2026-12-25T18:00:00+08:00")
    r=evaluate(ev(**items)); assert r["overall"]=="FAIL" and r["rc"]==1
def test_unknown_verdict_not_zero():
    r=evaluate({"now":"2026-12-24T12:00:00+08:00","items":{}})
    assert r["overall"]=="UNKNOWN" and r["rc"]==2
def test_cli_current_fixture():
    p=subprocess.run([sys.executable,"shadow_exit_gate.py","evidence-current.json"],capture_output=True,text=True)
    assert p.returncode==1 and "FAIL" in p.stdout, p.stdout+p.stderr

if __name__=="__main__":
    fns=[v for k,v in sorted(globals().items()) if k.startswith("test_")]
    for f in fns: f(); print("ok",f.__name__)
    print(f"{len(fns)} passed")
