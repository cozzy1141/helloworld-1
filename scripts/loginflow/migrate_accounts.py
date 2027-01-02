#!/usr/bin/env python3
"""Migrate plaintext daemon accounts.json cookies into broker vault via dash
LoginFlow, then erase cookie_header from the file (ref-only remains).

Usage:
  DASH_URL=https://dash.example DASH_USER=admin DASH_PASS=... \
  python3 migrate_accounts.py /data/accounts.json [--dry-run]

Each account's cookie_header is POSTed once to dash /api/loginflow/accounts
(header format). On success the file is rewritten without cookie_header,
keeping uuid/alias and the returned cred_ref. Values are never printed.
"""
import base64, json, os, sys, urllib.request

def main():
    path = sys.argv[1]
    dry = "--dry-run" in sys.argv
    accounts = json.load(open(path))
    if isinstance(accounts, dict):
        items = list(accounts.values())
    else:
        items = accounts
    dash = os.environ.get("DASH_URL", "").rstrip("/")
    auth = base64.b64encode(
        f"{os.environ.get('DASH_USER','')}:{os.environ.get('DASH_PASS','')}".encode()
    ).decode()
    out = []
    for a in items:
        cookie = a.get("cookie_header") or ""
        row = {k: a.get(k) for k in ("uuid", "alias", "auth_state", "quota_percent") if a.get(k) is not None}
        if not cookie:
            if a.get("cred_ref"):
                row["cred_ref"] = a["cred_ref"]
            out.append(row)
            continue
        if dry:
            print(f"would migrate {a.get('uuid')} (cookie present, not printed)")
            out.append(row)
            continue
        body = json.dumps({"provider": "muse", "channel": "migration", "paste": cookie}).encode()
        req = urllib.request.Request(
            dash + "/api/loginflow/accounts", data=body, method="POST",
            headers={"Content-Type": "application/json", "X-Bridge-Dash": "1",
                     "Authorization": "Basic " + auth})
        with urllib.request.urlopen(req, timeout=60) as r:
            resp = json.load(r)
        acct = resp["account"]
        row.update(uuid=acct["id"], alias=acct.get("email") or row.get("alias"),
                   cred_ref=acct["cred_ref"], auth_state=acct.get("auth_state"))
        print(f"migrated {acct['id']} email={acct.get('email')} canary={acct.get('canary')}")
        out.append(row)
    if dry:
        return
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump({r["uuid"]: r for r in out}, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    print(f"rewrote {path} ref-only, {len(out)} accounts, no cookie_header")

if __name__ == "__main__":
    main()
