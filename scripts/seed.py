#!/usr/bin/env python3
"""Seed an admin user & sample data into a D1 database via wrangler.

Usage:
  # local
  python3 scripts/seed.py --local --admin-password 'StrongPass123'
  # remote (needs CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID env)
  python3 scripts/seed.py --remote --admin-password 'StrongPass123'

Passwords are hashed with PBKDF2-SHA256/100000 which matches src/lib.js.
"""
import argparse, base64, hashlib, os, secrets, subprocess, json

ITER = 100000

def pbkdf2(password: str):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac('sha256', password.encode(), salt, ITER, dklen=32)
    return f"pbkdf2${ITER}${salt.hex()}${dk.hex()}"

def q(s):
    return "'" + s.replace("'", "''") + "'"

def build_sql(admin_password: str, reset: bool = False) -> str:
    import time
    now = int(time.time())
    hp = pbkdf2(admin_password)
    hp2 = pbkdf2('DemoPass123')
    aff = 'ADMIN' + secrets.token_hex(3).upper()
    aff2 = 'DEMO1' + secrets.token_hex(2).upper()
    rep = "REPLACE" if reset else "IGNORE"
    stmts = []
    if reset:
        # Order matters: children before parents for clean re-seeding.
        stmts += [
            "DELETE FROM logs;",
            "DELETE FROM tokens;",
            "DELETE FROM redemptions;",
            "DELETE FROM admin_audit;",
            "DELETE FROM checkins;",
            "DELETE FROM twofa;",
            "DELETE FROM channels;",
            "DELETE FROM verification_codes;",
            "DELETE FROM auth_failures;",
            "DELETE FROM users;",
        ]
    # Users must stay log-in-able with the seeded passwords. The upsert is
    # keyed on USERNAME, not id: production id=1 is the user's own 'collin'
    # admin account and there is no 'admin' row at all, so the old
    # ON CONFLICT(id) upsert only ever overwrote collin's password while the
    # backtest logging in as 'admin' kept failing (online backtest FAIL
    # "admin login success"). Keying on username guarantees the 'admin' /
    # 'demo' rows exist with the seeded passwords and leaves id=1 'collin'
    # and every other existing row completely untouched. Only
    # password_hash/updated_at are refreshed on conflict, so no other user
    # data (quota, role, aff_code, ...) is ever clobbered. --reset still
    # wipes first and uses plain REPLACE with fixed ids.
    user_cols = "(id,username,password_hash,email,role,status,quota,aff_code,created_at,updated_at)"
    if reset:
        user_stmts = [
            f"INSERT OR REPLACE INTO users {user_cols} "
            f"VALUES (1,'admin',{q(hp)},'admin@newapi.local',10,1,50000000,{q(aff)},{now},{now});",
            f"INSERT OR REPLACE INTO users {user_cols} "
            f"VALUES (2,'demo',{q(hp2)},'demo@newapi.local',1,1,500000,{q(aff2)},{now},{now});",
        ]
    else:
        # No id in the column list: a fresh row gets the next AUTOINCREMENT
        # id; an existing 'admin'/'demo' row only has its password refreshed.
        user_cols_noid = "(username,password_hash,email,role,status,quota,aff_code,created_at,updated_at)"
        user_stmts = [
            f"INSERT INTO users {user_cols_noid} "
            f"VALUES ('admin',{q(hp)},'admin@newapi.local',10,1,50000000,{q(aff)},{now},{now}) "
            "ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash, updated_at=excluded.updated_at;",
            f"INSERT INTO users {user_cols_noid} "
            f"VALUES ('demo',{q(hp2)},'demo@newapi.local',1,1,500000,{q(aff2)},{now},{now}) "
            "ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash, updated_at=excluded.updated_at;",
        ]
    stmts += user_stmts + [
        f"INSERT OR {rep} INTO redemptions (name,code,quota,status,created_at) "
        f"VALUES ('welcome',{q('WELCOME-2026')},500000,1,{now});",
        # Second code used by the backtest to verify the `key` alias contract.
        f"INSERT OR {rep} INTO redemptions (name,code,quota,status,created_at) "
        f"VALUES ('alias-test',{q('ALIAS-2026')},100000,1,{now});",
    ]
    return "\n".join(stmts)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--local', action='store_true')
    ap.add_argument('--remote', action='store_true')
    ap.add_argument('--reset', action='store_true', help='清空后重新填充（回测幂等）')
    ap.add_argument('--admin-password', default='AdminPass123!')
    args = ap.parse_args()
    sql = build_sql(args.admin_password, reset=args.reset)
    path = '/tmp/newapi-seed.sql'
    with open(path, 'w') as f:
        f.write(sql)
    cmd = ['./node_modules/.bin/wrangler', 'd1', 'execute', 'newapi-db',
           '--file', path, '-y']
    cmd.append('--local' if args.local else '--remote')
    print('==> seeding', 'local' if args.local else 'REMOTE', 'D1')
    r = subprocess.run(cmd, cwd=os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if r.returncode != 0:
        raise SystemExit(r.returncode)
    print('==> seed done. admin / demo users ready.')

if __name__ == '__main__':
    main()
