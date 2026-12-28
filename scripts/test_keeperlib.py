import json, os, sys
sys.path.insert(0, 'scripts')
from keeperlib import canonical, load_json, atomic_write_json, verdict
assert canonical({"b":1,"a":2}) == '{"a":2,"b":1}'
p='/tmp/keeperlib-t.json'; atomic_write_json(p, {"x":[1,2]})
assert load_json(p) == {"x":[1,2]} and not os.path.exists(p+'.tmp')
assert verdict(True, True)=='PASS' and verdict(True, False)=='UNKNOWN' and verdict(False, True)=='FAIL'
print('keeperlib tests PASS')
atomic_write_json(p, {"b":1,"a":2}, indent=1)
assert open(p).read() == '{\n "a": 2,\n "b": 1\n}\n'
print('indent PASS')
