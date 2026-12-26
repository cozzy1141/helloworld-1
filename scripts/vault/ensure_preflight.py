#!/usr/bin/env python3
"""Vault ensure preflight. colaboratory present but profile/email missing =
DEGRADED_CONTINUE (subset refresh, slug is identity); colaboratory missing =
BLOCKED_SCOPE; missing fields = UNKNOWN (never 0). Metadata only, no tokens."""
import json,sys
COLAB="https://www.googleapis.com/auth/colaboratory"
ALIASES={"profile":"https://www.googleapis.com/auth/userinfo.profile","email":"https://www.googleapis.com/auth/userinfo.email","colaboratory":COLAB}
REQ={COLAB,ALIASES["profile"],ALIASES["email"]}
def _canon(scopes): return {ALIASES.get(str(s).strip(),str(s).strip()) for s in (scopes or [])}
def judge(d):
    accts=d.get("accounts")
    if not isinstance(accts,list) or not accts: return {"verdict":"UNKNOWN","reason":"accounts_missing"}
    usable=[];blocked=[];degraded=[];degraded_scopes=[]
    for a in accts:
        if not a.get("enabled"): continue
        scopes=_canon(a.get("scopes"))
        if COLAB not in scopes: blocked.append({"name":a.get("name"),"missing":["colaboratory"]}); continue
        if a.get("vault_read") is not True: blocked.append({"name":a.get("name"),"missing":["vault_read"]}); continue
        usable.append(a.get("name"))
        if not REQ<=scopes: degraded_scopes.append(a.get("name"))
        if a.get("mirror_write") is not True: degraded.append(a.get("name"))
    if usable:
        return {"verdict":"DEGRADED_CONTINUE" if (degraded or degraded_scopes) else "PASS","usable":usable,"degraded_mirror":degraded,"degraded_scopes":degraded_scopes,"blocked":blocked,"next":"controlled ensure 1 lease (subset refresh); record 5 handles; reauth successor non-blocking"}
    if blocked and all("colaboratory" in str(b) for b in blocked):
        return {"verdict":"BLOCKED_SCOPE","blocked":blocked,"next":"colaboratory未granted才须重授权"}
    return {"verdict":"FAIL","blocked":blocked}
if __name__=="__main__":
    if "--selftest" in sys.argv:
        assert judge({})["verdict"]=="UNKNOWN"
        assert judge({"accounts":[{"name":"a","enabled":1,"scopes":["profile"],"vault_read":True}]})["verdict"]=="BLOCKED_SCOPE"
        r=judge({"accounts":[{"name":"a","enabled":1,"scopes":[COLAB],"vault_read":True,"mirror_write":True}]})
        assert r["verdict"]=="DEGRADED_CONTINUE" and r["degraded_scopes"]==["a"],r
        assert judge({"accounts":[{"name":"a","enabled":1,"scopes":["profile","email",COLAB],"vault_read":True,"mirror_write":False}]})["verdict"]=="DEGRADED_CONTINUE"
        assert judge({"accounts":[{"name":"a","enabled":1,"scopes":["profile","email",COLAB],"vault_read":True,"mirror_write":True}]})["verdict"]=="PASS"
        print("selftest 5/5 PASS"); sys.exit(0)
    print(json.dumps(judge(json.load(sys.stdin)),ensure_ascii=False))
