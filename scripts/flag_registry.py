#!/usr/bin/env python3
"""Flag 注册表 (trunk-gate-4): name/default/owner/expiry, 过期清理清单,
重复注册拒绝, UNKNOWN 不填 0 (缺失/未知一律 "UNKNOWN", 与 0/False 可区分)."""
import argparse, json, sys
from dataclasses import dataclass
from datetime import date, datetime

UNKNOWN = "UNKNOWN"

class DuplicateFlagError(ValueError):
    pass

def _parse_date(value):
    if isinstance(value, datetime): return value.date()
    if isinstance(value, date): return value
    return date.fromisoformat(str(value).strip()[:10])

@dataclass(frozen=True)
class Flag:
    name: str
    default: object = UNKNOWN
    owner: object = UNKNOWN
    expiry: object = UNKNOWN

class FlagRegistry:
    def __init__(self):
        self._flags = {}
    def __len__(self): return len(self._flags)
    def register(self, name, default=UNKNOWN, owner=UNKNOWN, expiry=UNKNOWN):
        if not isinstance(name, str) or not name.strip():
            raise ValueError("flag name must be non-empty string")
        name = name.strip()
        if name in self._flags:
            raise DuplicateFlagError(f"duplicate flag: {name}")
        if owner is None or (isinstance(owner, str) and not owner.strip()):
            owner = UNKNOWN
        if default is None:
            default = UNKNOWN
        if expiry is None or expiry == UNKNOWN or (isinstance(expiry, str) and not expiry.strip()):
            expiry = UNKNOWN
        else:
            try: expiry = _parse_date(expiry).isoformat()
            except (ValueError, TypeError) as e:
                raise ValueError(f"invalid expiry for {name}: {expiry!r}") from e
        flag = Flag(name, default, owner, expiry)
        self._flags[name] = flag
        return flag
    def get(self, name):
        return self._flags.get(name, UNKNOWN)
    def value(self, name):
        flag = self._flags.get(name)
        return UNKNOWN if flag is None else flag.default
    def _expired(self, now):
        today = _parse_date(now)
        return sorted((f for f in self._flags.values()
                       if f.expiry != UNKNOWN and _parse_date(f.expiry) < today),
                      key=lambda f: (f.expiry, f.name))
    def _unknown_expiry(self):
        return sorted(f.name for f in self._flags.values() if f.expiry == UNKNOWN)
    def cleanup_list(self, now):
        return [{"name": f.name, "default": f.default, "owner": f.owner,
                 "expiry": f.expiry, "action": "remove"} for f in self._expired(now)]
    def summary(self, now):
        expired, unknown = self._expired(now), self._unknown_expiry()
        return {"total": len(self._flags),
                "expired_count": UNKNOWN if unknown else len(expired),
                "active_count": len(self._flags) - len(expired) - len(unknown),
                "unknown_expiry": unknown}

def main(argv=None):
    p = argparse.ArgumentParser(description="flag registry expired cleanup")
    p.add_argument("path", help="JSON file: [{name,default,owner,expiry},...]")
    p.add_argument("--now", default=date.today().isoformat())
    args = p.parse_args(argv)
    with open(args.path, encoding="utf-8") as fh:
        rows = json.load(fh)
    reg = FlagRegistry()
    for row in rows:
        reg.register(row.get("name"), row.get("default", UNKNOWN),
                     row.get("owner", UNKNOWN), row.get("expiry", UNKNOWN))
    print(json.dumps({"cleanup": reg.cleanup_list(args.now),
                      "summary": reg.summary(args.now)}, ensure_ascii=False))
    return 0

if __name__ == "__main__":
    sys.exit(main())
