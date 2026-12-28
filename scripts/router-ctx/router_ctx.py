"""super-1 Router上下文主干投影:闭集五类确定性组装,同快照同字节。"""
import hashlib, json
KINDS=("user_words","open_rows","frozen_criteria","handles","anomalies")
def project(snapshot):
    out={k:snapshot.get(k,[]) for k in KINDS}
    return out
def digest(snapshot):
    b=json.dumps(project(snapshot),ensure_ascii=False,sort_keys=True).encode()
    return hashlib.sha256(b).hexdigest()
def recall(index,ref,sha256=None):
    e=index.get(ref)
    if e is None: return {"state":"UNKNOWN","ref":ref}
    if sha256 and e.get("sha256")!=sha256: return {"state":"blocked","ref":ref,"reason":"sha_mismatch"}
    return {"state":"OK","ref":ref,"entry":e}
