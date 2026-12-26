import sys; sys.path.insert(0,"harness"); sys.path.insert(0,"scripts/vault")
import oauth_scopes as o, ensure_preflight as e
assert o.refresh_scopes(["profile","email",o.COLABORATORY])==[o.COLABORATORY]
assert o.scopes_degraded([o.COLABORATORY]) is True
assert o.scopes_degraded(list(o.REQUIRED_SCOPES)) is False
m=o.degraded_meta([o.COLABORATORY]); assert m["scopes_degraded"]=="true" and "colaboratory" in m["granted_scopes"]
assert e.judge({"accounts":[{"name":"x","enabled":1,"scopes":[o.COLABORATORY],"vault_read":True,"mirror_write":True}]})["verdict"]=="DEGRADED_CONTINUE"
print("test_scope_degrade 5/5 PASS")
