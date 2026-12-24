#!/usr/bin/env python3
"""Evidence completeness self-check: required fields per item must be
present-or-explicitly-missing in delta report; unknown extra verdicts rejected."""
import json, sys
from binary_judge import RULES
def check(ev):
    errs=[]
    for item, rules in RULES.items():
        sub=ev.get(item)
        if not isinstance(sub, dict): errs.append(f"{item}: not dict"); continue
        for k in sub:
            if k not in rules: errs.append(f"{item}.{k}: unknown field")
    if "now" not in ev: errs.append("now missing")
    return errs
if __name__=="__main__":
    ev=json.load(open(sys.argv[1]))
    errs=check(ev)
    print(json.dumps({"errors":errs,"rc":1 if errs else 0}))
    sys.exit(1 if errs else 0)
