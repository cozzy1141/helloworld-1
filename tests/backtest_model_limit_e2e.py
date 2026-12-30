#!/usr/bin/env python3
"""End-to-end verification for the token model-limit normalized-match change.

Runs against a live `wrangler dev` worker. Uses an admin session to mint tokens
with various model_limits configurations, then exercises /v1/chat/completions,
/v1/messages and /v1/responses to prove:

  1. REGRESSION (core defect): a whitespace-padded whitelist
     ("gpt-4o, gpt-4o-mini") now admits BOTH models on all 3 protocols
     (the old split(',').includes() returned 403 for the padded second entry),
     while still denying an unlisted model.
  2. Usage API / dashboard echo agree with enforcement (same parser).
  3. Backward compat: exact single-model whitelist still denies others.
  4. Unrestricted tokens (empty model_limits) admit everything.
  5. A non-empty but unparsable whitelist (" , ") stays fail-closed.

Admin credentials come from ADMIN_PASSWORD (default AdminPass123!).

Exit 0 only if every check passes.
"""
import json, os, sys, urllib.request, urllib.error

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8787'
ADMIN_PASSWORD = os.environ.get('ADMIN_PASSWORD', 'AdminPass123!')
UA = 'newapi-model-limit-e2e/1.0'
PASS, FAIL = [], []

def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + ((' :: ' + str(detail)[:160]) if detail else ''))

def req(method, path, data=None, headers=None):
    h = dict(headers or {})
    h.setdefault('user-agent', UA)
    h.setdefault('accept', 'application/json')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h.setdefault('content-type', 'application/json')
    r = urllib.request.Request(BASE + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode() or '{}'), dict(resp.headers)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try: parsed = json.loads(raw)
        except Exception: parsed = {'_raw': raw}
        return e.code, parsed, dict(e.headers)

# --- admin session ---
st, login, _ = req('POST', '/api/user/login',
                   {'username': 'admin', 'password': ADMIN_PASSWORD})
assert st == 200, f'admin login failed: {st} {login}'
cookie = login.get('data', {}).get('cookie') or ''
if not cookie:
    # some builds return Set-Cookie only; fall back to reading it from headers
    st2, _, hdrs = req('POST', '/api/user/login',
                       {'username': 'admin', 'password': ADMIN_PASSWORD})
    sc = hdrs.get('Set-Cookie') or hdrs.get('set-cookie') or ''
    cookie = sc.split(';')[0] if sc else ''
CH = {'cookie': cookie}
print('admin cookie acquired:', bool(cookie))

def mint(name, model_limits):
    st, r, _ = req('POST', '/api/token/',
                   {'name': name, 'unlimited_quota': True,
                    'model_limits': model_limits}, headers=CH)
    key = (r.get('data') or {}).get('key', '')
    return key, r

def chat(key, model):
    return req('POST', '/v1/chat/completions',
               {'model': model, 'messages': [{'role': 'user', 'content': 'hi'}]},
               {'authorization': 'Bearer ' + key})[:2]

def messages(key, model):
    return req('POST', '/v1/messages',
               {'model': model, 'max_tokens': 8,
                'messages': [{'role': 'user', 'content': 'hi'}]},
               {'x-api-key': key, 'anthropic-version': '2023-06-01'})[:2]

def responses(key, model):
    return req('POST', '/v1/responses',
               {'model': model, 'input': 'hi'},
               {'authorization': 'Bearer ' + key})[:2]

def denied(st, body, protocol):
    if protocol == 'messages':
        return st == 403 and (body.get('error') or {}).get('type') == 'permission_error'
    return st == 403 and 'not allowed' in str((body.get('error') or {}).get('message', '')).lower()

def allowed(st):
    # echo fallback returns 200; a real upstream error may be 5xx — accept any
    # non-403 as "passed the whitelist gate".
    return st != 403

# ===== 1. whitespace-padded config (core defect) on all 3 protocols =====
key, _ = mint('e2e-space', 'gpt-4o, gpt-4o-mini')
assert key.startswith('sk-'), 'token mint failed'
for label, fn in [('chat', chat), ('messages', messages), ('responses', responses)]:
    s, b = fn(key, 'gpt-4o-mini')  # padded second entry — old impl returned 403
    check(f'space cfg: {label} admits padded 2nd model', allowed(s), f'status={s}')
    s2, b2 = fn(key, 'deepseek-chat')  # unlisted model must still be denied
    check(f'space cfg: {label} denies unlisted model', denied(s2, b2, label), f'status={s2}')

# ===== 2. usage API + dashboard echo agree with enforcement =====
st, usage, _ = req('GET', '/api/usage/token/', headers={'authorization': 'Bearer ' + key})
ud = usage.get('data') or {}
check('usage map has padded model parsed', (ud.get('model_limits') or {}).get('gpt-4o-mini') is True, ud.get('model_limits'))
st, lst, _ = req('GET', '/api/token/', headers=CH)
items = (lst.get('data') or {}).get('items') or []
# tokenView key is a masked prefix; locate by name instead
mine = next((x for x in items if x.get('name') == 'e2e-space'), None)
check('dashboard echo trims padded names', bool(mine) and set(mine.get('model_limits') or []) == {'gpt-4o', 'gpt-4o-mini'},
      (mine or {}).get('model_limits'))

# ===== 3. backward compat: exact single-model whitelist =====
key2, _ = mint('e2e-exact', 'gpt-4o-mini')
for label, fn in [('chat', chat), ('messages', messages), ('responses', responses)]:
    s, b = fn(key2, 'gpt-4o')  # not in single-model whitelist
    check(f'exact cfg: {label} still denies other model', denied(s, b, label), f'status={s}')
    s2, _ = fn(key2, 'gpt-4o-mini')
    check(f'exact cfg: {label} admits the one model', allowed(s2), f'status={s2}')

# ===== 4. unrestricted token =====
key3, _ = mint('e2e-open', '')
s, _ = chat(key3, 'gpt-4o')
check('empty whitelist: unrestricted token admits model', allowed(s), f'status={s}')

# ===== 5. non-empty but unparsable whitelist stays fail-closed =====
key4, _ = mint('e2e-blank', ' , ')
for label, fn in [('chat', chat), ('messages', messages), ('responses', responses)]:
    s, b = fn(key4, 'gpt-4o')
    check(f'blank cfg: {label} fails closed', denied(s, b, label), f'status={s}')

print(f'\n{len(PASS)} passed, {len(FAIL)} failed')
sys.exit(1 if FAIL else 0)
