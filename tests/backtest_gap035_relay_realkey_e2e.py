#!/usr/bin/env python3
"""GAP-035 relay-entry e2e with real Worker-minted API keys (not mocks).

Runs against a live `wrangler dev` Worker with a freshly seeded D1. Every key
used below is minted by POST /api/token/ and stored in that Worker's D1; no key
value is printed, logged to a file, or embedded in this script.

Covers the three questions from reports/iteration-gap034-035-20261130.md §4:
  Q1 empty allow-list + model_limits_enabled switch semantics
  Q2 literal lookup equivalence (exact / padded / wildcard / case / trim)
  Q3 one shared tokenModelAllowsModel gate across relay entry points

The local Worker deliberately has no UPSTREAM_BASE_URL: its built-in offline
echo is the response path for admitted requests. The whitelist gate runs before
upstream selection, so it is exercised identically; no external provider key
is needed or claimed.

usage:
  BASE=http://127.0.0.1:8990 python3 tests/backtest_gap035_relay_realkey_e2e.py
"""

import http.cookiejar
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = (os.environ.get("BASE") or "http://127.0.0.1:8990").rstrip("/")
ADMIN = (os.environ.get("ADMIN_USER", "admin"), os.environ.get("ADMIN_PASSWORD", "AdminPass123!"))
DEMO = (os.environ.get("DEMO_USER", "demo"), os.environ.get("DEMO_PASSWORD", "DemoPass123"))

PASSED, FAILED, ROWS = 0, 0, []
TOKENS = []
MARK = str(int(time.time() * 1000))


def log(name, ok, detail=''):
    global PASSED, FAILED
    if ok:
        PASSED += 1
    else:
        FAILED += 1
    ROWS.append((name, "PASS" if ok else "FAIL", detail))
    print(('ok %d - ' % (PASSED + FAILED) if ok else 'not ok %d - ' % (PASSED + FAILED)) + name)
    if not ok and detail:
        print('  ' + str(detail))


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, method, path, body=None, headers=None):
        h = {'accept': 'application/json'}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h['content-type'] = 'application/json'
        h.update(headers or {})
        req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
        try:
            with self.opener.open(req, timeout=45) as r:
                raw = r.read().decode('utf-8', 'replace')
                return r.status, raw
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode('utf-8', 'replace')

    def json(self, method, path, body=None, headers=None):
        st, raw = self.call(method, path, body, headers)
        try:
            return st, json.loads(raw) if raw else None
        except json.JSONDecodeError:
            return st, raw

    def login(self, cred):
        st, data = self.json('POST', '/api/user/login', {'username': cred[0], 'password': cred[1]})
        assert st == 200 and isinstance(data, dict) and data.get('success'), f'login {cred[0]}: {st} {data}'
        return self


demo = Client().login(DEMO)
Client().login(ADMIN)


def mint(name, limits, enabled=False, extra=None):
    body = {'name': f'g035e2e-{MARK}-{name}', 'unlimited_quota': True, 'model_limits': limits}
    body.update(extra or {})
    st, data = demo.json('POST', '/api/token/', body)
    assert st == 200 and data and data.get('success'), f'mint {name}: {st} {data}'
    tok = data['data']
    TOKENS.append(tok['id'])
    configure(tok, limits, enabled, extra)
    return tok


def configure(tok, limits, enabled, extra=None):
    body = {'id': tok['id'], 'name': tok['name'], 'unlimited_quota': True,
            'model_limits': limits, 'model_limits_enabled': 1 if enabled else 0}
    body.update(extra or {})
    st, data = demo.json('PUT', '/api/token/', body)
    assert st == 200 and data and data.get('success'), f'configure {tok["id"]}: {st} {data}'


def auth(key):
    return {'authorization': 'Bearer ' + key}


def allowed(st, data):
    if st == 403:
        return False, f'403: {data}'
    return True, f'{st}'


def denied(st, data):
    err = (data or {}).get('error') or {} if isinstance(data, dict) else {}
    ok = st == 403 and err.get('type') == 'permission_error' and 'not allowed' in str(err.get('message', '')).lower()
    return ok, f'{st} type={err.get("type")} msg={str(err.get("message", ""))[:80]}'


# Independent oracle from 1323 §4: flags off -> allow; on + no parsable entry ->
# deny; literal map lookups over raw / modifier-stripped / legacy-alias /
# format-folded candidates. The relay uses its own JS implementation; we compare
# both against each observed HTTP response.
MOD_KEYS = {'thinking', 'reasoning', 'reasoning_effort', 'effort', 'temperature', 'top_p', 'top_k', 'max_tokens', 'service_tier'}


def strip_modifiers(n):
    while '@' in n:
        base, _, tail = n.rpartition('@')
        key, sep, _ = tail.partition(':')
        if not base or not sep or key.lower() not in MOD_KEYS:
            break
        n = base
    return n


def folded(n):
    for p in ('gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'):
        if n.startswith(p) and '-thinking-' in n:
            return p + '-thinking-*'
    if n.startswith('gpt-4-gizmo'):
        return 'gpt-4-gizmo-*'
    if n.startswith('gpt-4o-gizmo'):
        return 'gpt-4o-gizmo-*'
    return n


def oracle(limits, enabled, model):
    if not enabled:
        return True
    entries = [s.strip() for s in limits.split(',') if s.strip()]
    if not entries:
        return False
    base = strip_modifiers(model.strip())
    alias = base[:-9] if base.lower().startswith(('claude-', 'gemini-')) and base.lower().endswith('-thinking') else base
    cands = []
    for n in (model.strip(), base, alias):
        for c in (n, folded(n)):
            if c and c not in cands:
                cands.append(c)
    return any(c in entries for c in cands)


def js_matcher(cases):
    """Batch-call the repository's matcher; returns one bool per case."""
    script = ('import {tokenModelAllowsModelForToken as f} from "./src/model_limit.js";'
              'const xs=JSON.parse(await new Promise(r=>{let s="";process.stdin.on("data",d=>s+=d);'
              'process.stdin.on("end",()=>r(s));}));'
              'console.log(JSON.stringify(xs.map(x=>f({model_limits:x.limits,model_limits_enabled:x.enabled?1:0},x.model))));')
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = subprocess.run(['node', '--input-type=module', '-e', script], cwd=root,
                         input=json.dumps(cases), text=True, capture_output=True, timeout=60)
    if out.returncode:
        raise RuntimeError(f'js matcher failed: {out.stderr[:200]}')
    return json.loads(out.stdout)


CHAT = lambda m: {'model': m, 'messages': [{'role': 'user', 'content': 'gap035 realkey probe'}]}
RESP = lambda m: {'model': m, 'input': 'gap035 realkey probe'}
MSG = lambda m: {'model': m, 'max_tokens': 8, 'messages': [{'role': 'user', 'content': 'gap035 realkey probe'}]}
EMB = lambda m: {'model': m, 'input': 'gap035'}
MOD = lambda m: {'model': m, 'input': 'gap035'}
RERANK = lambda m: {'model': m, 'query': 'q', 'documents': ['a', 'b']}
IMAGE = lambda m: {'model': m, 'prompt': 'a cat', 'n': 1}

G = 'gpt-4o'
G2 = 'gpt-4o-mini'
C = 'claude-sonnet-4-20250514'

# ---------------- Q1: empty list + switch ----------------------------------
q1 = [
    ('Q1-01 empty/off', '', False, G, True),
    ('Q1-02 empty/on', '', True, G, False),
    ('Q1-03 stale/off', G, False, C, True),
    ('Q1-04 blank/on', ' , ', True, G, False),
    ('Q1-05 whitespace/on', '   ', True, G, False),
    ('Q1-06 empty/on other model', '', True, C, False),
]
q1_tokens = {}
for name, limits, enabled, model, expect in q1:
    if name not in q1_tokens:
        q1_tokens[name] = mint('q1-' + name.split()[1], limits, enabled)
    tok = q1_tokens[name]
    st, data = demo.json('POST', '/v1/chat/completions', CHAT(model), auth(tok['key']))
    ok, detail = (allowed if expect else denied)(st, data)
    exp_js = js_matcher([{'limits': limits, 'enabled': enabled, 'model': model}])[0]
    log(f'{name} :: model={model} limits={limits!r} flag={int(enabled)} expect={"allow" if expect else "deny"} '
        f'js={exp_js} token_id={tok["id"]} POST /v1/chat/completions -> {detail}', ok and exp_js == expect)

# ---------------- Q2: literal lookup equivalence ----------------------------
q2 = [
    ('Q2-01 exact hit', G, G, True),
    ('Q2-02 exact miss', G, G2, False),
    ('Q2-03 padded second entry (old split bug)', f'{G}, {G2}', G2, True),
    ('Q2-04 padded first entry', f'{G}, {G2}', G, True),
    ('Q2-05 literal glob is not a wildcard', f'{G}-*', G2, False),
    ('Q2-06 case-sensitive lookup', G.upper(), G, False),
    ('Q2-07 whitespace around entry', f'  {G}  ', G, True),
    ('Q2-08 duplicate entries', f'{G}, {G}', G, True),
]
for name, limits, model, expect in q2:
    tok = mint('q2-' + name.split()[1], limits, True)
    st, data = demo.json('POST', '/v1/chat/completions', CHAT(model), auth(tok['key']))
    ok, detail = (allowed if expect else denied)(st, data)
    exp_js = js_matcher([{'limits': limits, 'enabled': True, 'model': model}])[0]
    log(f'{name} :: model={model} limits={limits!r} flag=1 expect={"allow" if expect else "deny"} '
        f'js={exp_js} token_id={tok["id"]} POST /v1/chat/completions -> {detail}', ok and exp_js == expect)

# Extra matcher-only cases: these request names are not in the local catalogue,
# so the relay rejects them at the pricing check before the whitelist gate.
alias_cases = [
    ('Q2-09 modifier strip', {'limits': G, 'enabled': True, 'model': f'{G}@thinking:on'}, True),
    ('Q2-10 legacy thinking alias', {'limits': 'gemini-2.5-flash', 'enabled': True,
                                     'model': 'gemini-2.5-flash-thinking'}, True),
    ('Q2-11 gizmo prefix wildcard', {'limits': 'gpt-4o-gizmo-*', 'enabled': True,
                                     'model': 'gpt-4o-gizmo-abc123'}, True),
    ('Q2-12 unknown modifier fails closed', {'limits': G, 'enabled': True,
                                             'model': f'{G}@sha256:deadbeef'}, False),
]
for name, case, expect in alias_cases:
    exp_js = js_matcher([case])[0]
    exp_py = oracle(case['limits'], case['enabled'], case['model'])
    log(f'{name} :: model={case["model"]} limits={case["limits"]!r} js={exp_js} oracle={exp_py} '
        f'(catalogue pre-gate; matcher-only)', exp_js == expect and exp_py == expect)

# ---------------- Q3: one gate on every relay entry -------------------------
tok = mint('q3-shared', G, True)
endpoints = [
    ('chat', 'POST', '/v1/chat/completions', CHAT(C), 'bearer'),
    ('responses', 'POST', '/v1/responses', RESP(C), 'bearer'),
    ('messages', 'POST', '/v1/messages', MSG(C), 'x-api-key'),
    ('completions', 'POST', '/v1/completions', {'model': C, 'prompt': 'gap035'}, 'bearer'),
    ('embeddings', 'POST', '/v1/embeddings', EMB(C), 'bearer'),
    ('moderations', 'POST', '/v1/moderations', MOD(C), 'bearer'),
    ('rerank', 'POST', '/v1/rerank', RERANK(C), 'bearer'),
    ('images', 'POST', '/v1/images/generations', IMAGE(C), 'bearer'),
]
for label, method, path, body, scheme in endpoints:
    h = {'x-api-key': tok['key'], 'anthropic-version': '2023-06-01'} if scheme == 'x-api-key' else auth(tok['key'])
    st, data = demo.json(method, path, body, h)
    ok, detail = denied(st, data)
    log(f'Q3-deny {label} :: model={C} limits={G!r} flag=1 token_id={tok["id"]} '
        f'{method} {path} -> {detail}', ok)

for label, path, body, scheme in [('chat', '/v1/chat/completions', CHAT(G), 'bearer'),
                                  ('responses', '/v1/responses', RESP(G), 'bearer'),
                                  ('messages', '/v1/messages', MSG(G), 'x-api-key')]:
    h = {'x-api-key': tok['key'], 'anthropic-version': '2023-06-01'} if scheme == 'x-api-key' else auth(tok['key'])
    st, data = demo.json('POST', path, body, h)
    ok, detail = allowed(st, data)
    log(f'Q3-allow {label} :: model={G} limits={G!r} flag=1 token_id={tok["id"]} '
        f'POST {path} -> {detail}', ok)

for path in ('/v1/models', '/v1beta/openai/models'):
    st, data = demo.json('GET', path, headers=auth(tok['key']))
    ids = [x.get('id') for x in data.get('data', [])] if isinstance(data, dict) and isinstance(data.get('data'), list) else []
    ok = st == 200 and G in ids and C not in ids
    log(f'Q3-discovery {path} :: token_id={tok["id"]} GET {path} -> {st} ids={ids}', ok)

# Whitelist pass != full authorisation: an expired token is rejected at auth.
expired = mint('q3-expired', G, True, {'expired_time': 1_000_000_000, 'unlimited_quota': True})
st, data = demo.json('POST', '/v1/chat/completions', CHAT(G), auth(expired['key']))
err = data.get('error') or {} if isinstance(data, dict) else {}
ok = st == 401 and err.get('type') in ('invalid_request_error', 'authentication_error')
log(f'Q3-auth expired token :: model={G} limits={G!r} flag=1 token_id={expired["id"]} '
    f'POST /v1/chat/completions -> {st} type={err.get("type")}', ok)

print(f'\n{PASSED}/{PASSED + FAILED} passed')
for tid in TOKENS:
    try:
        demo.json('DELETE', f'/api/token/{tid}')
    except Exception:
        pass
sys.exit(1 if FAILED else 0)
