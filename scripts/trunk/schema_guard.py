#!/usr/bin/env python3
"""A门#8 schema防撞: 组合门内迁移序号占用登记+撞号整班拒.
输入 candidates_json: [{id, files:[{path, sha256, creates:[table]}]}] 或 --scan 目录.
规则: 1) 同一迁移时间戳ID被两个候选占用(内容不同)=REJECT
2) 与main已占用ID内容不同=REJECT(checksum drift)
3) 两候选同建一表=REJECT 4) 迁移文件名时间戳非法=REJECT
输出 verdict JSON, rc 0=PASS 1=REJECT 2=UNKNOWN(输入缺失不填0)"""
import json,re,sys,hashlib,os
PAT=re.compile(r'migration_(\d{14})_([a-z0-9_]+)\.go$')
CREATE=re.compile(r'CREATE TABLE(?: IF NOT EXISTS)?\s+["`]?(\w+)',re.I)
def scan_tree(root):
    out=[]
    for dp,_,fs in os.walk(root):
        for f in fs:
            m=PAT.search(f)
            if not m: continue
            p=os.path.join(dp,f); data=open(p,'rb').read()
            out.append({"path":os.path.relpath(p,root),"id":m.group(1),"name":m.group(2),
                        "sha256":hashlib.sha256(data).hexdigest(),
                        "creates":CREATE.findall(data.decode('utf-8','ignore'))})
    return out
def judge(main_files,candidates):
    if main_files is None or candidates is None:
        return {"verdict":"UNKNOWN","reason":"missing_input"}
    occ={f["id"]:f for f in main_files}; tables={}
    for f in main_files:
        for t in f.get("creates",[]): tables[t]="main"
    registry=[]; rejects=[]
    for c in candidates:
        for f in c.get("files",[]):
            m=PAT.search(f["path"])
            if not m:
                if "migration_" in f["path"]: rejects.append({"cand":c["id"],"why":"bad_migration_name","path":f["path"]})
                continue
            mid=m.group(1)
            prev=occ.get(mid)
            if prev and prev["sha256"]!=f["sha256"]:
                rejects.append({"cand":c["id"],"why":"migration_id_collision","id":mid,"with":prev.get("owner","main")})
            elif not prev:
                occ[mid]={**f,"owner":c["id"]}
                registry.append({"id":mid,"name":m.group(2),"owner":c["id"],"sha256":f["sha256"]})
            identical = bool(prev and prev["sha256"]==f["sha256"])
            for t in f.get("creates",[]):
                if identical: continue
                if t in tables and tables[t]!=c["id"]:
                    rejects.append({"cand":c["id"],"why":"table_collision","table":t,"with":tables[t]})
                tables.setdefault(t,c["id"])
    return {"verdict":"REJECT" if rejects else "PASS","registry":registry,"rejects":rejects}
if __name__=="__main__":
    if len(sys.argv)>1 and sys.argv[1]=="--selftest":
        main=[{"path":"internal/bridgedb/migration_20261222000000_a.go","id":"20261222000000","sha256":"aa","creates":["gate_runs"]}]
        ok=judge(main,[{"id":"c1","files":[{"path":"internal/bridgedb/migration_20261227010000_b.go","sha256":"bb","creates":["t1"]}]}])
        assert ok["verdict"]=="PASS" and ok["registry"][0]["owner"]=="c1",ok
        col=judge(main,[{"id":"c1","files":[{"path":"x/migration_20261227010000_b.go","sha256":"bb","creates":[]}]},
                        {"id":"c2","files":[{"path":"x/migration_20261227010000_c.go","sha256":"cc","creates":[]}]}])
        assert col["verdict"]=="REJECT",col
        drift=judge(main,[{"id":"c1","files":[{"path":"x/migration_20261222000000_a.go","sha256":"zz","creates":[]}]}])
        assert drift["verdict"]=="REJECT",drift
        tab=judge(main,[{"id":"c1","files":[{"path":"x/migration_20261227010000_b.go","sha256":"bb","creates":["gate_runs"]}]}])
        assert tab["verdict"]=="REJECT",tab
        assert judge(None,[])["verdict"]=="UNKNOWN"
        same=judge(main,[{"id":"c1","files":[{"path":"x/migration_20261227010000_b.go","sha256":"bb","creates":["t1"]}]},
                         {"id":"c2","files":[{"path":"x/migration_20261227010000_b.go","sha256":"bb","creates":["t1"]}]}])
        assert same["verdict"]=="PASS" and len(same["registry"])==1,same
        print("selftest 6/6 PASS"); sys.exit(0)
    if len(sys.argv)>2 and sys.argv[1]=="--judge-file":
        data=json.load(open(sys.argv[2]))
    else:
        data=json.load(sys.stdin)
    r=judge(data.get("main"),data.get("candidates"))
    print(json.dumps(r,ensure_ascii=False))
    sys.exit(0 if r["verdict"]=="PASS" else 1 if r["verdict"]=="REJECT" else 2)
