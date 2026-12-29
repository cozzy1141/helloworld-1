"""keeper py 公共库: canonical/load/atomic/verdict 单源。"""
import json, os
def canonical(obj): return json.dumps(obj, sort_keys=True, separators=(',',':'), ensure_ascii=False)
def load_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as f: return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        if default is not None: return default
        raise
def atomic_write_json(path, obj, indent=None):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f: f.write((json.dumps(obj, sort_keys=True, ensure_ascii=False, indent=indent) if indent is not None else canonical(obj)) + '\n')
    os.replace(tmp, path)
def verdict(ok, evidence):
    return {(False,True):'FAIL',(False,False):'FAIL',(True,True):'PASS',(True,False):'UNKNOWN'}[(bool(ok),bool(evidence))]
