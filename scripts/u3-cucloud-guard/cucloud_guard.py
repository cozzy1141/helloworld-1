"""cucloud wine-prefix deletion guard (PLAN 3.2 residual).

Any cleanup/retention plan must pass check_cleanup_plan before deleting.
Protected: cucloud wine prefixes (executor-bridge-ui: prefix keep, do not delete).
Refuses: empty/relative paths, the prefixes themselves, anything inside them,
and any ancestor whose recursive delete would take them.
"""
import os

_BASE = "/home/hatch/workspace/cucloud"
PROTECTED = tuple(os.path.join(_BASE, n) for n in
                  ("wineprefix64", "prefix-wow64", "prefix-qemu10", "prefix-qemu32"))

def _norm(p):
    return os.path.normpath(p)

def check_cleanup_plan(paths):
    if not paths:
        return False, "empty plan"
    for p in paths:
        if not p or not os.path.isabs(p):
            return False, f"not absolute: {p!r}"
        n = _norm(p)
        for prot in PROTECTED:
            if n == prot or n.startswith(prot + os.sep) or prot.startswith(n + os.sep):
                return False, f"protected wine prefix in scope: {n} vs {prot}"
    return True, "ok"
