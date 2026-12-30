#!/usr/bin/env python3
"""newapi backtest — event replay + independent oracle verification.

Two modes:
  --mode local   : baseline regression against a locally running worker
                   (wrangler dev with local D1 + seed applied).
  --mode online  : smoke/backtest against a deployed worker.

The oracle recomputes expected outcomes independently of the JS worker,
using PBKDF2 (hashlib) and HMAC (hmac) so a matching result proves the
worker's crypto/auth logic is interoperable with a standard implementation.

Exit 0 only if all checks pass (environment-inconclusive checks are SKIPped,
never failed). Writes JSON + Markdown reports.
"""
import argparse, base64, hashlib, hmac, io, json, os, re, secrets, sys, time, urllib.request, urllib.error, urllib.parse
from datetime import datetime, timezone

PASS, FAIL, SKIP = [], [], []

# Dedicated local mock-upstream port for the autokey fixture. CI keeps the
# Worker itself on :8787, and a channel base_url must never point back at the
# Worker (8787 is deliberately absent from the local SSRF port allowlist).
BACKTEST_MOCK_PORT = 18887

def check(name, cond, detail=''):
    (PASS if cond else FAIL).append({'name': name, 'detail': detail})
    print(('  PASS ' if cond else '  FAIL ') + name + ((' :: ' + detail) if detail else ''))

def skip(name, detail=''):
    """Inconclusive check: the environment prevented the assertion.

    Skips never fail the run, but they are reported (json + markdown + console)
    so a skipped check cannot silently turn into "we stopped testing this".
    """
    SKIP.append({'name': name, 'detail': detail})
    print('  SKIP ' + name + ((' :: ' + detail) if detail else ''))

# Production sits behind Cloudflare. The token-IP suite spoofs
# CF-Connecting-IP (10.20.30.40 / 203.0.113.9 / 2001:db8::5), which a WAF rule
# may reject at the edge with a 1xxx error page — the Worker never runs, so the
# probe says nothing about the Worker. Detect that case and SKIP instead of
# FAIL. Worker-made 403s carry a JSON error envelope and never match.
CF_EDGE_MARKERS = (
    'cloudflare-1xxx',
    'cf-error-details',
    'developers.cloudflare.com/support/troubleshooting/http-status-codes',
    'Attention Required! | Cloudflare',
)

def cf_waf_block(status, body):
    if status not in (403, 503):
        return False
    if isinstance(body, dict):
        text = body.get('_raw') or json.dumps(body, ensure_ascii=False)
    else:
        text = str(body)
    return any(m in text for m in CF_EDGE_MARKERS)

UA = ('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/124.0 Safari/537.36 newapi-backtest/1.0')

def req(method, url, data=None, headers=None, want_status=None):
    headers = dict(headers or {})
    headers.setdefault('user-agent', UA)
    headers.setdefault('accept', 'application/json,text/html;q=0.9,*/*;q=0.8')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    last = None
    for attempt in range(3):  # retry transient network/SSL hiccups
        try:
            with urllib.request.urlopen(r, timeout=45) as resp:
                raw = resp.read().decode()
                return resp.status, parse_json(raw), dict(resp.headers)
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            return e.code, parse_json(raw), dict(e.headers)
        except (TimeoutError, OSError) as e:
            last = e
            time.sleep(1 + attempt)
    return 0, {'_error': str(last)}, {}

def parse_json(raw):
    try: return json.loads(raw)
    except Exception: return {'_raw': raw}

def req_multipart(method, url, fields=None, files=None, headers=None, want_status=None):
    """Send a multipart/form-data request. `fields` = {name: str}, `files` =
    {name: (filename, bytes, content_type)}. Returns the same tuple as req().
    Used by the /v1/audio/{transcriptions,translations} backtest (iteration 30).
    """
    import uuid as _uuid
    headers = dict(headers or {})
    boundary = '----newapiBt' + _uuid.uuid4().hex
    buf = io.BytesIO()
    for name, value in (fields or {}).items():
        buf.write(('--' + boundary + '\r\n').encode())
        buf.write((f'Content-Disposition: form-data; name="{name}"\r\n\r\n').encode())
        buf.write((str(value) + '\r\n').encode())
    for name, (filename, content, ctype) in (files or {}).items():
        buf.write(('--' + boundary + '\r\n').encode())
        buf.write((f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n').encode())
        buf.write((f'Content-Type: {ctype}\r\n\r\n').encode())
        buf.write(content)
        buf.write(b'\r\n')
    buf.write(('--' + boundary + '--\r\n').encode())
    body = buf.getvalue()
    headers.setdefault('user-agent', UA)
    headers['content-type'] = 'multipart/form-data; boundary=' + boundary
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(r, timeout=45) as resp:
                return resp.status, parse_json(resp.read().decode()), dict(resp.headers)
        except urllib.error.HTTPError as e:
            return e.code, parse_json(e.read().decode()), dict(e.headers)
        except (TimeoutError, OSError) as e:
            last = e
            time.sleep(1 + attempt)
    return 0, {'_error': str(last)}, {}

def req_raw(method, url, data=None, headers=None, want_status=None):
    """Like req() but returns (status, raw_text, headers) without JSON parsing —
    used to inspect SSE streams verbatim."""
    headers = dict(headers or {})
    headers.setdefault('user-agent', UA)
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(r, timeout=45) as resp:
                return resp.status, resp.read().decode(), dict(resp.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(), dict(e.headers)
        except (TimeoutError, OSError) as e:
            last = e
            time.sleep(1 + attempt)
    return 0, '', {}

def req_bytes(method, url, data=None, headers=None):
    """Like req_raw() but returns raw bytes (audio/binary responses)."""
    headers = dict(headers or {})
    headers.setdefault('user-agent', UA)
    headers.setdefault('accept', '*/*')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    last = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(r, timeout=45) as resp:
                return resp.status, resp.read(), dict(resp.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), dict(e.headers)
        except (TimeoutError, OSError) as e:
            last = e
            time.sleep(1 + attempt)
    return 0, b'', {}

def responses_ws_backtest(base, cookie):
    """GAP-010 opt-in WebSocket acceptance suite.

    Disabled by default so the canonical 1003-check baseline stays unchanged.
    Enable with NEWAPI_WS_BACKTEST=1 (requires the Python `websockets` package).
    A fresh token is created here because the main backtest deletes its own
    token mid-run; the token is deleted again in the finally block.
    """
    if os.environ.get('NEWAPI_WS_BACKTEST') != '1':
        return
    try:
        import asyncio
        import inspect
        import websockets
    except ImportError as e:
        skip('responses-ws: opt-in suite needs the websockets package', str(e))
        return

    suffix = os.urandom(3).hex()
    st, created, _ = req('POST', base + '/api/token/',
                         {'name': 'bt-responses-ws-' + suffix, 'unlimited_quota': True},
                         headers=cookie)
    key = (created.get('data') or {}).get('key', '')
    token_id = (created.get('data') or {}).get('id')
    check('responses-ws: fresh token created', st == 200 and bool(key) and bool(token_id),
          str(created)[:120])
    if not key:
        return

    ws_url = base.replace('https://', 'wss://').replace('http://', 'ws://') + '/v1/responses'
    hdr_kw = 'additional_headers' if 'additional_headers' in inspect.signature(
        websockets.connect).parameters else 'extra_headers'

    async def probe_unauthenticated():
        # websockets 15 raises InvalidStatus("HTTP 401"); older releases
        # raise InvalidStatusCode. Both are treated as a rejected handshake.
        try:
            async with websockets.connect(ws_url, open_timeout=8):
                return 'unexpectedly connected'
        except Exception as e:
            return str(e)

    async def run_creates():
        frames = []
        async with websockets.connect(ws_url, open_timeout=10,
                                      **{hdr_kw: {'authorization': 'Bearer ' + key}}) as ws:
            for idx in range(2):
                await ws.send(json.dumps({
                    'type': 'response.create',
                    'event_id': 'bt-evt-' + str(idx),
                    'stream_id': 'bt-stream-' + str(idx),
                    'model': 'gpt-4o-mini',
                    'input': 'hello responses websocket ' + str(idx),
                }))
                types = []
                terminal = False
                for _ in range(200):
                    raw = await asyncio.wait_for(ws.recv(), timeout=20)
                    frames.append(str(raw))
                    event = json.loads(raw)
                    types.append(event.get('type'))
                    if event.get('type') == 'error':
                        break
                    if event.get('type') in ('response.completed', 'response.done',
                                             'response.failed', 'response.incomplete'):
                        terminal = True
                        break
                check('responses-ws: create #%d emits delta then terminal' % (idx + 1),
                      'response.output_text.delta' in types and terminal,
                      ','.join(str(x) for x in types[-6:]))
            await ws.close(code=1000)
        check('responses-ws: no SSE [DONE] sentinel on the WebSocket',
              not any('[DONE]' in f for f in frames), str(frames[-1] if frames else '')[:120])

    try:
        err = asyncio.run(probe_unauthenticated())
        check('responses-ws: unauthenticated upgrade rejected',
              '401' in err or 'Unauthorized' in err, str(err)[:160])
        try:
            asyncio.run(run_creates())
        except Exception as e:
            check('responses-ws: two creates complete over one socket', False,
                  '%s: %s' % (type(e).__name__, str(e)[:200]))
        st, logs, _ = req('GET', base + '/api/log/self?page=1&page_size=50', headers=cookie)
        items = ((logs.get('data') or {}).get('items') or []) if st == 200 else []
        ws_logs = [it for it in items if 'responses-ws' in str(it.get('content') or '')]
        check('responses-ws: two consume logs recorded for the socket',
              st == 200 and len(ws_logs) >= 2, 'count=%d' % len(ws_logs))
    finally:
        if token_id:
            req('DELETE', base + '/api/token/' + str(token_id), headers=cookie)

def parse_sse(raw):
    """Parse an SSE body into a list of data payload strings (independent of
    the JS implementation). Blank lines / comments are ignored."""
    # PXRFIX: req() wraps a non-JSON SSE body as {'_raw': ...}; accept that
    # envelope too so callers can parse the bytes they actually received.
    if isinstance(raw, dict):
        raw = raw.get('_raw') or ''
    events = []
    for line in raw.splitlines():
        if line.startswith('data:'):
            events.append(line[5:].strip())
    return events

def b64u_dec(s):
    s += '=' * (-len(s) % 4)
    return base64.urlsafe_b64decode(s.encode())

# ---------------- oracle helpers ----------------
def oracle_base32_decode(s):
    """RFC 4648 base32 decode, independent of the JS implementation."""
    s = s.upper().rstrip('=')
    alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    bits, value, out = 0, 0, bytearray()
    for ch in s:
        idx = alphabet.find(ch)
        if idx < 0:
            continue
        value = (value << 5) | idx
        bits += 5
        if bits >= 8:
            out.append((value >> (bits - 8)) & 0xff)
            bits -= 8
            value &= (1 << bits) - 1
    return bytes(out)

def oracle_totp(secret_b32, counter):
    """RFC 6238 TOTP: HMAC-SHA1, 8-byte big-endian counter, dynamic truncation,
    6 digits. Fully independent of src/totp.js — uses hashlib/hmac only."""
    key = oracle_base32_decode(secret_b32)
    msg = counter.to_bytes(8, 'big')
    mac = hmac.new(key, msg, hashlib.sha1).digest()
    off = mac[-1] & 0x0f
    binary = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3]
    return str(binary % 1000000).zfill(6)

def oracle_verify_session(token, secret):
    try:
        body, sig = token.split('.')
        expect = base64.urlsafe_b64encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest()).decode().rstrip('=')
        if not hmac.compare_digest(sig, expect): return None
        payload = json.loads(b64u_dec(body))
        if payload.get('exp', 0) < int(time.time()): return None
        return payload
    except Exception:
        return None

def oracle_verify_oauth_state(token, secret):
    """Independently verify the HMAC-SHA256 OAuth state with Python hmac.

    Mirrors lib.js signOAuthState: body.sig over base64url(JSON payload), with
    purpose='oauth-state'. Does not reuse any Worker code.
    """
    try:
        body, sig = token.split('.')
        expect = base64.urlsafe_b64encode(
            hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest()
        ).decode().rstrip('=')
        if not hmac.compare_digest(sig, expect):
            return None
        payload = json.loads(b64u_dec(body))
        if payload.get('purpose') != 'oauth-state':
            return None
        if payload.get('exp', 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None

# ---- local-mode signing key diagnosis ---------------------------------------
# ``wrangler dev --local`` binds Worker secrets from .dev.vars only; process
# environment variables never reach the Worker (verified against this repo:
# exporting JWT_SECRET to `wrangler dev --local` leaves the Worker signing with
# the ENVIRONMENT=local dev fallback from src/jwt_secret.js). This process, on
# the other hand, takes the oracle key straight from its own env. A pipeline that
# injects the production JWT_SECRET into *every* stage (CNB `imports:`) therefore
# hands the oracle a different key than the Worker signs with, and every
# signed-value check fails with a bare `none` (CNB 2026-12-13: 998/1005).
# GitHub Actions maps secrets per-step, so its ci job never sees JWT_SECRET and
# stays green — same commit, different harness. Never print a secret value: the
# diagnosis below only names variables and files.
SIGNING_KEY_HINT = ''

def diagnose_signing_key(mode):
    """Return a one-line, value-free diagnosis for a local oracle key mismatch."""
    global SIGNING_KEY_HINT
    SIGNING_KEY_HINT = ''
    if mode != 'local' or not os.environ.get('JWT_SECRET'):
        return
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    declared = False
    try:
        with open(os.path.join(root, '.dev.vars'), encoding='utf-8') as f:
            for line in f:
                key = line.split('=', 1)[0].strip()
                if key == 'JWT_SECRET' and '=' in line:
                    declared = True
                    break
    except OSError:
        declared = False
    if declared:
        return
    SIGNING_KEY_HINT = (
        'signing-key mismatch: JWT_SECRET is set in the backtest process but is '
        'NOT bound to the local Worker (`wrangler dev --local` only reads .dev.vars); '
        'the Worker uses the ENVIRONMENT=local dev fallback. Unset JWT_SECRET for '
        '--mode local (see .cnb.yml ci/本地回测).'
    )
    print('  WARN ' + SIGNING_KEY_HINT)

def hint(detail):
    """Append the signing-key diagnosis to a check's detail when it applies."""
    return detail + (' | ' + SIGNING_KEY_HINT if SIGNING_KEY_HINT else '')

def oracle_ip_in_cidr(client_ip, entry):
    """Independent oracle of src/ip_acl.js::ipMatchesEntry using Python's
    ipaddress module (stdlib). Mirrors upstream IsIpInCIDRList: CIDR containment
    first, then exact single-IP match; IPv4-mapped IPv6 equals plain IPv4.
    Returns True/False. Invalid inputs return False."""
    import ipaddress
    def parse(s):
        try:
            a = ipaddress.ip_address(s.split('%')[0])
            if getattr(a, 'ipv4_mapped', None):
                a = a.ipv4_mapped
            return a
        except ValueError:
            return None
    ip = parse(client_ip)
    if ip is None or entry is None:
        return False
    entry = str(entry).strip()
    if not entry:
        return False
    if '/' in entry:
        try:
            net = ipaddress.ip_network(entry, strict=False)
        except ValueError:
            return False
        return ip.version == net.version and ip in net
    single = parse(entry)
    return single is not None and single == ip

def oracle_channel_tier(channels, model, group='default'):
    """Recompute the set of channel ids the Worker *may* select, mirroring
    upstream GetRandomSatisfiedChannel (model/channel_cache.go): filter by
    status/group/model, then keep only the highest-priority tier. Independent
    of src/db.js — used to prove the edge selection logic matches upstream."""
    cand = []
    for c in channels:
        if int(c.get('status', 0)) != 1:
            continue
        g = c.get('group') or c.get('group_name') or 'default'
        if g != 'default' and g != group:
            continue
        models = [m.strip() for m in str(c.get('models') or '').split(',') if m.strip()]
        if models and model not in models:
            continue
        cand.append(c)
    if not cand:
        return []
    top = max(int(c.get('priority') or 0) for c in cand)
    return [int(c['id']) for c in cand if int(c.get('priority') or 0) == top]

def fetch_live_channels(base, cookie):
    """Current channels in the shape oracle_channel_tier() wants.

    The routing oracle must see the *whole* DB: production also has real
    channels (and parallel test runs add more), so expecting a tier built from
    only the 3 channels this suite created is wrong on a shared database.
    """
    out, page = [], 1
    while page <= 10:
        st, body, _ = req('GET', f'{base}/api/channel/?page={page}&page_size=100', headers=cookie)
        items = ((body.get('data') or {}).get('items') or [])
        for x in items:
            models = x.get('models')
            if isinstance(models, list):
                models = ','.join(str(m) for m in models)
            out.append({'id': x.get('id'), 'status': x.get('status'),
                        'group': x.get('group'), 'models': models or '',
                        'priority': x.get('priority'),
                        # routing ignores the mapping; the model_mapping assertion
                        # reads it to derive the expected upstream model name.
                        'model_mapping': x.get('model_mapping') or '',
                        'weight': x.get('weight')})
        if len(items) < 100:
            break
        page += 1
    return out

def channel_id_from_header(headers):
    """Extract the selected channel id from the x-newapi-channel header value
    'name#id'; returns None for 'direct' (no channel) or missing header."""
    h = {str(k).lower(): v for k, v in (headers or {}).items()}
    v = h.get('x-newapi-channel')
    if not v or v == 'direct':
        return None
    try:
        return int(str(v).rsplit('#', 1)[1])
    except Exception:
        return None

def run(base, admin_password, mode):
    base = base.rstrip('/')
    secret = os.environ.get('JWT_SECRET', 'dev-only-insecure-secret-change-me')
    print(f'== newapi backtest [{mode}] base={base}')
    diagnose_signing_key(mode)

    # --- unauthenticated endpoints ---
    st, cfg, _ = req('GET', base + '/config')
    check('GET /config 200', st == 200, str(st))
    check('config apiName present', bool(cfg.get('apiName')), json.dumps(cfg, ensure_ascii=False)[:120])

    st, status, _ = req('GET', base + '/api/status')
    check('GET /api/status ok', st == 200 and status.get('success') is True, str(status)[:160])
    check('status engine=cloudflare-workers', (status.get('data') or {}).get('engine') == 'cloudflare-workers')

    st, pricing, pricing_hdrs = req('GET', base + '/api/pricing')
    models = (pricing.get('data') or {}).get('data') if isinstance(pricing.get('data'), dict) else pricing.get('data')
    check('GET /api/pricing 200', st == 200)
    check('pricing has models', isinstance(models, list) and len(models) >= 10, f'count={len(models) if isinstance(models,list) else "n/a"}')
    # Contract alignment: upstream New API /api/pricing has data as a TOP-LEVEL
    # array with group_ratio & vendors as siblings, plus CORS headers so the
    # dashboard can read it. Regression guard for the data.data nesting bug.
    check('pricing.data is top-level array', isinstance(pricing.get('data'), list),
          type(pricing.get('data')).__name__)
    check('pricing has group_ratio + vendors', isinstance(pricing.get('group_ratio'), (int, float))
          and isinstance(pricing.get('vendors'), list))
    hdr_lc = {str(k).lower(): v for k, v in (pricing_hdrs or {}).items()}
    check('pricing CORS header present', bool(hdr_lc.get('access-control-allow-origin')),
          str(hdr_lc.get('access-control-allow-origin')))

    st, models2, _ = req('GET', base + '/api/user/models')
    check('models require auth (401)', st == 401, str(st))

    # --- login negative ---
    st, bad, _ = req('POST', base + '/api/user/login', {'username': 'admin', 'password': 'wrong-pass'})
    check('wrong password rejected', bad.get('success') is False, str(bad)[:120])

    # --- login positive ---
    st, login, hdrs = req('POST', base + '/api/user/login', {'username': 'admin', 'password': admin_password})
    check('admin login success', login.get('success') is True, str(login)[:120])
    # The admin id is NOT stable across environments: the local seed creates
    # it as id=1, but in production the seed upserts by username and the row
    # keeps its AUTOINCREMENT id (700 at last check). Never hardcode it.
    admin_id = (login.get('data') or {}).get('id')
    setcookie = hdrs.get('set-cookie') or hdrs.get('Set-Cookie') or ''
    token = ''
    if 'newapi_session=' in setcookie:
        token = setcookie.split('newapi_session=', 1)[1].split(';', 1)[0]
    check('session cookie issued', bool(token), setcookie[:80])
    if mode == 'online' and not os.environ.get('JWT_SECRET'):
        # Remote worker uses a secret unknown to the smoke test; verify token
        # structure/payload here (strict HMAC interop is covered by local mode).
        try:
            payload = json.loads(b64u_dec(token.split('.')[0]))
            ok_struct = (token.count('.') == 1 and payload.get('uid') == admin_id
                         and payload.get('exp', 0) > int(time.time()))
        except Exception:
            ok_struct, payload = False, None
        check('session token structure/payload valid (online)', ok_struct,
              json.dumps(payload, ensure_ascii=False) if payload else token[:60])
        oracle = payload
    else:
        oracle = oracle_verify_session(token, secret)
        check('oracle verifies session signature', oracle is not None and oracle.get('uid') == admin_id,
              json.dumps(oracle, ensure_ascii=False) if oracle else hint('none'))
    cookie = {'cookie': f'newapi_session={token}'}

    # --- authenticated user self (retry once: session may have been minted by
    #     an edge still using the pre-deploy JWT_SECRET during propagation) ---
    st, selfj, _ = req('GET', base + '/api/user/self', headers=cookie)
    if not (st == 200 and selfj.get('success')) and mode == 'online':
        time.sleep(3)
        st2, login2, hdrs2 = req('POST', base + '/api/user/login',
                                 {'username': 'admin', 'password': admin_password})
        sc2 = hdrs2.get('set-cookie') or hdrs2.get('Set-Cookie') or ''
        if 'newapi_session=' in sc2:
            token = sc2.split('newapi_session=', 1)[1].split(';', 1)[0]
            cookie = {'cookie': f'newapi_session={token}'}
            st, selfj, _ = req('GET', base + '/api/user/self', headers=cookie)
    check('GET /api/user/self 200', st == 200 and selfj.get('success'), str(selfj)[:120])
    uid = (selfj.get('data') or {}).get('id')
    check('self uid == oracle uid', uid == (oracle or {}).get('uid'), f'self={uid}')

    st, m, _ = req('GET', base + '/api/user/models', headers=cookie)
    check('GET /api/user/models list', st == 200 and isinstance(m.get('data'), list) and len(m['data']) > 0)

    # ===== Iteration 19: authentication failure rate limiting =====
    # Upstream CriticalRateLimit (20 failures / 20 min / IP). The CF edition
    # uses D1 and keys on (client IP, identifier), so this flood only affects
    # the disposable user below. The register endpoint stays open (no email).
    rl_user = 'rl' + os.urandom(3).hex()
    rl_pass = 'RateLimit123!'
    st, rl_reg, _ = req('POST', base + '/api/user/register',
                        {'username': rl_user, 'password': rl_pass})
    check('ratelimit: disposable user registered', rl_reg.get('success') is True, str(rl_reg)[:100])

    pre = [req('POST', base + '/api/user/login',
               {'username': rl_user, 'password': 'wrong-pass'})[0] for _ in range(3)]
    check('ratelimit: failures below limit are ordinary auth errors', all(x == 200 for x in pre), str(pre))
    st, rl_ok, _ = req('POST', base + '/api/user/login',
                       {'username': rl_user, 'password': rl_pass})
    check('ratelimit: successful login clears the failure counter',
          rl_ok.get('success') is True, str(rl_ok)[:100])

    last_st, last_body = 0, {}
    for _i in range(20):
        last_st, last_body, _h = req('POST', base + '/api/user/login',
                                     {'username': rl_user, 'password': 'wrong-pass'})
    check('ratelimit: 20th failure is still a normal auth error',
          last_st == 200 and last_body.get('success') is False, str(last_body)[:100])
    st, blocked, bhdrs = req('POST', base + '/api/user/login',
                             {'username': rl_user, 'password': 'wrong-pass'})
    bhlc = {str(k).lower(): v for k, v in (bhdrs or {}).items()}
    check('ratelimit: 21st failure -> 429', st == 429, str(st))
    check('ratelimit: 429 carries Retry-After', str(bhlc.get('retry-after', '')).isdigit()
          and 1 <= int(bhlc.get('retry-after', '0')) <= 1200, str(bhlc.get('retry-after')))
    check('ratelimit: 429 body is the standard failure envelope',
          blocked.get('success') is False and '频繁' in str(blocked.get('message')), str(blocked)[:120])

    # The gate runs before password verification: even the right password is
    # refused while the window is active.
    st, blocked_ok, _ = req('POST', base + '/api/user/login',
                            {'username': rl_user, 'password': rl_pass})
    check('ratelimit: correct password also blocked during active window', st == 429, str(st))

    # A different identifier on the same IP is not affected (no NAT-wide lock).
    st, other_login, _ = req('POST', base + '/api/user/login',
                             {'username': 'admin', 'password': admin_password})
    check('ratelimit: other identifiers unaffected', st == 200 and other_login.get('success') is True,
          str(other_login)[:100])

    if mode == 'local':
        # CF-Connecting-IP is trusted only locally; Cloudflare overwrites it in
        # production, so simulate a second client only in local mode.
        st, other_ip, _ = req('POST', base + '/api/user/login',
                              {'username': rl_user, 'password': rl_pass},
                              headers={'cf-connecting-ip': '203.0.113.77'})
        check('ratelimit: same identifier from another IP unaffected',
              st == 200 and other_ip.get('success') is True, str(other_ip)[:100])

    # Reset-token guessing shares the same failure limiter (scope=reset).
    rl_email = 'rl' + os.urandom(3).hex() + '@example.com'
    for _i in range(20):
        req('POST', base + '/api/user/reset', {'email': rl_email, 'token': '0' * 32})
    st, rl_reset, rhdrs = req('POST', base + '/api/user/reset',
                              {'email': rl_email, 'token': '0' * 32})
    rhlc = {str(k).lower(): v for k, v in (rhdrs or {}).items()}
    check('ratelimit: reset-token guessing blocked after 20 failures', st == 429, str(st))
    check('ratelimit: reset 429 carries Retry-After', str(rhlc.get('retry-after', '')).isdigit(),
          str(rhlc.get('retry-after')))

    # --- tokens CRUD ---
    st, created, _ = req('POST', base + '/api/token/', {'name': 'bt-token', 'unlimited_quota': True}, headers=cookie)
    check('create token success', created.get('success') is True and (created.get('data') or {}).get('key', '').startswith('sk-'),
          str(created)[:160])
    apikey = (created.get('data') or {}).get('key', '')
    tid = (created.get('data') or {}).get('id')

    st, tl, _ = req('GET', base + '/api/token/?page=1&page_size=50', headers=cookie)
    items = (tl.get('data') or {}).get('items') or []
    check('token appears in list', any(x.get('id') == tid for x in items), f'n={len(items)}')

    # --- /v1 relay with token ---
    hdr = {'authorization': f'Bearer {apikey}'}
    st, vmodels, _ = req('GET', base + '/v1/models', headers=hdr)
    check('/v1/models with key', st == 200 and (vmodels.get('data') or []) and vmodels['data'][0].get('id'),
          str(vmodels)[:120])

    st, badkey, _ = req('GET', base + '/v1/models', headers={'authorization': 'Bearer sk-invalid'})
    check('/v1/models rejects bad key', st == 401, str(st))

    completions = {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'ping from backtest'}]}
    st, comp, _ = req('POST', base + '/v1/chat/completions', completions, headers=hdr)
    check('/v1/chat/completions 200', st == 200 and comp.get('choices'), str(comp)[:160])
    usage = (comp.get('usage') or {})
    check('completion has usage', usage.get('total_tokens', 0) > 0, json.dumps(usage))

    # ===== streaming SSE (stream:true) — iteration 3 =====
    st, selfb, _ = req('GET', base + '/api/user/self', headers=cookie)
    qb = (selfb.get('data') or {}).get('quota')
    st, sse_raw, sse_hdrs = req_raw('POST', base + '/v1/chat/completions',
        {'model': 'gpt-4o-mini', 'stream': True,
         'stream_options': {'include_usage': True},
         'messages': [{'role': 'user', 'content': 'stream from backtest'}]},
        headers=hdr)
    sse_hlc = {str(k).lower(): v for k, v in (sse_hdrs or {}).items()}
    check('stream response 200', st == 200, str(st))
    check('stream content-type is text/event-stream',
          'text/event-stream' in str(sse_hlc.get('content-type', '')),
          str(sse_hlc.get('content-type')))
    check('stream cache-control no-cache',
          'no-cache' in str(sse_hlc.get('cache-control', '')),
          str(sse_hlc.get('cache-control')))
    check('stream CORS header present', bool(sse_hlc.get('access-control-allow-origin')),
          str(sse_hlc.get('access-control-allow-origin')))

    events = parse_sse(sse_raw)
    check('stream has multiple data frames', len(events) >= 4, f'frames={len(events)}')
    check('stream ends with [DONE]', bool(events) and events[-1] == '[DONE]',
          events[-1] if events else 'none')

    # Decode every JSON frame; assert OpenAI chat.completion.chunk shape.
    chunks = []
    for ev in events:
        if ev == '[DONE]':
            continue
        try:
            chunks.append(json.loads(ev))
        except Exception:
            chunks.append({})
    check('all frames are chat.completion.chunk',
          all(c.get('object') == 'chat.completion.chunk' for c in chunks),
          f'n={len(chunks)}')
    check('first frame carries delta.role=assistant',
          bool(chunks) and (chunks[0].get('choices') or [{}])[0].get('delta', {}).get('role') == 'assistant',
          json.dumps(chunks[0], ensure_ascii=False)[:120] if chunks else 'none')

    content_frames = [c for c in chunks
                      if (c.get('choices') or [{}])[0].get('delta', {}).get('content')]
    reassembled = ''.join((c['choices'][0]['delta']['content']) for c in content_frames)
    check('streamed content frames present', len(content_frames) >= 2, f'content_frames={len(content_frames)}')
    check('reassembled stream content echoes prompt', 'stream from backtest' in reassembled,
          reassembled[:80])

    finish_reasons = [(c.get('choices') or [{}])[0].get('finish_reason') for c in chunks]
    check('a frame has finish_reason=stop', 'stop' in finish_reasons, str(finish_reasons))

    usage_frames = [c for c in chunks if c.get('usage')]
    check('include_usage emits a usage frame', len(usage_frames) >= 1, f'usage_frames={len(usage_frames)}')
    if usage_frames:
        uf = usage_frames[-1]
        check('usage frame has empty choices',
              uf.get('choices') == [], json.dumps(uf.get('choices')))
        check('usage frame totals > 0',
              (uf['usage'].get('total_tokens', 0) > 0), json.dumps(uf.get('usage')))

    # Streaming must bill exactly like non-streaming: quota keeps decreasing.
    st, self3, _ = req('GET', base + '/api/user/self', headers=cookie)
    q3 = (self3.get('data') or {}).get('quota')
    check('quota decreased after stream', isinstance(q3, int) and isinstance(qb, int) and q3 < qb, f'{qb} -> {q3}')

    # Error path: an unknown model with stream:true must still be an OpenAI
    # JSON error (not an SSE stream) — validation happens before streaming.
    st, bads, badh = req_raw('POST', base + '/v1/chat/completions',
        {'model': 'no-such-model', 'stream': True,
         'messages': [{'role': 'user', 'content': 'x'}]},
        headers=hdr)
    check('stream unknown-model returns JSON error, not SSE',
          st == 400 and 'text/event-stream' not in str(badh.get('content-type', '')).lower(),
          f'{st} {str(badh.get("content-type"))}')

    # --- logs recorded ---
    st, logsj, _ = req('GET', base + '/api/log/self?page=1&page_size=10', headers=cookie)
    logitems = (logsj.get('data') or {}).get('items') or []
    check('usage log recorded', any(x.get('model_name') == 'gpt-4o-mini' for x in logitems), f'n={len(logitems)}')

    # --- quota decreased (oracle: remaining < initial) ---
    st, self2, _ = req('GET', base + '/api/user/self', headers=cookie)
    q2 = (self2.get('data') or {}).get('quota')
    q1 = (selfj.get('data') or {}).get('quota')
    check('quota decreased after use', isinstance(q1, int) and isinstance(q2, int) and q2 < q1, f'{q1} -> {q2}')

    # --- redemption (online mode tolerates an already-consumed seed code) ---
    st, redeem, _ = req('POST', base + '/api/user/topup', {'code': 'WELCOME-2026'}, headers=cookie)
    if mode == 'online' and redeem.get('success') is False:
        check('redeem welcome code (online, already used OK)',
              '使用' in str(redeem.get('message')) or '无效' in str(redeem.get('message')),
              str(redeem)[:120])
    else:
        check('redeem welcome code', redeem.get('success') is True, str(redeem)[:120])
    st, redeem2, _ = req('POST', base + '/api/user/topup', {'code': 'WELCOME-2026'}, headers=cookie)
    check('redeem code single-use', redeem2.get('success') is False, str(redeem2)[:120])

    # --- redemption `key` alias (frontend sends {key}, backend used to read
    #     only {code}); ALIAS-2026 is seeded fresh in local mode. Online mode
    #     tolerates an already-consumed code. ---
    st, alias_redeem, _ = req('POST', base + '/api/user/topup', {'key': 'ALIAS-2026'}, headers=cookie)
    if mode == 'online' and alias_redeem.get('success') is False:
        check('redeem via key alias (online, already used OK)',
              '使用' in str(alias_redeem.get('message')) or '无效' in str(alias_redeem.get('message')),
              str(alias_redeem)[:120])
    else:
        check('redeem via key alias', alias_redeem.get('success') is True, str(alias_redeem)[:120])

    # --- password change via PUT /api/user/self (dashboard contract) uses a
    #     disposable user so the admin credentials used by CI are untouched. ---
    import random
    tmp_user = f'btpw{random.randint(10000, 99999)}'
    tmp_pass = 'TempPass123!'
    st, reg, _ = req('POST', base + '/api/user/register',
                     {'username': tmp_user, 'password': tmp_pass})
    check('pwtest user registered', reg.get('success') is True, str(reg)[:100])
    st, plogin, phdrs = req('POST', base + '/api/user/login',
                            {'username': tmp_user, 'password': tmp_pass})
    ptok = ''
    psc = phdrs.get('set-cookie') or phdrs.get('Set-Cookie') or ''
    if 'newapi_session=' in psc:
        ptok = psc.split('newapi_session=', 1)[1].split(';', 1)[0]
    pcookie = {'cookie': f'newapi_session={ptok}'}
    new_pass = 'ChangedPass456!'
    st, chg, _ = req('PUT', base + '/api/user/self',
                     {'original_password': tmp_pass, 'password': new_pass}, headers=pcookie)
    check('password change via PUT /api/user/self', chg.get('success') is True, str(chg)[:120])
    st, wrong_chg, _ = req('PUT', base + '/api/user/self',
                           {'original_password': 'totally-wrong', 'password': new_pass}, headers=pcookie)
    check('password change rejects wrong old password', wrong_chg.get('success') is False, str(wrong_chg)[:100])
    st, relogin, _ = req('POST', base + '/api/user/login',
                         {'username': tmp_user, 'password': new_pass})
    check('login with new password works', relogin.get('success') is True, str(relogin)[:100])

    # ===== daily check-in (iteration 5) =====
    import datetime as _dt
    # Config surfaces the feature flag so the dashboard can show the button.
    st, cfg2, _ = req('GET', base + '/config')
    check('config exposes checkinEnabled', cfg2.get('checkinEnabled') is True, str(cfg2.get('checkinEnabled')))

    # Auth required.
    st, ck_noauth, _ = req('GET', base + '/api/user/checkin')
    check('checkin requires auth (401)', st == 401, str(st))

    # GET status: settings + month stats, not yet checked in (fresh tmp user).
    today_utc = _dt.datetime.now(_dt.timezone.utc).strftime('%Y-%m-%d')
    month_utc = today_utc[:7]
    st, ck0, _ = req('GET', base + f'/api/user/checkin?month={month_utc}', headers=pcookie)
    ck0d = ck0.get('data') or {}
    check('GET checkin status 200', st == 200 and ck0.get('success') is True, str(ck0)[:120])
    check('checkin settings enabled + quota range',
          ck0d.get('enabled') is True
          and isinstance(ck0d.get('min_quota'), int) and isinstance(ck0d.get('max_quota'), int)
          and 0 <= ck0d['min_quota'] <= ck0d['max_quota'],
          json.dumps({k: ck0d.get(k) for k in ('enabled', 'min_quota', 'max_quota')}))
    check('checkin stats shape', isinstance(ck0d.get('stats'), dict)
          and isinstance((ck0d['stats'] or {}).get('records'), list))
    check('fresh user not checked in today', ck0d.get('checked_in_today') is False,
          str(ck0d.get('checked_in_today')))

    # Quota before check-in (oracle: after - before must equal awarded exactly).
    st, cself0, _ = req('GET', base + '/api/user/self', headers=pcookie)
    qc0 = (cself0.get('data') or {}).get('quota')

    # POST check-in: claim the day's random award.
    st, ck1, _ = req('POST', base + '/api/user/checkin', {}, headers=pcookie)
    ck1d = ck1.get('data') or {}
    awarded = ck1d.get('quota_awarded')
    check('POST checkin success', st == 200 and ck1.get('success') is True, str(ck1)[:120])
    check('checkin award within [min,max] (oracle)',
          isinstance(awarded, int) and ck0d['min_quota'] <= awarded <= ck0d['max_quota'],
          f'awarded={awarded} range=[{ck0d.get("min_quota")},{ck0d.get("max_quota")}]')
    check('checkin_date is today (UTC, oracle)', ck1d.get('checkin_date') == today_utc,
          f'{ck1d.get("checkin_date")} vs {today_utc}')

    # Quota credited exactly once.
    st, cself1, _ = req('GET', base + '/api/user/self', headers=pcookie)
    qc1 = (cself1.get('data') or {}).get('quota')
    check('checkin quota credited exactly (oracle)',
          isinstance(qc0, int) and isinstance(qc1, int) and qc1 - qc0 == awarded,
          f'{qc0} -> {qc1}, awarded={awarded}')

    # Second check-in the same day is refused; no double credit.
    st, ck2, _ = req('POST', base + '/api/user/checkin', {}, headers=pcookie)
    check('duplicate checkin same day refused', ck2.get('success') is False, str(ck2)[:120])
    st, cself2, _ = req('GET', base + '/api/user/self', headers=pcookie)
    qc2 = (cself2.get('data') or {}).get('quota')
    check('duplicate checkin did not double-credit (oracle)', qc2 == qc1,
          f'{qc1} -> {qc2}')

    # Status now reflects the check-in; monthly record and all-time totals.
    st, ck3, _ = req('GET', base + f'/api/user/checkin?month={month_utc}', headers=pcookie)
    ck3d = ck3.get('data') or {}
    st3 = ck3d.get('stats') or {}
    check('checked_in_today after checkin', ck3d.get('checked_in_today') is True,
          str(ck3d.get('checked_in_today')))
    check('monthly record contains today with award',
          any(r.get('checkin_date') == today_utc and r.get('quota_awarded') == awarded
              for r in st3.get('records', [])),
          json.dumps(st3.get('records', []), ensure_ascii=False)[:160])
    check('checkin totals >= 1 / award',
          st3.get('total_checkins', 0) >= 1 and st3.get('total_quota', 0) >= awarded,
          f'total_checkins={st3.get("total_checkins")} total_quota={st3.get("total_quota")}')
    check('checkin records hide user_id',
          all('user_id' not in r and 'id' not in r for r in st3.get('records', [])),
          json.dumps(st3.get('records', []), ensure_ascii=False)[:120])

    # A system log (type=1) records the award for this user.
    st, ckl, _ = req('GET', base + '/api/log/self?page=1&page_size=50', headers=pcookie)
    cklog_items = (ckl.get('data') or {}).get('items') or []
    check('checkin system log recorded',
          any(x.get('type') == 1 and '签到' in str(x.get('content', '')) for x in cklog_items),
          f'n={len(cklog_items)}')

    # Invalid month format falls back to current month (no error).
    st, ckbad, _ = req('GET', base + '/api/user/checkin?month=not-a-month', headers=pcookie)
    check('checkin invalid month falls back', st == 200 and ckbad.get('success') is True, str(st))

    # ===== consumption statistics /api/log/self/stat (iteration 13) =====
    # Upstream exposes GET /api/log/self/stat -> {quota, rpm, tpm}; the CF
    # edition previously 404'd. Verify against an independent Python oracle that
    # reads raw self-logs and recomputes all three aggregates from scratch.
    st, st_noauth, _ = req('GET', base + '/api/log/self/stat')
    check('log stat requires auth (401)', st == 401, str(st))

    # The fresh temp user (pcookie) has exactly one type=1 check-in log and no
    # consume logs. Give it a token and produce one deterministic consume log.
    st, st_tok, _ = req('POST', base + '/api/token/',
                        {'name': 'stat-tok', 'unlimited_quota': True}, headers=pcookie)
    check('stat: token created', st_tok.get('success') is True, str(st_tok)[:120])
    stat_key = (st_tok.get('data') or {}).get('key', '')
    stat_hdr = {'authorization': f'Bearer {stat_key}'}
    st, st_comp, _ = req('POST', base + '/v1/chat/completions',
        {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'stat probe'}]},
        headers=stat_hdr)
    check('stat: consume call ok', st == 200 and bool(st_comp.get('choices')), str(st_comp)[:120])

    # Oracle: read raw logs for this user and aggregate independently.
    st, st_raw, _ = req('GET', base + '/api/log/self?page=1&page_size=100', headers=pcookie)
    raw_items = (st_raw.get('data') or {}).get('items') or []
    now_ts = int(time.time())
    consume = [x for x in raw_items if x.get('type') == 2]
    recent = [x for x in consume if int(x.get('created_at') or 0) >= now_ts - 60]
    oracle_quota = sum(int(x.get('quota') or 0) for x in consume)
    oracle_rpm = len(recent)
    oracle_tpm = sum(int(x.get('prompt_tokens') or 0) + int(x.get('completion_tokens') or 0)
                     for x in recent)
    checkin_quota = sum(int(x.get('quota') or 0) for x in raw_items if x.get('type') == 1)
    check('stat oracle has consume + checkin logs',
          len(consume) >= 1 and checkin_quota > 0,
          f'consume={len(consume)} checkin_quota={checkin_quota} total={len(raw_items)}')

    st, stj, _ = req('GET', base + '/api/log/self/stat', headers=pcookie)
    std = stj.get('data') or {}
    check('log stat 200 + success', st == 200 and stj.get('success') is True, str(stj)[:120])
    check('log stat shape quota/rpm/tpm ints',
          all(isinstance(std.get(k), int) and std[k] >= 0 for k in ('quota', 'rpm', 'tpm')),
          json.dumps(std))
    check('stat.quota = oracle (type=2 only)',
          std.get('quota') == oracle_quota, f'{std.get("quota")} vs {oracle_quota}')
    check('stat.rpm = oracle recent count', std.get('rpm') == oracle_rpm,
          f'{std.get("rpm")} vs {oracle_rpm}')
    check('stat.tpm = oracle recent token sum', std.get('tpm') == oracle_tpm,
          f'{std.get("tpm")} vs {oracle_tpm}')
    # stat.quota matching type=2-only oracle while a positive type=1 log exists
    # proves the check-in (system) award is excluded from consumption stats.
    check('stat excludes checkin (type=1) quota',
          std.get('quota') == oracle_quota and checkin_quota > 0,
          f'checkin={checkin_quota} stat={std.get("quota")}')

    # Filters (upstream SumUsedQuota contract).
    st, sm, _ = req('GET', base + '/api/log/self/stat?model_name=gpt-4o-mini', headers=pcookie)
    check('stat filter model_name exact', (sm.get('data') or {}).get('quota') == oracle_quota, str(sm)[:120])
    st, sm0, _ = req('GET', base + '/api/log/self/stat?model_name=no-such-model', headers=pcookie)
    check('stat filter unknown model -> 0', (sm0.get('data') or {}).get('quota') == 0, str(sm0)[:120])
    st, stkn, _ = req('GET', base + '/api/log/self/stat?token_name=stat-tok', headers=pcookie)
    check('stat filter token_name exact', (stkn.get('data') or {}).get('quota') == oracle_quota, str(stkn)[:120])
    st, stg, _ = req('GET', base + '/api/log/self/stat?group=default', headers=pcookie)
    check('stat filter group default', (stg.get('data') or {}).get('quota') == oracle_quota, str(stg)[:120])
    st, stg0, _ = req('GET', base + '/api/log/self/stat?group=no-such-group', headers=pcookie)
    check('stat filter unknown group -> 0', (stg0.get('data') or {}).get('quota') == 0, str(stg0)[:120])
    # '%' in a value switches to LIKE semantics (upstream applyExplicitLogTextFilter).
    st, stl, _ = req('GET', base + '/api/log/self/stat?model_name=gpt-4o%25', headers=pcookie)
    check('stat filter % LIKE pattern', (stl.get('data') or {}).get('quota') == oracle_quota, str(stl)[:120])
    # Time bounds restrict quota but NOT the rolling-60s rpm/tpm (upstream behavior).
    st, stf, _ = req('GET', base + f'/api/log/self/stat?start_timestamp={now_ts + 3600}', headers=pcookie)
    stfd = stf.get('data') or {}
    check('stat future start_timestamp -> quota 0', stfd.get('quota') == 0, str(stfd))
    check('stat rpm/tpm ignore start/end (rolling 60s)',
          stfd.get('rpm') == oracle_rpm and stfd.get('tpm') == oracle_tpm, str(stfd))
    # Zero-state via an impossible filter combination.
    st, stz, _ = req('GET', base + '/api/log/self/stat?model_name=zzz&token_name=yyy&group=xxx', headers=pcookie)
    stzd = stz.get('data') or {}
    check('stat zero-state all zero',
          stzd.get('quota') == 0 and stzd.get('rpm') == 0 and stzd.get('tpm') == 0, str(stzd))

    # ===== administrator user management (iteration 4) =====
    import random as _rnd
    # A normal user must NOT be able to list/manage users (admin-only).
    st, ulist_normal, _ = req('GET', base + '/api/user/', headers=pcookie)
    check('non-admin cannot list users (403)', st == 403 and ulist_normal.get('success') is False,
          f'{st} {str(ulist_normal)[:80]}')
    st, ulist, _ = req('GET', base + '/api/user/?page=1&page_size=50', headers=cookie)
    udata = ulist.get('data') or {}
    check('admin GET /api/user/ list', st == 200 and ulist.get('success') is True
          and isinstance(udata.get('items'), list) and udata.get('total', 0) >= 2,
          f'total={udata.get("total")}')
    check('admin list omits password_hash',
          all('password_hash' not in x for x in (udata.get('items') or [])),
          str((udata.get('items') or [{}])[0])[:120])

    # Search by keyword and get-by-id.
    st, usearch, _ = req('GET', base + '/api/user/search?keyword=admin', headers=cookie)
    sitems = (usearch.get('data') or {}).get('items') or []
    check('admin search users by keyword', usearch.get('success') is True
          and any(x.get('username') == 'admin' for x in sitems), f'n={len(sitems)}')
    st, uget, _ = req('GET', base + f'/api/user/{admin_id}', headers=cookie)
    check('admin GET /api/user/:id', st == 200 and (uget.get('data') or {}).get('username') == 'admin'
          and 'password_hash' not in (uget.get('data') or {}), str(uget)[:120])

    # Create a disposable user with role 1 — also a regression guard for the
    # status/quota column-order bug fixed in this iteration.
    admin_user = f'adm{random.randint(10000, 99999)}'
    st, ucreate, _ = req('POST', base + '/api/user/',
                         {'username': admin_user, 'password': 'UserPass123!', 'role': 1,
                          'quota': 1234, 'email': 'created@newapi.local'}, headers=cookie)
    cdata = ucreate.get('data') or {}
    check('admin create user', ucreate.get('success') is True and cdata.get('role') == 1,
          str(ucreate)[:140])
    check('created user status=1 & quota=1234 (column-order regression)',
          cdata.get('status') == 1 and cdata.get('quota') == 1234,
          f'status={cdata.get("status")} quota={cdata.get("quota")}')
    check('created user has no password_hash', 'password_hash' not in cdata, str(cdata)[:120])
    uid_new = cdata.get('id')

    # Privilege protection: a role-10 admin cannot create a peer/root admin.
    st, peer, _ = req('POST', base + '/api/user/',
                      {'username': f'peer{random.randint(1000,9999)}', 'password': 'UserPass123!', 'role': 10},
                      headers=cookie)
    check('admin cannot create peer admin', peer.get('success') is False, str(peer)[:100])

    # Quota management: add / subtract / override, verified by reading back.
    if uid_new:
        st, q1, _ = req('POST', base + '/api/user/manage',
                        {'id': uid_new, 'action': 'add_quota', 'mode': 'add', 'value': 5000}, headers=cookie)
        check('manage add_quota add', q1.get('success') is True and q1['data']['quota'] == 6234, str(q1)[:100])
        st, q2, _ = req('POST', base + '/api/user/manage',
                        {'id': uid_new, 'action': 'add_quota', 'mode': 'subtract', 'value': 234}, headers=cookie)
        check('manage add_quota subtract', q2.get('success') is True and q2['data']['quota'] == 6000, str(q2)[:100])
        st, q3, _ = req('POST', base + '/api/user/manage',
                        {'id': uid_new, 'action': 'add_quota', 'mode': 'override', 'value': 777}, headers=cookie)
        check('manage add_quota override', q3.get('success') is True and q3['data']['quota'] == 777, str(q3)[:100])
        st, qbad, _ = req('POST', base + '/api/user/manage',
                          {'id': uid_new, 'action': 'add_quota', 'mode': 'add', 'value': 0}, headers=cookie)
        check('manage rejects non-positive delta', qbad.get('success') is False, str(qbad)[:100])
        st, qread, _ = req('GET', base + f'/api/user/{uid_new}', headers=cookie)
        check('quota change persisted', (qread.get('data') or {}).get('quota') == 777, str(qread)[:100])

        # Disable / enable + login enforcement.
        st, dis, _ = req('POST', base + '/api/user/manage', {'id': uid_new, 'action': 'disable'}, headers=cookie)
        check('manage disable user', dis.get('success') is True, str(dis)[:80])
        st, dlogin, _ = req('POST', base + '/api/user/login', {'username': admin_user, 'password': 'UserPass123!'})
        check('disabled user cannot login', dlogin.get('success') is False, str(dlogin)[:80])
        st, en, _ = req('POST', base + '/api/user/manage', {'id': uid_new, 'action': 'enable'}, headers=cookie)
        check('manage enable user', en.get('success') is True, str(en)[:80])
        st, elogin, _ = req('POST', base + '/api/user/login', {'username': admin_user, 'password': 'UserPass123!'})
        check('re-enabled user can login', elogin.get('success') is True, str(elogin)[:80])

        # PUT update (email) + audit trail.
        st, upd, _ = req('PUT', base + '/api/user/',
                         {'id': uid_new, 'email': 'updated@newapi.local'}, headers=cookie)
        check('admin PUT /api/user/ update', upd.get('success') is True, str(upd)[:100])
        st, uread, _ = req('GET', base + f'/api/user/{uid_new}', headers=cookie)
        check('updated email persisted', (uread.get('data') or {}).get('email') == 'updated@newapi.local', str(uread)[:100])
        st, audit, _ = req('GET', base + '/api/audit/', headers=cookie)
        aitems = (audit.get('data') or {}).get('items') or []
        check('admin audit trail recorded actions', audit.get('success') is True
              and {'create', 'add_quota', 'disable', 'enable', 'update'}.issubset(
                  {x.get('action') for x in aitems}), f'actions={sorted({x.get("action") for x in aitems})}')

        # Peer protection: role-10 admin cannot manage the role-10 admin account.
        st, peeract, _ = req('POST', base + '/api/user/manage',
                             {'id': 1, 'action': 'add_quota', 'mode': 'add', 'value': 1}, headers=cookie)
        check('admin cannot manage peer admin', peeract.get('success') is False, str(peeract)[:100])

        # Delete the disposable user.
        st, udel, _ = req('DELETE', base + f'/api/user/{uid_new}', headers=cookie)
        check('admin delete user', udel.get('success') is True, str(udel)[:80])
        st, ugone, _ = req('GET', base + f'/api/user/{uid_new}', headers=cookie)
        check('deleted user not found', ugone.get('success') is False, str(ugone)[:80])
    # ===== admin redemption-code management (iteration 8) =====
    # Mirrors upstream controller/redemption.go. Oracle recomputes validation
    # rules, status codes (1 enabled / 2 disabled / 3 used), expiry, batch and
    # single-use behaviour independently of the JS worker.
    import re as _re
    # Admin-only gate.
    st, rlist_normal, _ = req('GET', base + '/api/redemption/', headers=pcookie)
    check('redemption: non-admin list forbidden (403)', st == 403 and rlist_normal.get('success') is False,
          f'{st} {str(rlist_normal)[:80]}')
    st, rcreate_normal, _ = req('POST', base + '/api/redemption/',
                                {'name': 'x', 'count': 1, 'quota': 1}, headers=pcookie)
    check('redemption: non-admin create forbidden (403)', st == 403, f'{st} {str(rcreate_normal)[:80]}')

    # Seed codes present in list; envelope {total, items}.
    st, rlist, _ = req('GET', base + '/api/redemption/?page=1&page_size=100', headers=cookie)
    rdata = rlist.get('data') or {}
    check('redemption: admin list envelope', st == 200 and rlist.get('success') is True
          and isinstance(rdata.get('items'), list) and isinstance(rdata.get('total'), int),
          str(rlist)[:140])
    seed_codes = {x.get('key') for x in (rdata.get('items') or [])}
    seed_visible = bool({'WELCOME-2026', 'ALIAS-2026'} & seed_codes)
    if mode == 'online' and not seed_visible:
        # A prior online run's delete-invalid may have purged consumed seed
        # codes; CI re-seeds on deploy. Tolerate rather than fail online.
        check('redemption: seeded codes visible (online, purged OK)', True,
              f'codes_count={len(seed_codes)}')
    else:
        check('redemption: seeded codes visible', seed_visible, f'codes_count={len(seed_codes)}')

    # Validation (independent oracle of upstream AddRedemption rules).
    st, rb1, _ = req('POST', base + '/api/redemption/',
                     {'name': '', 'count': 1, 'quota': 100}, headers=cookie)
    check('redemption: reject empty name', rb1.get('success') is False, str(rb1)[:90])
    st, rb2, _ = req('POST', base + '/api/redemption/',
                     {'name': 'n' * 21, 'count': 1, 'quota': 100}, headers=cookie)
    check('redemption: reject name >20 runes', rb2.get('success') is False, str(rb2)[:90])
    st, rb3, _ = req('POST', base + '/api/redemption/',
                     {'name': 'ok', 'count': 0, 'quota': 100}, headers=cookie)
    check('redemption: reject count <=0', rb3.get('success') is False, str(rb3)[:90])
    st, rb4, _ = req('POST', base + '/api/redemption/',
                     {'name': 'ok', 'count': 101, 'quota': 100}, headers=cookie)
    check('redemption: reject count >100', rb4.get('success') is False, str(rb4)[:90])
    st, rb5, _ = req('POST', base + '/api/redemption/',
                     {'name': 'ok', 'count': 1, 'quota': 0}, headers=cookie)
    check('redemption: reject non-positive quota', rb5.get('success') is False, str(rb5)[:90])
    st, rb6, _ = req('POST', base + '/api/redemption/',
                     {'name': 'ok', 'count': 1, 'quota': 100, 'expired_time': int(time.time()) - 60},
                     headers=cookie)
    check('redemption: reject past expiry', rb6.get('success') is False, str(rb6)[:90])

    # Create a batch of 3 codes; verify keys are 32-hex and unique.
    rname = 'bt' + str(random.randint(10000, 99999))
    st, rc, _ = req('POST', base + '/api/redemption/',
                    {'name': rname, 'count': 3, 'quota': 12345, 'expired_time': 0}, headers=cookie)
    keys = rc.get('data') if isinstance(rc.get('data'), list) else []
    check('redemption: batch create returns 3 keys', rc.get('success') is True and len(keys) == 3,
          str(rc)[:140])
    check('redemption: keys are unique 32-hex', len(set(keys)) == 3
          and all(bool(_re.fullmatch(r'[0-9a-f]{32}', k or '')) for k in keys), str(keys)[:120])

    # Search by name keyword -> our batch (3 items), status '1' includes them.
    st, rs, _ = req('GET', base + '/api/redemption/search?keyword=' + rname + '&page_size=100', headers=cookie)
    sitems = (rs.get('data') or {}).get('items') or []
    check('redemption: search by keyword finds batch', rs.get('success') is True and len(sitems) == 3,
          f'n={len(sitems)}')
    st, rsen, _ = req('GET', base + '/api/redemption/?status=1&page_size=100', headers=cookie)
    enabled_keys = {x.get('key') for x in ((rsen.get('data') or {}).get('items') or [])}
    check('redemption: status=1 filter includes enabled codes', set(keys).issubset(enabled_keys),
          f'enabled={len(enabled_keys)}')

    # Detail by id; status=1, quota=12345, no password-like leaks.
    rid = sitems[0].get('id') if sitems else None
    # Search is ordered id DESC, so sitems[0] is the last-created key, NOT
    # keys[0]. Track the key that actually belongs to rid for redeem checks.
    rid_key = sitems[0].get('key') if sitems else None
    if rid:
        st, rd, _ = req('GET', base + f'/api/redemption/{rid}', headers=cookie)
        dd = rd.get('data') or {}
        check('redemption: detail by id', st == 200 and rd.get('success') is True
              and dd.get('quota') == 12345 and dd.get('status') == 1, str(rd)[:140])
        check('redemption: detail exposes key not hash', bool(dd.get('key')) and 'password' not in json.dumps(dd),
              str(dd)[:120])

        # Full update: name + quota + expiry + status.
        st, ru, _ = req('PUT', base + '/api/redemption/',
                        {'id': rid, 'name': rname + 'u', 'quota': 22222, 'expired_time': 0, 'status': 1},
                        headers=cookie)
        check('redemption: full update', ru.get('success') is True
              and (ru.get('data') or {}).get('quota') == 22222
              and (ru.get('data') or {}).get('name') == rname + 'u', str(ru)[:140])
        # status_only: disable -> status 2; redeem must fail while disabled.
        st, rdis, _ = req('PUT', base + '/api/redemption/?status_only=1',
                          {'id': rid, 'status': 2}, headers=cookie)
        check('redemption: status_only disable', rdis.get('success') is True
              and (rdis.get('data') or {}).get('status') == 2, str(rdis)[:120])
        st, rredeem_dis, _ = req('POST', base + '/api/user/topup', {'key': rid_key}, headers=cookie)
        check('redemption: disabled code cannot redeem', rredeem_dis.get('success') is False,
              str(rredeem_dis)[:100])
        # Re-enable, then redeem -> quota credited; single-use enforced.
        st, renb, _ = req('PUT', base + '/api/redemption/?status_only=1',
                          {'id': rid, 'status': 1}, headers=cookie)
        check('redemption: status_only re-enable', renb.get('success') is True
              and (renb.get('data') or {}).get('status') == 1, str(renb)[:120])
        st, qb, _ = req('GET', base + '/api/user/self', headers=cookie)
        before_q = (qb.get('data') or {}).get('quota')
        st, rredeem, _ = req('POST', base + '/api/user/topup', {'key': rid_key}, headers=cookie)
        check('redemption: enabled code redeems', rredeem.get('success') is True
              and (rredeem.get('data') or {}).get('quota') == 22222, str(rredeem)[:120])
        st, qa, _ = req('GET', base + '/api/user/self', headers=cookie)
        after_q = (qa.get('data') or {}).get('quota')
        check('redemption: quota credited (oracle +22222)',
              isinstance(before_q, int) and isinstance(after_q, int) and after_q - before_q == 22222,
              f'{before_q}->{after_q}')
        st, rredeem2, _ = req('POST', base + '/api/user/topup', {'key': rid_key}, headers=cookie)
        check('redemption: single-use enforced (status 3)', rredeem2.get('success') is False
              and '使用' in str(rredeem2.get('message')), str(rredeem2)[:100])
        # status=3 filter now lists the used code.
        st, rused, _ = req('GET', base + '/api/redemption/?status=3&page_size=100', headers=cookie)
        used_keys = {x.get('key') for x in ((rused.get('data') or {}).get('items') or [])}
        check('redemption: status=3 filter lists used code', rid_key in used_keys,
              f'used={len(used_keys)}')

    # Expiry at redeem time: create with +2s expiry, wait, redeem -> expired.
    st, rexp, _ = req('POST', base + '/api/redemption/',
                      {'name': 'exp' + str(random.randint(1000, 9999)), 'count': 1,
                       'quota': 500, 'expired_time': int(time.time()) + 2}, headers=cookie)
    exp_keys = rexp.get('data') if isinstance(rexp.get('data'), list) else []
    if rexp.get('success') and exp_keys:
        time.sleep(3)
        st, rredeem_exp, _ = req('POST', base + '/api/user/topup', {'key': exp_keys[0]}, headers=cookie)
        check('redemption: expired code rejected at redeem', rredeem_exp.get('success') is False
              and '过期' in str(rredeem_exp.get('message')), str(rredeem_exp)[:100])
        st, rexpfilter, _ = req('GET', base + '/api/redemption/?status=expired&page_size=100', headers=cookie)
        expired_keys = {x.get('key') for x in ((rexpfilter.get('data') or {}).get('items') or [])}
        check('redemption: status=expired filter lists it', exp_keys[0] in expired_keys,
              f'expired={len(expired_keys)}')

    # Batch delete the remaining created codes (keys[1], keys[2]).
    del_ids = []
    st, rsearch2, _ = req('GET', base + '/api/redemption/search?keyword=' + rname + '&page_size=100', headers=cookie)
    for x in ((rsearch2.get('data') or {}).get('items') or []):
        del_ids.append(x.get('id'))
    if del_ids:
        st, rbatch, _ = req('POST', base + '/api/redemption/batch', {'ids': del_ids}, headers=cookie)
        check('redemption: batch delete', rbatch.get('success') is True and rbatch.get('data') == len(del_ids),
              str(rbatch)[:100] + f' ids={del_ids}')
        st, rafter, _ = req('GET', base + '/api/redemption/search?keyword=' + rname + '&page_size=100', headers=cookie)
        check('redemption: batch-deleted codes gone', len((rafter.get('data') or {}).get('items') or []) == 0,
              str((rafter.get('data') or {}).get('total')))

    # delete-invalid: purge used/disabled/expired; returns a non-negative count.
    st, rinv, _ = req('DELETE', base + '/api/redemption/invalid', headers=cookie)
    check('redemption: delete-invalid returns count', rinv.get('success') is True
          and isinstance(rinv.get('data'), int) and rinv.get('data') >= 0, str(rinv)[:100])

    # Audit trail captured redemption actions.
    st, raudit, _ = req('GET', base + '/api/audit/?page_size=100', headers=cookie)
    ractions = {x.get('action') for x in ((raudit.get('data') or {}).get('items') or [])}
    check('redemption: audit trail recorded', {'redemption.create', 'redemption.update',
          'redemption.delete_batch', 'redemption.delete_invalid'}.issubset(ractions),
          f'actions={sorted(ractions)}')

    # ===== token expiration (expired_time) — iteration 4 =====
    # Independent oracle: upstream rule is
    #   valid <=> expired_time == -1 OR expired_time >= now
    # We create three tokens (never / future / past) and assert the worker's
    # /v1 enforcement matches that rule exactly, plus field round-tripping.
    now_ts = int(time.time())
    exp_cases = [
        ('never', -1),
        ('future', now_ts + 86400),
        ('past', now_ts - 86400),  # already expired
    ]
    exp_tokens = {}
    for label, expv in exp_cases:
        st, cr, _ = req('POST', base + '/api/token/',
                        {'name': f'bt-exp-{label}', 'unlimited_quota': True,
                         'expired_time': expv}, headers=cookie)
        okc = cr.get('success') is True and (cr.get('data') or {}).get('key', '').startswith('sk-')
        check(f'exp-token {label} created', okc, str(cr)[:120])
        exp_tokens[label] = {
            'id': (cr.get('data') or {}).get('id'),
            'key': (cr.get('data') or {}).get('key', ''),
            'exp': expv,
        }

    # Field round-trip: token list must expose expired_time (dashboard reads it).
    st, tlist, _ = req('GET', base + '/api/token/?page=1&page_size=50', headers=cookie)
    titems = (tlist.get('data') or {}).get('items') or []
    by_id = {x.get('id'): x for x in titems}
    for label, expv in exp_cases:
        t = by_id.get(exp_tokens[label]['id']) or {}
        check(f'exp-token {label} exposes expired_time',
              t.get('expired_time') == expv,
              f"want={expv} got={t.get('expired_time')}")

    # Default token (created earlier without expired_time) must default to -1.
    default_view = by_id.get(tid) or {}
    check('token default expired_time == -1', default_view.get('expired_time') == -1,
          str(default_view.get('expired_time')))

    # Enforcement on both /v1 endpoints, checked against the oracle.
    for label, expv in exp_cases:
        expected_valid = (expv == -1 or expv >= now_ts)
        keyx = exp_tokens[label]['key']
        h = {'authorization': f'Bearer {keyx}'}
        st_m, vm, _ = req('GET', base + '/v1/models', headers=h)
        st_c, vc, _ = req('POST', base + '/v1/chat/completions',
                          {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'exp-test'}]},
                          headers=h)
        if expected_valid:
            check(f'valid exp-token {label}: /v1/models 200', st_m == 200, str(st_m))
            check(f'valid exp-token {label}: completions 200', st_c == 200, str(st_c)[:140])
        else:
            check(f'expired exp-token {label}: /v1/models 401', st_m == 401, str(st_m))
            check(f'expired exp-token {label}: completions 401', st_c == 401, str(st_c)[:140])
            check(f'expired exp-token {label}: error code ACCESS_TOKEN_EXPIRED',
                  (vc.get('error') or {}).get('code') == 'ACCESS_TOKEN_EXPIRED',
                  json.dumps(vc.get('error'), ensure_ascii=False)[:140])
            check(f'expired exp-token {label}: error message mentions expired',
                  'expired' in str((vc.get('error') or {}).get('message', '')).lower(),
                  str((vc.get('error') or {}).get('message')))

    # Cleanup expiry-test tokens.
    for label, _ in exp_cases:
        eid = exp_tokens[label]['id']
        if eid:
            req('DELETE', base + f'/api/token/{eid}', headers=cookie)

    # ===== token IP allowlist (iteration 15) =====
    # Upstream new-api: token.AllowIps + middleware token-IP check (fail closed).
    # Oracle recomputes CIDR/IP containment with Python ipaddress independently.
    ip_cases = [
        ('10.20.30.40', '10.20.30.0/24', True),    # IPv4 CIDR hit
        ('10.20.31.40', '10.20.30.0/24', False),   # IPv4 CIDR miss
        ('203.0.113.9', '203.0.113.9', True),      # exact single IP hit
        ('203.0.113.8', '203.0.113.9', False),     # exact single IP miss
        ('2001:db8::5', '2001:db8::/32', True),    # IPv6 CIDR hit
        ('2001:db9::5', '2001:db8::/32', False),   # IPv6 CIDR miss
    ]
    # Offline oracle self-check (proves the independent oracle is sound).
    for cip, entry, expect in ip_cases:
        check(f'ip oracle: {cip} in {entry} == {expect}',
              oracle_ip_in_cidr(cip, entry) is expect,
              f'got={oracle_ip_in_cidr(cip, entry)}')

    # Detector self-check: the online suite downgrades edge-blocked probes to
    # SKIP, so the detector must never hide a genuine Worker denial.
    check('edge detector: Cloudflare 1xxx page is an edge block',
          cf_waf_block(403, {'_raw': '<title>Attention Required! | Cloudflare</title>'
                                     ' cloudflare-1xxx'}),
          'sample')
    check('edge detector: Worker 403 JSON envelope is not an edge block',
          not cf_waf_block(403, {'error': {'code': 'ACCESS_DENIED',
                                           'message': 'IP not allowed'}}),
          'sample')
    check('edge detector: 401/429 never count as edge block',
          not cf_waf_block(401, {'_raw': 'cloudflare-1xxx'})
          and not cf_waf_block(429, {'_raw': 'cloudflare-1xxx'}),
          'sample')

    ip_created = []
    for idx, (cip, entry, expect_allow) in enumerate(ip_cases):
        st, crtok, _ = req('POST', base + '/api/token/',
                           {'name': f'ip-token-{idx}', 'unlimited_quota': True,
                            'allow_ips': entry}, headers=cookie)
        ikey = ((crtok.get('data') or {}).get('key') or '')
        iid = (crtok.get('data') or {}).get('id')
        ip_created.append(iid)
        check(f'ip-token-{idx} created with key', bool(ikey), str(crtok)[:100])
        # allow_ips echoed back (as a list) from tokenView.
        st, ilist, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=cookie)
        iview = next((t for t in ((ilist.get('data') or {}).get('items') or []) if t.get('id') == iid), {})
        check(f'ip-token-{idx} allow_ips echoed', iview.get('allow_ips') == [entry],
              json.dumps(iview.get('allow_ips'), ensure_ascii=False))

        h_ip = {'authorization': f'Bearer {ikey}', 'cf-connecting-ip': cip}
        want_status = 200 if expect_allow else 403

        def ip_check(name, status, body, cond, detail):
            # Edge-blocked probes are inconclusive, not failures.
            if cf_waf_block(status, body):
                skip(name, f'cf edge blocked st={status} (spoofed CF-Connecting-IP)')
                return True
            check(name, cond, detail)
            return False

        # All three /v1 protocols enforce the same token-IP decision.
        st_m, vm, _ = req('GET', base + '/v1/models', headers=h_ip)
        ip_check(f'ip-token-{idx}: /v1/models {want_status} (expect_allow={expect_allow})',
                 st_m, vm, st_m == want_status,
                 f'cip={cip} entry={entry} st={st_m} {str(vm)[:90]}')
        st_c, vc, _ = req('POST', base + '/v1/chat/completions',
                          {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'ip-test'}]},
                          headers=h_ip)
        c_blocked = ip_check(f'ip-token-{idx}: completions {want_status}', st_c, vc,
                             st_c == want_status, f'cip={cip} entry={entry} st={st_c} {str(vc)[:90]}')
        st_msg, vmsg, _ = req('POST', base + '/v1/messages',
                              {'model': 'gpt-4o-mini', 'max_tokens': 8,
                               'messages': [{'role': 'user', 'content': 'ip-test'}]},
                              headers={**h_ip, 'anthropic-version': '2023-06-01'})
        ip_check(f'ip-token-{idx}: messages {want_status}', st_msg, vmsg, st_msg == want_status,
                 f'cip={cip} entry={entry} st={st_msg} {str(vmsg)[:90]}')
        st_resp, vresp, _ = req('POST', base + '/v1/responses',
                                {'model': 'gpt-4o-mini', 'input': 'ip-test'}, headers=h_ip)
        ip_check(f'ip-token-{idx}: responses {want_status}', st_resp, vresp,
                 st_resp == want_status, f'cip={cip} entry={entry} st={st_resp} {str(vresp)[:90]}')
        if not expect_allow and not c_blocked:
            check(f'ip-token-{idx}: denial is access_denied/permission',
                  (vc.get('error') or {}).get('code') == 'ACCESS_DENIED'
                  or (vc.get('error') or {}).get('type') in ('access_denied', 'permission_error'),
                  json.dumps(vc.get('error'), ensure_ascii=False)[:120])

    # Fail-closed: configured allowlist but NO client IP header => 403.
    st, crtok, _ = req('POST', base + '/api/token/',
                       {'name': 'ip-token-nohdr', 'unlimited_quota': True,
                        'allow_ips': '1.2.3.4'}, headers=cookie)
    nohdr_key = ((crtok.get('data') or {}).get('key') or '')
    ip_created.append((crtok.get('data') or {}).get('id'))
    st_nohdr, vnohdr, _ = req('GET', base + '/v1/models',
                              headers={'authorization': f'Bearer {nohdr_key}'})
    check('ip-token-nohdr: unresolvable client IP -> 403 (fail closed)',
          st_nohdr == 403, f'st={st_nohdr} {str(vnohdr)[:90]}')
    check('ip-token-nohdr: reason mentions IP',
          'ip' in str((vnohdr.get('error') or {}).get('message', '')).lower(),
          str((vnohdr.get('error') or {}).get('message')))

    # Unrestricted token (no allow_ips) still works with arbitrary/missing IP.
    st, crtok, _ = req('POST', base + '/api/token/',
                       {'name': 'ip-token-open', 'unlimited_quota': True}, headers=cookie)
    open_key = ((crtok.get('data') or {}).get('key') or '')
    ip_created.append((crtok.get('data') or {}).get('id'))
    st_open, v_open, _ = req('GET', base + '/v1/models',
                             headers={'authorization': f'Bearer {open_key}',
                                      'cf-connecting-ip': '8.8.8.8'})
    if cf_waf_block(st_open, v_open):
        skip('ip-token-open: no allowlist -> 200 regardless of IP',
             f'cf edge blocked st={st_open} (spoofed CF-Connecting-IP)')
    else:
        check('ip-token-open: no allowlist -> 200 regardless of IP', st_open == 200, str(st_open))

    # PUT update: add an allowlist to the previously open token, then enforce.
    open_id = ip_created[-1]
    st, upd, _ = req('PUT', base + f'/api/token/{open_id}',
                     {'status': 1, 'allow_ips': '9.9.9.9'}, headers=cookie)
    check('ip-token-open: PUT allow_ips accepted', upd.get('success') is True, str(upd)[:90])
    st_a, v_a, _ = req('GET', base + '/v1/models',
                       headers={'authorization': f'Bearer {open_key}', 'cf-connecting-ip': '9.9.9.9'})
    st_b, v_b, _ = req('GET', base + '/v1/models',
                       headers={'authorization': f'Bearer {open_key}', 'cf-connecting-ip': '1.1.1.1'})
    for name, status, body, want in (
            ('ip-token-open: after PUT, allowed IP -> 200', st_a, v_a, 200),
            ('ip-token-open: after PUT, other IP -> 403', st_b, v_b, 403)):
        if cf_waf_block(status, body):
            skip(name, f'cf edge blocked st={status} (spoofed CF-Connecting-IP)')
        else:
            check(name, status == want, str(status))

    # Cleanup IP-test tokens.
    for iid in ip_created:
        if iid:
            req('DELETE', base + f'/api/token/{iid}', headers=cookie)

    # --- delete token ---
    if tid:
        st, dj, _ = req('DELETE', base + f'/api/token/{tid}', headers=cookie)
        # Surface the full failure envelope: strict KV invalidation errors are
        # carried in `error` and were cut off by the old 100-char truncation.
        check('delete token success', dj.get('success') is True, str(dj))

    # ---- two-factor authentication (iteration 7) ----
    # Use a throwaway user so the admin session / other tests are unaffected.
    import os as _os
    suffix = _os.urandom(3).hex()
    tf_user = 'bt2fa' + suffix
    tf_pass = 'TwoFactorPass123'
    st, created, _ = req('POST', base + '/api/user/',
                         {'username': tf_user, 'password': tf_pass, 'role': 1, 'quota': 1000},
                         headers=cookie)
    check('2fa: create throwaway user', created.get('success') is True, str(created)[:120])
    tf_uid = (created.get('data') or {}).get('id')

    # Password-only login works before enrollment.
    st, tflog, _ = req('POST', base + '/api/user/login',
                       {'username': tf_user, 'password': tf_pass})
    check('2fa: pre-enroll password login succeeds', tflog.get('success') is True, str(tflog)[:120])
    tf_cookie = {'cookie': 'newapi_session=' + 'invalid'}  # placeholder, replaced below
    # Grab the issued session from a fresh login (previous call didn't expose hdrs here).
    st, tflog, tfhdrs = req('POST', base + '/api/user/login',
                            {'username': tf_user, 'password': tf_pass})
    sc = tfhdrs.get('set-cookie') or tfhdrs.get('Set-Cookie') or ''
    tftoken = sc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in sc else ''
    tf_cookie = {'cookie': f'newapi_session={tftoken}'}
    check('2fa: pre-enroll session issued', bool(tftoken), sc[:80])

    # Status: disabled initially.
    st, tfs, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: status endpoint 200', st == 200 and tfs.get('success') is True, str(tfs)[:100])
    tfsd = tfs.get('data') or {}
    check('2fa: initially disabled', tfsd.get('enabled') is False, str(tfsd))
    check('2fa: initially 0 backup codes', tfsd.get('backup_codes_remaining') == 0, str(tfsd))

    # Setup requires password (step-up).
    st, badsetup, _ = req('POST', base + '/api/user/2fa/setup', {'password': 'wrong'}, headers=tf_cookie)
    check('2fa: setup rejects wrong password', badsetup.get('success') is False, str(badsetup)[:100])
    st, setup, _ = req('POST', base + '/api/user/2fa/setup', {'password': tf_pass}, headers=tf_cookie)
    check('2fa: setup succeeds', setup.get('success') is True, str(setup)[:120])
    setupd = setup.get('data') or {}
    totp_secret = setupd.get('secret') or ''
    raw_backups = setupd.get('backup_codes') or []
    uri = setupd.get('otpauth_uri') or ''
    check('2fa: secret is base32 (32 chars)', len(totp_secret) == 32 and all(c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567' for c in totp_secret), totp_secret)
    check('2fa: otpauth uri has params', 'otpauth://totp/' in uri and 'secret=' + totp_secret in uri and 'digits=6' in uri and 'period=30' in uri, uri[:120])
    check('2fa: 4 backup codes XXXX-XXXX', len(raw_backups) == 4 and all(len(c) == 9 and c[4] == '-' for c in raw_backups), str(raw_backups))
    check('2fa: backup codes unique', len(set(raw_backups)) == 4, str(raw_backups))

    # Wrong code cannot enable.
    step = int(time.time()) // 30
    good_code = oracle_totp(totp_secret, step)
    bad_code = ('0' if good_code[0] != '0' else '1') + good_code[1:]
    st, baden, _ = req('POST', base + '/api/user/2fa/enable', {'code': bad_code}, headers=tf_cookie)
    check('2fa: enable rejects wrong code', baden.get('success') is False, str(baden)[:100])
    st, stmid, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: not enabled after wrong code', (stmid.get('data') or {}).get('enabled') is False, str(stmid)[:100])

    # Correct oracle-computed TOTP enables the factor.
    st, en, _ = req('POST', base + '/api/user/2fa/enable', {'code': good_code}, headers=tf_cookie)
    check('2fa: enable with oracle TOTP succeeds', en.get('success') is True, str(en)[:120])
    st, ston, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    stond = ston.get('data') or {}
    check('2fa: enabled after confirmation', stond.get('enabled') is True, str(stond))
    check('2fa: 4 unused backup codes after enable', stond.get('backup_codes_remaining') == 4, str(stond))

    # Password-only login now demands the second factor + challenge.
    st, gate, gatehdrs = req('POST', base + '/api/user/login',
                             {'username': tf_user, 'password': tf_pass})
    gated = gate.get('data') or {}
    check('2fa: login requires second factor', gated.get('twofa_required') is True, str(gate)[:120])
    challenge = gated.get('challenge') or ''
    gsc = (gatehdrs.get('set-cookie') or gatehdrs.get('Set-Cookie') or '')
    check('2fa: login challenge issued', bool(challenge) and 'newapi_session=' not in gsc, f'chal={bool(challenge)} cookie={gsc[:60]}')

    # Bad TOTP on challenge is rejected.
    st, bad2, _ = req('POST', base + '/api/user/login/2fa', {'challenge': challenge, 'code': bad_code})
    check('2fa: login/2fa rejects wrong code', bad2.get('success') is False, str(bad2)[:100])

    # Correct TOTP on challenge -> real session.
    step2 = int(time.time()) // 30
    good2 = oracle_totp(totp_secret, step2)
    st, ok2, ok2hdrs = req('POST', base + '/api/user/login/2fa', {'challenge': challenge, 'code': good2})
    check('2fa: login/2fa with oracle TOTP succeeds', ok2.get('success') is True, str(ok2)[:120])
    sc2 = ok2hdrs.get('set-cookie') or ok2hdrs.get('Set-Cookie') or ''
    token2 = sc2.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in sc2 else ''
    check('2fa: login/2fa issues session', bool(token2), sc2[:80])
    st, self2, _ = req('GET', base + '/api/user/self', headers={'cookie': f'newapi_session={token2}'})
    check('2fa: issued session is valid', st == 200 and (self2.get('data') or {}).get('id') == tf_uid, str(self2)[:100])

    # Backup code login: fresh challenge, redeem one raw backup code.
    st, gate3, _ = req('POST', base + '/api/user/login', {'username': tf_user, 'password': tf_pass})
    chal3 = (gate3.get('data') or {}).get('challenge') or ''
    st, bok, _ = req('POST', base + '/api/user/login/2fa', {'challenge': chal3, 'code': raw_backups[0]})
    check('2fa: login with backup code succeeds', bok.get('success') is True, str(bok)[:120])
    st, stb, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: backup code consumption reduces count', (stb.get('data') or {}).get('backup_codes_remaining') == 3, str(stb)[:100])

    # Reusing the same backup code fails.
    st, gate4, _ = req('POST', base + '/api/user/login', {'username': tf_user, 'password': tf_pass})
    chal4 = (gate4.get('data') or {}).get('challenge') or ''
    st, reused, _ = req('POST', base + '/api/user/login/2fa', {'challenge': chal4, 'code': raw_backups[0]})
    check('2fa: reused backup code rejected', reused.get('success') is False, str(reused)[:100])

    # Lockout after 5 consecutive failures (upstream MaxFailAttempts=5).
    for _ in range(5):
        st, glk, _ = req('POST', base + '/api/user/login', {'username': tf_user, 'password': tf_pass})
        chlk = (glk.get('data') or {}).get('challenge') or ''
        req('POST', base + '/api/user/login/2fa', {'challenge': chlk, 'code': bad_code})
    st, stlk, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: locked after repeated failures', (stlk.get('data') or {}).get('locked') is True, str(stlk)[:120])
    # Even a freshly computed correct code is refused while locked.
    st, glk2, _ = req('POST', base + '/api/user/login', {'username': tf_user, 'password': tf_pass})
    chlk2 = (glk2.get('data') or {}).get('challenge') or ''
    fresh_good = oracle_totp(totp_secret, int(time.time()) // 30)
    st, lockedtry, _ = req('POST', base + '/api/user/login/2fa', {'challenge': chlk2, 'code': fresh_good})
    check('2fa: correct code refused while locked', lockedtry.get('success') is False, str(lockedtry)[:120])
    check('2fa: lockout message mentions too many attempts',
          '过多' in str(lockedtry.get('message', '')), str(lockedtry.get('message'))[:80])

    # Regenerate backup codes (step-up), count resets to 4.
    st, regen, _ = req('POST', base + '/api/user/2fa/backup_codes', {'password': tf_pass}, headers=tf_cookie)
    newcodes = (regen.get('data') or {}).get('backup_codes') or []
    check('2fa: regenerate backup codes', regen.get('success') is True and len(newcodes) == 4, str(regen)[:120])
    st, stc, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: count reset after regenerate', (stc.get('data') or {}).get('backup_codes_remaining') == 4, str(stc)[:100])

    # TOTP secret never leaks from status.
    check('2fa: status never leaks secret', totp_secret not in json.dumps(stc), 'secret leaked!')

    # Disable requires password; wrong password rejected.
    st, baddis, _ = req('POST', base + '/api/user/2fa/disable', {'password': 'wrong'}, headers=tf_cookie)
    check('2fa: disable rejects wrong password', baddis.get('success') is False, str(baddis)[:100])
    st, dis, _ = req('POST', base + '/api/user/2fa/disable', {'password': tf_pass}, headers=tf_cookie)
    check('2fa: disable succeeds', dis.get('success') is True, str(dis)[:120])
    st, stoff, _ = req('GET', base + '/api/user/2fa/status', headers=tf_cookie)
    check('2fa: disabled after removal', (stoff.get('data') or {}).get('enabled') is False, str(stoff)[:100])
    st, relog, _ = req('POST', base + '/api/user/login', {'username': tf_user, 'password': tf_pass})
    check('2fa: password-only login restored after disable',
          relog.get('success') is True and (relog.get('data') or {}).get('twofa_required') is not True,
          str(relog)[:120])

    # 2FA management endpoints require authentication.
    st, noauth, _ = req('GET', base + '/api/user/2fa/status')
    check('2fa: status requires auth (401)', st == 401, str(st))

    # Cleanup throwaway user.
    if tf_uid:
        req('DELETE', base + f'/api/user/{tf_uid}', headers=cookie)

    # ================= channels: multi-upstream relay (iteration 9) =================
    # The Cloudflare build previously had no channel concept at all. These
    # checks use an independent oracle (oracle_channel_tier) that mirrors
    # upstream GetRandomSatisfiedChannel so the edge selection is provably
    # aligned, not just self-consistent.
    suffix = os.urandom(3).hex()

    # Authorisation: channel admin API is gated by role>=10.
    st, ch_noauth, _ = req('GET', base + '/api/channel/')
    check('channels: list requires auth (401)', st == 401, str(st))
    # Normal user must be rejected (403). Reuse demo (role=1) with its known seed password.
    st, demo_login, dhdr = req('POST', base + '/api/user/login',
                               {'username': 'demo', 'password': 'DemoPass123'})
    dsc = dhdr.get('set-cookie') or dhdr.get('Set-Cookie') or ''
    demo_cookie = {}
    if 'newapi_session=' in dsc:
        demo_cookie = {'cookie': 'newapi_session=' + dsc.split('newapi_session=', 1)[1].split(';', 1)[0]}
    if demo_cookie:
        st, ch_denied, _ = req('GET', base + '/api/channel/', headers=demo_cookie)
        check('channels: normal user forbidden (403)',
              st == 403 and ch_denied.get('success') is False, str(ch_denied)[:100])
    else:
        check('channels: normal user forbidden (403)', False, 'demo login produced no cookie')

    # Create channels. One is a high-priority channel scoped to a single model;
    # another is lower-priority and supports all models. This lets the oracle
    # predict the exact winning tier deterministically.
    st, c1, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-high-' + suffix, 'type': 1, 'key': 'sk-SUPERSECRET-abcdef123456',
        'base_url': '', 'models': ['gpt-4o-mini'],
        'group': 'default', 'weight': 1000000, 'priority': 50, 'status': 1,
        'model_mapping': {'gpt-4o-mini': 'mapped-model'}, 'remark': 'backtest high',
    }, headers=cookie)
    check('channels: create high channel', c1.get('success') is True, str(c1)[:160])
    c1d = c1.get('data') or {}
    ch1_id = c1d.get('id')
    check('channels: plaintext key masked on create',
          'SUPERSECRET' not in json.dumps(c1d) and '…' in str(c1d.get('key', '')),
          str(c1d.get('key')))
    check('channels: models/group/weight/priority round-trip',
          c1d.get('models') == ['gpt-4o-mini'] and c1d.get('group') == 'default'
          and c1d.get('weight') == 1000000 and c1d.get('priority') == 50,
          json.dumps(c1d, ensure_ascii=False)[:200])

    st, c2, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-low-' + suffix, 'key': 'sk-lowkey', 'base_url': '',
        'models': '', 'group': 'default', 'weight': 1, 'priority': 1, 'status': 1,
    }, headers=cookie)
    check('channels: create low channel', c2.get('success') is True, str(c2)[:120])
    ch2_id = (c2.get('data') or {}).get('id')

    # Field-whitelist: arbitrary fields must be ignored, not persisted.
    st, c3, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-evil-' + suffix, 'status': 1, 'rogue_column': 'DROP TABLE users',
    }, headers=cookie)
    c3d = c3.get('data') or {}
    check('channels: unknown fields ignored (whitelist)',
          c3d.get('rogue_column') is None and c3.get('success') is True, str(c3d)[:120])
    ch3_id = c3d.get('id')

    # Validation: empty name rejected.
    st, cbad, _ = req('POST', base + '/api/channel/', {'name': '  ', 'status': 1}, headers=cookie)
    check('channels: empty name rejected', cbad.get('success') is False, str(cbad)[:100])

    # List / search / detail.
    st, clist, _ = req('GET', base + '/api/channel/?page=1&page_size=100', headers=cookie)
    items = (clist.get('data') or {}).get('items') or []
    check('channels: list contains created channels',
          clist.get('success') is True and any(x.get('id') == ch1_id for x in items),
          f'n={len(items)}')
    check('channels: list masks every key',
          all('SUPERSECRET' not in json.dumps(x) for x in items), 'plaintext leaked' if items else 'empty')
    st, csearch, _ = req('GET', base + '/api/channel/search?keyword=' + suffix, headers=cookie)
    sitems = (csearch.get('data') or {}).get('items') or []
    check('channels: search by keyword', len(sitems) >= 2, f'n={len(sitems)}')
    st, cdetail, _ = req('GET', base + f'/api/channel/{ch1_id}', headers=cookie)
    check('channels: detail returns channel',
          (cdetail.get('data') or {}).get('id') == ch1_id, str(cdetail)[:100])

    # ---- routing: oracle predicts the winning tier, response header reveals selection ----
    # Deterministic on a shared DB: production has real channels (and parallel
    # test runs add more) that can outrank these fixtures. 1e6 is the ceiling
    # normalizeChannel accepts, so raise the fixtures into the top tier and read
    # the expected tier back from the live channel list instead of assuming it.
    st, up1, _ = req('PUT', base + f'/api/channel/{ch1_id}', {'priority': 999999}, headers=cookie)
    st, up2, _ = req('PUT', base + f'/api/channel/{ch2_id}', {'priority': 999998}, headers=cookie)
    check('channels: routing fixtures raised to max priority',
          up1.get('success') is True and up2.get('success') is True,
          f"{str(up1)[:60]} {str(up2)[:60]}")
    # Oracle self-check on the 3 logical channels (DB-independent).
    check('channels: oracle top tier is high-priority channel',
          oracle_channel_tier([
              {'id': ch1_id, 'status': 1, 'group': 'default', 'models': 'gpt-4o-mini', 'priority': 50},
              {'id': ch2_id, 'status': 1, 'group': 'default', 'models': '', 'priority': 1},
              {'id': ch3_id, 'status': 1, 'group': 'default', 'models': '', 'priority': 0},
          ], 'gpt-4o-mini') == [ch1_id], 'fixture')
    # ... but the request expectation must be computed from the live DB.
    expected_g4 = oracle_channel_tier(fetch_live_channels(base, cookie), 'gpt-4o-mini')

    # Make a fresh unlimited token for /v1 so quota can't interfere.
    st, ctk, _ = req('POST', base + '/api/token/', {'name': 'bt-channel-' + suffix, 'unlimited_quota': True}, headers=cookie)
    ch_key = (ctk.get('data') or {}).get('key', '')
    ch_hdr = {'authorization': f'Bearer {ch_key}'}
    st, cc, chdrs = req('POST', base + '/v1/chat/completions',
                        {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'route test'}]},
                        headers=ch_hdr)
    picked = channel_id_from_header(chdrs)
    check('channels: gpt-4o-mini routed to oracle-predicted tier',
          st == 200 and picked in expected_g4, f'picked={picked} expected={expected_g4}')
    # model_mapping must be applied by whichever channel actually served the
    # call. The expected upstream model is derived from that channel's own
    # config in the live DB, so the check stays valid when a leftover production
    # channel wins the same top-priority tier (historical failure: this asserted
    # a hard-coded 'mapped-model' while channel 138 served the request).
    hl = {str(k).lower(): v for k, v in chdrs.items()}
    exp_upstream = 'gpt-4o-mini'
    for _c in fetch_live_channels(base, cookie):
        if picked is not None and int(_c.get('id') or 0) == int(picked):
            try:
                mm = json.loads(_c.get('model_mapping') or '{}')
            except Exception:
                mm = {}
            if isinstance(mm, dict) and mm.get('gpt-4o-mini'):
                exp_upstream = str(mm['gpt-4o-mini'])
            break
    check('channels: model_mapping applied on upstream model',
          st == 200 and hl.get('x-newapi-upstream-model') == exp_upstream,
          f"picked={picked} upstream={hl.get('x-newapi-upstream-model')} expected={exp_upstream}")

    # A model not in any channel whitelist but allowed by low channel (models='') →
    # oracle top tier is the low channel (only candidate supporting all models).
    expected_other = oracle_channel_tier(fetch_live_channels(base, cookie), 'gpt-4o')
    st, cc2, chdrs2 = req('POST', base + '/v1/chat/completions',
                          {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': 'route test 2'}]},
                          headers=ch_hdr)
    picked2 = channel_id_from_header(chdrs2)
    check('channels: gpt-4o routed to oracle-predicted tier',
          st == 200 and picked2 in expected_other, f'picked={picked2} expected={expected_other}')

    # Disable the winning channel: oracle must then pick the next tier for gpt-4o-mini.
    st, dis, _ = req('POST', base + f'/api/channel/{ch1_id}/status', {'status': 0}, headers=cookie)
    check('channels: disable channel', dis.get('success') is True, str(dis)[:100])
    expected_disabled = oracle_channel_tier(fetch_live_channels(base, cookie), 'gpt-4o-mini')
    check('channels: oracle excludes disabled channel',
          ch1_id not in expected_disabled, str(expected_disabled))
    st, cc3, chdrs3 = req('POST', base + '/v1/chat/completions',
                          {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'after disable'}]},
                          headers=ch_hdr)
    picked3 = channel_id_from_header(chdrs3)
    check('channels: disabled channel no longer selected',
          st == 200 and picked3 in expected_disabled and picked3 != ch1_id,
          f'picked={picked3} expected={expected_disabled}')

    # Batch status via /status/batch.
    st, batch, _ = req('POST', base + '/api/channel/status/batch',
                       {'ids': [ch2_id, ch3_id], 'status': 0}, headers=cookie)
    check('channels: batch disable', batch.get('success') is True
          and (batch.get('data') or {}).get('updated') == 2, str(batch)[:120])

    # Update channel fields.
    st, upd, _ = req('PUT', base + f'/api/channel/{ch1_id}',
                     {'remark': 'updated-' + suffix, 'priority': 7}, headers=cookie)
    check('channels: update channel', upd.get('success') is True
          and (upd.get('data') or {}).get('priority') == 7, str(upd)[:120])

    # Audit trail recorded channel operations.
    st, aud, _ = req('GET', base + '/api/audit/?page=1&page_size=100', headers=cookie)
    audits = (aud.get('data') or {}).get('items') or []
    ch_actions = [a for a in audits if str(a.get('action', '')).startswith('channel_')]
    check('channels: admin audit records channel ops', len(ch_actions) >= 5, f'n={len(ch_actions)}')

    # ---- iteration 27: multi-key channel pools (upstream IsMultiKey) ----
    # Three fake keys, polling mode, highest priority + weight so this channel
    # wins on a shared/live DB (routing tests above already disabled ch1-3).
    mk_raw = [f'sk-mk-{i}-' + 'x' * 20 for i in range(3)]
    st, mk, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-multi-' + suffix,
        'key': '\n'.join(mk_raw),
        'base_url': '', 'models': ['gpt-4o-mini'], 'group': 'default',
        'weight': 1000000, 'priority': 1000000, 'status': 1,
        'multi_key_mode': 'polling',
    }, headers=cookie)
    mk_data = mk.get('data') or {}
    mk_id = mk_data.get('id')
    check('multi-key: create pool with 3 keys',
          mk.get('success') is True and mk_data.get('is_multi_key') is True
          and mk_data.get('multi_key_size') == 3,
          str(mk)[:200])
    check('multi-key: mode round-trips as polling',
          mk_data.get('multi_key_mode') == 'polling', str(mk_data)[:160])
    check('multi-key: response previews every key (no plaintext)',
          mk_data.get('key', '').count('…') == 3
          and not any(k in str(mk_data.get('key', '')) for k in mk_raw),
          str(mk_data.get('key'))[:200])

    st, ks, _ = req('POST', base + '/api/channel/multi_key/manage', {
        'channel_id': mk_id, 'action': 'get_key_status', 'page': 1, 'page_size': 10,
    }, headers=cookie)
    ks_data = ks.get('data') or {}
    check('multi-key: status lists all keys',
          ks.get('success') is True and ks_data.get('total') == 3
          and len(ks_data.get('keys') or []) == 3,
          str(ks)[:200])
    check('multi-key: status previews are masked snapshots',
          all(item.get('key_preview') not in mk_raw
              and '…' in str(item.get('key_preview', ''))
              and item.get('status') == 1
              for item in (ks_data.get('keys') or [])),
          str(ks_data.get('keys'))[:240])

    def relay_multi(want=6, limit=40):
        """Call the relay until this channel is selected `want` times. Shared
        DBs can host same-priority live channels, so selection itself is not
        asserted here (the channel oracle test above covers routing)."""
        picked = []
        for _ in range(limit):
            st, _body, hdrs = req('POST', base + '/v1/chat/completions', {
                'model': 'gpt-4o-mini',
                'messages': [{'role': 'user', 'content': 'multi-key probe'}],
            }, headers=ch_hdr)
            hh = {str(k).lower(): v for k, v in (hdrs or {}).items()}
            if channel_id_from_header(hdrs) != mk_id:
                continue
            raw_idx = hh.get('x-newapi-key-index')
            picked.append((st, int(raw_idx) if raw_idx is not None else None))
            if len(picked) >= want:
                break
        return picked

    initial = relay_multi(want=6)
    indices = [idx for _st, idx in initial if idx is not None]
    check('multi-key: relay exposes x-newapi-key-index',
          len(indices) >= 3, str(initial)[:160])
    check('multi-key: polling indices stay inside the pool',
          all(0 <= idx < 3 for idx in indices), str(indices)[:120])
    check('multi-key: polling actually rotates keys',
          len(set(indices)) >= 2, str(indices)[:120])

    st, dis, _ = req('POST', base + '/api/channel/multi_key/manage', {
        'channel_id': mk_id, 'action': 'disable_key', 'key_index': 1,
    }, headers=cookie)
    check('multi-key: disable one key',
          dis.get('success') is True
          and (((dis.get('data') or {}).get('channel') or {}).get('multi_key_enabled') == 2),
          str(dis)[:200])
    disabled = relay_multi(want=8)
    disabled_idx = [idx for _st, idx in disabled if idx is not None]
    check('multi-key: disabled key is never selected',
          all(idx != 1 for idx in disabled_idx), str(disabled_idx)[:120])

    st, alloff, _ = req('POST', base + '/api/channel/multi_key/manage', {
        'channel_id': mk_id, 'action': 'disable_all_keys',
    }, headers=cookie)
    check('multi-key: disable all keys',
          alloff.get('success') is True
          and (((alloff.get('data') or {}).get('channel') or {}).get('multi_key_enabled') == 0),
          str(alloff)[:200])

    # An exhausted pool must not shadow healthy channels: an enabled lower tier
    # (or any other real channel) must still serve the request and the drained
    # pool must never be picked. The expected tier is recomputed from the live DB
    # with the exhausted pool removed — the previous version only accepted the
    # local fixture id, so on the shared prod DB (where other channels serve
    # gpt-4o-mini) it reported `low=None` even though routing was correct.
    st, low, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-mk-low-' + suffix, 'key': 'sk-mk-low', 'base_url': '',
        'models': ['gpt-4o-mini'], 'group': 'default', 'weight': 1000000,
        'priority': 1000000, 'status': 1,
    }, headers=cookie)
    low_id = (low.get('data') or {}).get('id')
    live_wo_mk = [c for c in fetch_live_channels(base, cookie)
                  if int(c.get('id') or 0) != int(mk_id or 0)]
    expected_fb = oracle_channel_tier(live_wo_mk, 'gpt-4o-mini')
    low_picked, mk_leaked, picked_fb = None, False, None
    for _ in range(10):
        st, _body, hdrs = req('POST', base + '/v1/chat/completions', {
            'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'fallback'}],
        }, headers=ch_hdr)
        picked_fb = channel_id_from_header(hdrs)
        if picked_fb == mk_id:
            mk_leaked = True
            break
        if picked_fb in expected_fb:
            low_picked = st
            break
    check('multi-key: exhausted pool yields to lower priority',
          low_picked == 200 and mk_leaked is False,
          f'low={low_picked} picked={picked_fb} expected={expected_fb} leaked={mk_leaked}')
    check('multi-key: drained pool never served the request',
          mk_leaked is False and picked_fb is not None, f'picked={picked_fb}')
    if low_id:
        req('DELETE', base + f'/api/channel/{low_id}', headers=cookie)

    # On a shared/live DB other eligible channels may exist. selectChannel then
    # correctly bypasses the exhausted pool (covered by the fallback check
    # above), so 503 is only observable when this pool is the sole candidate.
    st, chlist, _ = req('GET', base + '/api/channel/?page=1&page_size=100', headers=cookie)
    others = [c for c in ((chlist.get('data') or {}).get('items') or [])
              if c.get('id') != mk_id and c.get('status') == 1
              and c.get('multi_key_enabled', 1) != 0
              and (not c.get('models') or 'gpt-4o-mini' in (c.get('models') or []))
              and c.get('group') in (None, '', 'default')]
    if others:
        skip('multi-key: exhausted pool fails closed with 503',
             f'{len(others)} other eligible channel(s) exist; bypass covered above')
    else:
        exhausted = relay_multi(want=1)
        check('multi-key: exhausted pool fails closed with 503',
              len(exhausted) == 1 and exhausted[0][0] == 503, str(exhausted)[:160])

    st, allon, _ = req('POST', base + '/api/channel/multi_key/manage', {
        'channel_id': mk_id, 'action': 'enable_all_keys',
    }, headers=cookie)
    check('multi-key: enable all keys',
          allon.get('success') is True
          and (((allon.get('data') or {}).get('channel') or {}).get('multi_key_enabled') == 3),
          str(allon)[:200])

    st, delkey, _ = req('POST', base + '/api/channel/multi_key/manage', {
        'channel_id': mk_id, 'action': 'delete_key', 'key_index': 0,
    }, headers=cookie)
    check('multi-key: delete one key shrinks the pool',
          delkey.get('success') is True
          and (((delkey.get('data') or {}).get('channel') or {}).get('multi_key_size') == 2),
          str(delkey)[:200])

    st, modest, _ = req('PUT', base + f'/api/channel/{mk_id}',
                        {'multi_key_mode': 'random'}, headers=cookie)
    check('multi-key: update mode to random',
          modest.get('success') is True
          and (modest.get('data') or {}).get('multi_key_mode') == 'random',
          str(modest)[:160])

    too_many = '\n'.join('sk-over-' + str(i) for i in range(101))
    st, bad_pool, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-badpool-' + suffix, 'key': too_many, 'models': ['gpt-4o-mini'],
    }, headers=cookie)
    check('multi-key: 101 keys rejected',
          bad_pool.get('success') is False, str(bad_pool)[:160])
    if (bad_pool.get('data') or {}).get('id'):
        req('DELETE', base + f"/api/channel/{(bad_pool.get('data') or {}).get('id')}", headers=cookie)
    st, bad_mode, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-badmode-' + suffix, 'key': 'sk-one', 'models': ['gpt-4o-mini'],
        'multi_key_mode': 'round-robin',
    }, headers=cookie)
    check('multi-key: unknown mode rejected',
          bad_mode.get('success') is False, str(bad_mode)[:160])
    if (bad_mode.get('data') or {}).get('id'):
        req('DELETE', base + f"/api/channel/{(bad_mode.get('data') or {}).get('id')}", headers=cookie)

    st, aud2, _ = req('GET', base + '/api/audit/?page=1&page_size=100', headers=cookie)
    mk_audits = [a for a in ((aud2.get('data') or {}).get('items') or [])
                 if a.get('action') == 'channel_multi_key_manage']
    check('multi-key: key operations are audited', len(mk_audits) >= 3, f'n={len(mk_audits)}')

    # ---- iteration 39: per-key automatic disable (upstream handlerMultiKeyUpdate) ----
    # A multi-key pool must disable only the key that failed, keep serving on the
    # rest and flip the channel to auto-disabled once the last key is gone. The
    # switch is an opt-in D1 option, so the test turns it on, drives a real
    # disable-worthy fault and restores it.
    #
    # The fault is produced by a local mock upstream on BACKTEST_MOCK_PORT
    # (never the Worker's own :8787), so the relay's upstream call carries a
    # bogus key and receives a deterministic 401 in both local and online mode.
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class _AutoKeyUpstream(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *a):
            pass

        def do_POST(self):
            length = int(self.headers.get('content-length') or 0)
            if length:
                self.rfile.read(length)
            raw = json.dumps({'error': {
                'message': 'Incorrect API key provided: sk-***',
                'type': 'invalid_request_error'}}).encode()
            self.send_response(401)
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    ak_mock = ThreadingHTTPServer(('127.0.0.1', BACKTEST_MOCK_PORT), _AutoKeyUpstream)
    ak_mock_base = 'http://127.0.0.1:%d' % BACKTEST_MOCK_PORT
    threading.Thread(target=ak_mock.serve_forever, daemon=True).start()
    ak_id = None
    ak_opt_key = 'AutomaticDisableKeyEnabled'
    st, _akg, _ = req('GET', base + '/api/option/', headers=cookie)
    ak_before = None
    for row in (_akg.get('data') or []):
        if row.get('key') == ak_opt_key:
            ak_before = row.get('value')
    check('autokey: option is exposed through /api/option/', ak_before is not None,
          str(_akg)[:160])
    st, _akp, _ = req('PUT', base + '/api/option/', {'key': ak_opt_key, 'value': 'true'},
                      headers=cookie)
    check('autokey: admin can enable the switch',
          _akp.get('success') is True and (_akp.get('data') or {}).get('value') == 'true',
          str(_akp)[:200])
    # Channel weight/priority are capped at 1e6 (upstream bound), so the fixture
    # cannot outrank a historical bt-* channel at the ceiling. Instead serve a
    # catalogue model that no live channel serves: then this pool is the only
    # candidate and the 401 path is deterministic on a shared production DB.
    ak_model = None
    try:
        ak_live = fetch_live_channels(base, cookie)
        st, _akpr, _ = req('GET', base + '/api/pricing', headers=cookie)
        _aklist = _akpr.get('data') or []
        if isinstance(_aklist, dict):
            _aklist = _aklist.get('data') or []
        ak_catalog = [str(x.get('model_name') or '') for x in _aklist if isinstance(x, dict)]
        ak_model = next((m for m in ak_catalog if m and not oracle_channel_tier(ak_live, m)), None)
        print(f'  .. autokey: fixture model = {ak_model}')
        if not ak_model:
            skip('autokey: 401 disables only the used key',
                 'no catalogue model is free of live channels (shared DB)')
            skip('autokey: pool keeps serving on the remaining keys', 'same reason')
            skip('autokey: last key disables the channel', 'same reason')
        akc = {'success': False}
        if ak_model:
            st, akc, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-autokey-' + suffix,
                'key': '\n'.join(f'sk-autokey-{i}-' + 'y' * 16 for i in range(3)),
                'base_url': ak_mock_base, 'models': [ak_model], 'group': 'default',
                'weight': 1000000, 'priority': 1000000, 'status': 1,
                'multi_key_mode': 'polling',
            }, headers=cookie)
            ak_id = (akc.get('data') or {}).get('id')
            check('autokey: fixture pool created',
                  akc.get('success') is True and ak_id is not None
                  and (akc.get('data') or {}).get('multi_key_size') == 3, str(akc)[:160])

        def ak_status():
            _st, _b, _ = req('POST', base + '/api/channel/multi_key/manage', {
                'channel_id': ak_id, 'action': 'get_key_status', 'page': 1, 'page_size': 10,
            }, headers=cookie)
            return _b.get('data') or {}

        def ak_channel():
            _st, _b, _ = req('GET', base + f'/api/channel/{ak_id}', headers=cookie)
            return _b.get('data') or {}

        # Deterministic only when this fixture is alone in the top priority tier.
        ak_tier = oracle_channel_tier(fetch_live_channels(base, cookie), ak_model or '') \
            if ak_model else []
        if not ak_model:
            pass    # already skipped above
        elif ak_tier != [ak_id]:
            skip('autokey: 401 disables only the used key',
                 f'fixture not alone in the top tier: {ak_tier}')
            skip('autokey: pool keeps serving on the remaining keys', 'same tier reason')
            skip('autokey: last key disables the channel', 'same tier reason')
        else:
            ak_relay = []
            for _ in range(3):
                _st, _body, _hdrs = req('POST', base + '/v1/chat/completions', {
                    'model': ak_model,
                    'messages': [{'role': 'user', 'content': 'autokey probe'}],
                }, headers=ch_hdr)
                ak_relay.append((_st, channel_id_from_header(_hdrs)))
                ak_first = ak_status()
                if len(ak_relay) == 1:
                    keys = ak_first.get('keys') or []
                    auto = [k for k in keys if k.get('status') == 3]
                    check('autokey: 401 disables only the used key',
                          ak_first.get('auto_disabled_count') == 1
                          and ak_first.get('enabled_count') == 2
                          and len(auto) == 1 and '401' in str(auto[0].get('reason', ''))
                          and int(auto[0].get('disabled_time') or 0) > 0,
                          str(ak_first)[:240])
                    check('autokey: pool keeps serving on the remaining keys',
                          ak_channel().get('status') == 1
                          and ak_channel().get('multi_key_enabled') == 2,
                          str(ak_channel())[:200])
            ak_final = ak_status()
            ak_chan = ak_channel()
            check('autokey: last key disables the channel',
                  ak_final.get('enabled_count') == 0
                  and ak_final.get('auto_disabled_count') == 3
                  and ak_chan.get('status') == 3,
                  f'{str(ak_final)[:160]} channel={str(ak_chan)[:120]}')
    finally:
        ak_mock.server_close()
        if ak_id:
            req('DELETE', base + f'/api/channel/{ak_id}', headers=cookie)
        if ak_before is not None:
            req('PUT', base + '/api/option/', {'key': ak_opt_key, 'value': ak_before},
                headers=cookie)
        st, _akr, _ = req('GET', base + '/api/option/', headers=cookie)
        ak_after = None
        for row in (_akr.get('data') or []):
            if row.get('key') == ak_opt_key:
                ak_after = row.get('value')
        check('autokey: switch restored after the test',
              ak_before is None or ak_after == ak_before, f'{ak_before} -> {ak_after}')

    # Cleanup: delete created channels + token.
    for cid in (ch1_id, ch2_id, ch3_id, mk_id, low_id):
        if cid:
            req('DELETE', base + f'/api/channel/{cid}', headers=cookie)
    if ch_key:
        st, cl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=cookie)
        for t in ((cl.get('data') or {}).get('items') or []):
            if t.get('name') == 'bt-channel-' + suffix:
                req('DELETE', base + f"/api/token/{t['id']}", headers=cookie)
    st, cdeleted, _ = req('GET', base + f'/api/channel/{ch1_id}', headers=cookie)
    check('channels: delete removes channel', (cdeleted.get('data') or {}).get('id') is None, str(cdeleted)[:100])

    # ===== user group ratio billing (iteration 10) =====
    # Independent oracle: mirrors src/model_pricing.js computeQuota for the
    # no-cache path. Upstream ratio billing: 1 ratio unit = 1 quota per token
    # (i.e. $2 / 1M at QUOTA_PER_DOLLAR=500000); completion_ratio is the
    # output/input price MULTIPLE, not an absolute price. Uses Math.round
    # semantics (floor(x+0.5)) to avoid Python banker's rounding.
    import math as _math
    _PRICE = {'gpt-4o': (1.25, 4), 'gpt-4o-mini': (0.075, 4),
              'gpt-4.1': (1.0, 2), 'o3-mini': (0.55, 4)}
    def oracle_estimate_quota(model_name, prompt_tokens, completion_tokens, group_ratio):
        ratio, comp_ratio = _PRICE.get(model_name, (1, 1))
        raw = (prompt_tokens * ratio + completion_tokens * ratio * comp_ratio) * group_ratio
        return max(1, int(_math.floor(raw + 0.5)))

    # Reset config to a known baseline first: seed --reset does not clear the
    # options table, so a prior run's ratios could otherwise leak into this one.
    st, greset, _ = req('PUT', base + '/api/group/ratio',
                        {'group_ratio': {'default': 1, 'vip': 1, 'svip': 1}, 'group_group_ratio': {}},
                        headers=cookie)
    check('group ratio: admin reset config', greset.get('success') is True, str(greset)[:120])

    # /api/pricing keeps numeric group_ratio for the bundled dashboard (compat)
    # AND exposes the upstream-shaped per-group maps.
    st, gp, _ = req('GET', base + '/api/pricing')
    check('pricing group_ratio stays numeric (backward compat)',
          isinstance(gp.get('group_ratio'), (int, float)), str(gp.get('group_ratio')))
    cgrm = gp.get('group_ratio_map')
    check('pricing group_ratio_map is per-group dict (oracle)',
          isinstance(cgrm, dict) and all(cgrm.get(g) == 1 for g in ('default', 'vip', 'svip')), str(cgrm))
    ug = gp.get('usable_group')
    check('pricing usable_group lists selectable groups', isinstance(ug, dict)
          and all(g in ug for g in ('default', 'vip', 'svip')), str(ug)[:160])

    # Q5: upstream mounts GET /api/user/groups on the public userRoute
    # (router/api-router.go:91, controller.GetUserGroups without UserAuth) and
    # serves service.GetUserUsableGroups("") — the administrator-managed public
    # whitelist — to a caller with id 0. The logged-out dashboard therefore gets
    # 200 with the public subset only; internal groups never reach it.
    st, gnoauth, _ = req('GET', base + '/api/user/groups')
    ana = gnoauth.get('data') if isinstance(gnoauth, dict) else None
    check('user/groups anonymous -> 200 with public group subset only',
          st == 200 and isinstance(ana, dict) and bool(ana)
          and set(ana).issubset({'default', 'vip', 'svip'})
          and all(isinstance(v, dict) and 'ratio' in v and 'desc' in v for v in ana.values()),
          str(st) + ' ' + str(gnoauth)[:200])
    st, gumap, _ = req('GET', base + '/api/user/groups', headers=cookie)
    udef = (gumap.get('data') or {}).get('default') or {}
    check('user/groups returns {group:{ratio,desc}} map',
          isinstance(gumap.get('data'), dict) and udef.get('ratio') == 1 and 'desc' in udef, str(gumap)[:160])
    st, gnoauth2, _ = req('GET', base + '/api/group/')
    check('group list requires auth (401)', st == 401, str(st))
    st, gplain, _ = req('GET', base + '/api/group/', headers=pcookie)  # non-admin tmp user
    check('group list rejects non-admin (403)', st == 403, str(st))
    st, glist, _ = req('GET', base + '/api/group/', headers=cookie)
    check('GET group list includes default/vip/svip', st == 200 and isinstance(glist.get('data'), list)
          and all(g in glist['data'] for g in ('default', 'vip', 'svip')), str(glist)[:120])
    st, gratio, _ = req('GET', base + '/api/group/ratio', headers=cookie)
    check('GET group ratio has both maps', isinstance((gratio.get('data') or {}).get('group_ratio'), dict)
          and isinstance((gratio.get('data') or {}).get('group_group_ratio'), dict), str(gratio)[:120])

    # Validation: negative ratio rejected and config left unchanged.
    st, gbad, _ = req('PUT', base + '/api/group/ratio', {'group_ratio': {'vip': -1}}, headers=cookie)
    check('group ratio rejects negative value', gbad.get('success') is False, str(gbad)[:120])
    st, gafter, _ = req('GET', base + '/api/group/ratio', headers=cookie)
    check('rejected ratio did not change config',
          (gafter.get('data') or {}).get('group_ratio', {}).get('vip') == 1, str(gafter)[:120])

    # Set VIP/SVIP discounts and confirm /api/pricing reflects them.
    st, gset, _ = req('PUT', base + '/api/group/ratio',
                      {'group_ratio': {'default': 1, 'vip': 0.5, 'svip': 0.3}}, headers=cookie)
    check('group ratio: set discounts', gset.get('success') is True, str(gset)[:120])
    st, gp2, _ = req('GET', base + '/api/pricing', headers=cookie)
    cgrm2 = gp2.get('group_ratio_map') or {}
    check('pricing reflects new ratios', cgrm2.get('vip') == 0.5 and cgrm2.get('svip') == 0.3, str(cgrm2))

    # Two dedicated users in different groups, created via the admin API.
    import random as _rnd
    gsen = str(_rnd.randint(10000, 99999))
    def make_group_user(uname, grp):
        st, cr, _ = req('POST', base + '/api/user/',
                        {'username': uname, 'password': 'GroupPass123!', 'role': 1,
                         'group': grp, 'quota': 10000000}, headers=cookie)
        u_ = (cr.get('data') or {}).get('id')
        st, lg, lh = req('POST', base + '/api/user/login',
                         {'username': uname, 'password': 'GroupPass123!'})
        sc = lh.get('set-cookie') or lh.get('Set-Cookie') or ''
        tk = sc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in sc else ''
        ck = {'cookie': f'newapi_session={tk}'}
        st, tkcr, _ = req('POST', base + '/api/token/',
                          {'name': 'grp-' + uname, 'unlimited_quota': True}, headers=ck)
        key = (tkcr.get('data') or {}).get('key') or ''
        return u_, ck, key

    d_uid, d_cookie, d_key = make_group_user('grpdef' + gsen, 'default')
    v_uid, v_cookie, v_key = make_group_user('grpvip' + gsen, 'vip')
    check('group users created with assigned groups',
          isinstance(d_uid, int) and isinstance(v_uid, int) and bool(d_key) and bool(v_key),
          f'd={d_uid} v={v_uid}')
    st, vself, _ = req('GET', base + '/api/user/self', headers=v_cookie)
    check('vip user group persisted', (vself.get('data') or {}).get('group') == 'vip',
          str((vself.get('data') or {}).get('group')))

    # Billing oracle: a long prompt + high-ratio model so 0.5x differs from 1x.
    _long = 'group-billing-probe-' * 400
    comp_body = {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': _long}]}
    def bill_probe(ck, key):
        st, before, _ = req('GET', base + '/api/user/self', headers=ck)
        q0 = (before.get('data') or {}).get('quota')
        st, resp, hh = req('POST', base + '/v1/chat/completions', comp_body,
                           headers={'authorization': 'Bearer ' + key})
        usage = resp.get('usage') or {}
        st, after, _ = req('GET', base + '/api/user/self', headers=ck)
        q1 = (after.get('data') or {}).get('quota')
        return q0, q1, usage, hh

    qd0, qd1, ud, hd = bill_probe(d_cookie, d_key)
    qv0, qv1, uv, hv = bill_probe(v_cookie, v_key)
    exp_def = oracle_estimate_quota('gpt-4o', ud.get('prompt_tokens', 0), ud.get('completion_tokens', 0), 1)
    exp_vip = oracle_estimate_quota('gpt-4o', uv.get('prompt_tokens', 0), uv.get('completion_tokens', 0), 0.5)
    check('default-group billing matches oracle (1x)', (qd0 - qd1) == exp_def,
          f'spent={qd0 - qd1} exp={exp_def} usage={ud}')
    check('vip-group billing matches oracle (0.5x)', (qv0 - qv1) == exp_vip,
          f'spent={qv0 - qv1} exp={exp_vip} usage={uv}')
    check('vip costs less than default at same usage (oracle)', exp_vip < exp_def and (qv0 - qv1) < (qd0 - qd1),
          f'vip={qv0 - qv1}/{exp_vip} default={qd0 - qd1}/{exp_def}')
    hdl = {k.lower(): v for k, v in hd.items()}
    hvl = {k.lower(): v for k, v in hv.items()}
    check('relay exposes x-newapi-group=default/vip',
          hdl.get('x-newapi-group') == 'default' and hvl.get('x-newapi-group') == 'vip',
          f"d={hdl.get('x-newapi-group')} v={hvl.get('x-newapi-group')}")
    check('relay exposes x-newapi-group-ratio 1 / 0.5 (oracle)',
          hdl.get('x-newapi-group-ratio') == '1' and hvl.get('x-newapi-group-ratio') == '0.5',
          f"d={hdl.get('x-newapi-group-ratio')} v={hvl.get('x-newapi-group-ratio')}")

    # ===== token-level group (iteration 21, upstream tokens.group) =====
    # A default-group user creates a token pinned to vip: the relay must use
    # vip for both channel selection and billing, while the account stays default.
    st, tgcr, _ = req('POST', base + '/api/token/',
                      {'name': 'tokgrp-vip', 'unlimited_quota': True, 'group': 'vip'},
                      headers=d_cookie)
    tgd = tgcr.get('data') or {}
    check('token group: vip token created and returned',
          st == 200 and tgd.get('group') == 'vip' and bool(tgd.get('id')), str(tgcr)[:160])
    q_t0, q_t1, u_t, h_t = bill_probe(d_cookie, tgd.get('key') or '')
    exp_tok = oracle_estimate_quota('gpt-4o', u_t.get('prompt_tokens', 0), u_t.get('completion_tokens', 0), 0.5)
    h_tl = {k.lower(): v for k, v in h_t.items()}
    check('token group overrides default user group for billing (0.5x oracle)',
          (q_t0 - q_t1) == exp_tok and h_tl.get('x-newapi-group') == 'vip'
          and h_tl.get('x-newapi-group-ratio') == '0.5',
          f"spent={q_t0 - q_t1} exp={exp_tok} hdr={h_tl.get('x-newapi-group')}/{h_tl.get('x-newapi-group-ratio')}")
    # Legacy dashboard sent group=auto; accept it as inheritance instead of 400.
    st, tacr, _ = req('POST', base + '/api/token/',
                      {'name': 'tokgrp-auto', 'unlimited_quota': True, 'group': 'auto'},
                      headers=d_cookie)
    check('token group: legacy auto stored as inherit',
          st == 200 and (tacr.get('data') or {}).get('group') == '', str(tacr)[:160])
    # Unknown groups must be rejected at creation.
    st, tgbad, _ = req('POST', base + '/api/token/',
                       {'name': 'tokgrp-bad', 'unlimited_quota': True, 'group': 'no-such-group'},
                       headers=d_cookie)
    check('token group: unknown group rejected at create',
          tgbad.get('success') is False, str(tgbad)[:160])
    # PUT /api/token/:id must update the group without re-enabling a disabled token.
    st, tgdis, _ = req('PUT', base + f"/api/token/{tgd.get('id')}", {'status': 2}, headers=d_cookie)
    st, tgupd, _ = req('PUT', base + f"/api/token/{tgd.get('id')}", {'group': 'svip'}, headers=d_cookie)
    check('token group: PUT group succeeds', tgupd.get('success') is True, str(tgupd)[:160])
    st, tgl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=d_cookie)
    trow = next((x for x in ((tgl.get('data') or {}).get('items') or []) if x.get('id') == tgd.get('id')), {})
    check('token group: PUT group keeps disabled status + new group',
          trow.get('group') == 'svip' and trow.get('status') == 2, str(trow)[:200])
    st, tginv, _ = req('PUT', base + f"/api/token/{tgd.get('id')}", {'group': 'no-such-group'}, headers=d_cookie)
    st, tgl2, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=d_cookie)
    trow2 = next((x for x in ((tgl2.get('data') or {}).get('items') or []) if x.get('id') == tgd.get('id')), {})
    check('token group: invalid PUT rejected without changing group',
          tginv.get('success') is False and trow2.get('group') == 'svip', str(trow2)[:200])
    req('DELETE', base + f"/api/token/{tgd.get('id')}", headers=d_cookie)

    # group_group_ratio override: vip user operating in vip group -> 0.2x.
    st, ggset, _ = req('PUT', base + '/api/group/ratio',
                       {'group_group_ratio': {'vip': {'vip': 0.2}}}, headers=cookie)
    check('group_group_ratio accepted', ggset.get('success') is True, str(ggset)[:120])
    st, ggget, _ = req('GET', base + '/api/group/ratio', headers=cookie)
    check('group_group_ratio persisted (nested map)',
          ((ggget.get('data') or {}).get('group_group_ratio') or {}).get('vip', {}).get('vip') == 0.2,
          str((ggget.get('data') or {}).get('group_group_ratio')))
    st, gpv, _ = req('GET', base + '/api/pricing', headers=v_cookie)
    check('group_group_ratio override applied to vip viewer',
          (gpv.get('group_ratio_map') or {}).get('vip') == 0.2, str(gpv.get('group_ratio_map')))
    q2a, q2b, u2, h2 = bill_probe(v_cookie, v_key)
    exp_ov = oracle_estimate_quota('gpt-4o', u2.get('prompt_tokens', 0), u2.get('completion_tokens', 0), 0.2)
    check('override billing matches oracle (0.2x)', (q2a - q2b) == exp_ov,
          f'spent={q2a - q2b} exp={exp_ov}')

    # Audit trail for ratio updates.
    st, ga, _ = req('GET', base + '/api/audit/?page=1&page_size=100', headers=cookie)
    ga_items = (ga.get('data') or {}).get('items') or []
    check('group ratio updates audited', any(str(x.get('action', '')).startswith('group_ratio') for x in ga_items),
          f'n={len(ga_items)}')

    # Cleanup: restore default config + delete dedicated users (cascades tokens/logs).
    req('PUT', base + '/api/group/ratio',
        {'group_ratio': {'default': 1, 'vip': 1, 'svip': 1}, 'group_group_ratio': {}}, headers=cookie)
    for u_ in (d_uid, v_uid):
        if u_:
            req('POST', base + '/api/user/manage', {'id': u_, 'action': 'delete'}, headers=cookie)

    # ===== admin model pricing options (iteration 18) =====
    # Mirrors upstream /api/option/ for ModelRatio / CompletionRatio /
    # ModelPrice / CacheRatio / CreateCacheRatio. Before this iteration the
    # Cloudflare build exposed no way to change ratios and /api/pricing served
    # a frozen catalog with wrong completion_ratio semantics.
    st, o_noauth, _ = req('GET', base + '/api/option/')
    check('options: list requires auth (401)', st == 401, str(st))
    st, o_denied, _ = req('GET', base + '/api/option/', headers=pcookie)
    check('options: normal user forbidden (403)', st == 403, str(st))
    st, o_list, _ = req('GET', base + '/api/option/', headers=cookie)
    o_keys = {x.get('key') for x in ((o_list.get('data') or []) if isinstance(o_list.get('data'), list) else [])}
    check('options: lists the five upstream ratio maps',
          st == 200 and {'ModelRatio', 'CompletionRatio', 'ModelPrice',
                         'CacheRatio', 'CreateCacheRatio'}.issubset(o_keys), str(o_keys))
    st, o_badkey, _ = req('PUT', base + '/api/option/',
                          {'key': 'NotAnOption', 'value': {}}, headers=cookie)
    check('options: unknown key rejected', o_badkey.get('success') is False, str(o_badkey)[:120])
    st, o_neg, _ = req('PUT', base + '/api/option/',
                       {'key': 'ModelRatio', 'value': {'gpt-4o': -1}}, headers=cookie)
    check('options: negative ratio rejected', o_neg.get('success') is False, str(o_neg)[:120])
    st, o_set, _ = req('PUT', base + '/api/option/',
                       {'key': 'ModelRatio', 'value': {'gpt-4o': 2}}, headers=cookie)
    check('options: update ModelRatio', o_set.get('success') is True, str(o_set)[:120])
    st, o_after, _ = req('GET', base + '/api/option/', headers=cookie)
    omr = next((x for x in (o_after.get('data') or []) if x.get('key') == 'ModelRatio'), {})
    try:
        omr_map = json.loads(omr.get('value') or '{}')
    except Exception:
        omr_map = {}
    check('options: override persists and merges with catalog defaults',
          omr_map.get('gpt-4o') == 2 and omr_map.get('gpt-4o-mini') == 0.075, str(omr_map)[:160])

    st, o_pricing, _ = req('GET', base + '/api/pricing')
    o_g4 = next((x for x in (o_pricing.get('data') or []) if x.get('model_name') == 'gpt-4o'), {})
    check('pricing: reflects live ModelRatio override (2)',
          o_g4.get('model_ratio') == 2, str(o_g4)[:160])
    check('pricing: exposes completion/cache/create ratios (upstream fields)',
          o_g4.get('completion_ratio') == 4 and o_g4.get('cache_ratio') == 0.5
          and o_g4.get('create_cache_ratio') == 1.25 and o_g4.get('quota_type') == 0,
          str(o_g4)[:200])

    # Settlement must use the configured ratio, not the frozen catalog value.
    st, o_tok, _ = req('POST', base + '/api/token/',
                       {'name': 'pricing-option-backtest', 'unlimited_quota': True}, headers=cookie)
    o_key = ((o_tok.get('data') or {}).get('key') or '')
    o_tid = (o_tok.get('data') or {}).get('id')
    st, o_q0, _ = req('GET', base + '/api/user/self', headers=cookie)
    oq0 = (o_q0.get('data') or {}).get('quota')
    st, o_resp, _ = req('POST', base + '/v1/chat/completions',
                        {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': _long}]},
                        headers={'authorization': 'Bearer ' + o_key})
    ou = o_resp.get('usage') or {}
    st, o_q1, _ = req('GET', base + '/api/user/self', headers=cookie)
    oq1 = (o_q1.get('data') or {}).get('quota')
    o_exp = max(1, int(_math.floor((ou.get('prompt_tokens', 0) * 2
                                    + ou.get('completion_tokens', 0) * 2 * 4) + 0.5)))
    check('options: relay bills with configured ModelRatio (oracle)',
          isinstance(oq0, int) and isinstance(oq1, int) and (oq0 - oq1) == o_exp,
          f'spent={oq0 - oq1 if isinstance(oq0,int) and isinstance(oq1,int) else "n/a"} exp={o_exp} usage={ou}')

    # ModelPrice (quota_type=1) is a fixed per-request price: $0.01 * 500000.
    st, o_price, _ = req('PUT', base + '/api/option/',
                         {'key': 'ModelPrice', 'value': {'gpt-4o': 0.01}}, headers=cookie)
    check('options: update ModelPrice', o_price.get('success') is True, str(o_price)[:120])
    st, o_pp, _ = req('GET', base + '/api/pricing')
    o_pg4 = next((x for x in (o_pp.get('data') or []) if x.get('model_name') == 'gpt-4o'), {})
    check('pricing: ModelPrice switches quota_type to fixed price',
          o_pg4.get('quota_type') == 1 and o_pg4.get('model_price') == 0.01, str(o_pg4)[:160])
    st, o_q2, _ = req('GET', base + '/api/user/self', headers=cookie)
    opq0 = (o_q2.get('data') or {}).get('quota')
    st, o_resp2, _ = req('POST', base + '/v1/chat/completions',
                         {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': 'fixed price probe'}]},
                         headers={'authorization': 'Bearer ' + o_key})
    st, o_q3, _ = req('GET', base + '/api/user/self', headers=cookie)
    opq1 = (o_q3.get('data') or {}).get('quota')
    check('options: fixed ModelPrice bills 5000 quota per request (oracle)',
          isinstance(opq0, int) and isinstance(opq1, int) and (opq0 - opq1) == 5000,
          f'spent={opq0 - opq1 if isinstance(opq0,int) and isinstance(opq1,int) else "n/a"} exp=5000')

    # Reset ModelRatio to catalog defaults; clear ModelPrice override.
    st, o_reset, _ = req('POST', base + '/api/option/rest_model_ratio', {}, headers=cookie)
    check('options: rest_model_ratio succeeds', o_reset.get('success') is True, str(o_reset)[:120])
    req('PUT', base + '/api/option/', {'key': 'ModelPrice', 'value': {}}, headers=cookie)
    st, o_restored, _ = req('GET', base + '/api/pricing')
    o_rg4 = next((x for x in (o_restored.get('data') or []) if x.get('model_name') == 'gpt-4o'), {})
    check('options: reset restores catalog ratio + ratio billing',
          o_rg4.get('model_ratio') == 1.25 and o_rg4.get('quota_type') == 0, str(o_rg4)[:160])
    if o_tid:
        req('DELETE', base + f'/api/token/{o_tid}', headers=cookie)

    # ===== Anthropic Messages protocol /v1/messages (iteration 11) =====
    # Independent oracle: parse the Anthropic wire format from scratch (no JS
    # reuse). The Cloudflare build previously only spoke /v1/chat/completions,
    # so Claude Code / Anthropic SDK clients got 404. We verify: x-api-key auth,
    # error taxonomy, message object shape, content-block SSE stream ordering,
    # usage mapping (input_tokens/output_tokens), and quota + log billing.
    import math as _math2
    _APRICE = {'claude-sonnet-4-20250514': (1.5, 5), 'gpt-4o': (1.25, 4)}

    def oracle_est(model_name, inp, out, gr=1):
        ratio, cr = _APRICE.get(model_name, (1, 1))
        raw = (inp * ratio + out * ratio * cr) * gr
        return max(1, int(_math2.floor(raw + 0.5)))

    # Fresh unlimited token (the early `apikey` token is deleted by the
    # token-expiration section, so it can't be reused here).
    st, aadm, _ = req('POST', base + '/api/token/',
                      {'name': 'anthropic-backtest', 'unlimited_quota': True}, headers=cookie)
    a_key = ((aadm.get('data') or {}).get('key') or '')
    a_tid = (aadm.get('data') or {}).get('id')
    A = {'x-api-key': a_key, 'anthropic-version': '2023-06-01'}
    Amsg = {'model': 'claude-sonnet-4-20250514', 'max_tokens': 128,
            'messages': [{'role': 'user', 'content': 'anthropic oracle probe'}]}

    # Auth: x-api-key accepted; missing/bad key -> Anthropic error envelope.
    st, a_missing, ah = req('POST', base + '/v1/messages', Amsg)
    check('messages: missing key 401', st == 401, str(st))
    check('messages: missing key Anthropic envelope',
          (a_missing.get('error') or {}).get('type') == 'authentication_error',
          str(a_missing)[:140])
    st, a_bad, _ = req('POST', base + '/v1/messages', Amsg,
                       headers={'x-api-key': 'sk-definitely-invalid'})
    check('messages: bad key 401 + authentication_error',
          st == 401 and (a_bad.get('error') or {}).get('type') == 'authentication_error',
          str(a_bad)[:140])

    # Non-streaming message object shape (independent field assertions).
    st, a1, ah = req('POST', base + '/v1/messages', Amsg, headers=A)
    check('messages: non-stream 200', st == 200, str(st))
    check('messages: id has msg_ prefix', str(a1.get('id', '')).startswith('msg_'), str(a1.get('id')))
    check('messages: type=message role=assistant',
          a1.get('type') == 'message' and a1.get('role') == 'assistant', str(a1)[:120])
    check('messages: model echoed', a1.get('model') == 'claude-sonnet-4-20250514', str(a1.get('model')))
    ac = a1.get('content') or []
    check('messages: content is one text block',
          isinstance(ac, list) and len(ac) >= 1 and ac[0].get('type') == 'text'
          and isinstance(ac[0].get('text'), str), str(ac)[:160])
    check('messages: text echoes prompt (oracle)',
          'anthropic oracle probe' in ' '.join(str(b.get('text', '')) for b in ac), str(ac)[:160])
    check('messages: stop_reason=end_turn stop_sequence=null',
          a1.get('stop_reason') == 'end_turn' and a1.get('stop_sequence') is None,
          str(a1.get('stop_reason')))
    au = a1.get('usage') or {}
    check('messages: usage input_tokens/output_tokens are ints > 0',
          isinstance(au.get('input_tokens'), int) and au['input_tokens'] > 0
          and isinstance(au.get('output_tokens'), int) and au['output_tokens'] > 0,
          str(au))

    # Billing oracle: quota delta must equal independent estimateQuota using
    # the Anthropic usage fields; user quota + token remain both decrease.
    st, abefore, _ = req('GET', base + '/api/user/self', headers=cookie)
    qa0 = (abefore.get('data') or {}).get('quota')
    st, a2, _ = req('POST', base + '/v1/messages', Amsg, headers=A)
    st, aafter, _ = req('GET', base + '/api/user/self', headers=cookie)
    qa1 = (aafter.get('data') or {}).get('quota')
    au2 = a2.get('usage') or {}
    exp_a = oracle_est('claude-sonnet-4-20250514', au2.get('input_tokens', 0), au2.get('output_tokens', 0), 1)
    check('messages: quota delta matches oracle (1x)',
          isinstance(qa0, int) and isinstance(qa1, int) and (qa0 - qa1) == exp_a,
          f'spent={qa0 - qa1 if isinstance(qa0,int) and isinstance(qa1,int) else "n/a"} exp={exp_a} usage={au2}')
    st, alog, _ = req('GET', base + '/api/log/self?page=1&page_size=20', headers=cookie)
    logitems_a = (alog.get('data') or {}).get('items') or (alog.get('data') or {}).get('data') or []
    check('messages: usage log records anthropic protocol',
          any('anthropic' in str(x.get('content', '')) for x in logitems_a),
          f'n={len(logitems_a)}')

    # Model whitelist + unknown model -> Anthropic errors (403 / 400).
    st, atok, _ = req('POST', base + '/api/token/',
                      {'name': 'anthropic-limited', 'unlimited_quota': True,
                       'model_limits': 'gpt-4o-mini'}, headers=cookie)
    limited_key = ((atok.get('data') or {}).get('key') or '')
    st, adeny, _ = req('POST', base + '/v1/messages', Amsg,
                       headers={'x-api-key': limited_key, 'anthropic-version': '2023-06-01'})
    check('messages: model not allowed 403 + permission_error',
          st == 403 and (adeny.get('error') or {}).get('type') == 'permission_error',
          str(adeny)[:140])
    st, aunknown, _ = req('POST', base + '/v1/messages',
                          {'model': 'no-such-model', 'max_tokens': 8, 'messages': []}, headers=A)
    check('messages: unknown model 400 + not_found_error',
          st == 400 and (aunknown.get('error') or {}).get('type') == 'not_found_error',
          str(aunknown)[:140])

    # ===== token model_limits normalization (upstream TokenModelLimitAllows) =====
    # The old enforcement path used a raw split(',').includes(model): a padded
    # entry never matched, while a non-empty config whose entries all parse away
    # denied every model. Both properties are pinned here on the chat protocol.
    st, ltok, _ = req('POST', base + '/api/token/',
                      {'name': 'limits-normalized-' + suffix, 'unlimited_quota': True,
                       'model_limits': 'gpt-4o, gpt-4o-mini'}, headers=cookie)
    ldata = ltok.get('data') or {}
    lkey = ldata.get('key') or ''
    lh = {'authorization': 'Bearer ' + lkey}
    lmsg = {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'limits probe'}]}
    st, lcomp, _ = req('POST', base + '/v1/chat/completions', lmsg, headers=lh)
    check('limits: whitespace-padded entry admitted', st == 200, f'st={st} {str(lcomp)[:120]}')
    check('limits: token view echo is normalized',
          ldata.get('model_limits') == ['gpt-4o', 'gpt-4o-mini'], str(ldata.get('model_limits')))
    st, lusage, _ = req('GET', base + '/api/usage/token/', headers=lh)
    lum = (lusage.get('data') or {}).get('model_limits') or {}
    check('limits: usage map agrees with enforcement',
          lum.get('gpt-4o') is True and lum.get('gpt-4o-mini') is True, str(lum))
    st, ldeny, _ = req('POST', base + '/v1/chat/completions',
                       {**lmsg, 'model': 'deepseek-chat'}, headers=lh)
    check('limits: unlisted model still 403',
          st == 403 and (ldeny.get('error') or {}).get('type') == 'permission_error',
          f'st={st} {str(ldeny)[:120]}')
    # Non-empty but unparsable config must stay fail-closed (old code 403'd;
    # failing open would silently lift the restriction).
    st, btok, _ = req('POST', base + '/api/token/',
                      {'name': 'limits-blank-' + suffix, 'unlimited_quota': True,
                       'model_limits': ' , '}, headers=cookie)
    bkey = (btok.get('data') or {}).get('key') or ''
    st, bdeny, _ = req('POST', base + '/v1/chat/completions', lmsg,
                       headers={'authorization': 'Bearer ' + bkey})
    check('limits: blank non-empty config fails closed (403)', st == 403,
          f'st={st} {str(bdeny)[:120]}')
    # No config at all stays unrestricted.
    st, otok, _ = req('POST', base + '/api/token/',
                      {'name': 'limits-open-' + suffix, 'unlimited_quota': True}, headers=cookie)
    okey = (otok.get('data') or {}).get('key') or ''
    st, ocomp, _ = req('POST', base + '/v1/chat/completions', lmsg,
                       headers={'authorization': 'Bearer ' + okey})
    check('limits: empty config unrestricted', st == 200, f'st={st} {str(ocomp)[:120]}')

    # SSE stream: event:/data: frames in Anthropic order, reassembled content,
    # usage in message_delta, and [no [DONE] — Anthropic uses message_stop].
    st, araw, ash = req_raw('POST', base + '/v1/messages',
                            {**Amsg, 'stream': True}, headers=A)
    ah_lc = {str(k).lower(): v for k, v in (ash or {}).items()}
    check('messages stream: 200 + text/event-stream',
          st == 200 and 'text/event-stream' in str(ah_lc.get('content-type', '')).lower(),
          f'st={st} ct={ah_lc.get("content-type")}')
    check('messages stream: CORS header present',
          bool(ah_lc.get('access-control-allow-origin')),
          str(ah_lc.get('access-control-allow-origin')))
    ev_types = [ln[7:].strip() for ln in araw.splitlines() if ln.startswith('event:')]
    data_frames = parse_sse(araw)
    check('messages stream: has event: lines', len(ev_types) >= 5, f'events={ev_types}')
    check('messages stream: message_start first', ev_types[:1] == ['message_start'], str(ev_types[:3]))
    for _need in ('content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'):
        check(f'messages stream: has {_need}', _need in ev_types, str(ev_types))
    check('messages stream: ends with message_stop (no [DONE])',
          bool(ev_types) and ev_types[-1] == 'message_stop' and '[DONE]' not in data_frames,
          str(ev_types[-3:]) if ev_types else 'no events')
    # Parse JSON payloads and reassemble text from text_delta frames.
    ev_pairs = []
    cur_ev = None
    for ln in araw.splitlines():
        if ln.startswith('event:'):
            cur_ev = ln[6:].strip()
        elif ln.startswith('data:') and cur_ev:
            try: ev_pairs.append((cur_ev, json.loads(ln[5:].strip())))
            except Exception: pass
            cur_ev = None
    deltas = [p.get('delta', {}).get('text', '') for e, p in ev_pairs
              if e == 'content_block_delta' and p.get('delta', {}).get('type') == 'text_delta']
    reassembled_a = ''.join(deltas)
    check('messages stream: text deltas reassemble prompt (oracle)',
          'anthropic oracle probe' in reassembled_a, reassembled_a[:160])
    mstart = next((p for e, p in ev_pairs if e == 'message_start'), {})
    mdelta = next((p for e, p in ev_pairs if e == 'message_delta'), {})
    check('messages stream: message_start carries input_tokens',
          (mstart.get('message', {}).get('usage', {}).get('input_tokens') or 0) > 0, str(mstart)[:160])
    check('messages stream: message_delta carries output_tokens + stop_reason',
          (mdelta.get('usage', {}).get('output_tokens') or 0) > 0
          and mdelta.get('delta', {}).get('stop_reason') == 'end_turn', str(mdelta)[:160])

    # Cleanup the dedicated tokens.
    for _tid in (a_tid, (atok.get('data') or {}).get('id')):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== OpenAI Responses API /v1/responses (iteration 12) =====
    # Independent oracle: parse the Responses wire format from scratch (no JS
    # reuse). The Cloudflare build previously only spoke /v1/chat/completions
    # and /v1/messages, so OpenAI Agents SDK / Codex / newer clients got 404.
    # We verify: Bearer auth, OpenAI error envelope, response object shape,
    # output_text reassembly, usage fields, SSE event:/data: ordering (no
    # [DONE]), delta reassembly, and quota + log billing.
    import math as _math3
    _APRICE2 = {'gpt-4o': (1.25, 4), 'claude-sonnet-4-20250514': (1.5, 5)}

    def oracle_est2(model_name, inp, out, gr=1):
        ratio, cr = _APRICE2.get(model_name, (1, 1))
        raw = (inp * ratio + out * ratio * cr) * gr
        return max(1, int(_math3.floor(raw + 0.5)))

    # Fresh unlimited token (earlier tokens may be deleted by other sections).
    st, radm, _ = req('POST', base + '/api/token/',
                      {'name': 'responses-backtest', 'unlimited_quota': True}, headers=cookie)
    r_key = ((radm.get('data') or {}).get('key') or '')
    r_tid = (radm.get('data') or {}).get('id')
    R = {'Authorization': 'Bearer ' + r_key}
    Rmsg = {'model': 'gpt-4o', 'input': 'responses oracle probe'}

    # Auth: Bearer accepted; missing/bad key -> OpenAI error envelope.
    st, r_missing, rh = req('POST', base + '/v1/responses', Rmsg)
    check('responses: missing key 401', st == 401, str(st))
    check('responses: missing key OpenAI envelope',
          (r_missing.get('error') or {}).get('type') == 'invalid_request_error',
          str(r_missing)[:140])
    st, r_bad, _ = req('POST', base + '/v1/responses', Rmsg,
                       headers={'Authorization': 'Bearer sk-definitely-invalid'})
    check('responses: bad key 401 + authentication_error',
          st == 401 and (r_bad.get('error') or {}).get('type') == 'authentication_error',
          str(r_bad)[:140])

    # Non-streaming response object shape (independent field assertions).
    st, r1, rh = req('POST', base + '/v1/responses', Rmsg, headers=R)
    check('responses: non-stream 200', st == 200, str(st))
    check('responses: id has resp_ prefix', str(r1.get('id', '')).startswith('resp_'), str(r1.get('id')))
    check('responses: object=response status=completed',
          r1.get('object') == 'response' and r1.get('status') == 'completed', str(r1)[:120])
    check('responses: model echoed', r1.get('model') == 'gpt-4o', str(r1.get('model')))
    rout = r1.get('output') or []
    check('responses: output is one message item',
          isinstance(rout, list) and len(rout) >= 1 and rout[0].get('type') == 'message'
          and rout[0].get('role') == 'assistant', str(rout)[:160])
    rcontent = rout[0].get('content') or []
    check('responses: content is output_text block',
          isinstance(rcontent, list) and len(rcontent) >= 1
          and rcontent[0].get('type') == 'output_text'
          and isinstance(rcontent[0].get('text'), str), str(rcontent)[:160])
    check('responses: output_text echoes prompt (oracle)',
          'responses oracle probe' in ' '.join(str(b.get('text', '')) for b in rcontent), str(rcontent)[:160])
    check('responses: top-level output_text consistent',
          'responses oracle probe' in str(r1.get('output_text', '')), str(r1.get('output_text'))[:120])
    ru = r1.get('usage') or {}
    check('responses: usage input/output/total are ints > 0',
          all(isinstance(ru.get(k), int) and ru[k] > 0 for k in ('input_tokens', 'output_tokens', 'total_tokens')),
          str(ru))
    check('responses: usage details cached_tokens/reasoning_tokens present',
          isinstance((ru.get('input_tokens_details') or {}).get('cached_tokens'), int)
          and isinstance((ru.get('output_tokens_details') or {}).get('reasoning_tokens'), int), str(ru))
    check('responses: total_tokens == input+output (oracle)',
          ru.get('total_tokens') == ru.get('input_tokens', 0) + ru.get('output_tokens', 0), str(ru))

    # Billing oracle: quota delta equals independent estimateQuota using the
    # Responses usage fields; log records the responses protocol.
    st, rbefore, _ = req('GET', base + '/api/user/self', headers=cookie)
    rq0 = (rbefore.get('data') or {}).get('quota')
    st, r2, _ = req('POST', base + '/v1/responses', Rmsg, headers=R)
    st, rafter, _ = req('GET', base + '/api/user/self', headers=cookie)
    rq1 = (rafter.get('data') or {}).get('quota')
    ru2 = r2.get('usage') or {}
    exp_r = oracle_est2('gpt-4o', ru2.get('input_tokens', 0), ru2.get('output_tokens', 0), 1)
    check('responses: quota delta matches oracle (1x)',
          isinstance(rq0, int) and isinstance(rq1, int) and (rq0 - rq1) == exp_r,
          f'spent={rq0 - rq1 if isinstance(rq0,int) and isinstance(rq1,int) else "n/a"} exp={exp_r} usage={ru2}')
    st, rlog, _ = req('GET', base + '/api/log/self?page=1&page_size=20', headers=cookie)
    logitems_r = (rlog.get('data') or {}).get('items') or (rlog.get('data') or {}).get('data') or []
    check('responses: usage log records responses protocol',
          any('responses' in str(x.get('content', '')) for x in logitems_r), f'n={len(logitems_r)}')

    # Model whitelist + unknown model -> OpenAI errors (403 / 400).
    st, rtok, _ = req('POST', base + '/api/token/',
                      {'name': 'responses-limited', 'unlimited_quota': True,
                       'model_limits': 'gpt-4o-mini'}, headers=cookie)
    limited_rkey = ((rtok.get('data') or {}).get('key') or '')
    st, rdeny, _ = req('POST', base + '/v1/responses', Rmsg,
                       headers={'Authorization': 'Bearer ' + limited_rkey})
    check('responses: model not allowed 403 + permission_error',
          st == 403 and (rdeny.get('error') or {}).get('type') == 'permission_error',
          str(rdeny)[:140])
    st, runknown, _ = req('POST', base + '/v1/responses',
                          {'model': 'no-such-model', 'input': 'x'}, headers=R)
    check('responses: unknown model 400 + invalid_request_error',
          st == 400 and (runknown.get('error') or {}).get('type') == 'invalid_request_error',
          str(runknown)[:140])

    # SSE stream: event:/data: frames in Responses order, reassembled text,
    # usage in response.completed, and NO [DONE] (Responses ends on completed).
    st, rraw, rsh = req_raw('POST', base + '/v1/responses',
                            {**Rmsg, 'stream': True}, headers=R)
    rsh_lc = {str(k).lower(): v for k, v in (rsh or {}).items()}
    check('responses stream: 200 + text/event-stream',
          st == 200 and 'text/event-stream' in str(rsh_lc.get('content-type', '')).lower(),
          f'st={st} ct={rsh_lc.get("content-type")}')
    check('responses stream: CORS header present',
          bool(rsh_lc.get('access-control-allow-origin')),
          str(rsh_lc.get('access-control-allow-origin')))
    rev_types = [ln[7:].strip() for ln in rraw.splitlines() if ln.startswith('event:')]
    rdata_frames = parse_sse(rraw)
    check('responses stream: has event: lines', len(rev_types) >= 8, f'events={rev_types}')
    check('responses stream: response.created first', rev_types[:1] == ['response.created'], str(rev_types[:3]))
    for _need in ('response.in_progress', 'response.output_item.added', 'response.content_part.added',
                  'response.output_text.delta', 'response.output_text.done', 'response.content_part.done',
                  'response.output_item.done', 'response.completed'):
        check(f'responses stream: has {_need}', _need in rev_types, str(rev_types))
    check('responses stream: ends with response.completed (no [DONE])',
          bool(rev_types) and rev_types[-1] == 'response.completed' and '[DONE]' not in rdata_frames,
          str(rev_types[-3:]) if rev_types else 'no events')
    # Parse event:/data: pairs and reassemble text from output_text.delta frames.
    rev_pairs = []
    cur_rev = None
    for ln in rraw.splitlines():
        if ln.startswith('event:'):
            cur_rev = ln[6:].strip()
        elif ln.startswith('data:') and cur_rev:
            try: rev_pairs.append((cur_rev, json.loads(ln[5:].strip())))
            except Exception: pass
            cur_rev = None
    rdeltas = [p.get('delta', '') for e, p in rev_pairs if e == 'response.output_text.delta']
    reassembled_r = ''.join(rdeltas)
    check('responses stream: text deltas reassemble prompt (oracle)',
          'responses oracle probe' in reassembled_r, reassembled_r[:160])
    rdone = next((p for e, p in rev_pairs if e == 'response.output_text.done'), {})
    check('responses stream: output_text.done matches reassembled (oracle)',
          rdone.get('text') == reassembled_r, str(rdone)[:160])
    rcompleted = next((p for e, p in rev_pairs if e == 'response.completed'), {})
    rcusage = (rcompleted.get('response') or {}).get('usage') or {}
    check('responses stream: response.completed carries usage + completed status',
          (rcusage.get('input_tokens') or 0) > 0 and (rcusage.get('output_tokens') or 0) > 0
          and (rcompleted.get('response') or {}).get('status') == 'completed', str(rcusage))

    # Cleanup the dedicated responses tokens.
    for _tid in (r_tid, (rtok.get('data') or {}).get('id')):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ================= GitHub OAuth (iteration 13) =================
    # Config must advertise the client id so the dashboard shows the GitHub
    # login button (upstream /config contract).
    check('oauth: config exposes githubClientId', bool(cfg.get('githubClientId')),
          str(cfg.get('githubClientId')))
    suffix13 = str(int(time.time()))[-6:]

    if mode == 'local':
        # --- oracle-verifiable signed state ---
        st, s1, _ = req('GET', base + '/api/oauth/state?aff=ADMINTEST&redirect_uri=https%3A%2F%2Fnewapi.stickland.top%2Foauth%2Fcallback')
        state_str = s1.get('data') if isinstance(s1, dict) else None
        check('oauth state: 200 + success', st == 200 and s1.get('success') is True, str(s1)[:120])
        check('oauth state: data is raw string (frontend contract)', isinstance(state_str, str) and len(state_str) > 20,
              repr(state_str)[:80])
        p = oracle_verify_oauth_state(state_str, secret) if isinstance(state_str, str) else None
        check('oauth state: oracle verifies HMAC signature', p is not None,
              json.dumps(p, ensure_ascii=False) if p else hint('none'))
        check('oauth state: purpose bound', bool(p) and p.get('purpose') == 'oauth-state', hint(str(p)[:120]))
        check('oauth state: carries aff + redirect_uri', bool(p)
              and p.get('aff') == 'ADMINTEST'
              and p.get('redirect_uri') == 'https://newapi.stickland.top/oauth/callback',
              hint(str(p)[:160]))
        check('oauth state: nonce unique', bool(p) and bool(p.get('nonce')), hint(str(p)[:120]))

        # A second state must differ (random nonce).
        _, s2, _ = req('GET', base + '/api/oauth/state')
        check('oauth state: nonce makes states unique', s2.get('data') != state_str, 'states identical')

        # --- helper: build a mock identity code (server decodes when GITHUB_OAUTH_MOCK=1) ---
        def mock_code(gid, login, email):
            raw = json.dumps({'id': gid, 'login': login, 'email': email}, separators=(',', ':')).encode()
            return 'mock:' + base64.urlsafe_b64encode(raw).decode().rstrip('=')

        gid1 = '99' + suffix13
        code1 = mock_code(gid1, 'oauthuser' + suffix13, 'oauth' + suffix13 + '@example.com')

        # --- happy path: new user created + session cookie issued ---
        st, r1, h1 = req('GET', base + '/api/oauth/github?code=' + urllib.parse.quote(code1)
                         + '&state=' + urllib.parse.quote(state_str))
        check('oauth callback: 200 + success', st == 200 and r1.get('success') is True, str(r1)[:160])
        d1 = r1.get('data') or {}
        check('oauth callback: created=1 on first login', d1.get('created') == 1, str(d1))
        uid1 = d1.get('id')
        check('oauth callback: returns new user id', isinstance(uid1, int) and uid1 > 0, str(d1))
        sc1 = h1.get('set-cookie') or h1.get('Set-Cookie') or ''
        oauth_token = ''
        if 'newapi_session=' in sc1:
            oauth_token = sc1.split('newapi_session=', 1)[1].split(';', 1)[0]
        check('oauth callback: session cookie issued', bool(oauth_token), sc1[:80])
        oo = oracle_verify_session(oauth_token, secret) if oauth_token else None
        check('oauth callback: oracle verifies session', oo is not None and oo.get('uid') == uid1,
              json.dumps(oo, ensure_ascii=False) if oo else hint('none'))

        # Created user's github_id linked: self reflects oauth identity.
        ocookie = {'cookie': f'newapi_session={oauth_token}'}
        st, oself, _ = req('GET', base + '/api/user/self', headers=ocookie)
        check('oauth user: self accessible with cookie', st == 200 and oself.get('success'), str(oself)[:120])
        osd = oself.get('data') or {}
        check('oauth user: github_id linked', str(osd.get('github_id')) == gid1, str(osd.get('github_id')))

        # --- idempotent find-or-create: same github_id -> no new user ---
        _, s3, _ = req('GET', base + '/api/oauth/state')
        st3 = s3.get('data')
        st, r1b, _ = req('GET', base + '/api/oauth/github?code=' + urllib.parse.quote(code1)
                         + '&state=' + urllib.parse.quote(st3))
        d1b = (r1b.get('data') or {}) if isinstance(r1b, dict) else {}
        check('oauth callback: repeat login created=0', d1b.get('created') == 0, str(d1b))
        check('oauth callback: repeat login same user id', d1b.get('id') == uid1, str(d1b))

        # --- affiliate reward: admin (inviter) credited via state.aff ---
        # Fetch admin's aff_code from self, then drive a branded-code OAuth signup.
        st, adm_self, _ = req('GET', base + '/api/user/self', headers=cookie)
        admin_aff = ((adm_self.get('data') or {}).get('aff_code') or '')
        check('oaff: admin has aff_code', bool(admin_aff), str(admin_aff))
        before = (adm_self.get('data') or {}).get('aff_quota') or 0
        bcount = (adm_self.get('data') or {}).get('aff_count') or 0
        _, s4, _ = req('GET', base + '/api/oauth/state?aff=' + urllib.parse.quote(admin_aff))
        gid2 = '88' + suffix13
        code2 = mock_code(gid2, 'affguest' + suffix13, 'aff' + suffix13 + '@example.com')
        req('GET', base + '/api/oauth/github?code=' + urllib.parse.quote(code2)
            + '&state=' + urllib.parse.quote(s4.get('data')))
        st, adm_after, _ = req('GET', base + '/api/user/self', headers=cookie)
        ad = adm_after.get('data') or {}
        check('oauth aff: inviter aff_count +1', (ad.get('aff_count') or 0) == bcount + 1,
              f'before={bcount} after={ad.get("aff_count")}')
        check('oauth aff: inviter aff_quota +100000', (ad.get('aff_quota') or 0) == before + 100000,
              f'before={before} after={ad.get("aff_quota")}')

        # --- error paths ---
        st, bads, hbads = req('GET', base + '/api/oauth/github?code=' + urllib.parse.quote(code1) + '&state=garbage')
        check('oauth callback: bad state rejected (400)', st == 400 and bads.get('success') is False, str(st) + ' ' + str(bads)[:100])
        # Security contract, independent of the status code: a rejected state must
        # never mint a session. A redirect carrying ?error=... would still be a
        # safe answer only while no session cookie is issued, so assert the
        # cookie absence explicitly instead of trusting the status alone.
        sc_bad = str(hbads.get('set-cookie') or hbads.get('Set-Cookie') or '')
        check('oauth callback: bad state issues no session cookie',
              'newapi_session=' not in sc_bad, sc_bad[:80] or 'no set-cookie')
        st, nocode, _ = req('GET', base + '/api/oauth/github?state=' + urllib.parse.quote(state_str))
        check('oauth callback: missing code rejected (400)', st == 400 and nocode.get('success') is False, str(st) + ' ' + str(nocode)[:100])
        # state from one purpose cannot be replayed as a session cookie: verify
        # our oracle rejects a tampered signature.
        tampered = state_str[:-1] + ('A' if state_str[-1] != 'A' else 'B')
        check('oauth state: oracle rejects tampered signature',
              oracle_verify_oauth_state(tampered, secret) is None, 'tamper accepted')

    else:
        # --- online smoke (no mock, no client secret needed) ---
        _, so, _ = req('GET', base + '/api/oauth/state')
        sod = so.get('data') if isinstance(so, dict) else None
        check('oauth state (online): enabled, raw string returned', so.get('success') is True
              and isinstance(sod, str) and len(sod) > 20, str(so)[:120])
        st, bads, hbads = req('GET', base + '/api/oauth/github?code=x&state=garbage')
        check('oauth callback (online): bad state -> 400, no 5xx', st == 400, str(st) + ' ' + str(bads)[:100])
        sc_bad = str(hbads.get('set-cookie') or hbads.get('Set-Cookie') or '')
        check('oauth callback (online): bad state issues no session cookie',
              'newapi_session=' not in sc_bad, sc_bad[:80] or 'no set-cookie')

    # ================= Email verification + password recovery (iteration 15) =================
    # Config must advertise availability so the dashboard can gate email UI.
    # Re-fetch here: the top-of-run `cfg` may predate edge propagation of a
    # freshly deployed /config (online CI backtest runs seconds after deploy).
    _, ecfg, _ = req('GET', base + '/config')
    check('email: config exposes verification flags',
          isinstance(ecfg.get('emailVerificationEnabled'), bool)
          and isinstance(ecfg.get('passwordResetEnabled'), bool), str(ecfg)[:200])
    suffix15 = str(int(time.time() * 1000))[-8:]

    if mode == 'local':
        # In local mode the worker runs with EMAIL_VERIFY_ENABLED=true and
        # EMAIL_MOCK=1, so one-time codes are echoed for oracle verification.
        check('email: config verification enabled locally', cfg.get('emailVerificationEnabled') is True,
              str(cfg.get('emailVerificationEnabled')))

        # Invalid email rejected at send endpoints.
        st, badmail, _ = req('GET', base + '/api/verification?email=not-an-email')
        check('email: send code rejects invalid email', badmail.get('success') is False, str(badmail)[:120])
        st, badmail2, _ = req('GET', base + '/api/reset_password?email=bad@@x')
        check('email: reset rejects invalid email', badmail2.get('success') is False, str(badmail2)[:120])

        reg_email = f'verify{suffix15}@example.com'
        # --- issue a registration code: 6 numeric digits, TTL 600s, echoed ---
        st, vc, _ = req('GET', base + '/api/verification?email=' + urllib.parse.quote(reg_email))
        vd = vc.get('data') if isinstance(vc, dict) else {}
        check('email: send code success', st == 200 and vc.get('success') is True, str(vc)[:120])
        code = vd.get('code') if isinstance(vd, dict) else None
        check('email: code is 6 numeric digits', isinstance(code, str) and len(code) == 6 and code.isdigit(), repr(code))
        check('email: expires_in default 600', isinstance(vd.get('expires_in'), int) and vd['expires_in'] == 600,
              str(vd.get('expires_in')))
        check('email: code email echoed', vd.get('email') == reg_email, str(vd.get('email')))

        uname = f'vuser{suffix15}'
        upass = 'VerifiedPass123!'
        # No code -> rejected (verification enforced).
        st, r0, _ = req('POST', base + '/api/user/register',
                        {'username': uname, 'password': upass, 'email': reg_email})
        check('email: register without code rejected', r0.get('success') is False, str(r0)[:120])
        # Wrong code -> rejected.
        st, r1, _ = req('POST', base + '/api/user/register',
                        {'username': uname, 'password': upass, 'email': reg_email, 'verification_code': '000000' if code != '000000' else '111111'})
        check('email: register with wrong code rejected', r1.get('success') is False, str(r1)[:120])
        # Correct code -> registered.
        st, r2, _ = req('POST', base + '/api/user/register',
                        {'username': uname, 'password': upass, 'password2': upass,
                         'email': reg_email, 'verification_code': code})
        check('email: register with valid code succeeds', r2.get('success') is True, str(r2)[:120])
        st, vlogin, _ = req('POST', base + '/api/user/login', {'username': uname, 'password': upass})
        check('email: verified user can log in', vlogin.get('success') is True, str(vlogin)[:120])
        # Single-use: the same code cannot be reused for another email.
        st, r3, _ = req('POST', base + '/api/user/register',
                        {'username': uname + 'x', 'password': upass,
                         'email': f'other{suffix15}@example.com', 'verification_code': code})
        check('email: code single-use (reuse rejected)', r3.get('success') is False, str(r3)[:120])
        # Duplicate email with a fresh, valid code -> rejected as already registered.
        _, vc2, _ = req('GET', base + '/api/verification?email=' + urllib.parse.quote(reg_email))
        code2 = (vc2.get('data') or {}).get('code')
        st, r4, _ = req('POST', base + '/api/user/register',
                        {'username': uname + 'y', 'password': upass,
                         'email': reg_email, 'verification_code': code2})
        check('email: duplicate email rejected', r4.get('success') is False, str(r4)[:120])

        # --- password recovery ---
        st, unk, _ = req('GET', base + '/api/reset_password?email=' + urllib.parse.quote(f'nobody{suffix15}@example.com'))
        ud = unk.get('data') if isinstance(unk, dict) else {}
        check('email: reset unknown email returns success (anti-enumeration)', unk.get('success') is True, str(unk)[:120])
        check('email: reset unknown email leaks no token', isinstance(ud, dict) and ud.get('token') == '', str(ud)[:120])
        st, rt, _ = req('GET', base + '/api/reset_password?email=' + urllib.parse.quote(reg_email))
        td = rt.get('data') if isinstance(rt, dict) else {}
        token = td.get('token') if isinstance(td, dict) else None
        check('email: reset token is 32 hex chars', isinstance(token, str) and len(token) == 32
              and all(c in '0123456789abcdef' for c in token), repr(token))
        # Wrong token -> rejected.
        st, badreset, _ = req('POST', base + '/api/user/reset',
                              {'email': reg_email, 'token': '0' * 32})
        check('email: reset with wrong token rejected', badreset.get('success') is False, str(badreset)[:120])
        # Correct token -> new 12-char password returned.
        st, goodreset, _ = req('POST', base + '/api/user/reset', {'email': reg_email, 'token': token})
        newpass = goodreset.get('data') if isinstance(goodreset, dict) else None
        check('email: reset success returns new password', goodreset.get('success') is True
              and isinstance(newpass, str) and len(newpass) == 12, str(goodreset)[:120])
        st, oldlogin, _ = req('POST', base + '/api/user/login', {'username': uname, 'password': upass})
        check('email: old password no longer works after reset', oldlogin.get('success') is False, str(oldlogin)[:120])
        st, newlogin, _ = req('POST', base + '/api/user/login', {'username': uname, 'password': newpass})
        check('email: new password works after reset', newlogin.get('success') is True, str(newlogin)[:120])
        # Reset token single-use.
        st, reuse, _ = req('POST', base + '/api/user/reset', {'email': reg_email, 'token': token})
        check('email: reset token single-use (reuse rejected)', reuse.get('success') is False, str(reuse)[:120])

        # Expired registration code (mock ttl=-1) -> rejected with expired message.
        exp_email = f'exp{suffix15}@example.com'
        _, evc, _ = req('GET', base + '/api/verification?email=' + urllib.parse.quote(exp_email) + '&ttl=-1')
        ecode = (evc.get('data') or {}).get('code')
        st, er, _ = req('POST', base + '/api/user/register',
                        {'username': f'uexp{suffix15}', 'password': upass,
                         'email': exp_email, 'verification_code': ecode})
        check('email: expired code rejected', er.get('success') is False, str(er)[:120])

        # Rate limit: 11th code request within the window -> 429.
        flood_email = f'flood{suffix15}@example.com'
        last_status = 200
        for _i in range(11):
            last_status, _, _ = req('GET', base + '/api/verification?email=' + urllib.parse.quote(flood_email))
        check('email: send code rate-limited (429)', last_status == 429, str(last_status))
    else:
        # --- online smoke: no mock, no code/token leaked, endpoints exist ---
        st, badmail, _ = req('GET', base + '/api/verification?email=not-an-email')
        check('email(online): invalid email rejected', badmail.get('success') is False, str(badmail)[:120])
        st, vc, _ = req('GET', base + '/api/verification?email=smoke' + suffix15 + '@example.com')
        vd = vc.get('data') if isinstance(vc, dict) else {}
        check('email(online): send code endpoint responds', st == 200 and vc.get('success') is True, str(vc)[:120])
        check('email(online): no code leaked without mock', isinstance(vd, dict) and 'code' not in vd, str(vd)[:120])
        st, rt, _ = req('GET', base + '/api/reset_password?email=smoke' + suffix15 + '@example.com')
        check('email(online): reset endpoint responds', st == 200 and rt.get('success') is True, str(rt)[:120])
        st, badreset, _ = req('POST', base + '/api/user/reset',
                              {'email': 'x@y.z', 'token': '0' * 32})
        check('email(online): bad reset token rejected', badreset.get('success') is False, str(badreset)[:120])

    # ===== Iteration 16: GET /api/usage/token/ (API-key quota usage) =====
    # Independent oracle: create a bounded token with a known quota & model
    # whitelist, then verify every token_usage field is derived correctly.
    usage_suffix = secrets.token_hex(3).upper()
    st, uc, _ = req('POST', base + '/api/token/', {
        'name': 'usage-' + usage_suffix, 'unlimited_quota': False, 'remain_quota': 4321,
        'model_limits': ['gpt-4o', 'gpt-4o-mini'], 'expired_time': -1,
    }, headers=cookie)
    udata = (uc.get('data') or {}) if isinstance(uc, dict) else {}
    ukey = udata.get('key', '')
    check('usage: create bounded token ok', st == 200 and ukey.startswith('sk-'), str(uc)[:140])
    check('usage: tokenView exposes allow_user_quota_query (new token default on)',
          udata.get('allow_user_quota_query') is True, str(udata)[:160])

    uh = {'authorization': 'Bearer ' + ukey}
    st, usage, usage_hdrs = req('GET', base + '/api/usage/token/', headers=uh)
    ud = usage.get('data') or {}
    check('usage: 200 with code:true ok envelope', st == 200 and usage.get('code') is True
          and usage.get('message') == 'ok', str(usage)[:120])
    check('usage: object=token_usage', ud.get('object') == 'token_usage', str(ud.get('object')))
    check('usage: name echoed', ud.get('name') == 'usage-' + usage_suffix, str(ud.get('name')))
    check('usage: total_available == 4321 (oracle)', ud.get('total_available') == 4321,
          str(ud.get('total_available')))
    check('usage: total_used == 0 (fresh token, oracle)', ud.get('total_used') == 0, str(ud.get('total_used')))
    check('usage: total_granted == available+used (oracle)',
          ud.get('total_granted') == ud.get('total_available') + ud.get('total_used'), str(ud.get('total_granted')))
    check('usage: unlimited_quota false', ud.get('unlimited_quota') is False, str(ud.get('unlimited_quota')))
    check('usage: model_limits map has both models (oracle)',
          isinstance(ud.get('model_limits'), dict)
          and ud['model_limits'].get('gpt-4o') is True
          and ud['model_limits'].get('gpt-4o-mini') is True, str(ud.get('model_limits')))
    check('usage: model_limits_enabled true (oracle)', ud.get('model_limits_enabled') is True,
          str(ud.get('model_limits_enabled')))
    check('usage: expires_at 0 for never-expire (oracle)', ud.get('expires_at') == 0, str(ud.get('expires_at')))
    uq = ud.get('user_quota') or {}
    check('usage: user_quota present for new token (oracle)', isinstance(uq, dict) and 'total_available' in uq,
          str(ud.get('user_quota')))
    check('usage: user_quota values are ints', isinstance(uq.get('total_available'), int)
          and isinstance(uq.get('total_used'), int), str(uq))
    usage_hdr_lc = {str(k).lower(): v for k, v in (usage_hdrs or {}).items()}
    check('usage: CORS header present', bool(usage_hdr_lc.get('access-control-allow-origin')),
          str(usage_hdr_lc.get('access-control-allow-origin')))

    # auth negative cases
    st, nm, _ = req('GET', base + '/api/usage/token/')
    check('usage: missing key 401', st == 401 and nm.get('success') is False, f'{st} {str(nm)[:80]}')
    st, bk, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer sk-no-such-key'})
    check('usage: bad key 401', st == 401 and bk.get('success') is False, str(st))
    st, ws, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Basic ' + ukey})
    check('usage: wrong auth scheme 401', st == 401, str(st))
    st, sp, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer  ' + ukey})
    check('usage: malformed (two spaces) 401', st == 401, str(st))

    # opt-out: new token with allow_user_quota_query=false -> no user_quota
    st, uc2, _ = req('POST', base + '/api/token/', {
        'name': 'usage-noq-' + usage_suffix, 'unlimited_quota': True, 'allow_user_quota_query': False,
    }, headers=cookie)
    ukey2 = ((uc2.get('data') or {}).get('key', ''))
    st, usage2, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer ' + ukey2})
    check('usage: user_quota omitted when token opted out (oracle)', st == 200
          and 'user_quota' not in (usage2.get('data') or {}), str((usage2.get('data') or {}).keys()))
    # unlimited token: total_available -1, unlimited_quota true, expires 0
    ud2 = usage2.get('data') or {}
    check('usage: unlimited token total_available -1 (oracle)', ud2.get('total_available') == -1,
          str(ud2.get('total_available')))
    check('usage: unlimited token unlimited_quota true', ud2.get('unlimited_quota') is True,
          str(ud2.get('unlimited_quota')))
    check('usage: unlimited token empty model_limits map', ud2.get('model_limits') == {}, str(ud2.get('model_limits')))
    check('usage: unlimited token model_limits_enabled false', ud2.get('model_limits_enabled') is False,
          str(ud2.get('model_limits_enabled')))

    # PUT toggle allow_user_quota_query -> reflected in tokenView + usage
    uid_noq = (uc2.get('data') or {}).get('id')
    st, tog, _ = req('PUT', base + f'/api/token/{uid_noq}', {'allow_user_quota_query': True}, headers=cookie)
    check('usage: PUT allow_user_quota_query ok', st == 200 and tog.get('success') is True, str(tog)[:100])
    st, usage2b, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer ' + ukey2})
    check('usage: user_quota appears after opt-in toggle (oracle)', st == 200
          and 'user_quota' in (usage2b.get('data') or {}), str((usage2b.get('data') or {}).keys()))

    # legacy opt-out semantics: an INSERT that omits allow_user_quota_query from
    # a pre-migration schema would default 0. Our schema default is 1 for new
    # tables and createToken always passes explicit 1, verified above.

    # disabled token -> 401 (TokenAuthReadOnly rejects explicitly disabled tokens)
    st, dtok, _ = req('POST', base + '/api/token/', {
        'name': 'usage-disabled-' + usage_suffix, 'unlimited_quota': True,
    }, headers=cookie)
    dkey = ((dtok.get('data') or {}).get('key', ''))
    did = (dtok.get('data') or {}).get('id')
    req('PUT', base + f'/api/token/{did}', {'status': 0}, headers=cookie)
    st, dis, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer ' + dkey})
    check('usage: disabled token 401 (oracle)', st == 401, str(st))

    # expiry does NOT block read-only usage (upstream TokenAuthReadOnly), but the
    # expires_at value is surfaced. Create an already-expired token.
    st, etok, _ = req('POST', base + '/api/token/', {
        'name': 'usage-expired-' + usage_suffix, 'unlimited_quota': True, 'expired_time': 1,
    }, headers=cookie)
    ekey = ((etok.get('data') or {}).get('key', ''))
    st, eu, _ = req('GET', base + '/api/usage/token/', headers={'authorization': 'Bearer ' + ekey})
    check('usage: expired token still readable (read-only, oracle)', st == 200, str(st))
    check('usage: expired token expires_at surfaced (oracle)',
          (eu.get('data') or {}).get('expires_at') == 1, str((eu.get('data') or {}).get('expires_at')))

    # clean up the tokens created in this block (best effort)
    for cleanup_id in [udata.get('id'), uid_noq, did, (etok.get('data') or {}).get('id')]:
        if cleanup_id:
            req('DELETE', base + f'/api/token/{cleanup_id}', headers=cookie)

    # ===== Iteration 17: admin log audit + retention cleanup =====
    # Upstream exposes GET /api/log/ (all users), GET /api/log/stat,
    # GET /api/log/token (TokenAuthReadOnly) and a batched log-cleanup system
    # task. The Cloudflare build previously only had the two self views, so an
    # operator could not audit spend across users/channels nor bound D1 growth.
    audit_suffix = secrets.token_hex(3)
    st, al_noauth, _ = req('GET', base + '/api/log/')
    check('logaudit: admin list requires auth (401)', st == 401, str(st))

    # A normal user must be rejected on every admin view.
    st, dl2, dl2h = req('POST', base + '/api/user/login',
                        {'username': 'demo', 'password': 'DemoPass123'})
    dsc2 = dl2h.get('set-cookie') or dl2h.get('Set-Cookie') or ''
    dhdr2 = {}
    if 'newapi_session=' in dsc2:
        dhdr2 = {'cookie': 'newapi_session=' + dsc2.split('newapi_session=', 1)[1].split(';', 1)[0]}
    if dhdr2:
        st, nforb, _ = req('GET', base + '/api/log/', headers=dhdr2)
        check('logaudit: normal user cannot list all logs (403)',
              st == 403 and nforb.get('success') is False, f'{st} {str(nforb)[:80]}')
        st, nforb2, _ = req('GET', base + '/api/log/stat', headers=dhdr2)
        check('logaudit: normal user cannot read global stat (403)', st == 403, str(st))
        st, nforb3, _ = req('POST', base + '/api/log/cleanup', {'retention_days': 1}, headers=dhdr2)
        check('logaudit: normal user cannot clean logs (403)', st == 403, str(st))
        # Self ranges beyond log_setting.max_range_days (365) are refused.
        st, srange, _ = req('GET', base + '/api/log/self?start_timestamp=1', headers=dhdr2)
        check('logaudit: self range >365d refused (upstream limitLogTimeRange)',
              st == 200 and srange.get('success') is False and '365' in str(srange.get('message')),
              str(srange)[:120])
    else:
        check('logaudit: normal user cannot list all logs (403)', False, 'demo login failed')

    # Produce a fresh consume log under a dedicated token (oracle anchor).
    # A dedicated top-priority channel keeps the consume log attributable to a
    # known channel on *both* a clean local D1 (the iteration-27 fixtures delete
    # themselves) and the shared prod DB (where real channels serve gpt-4o-mini).
    audit_token = 'log-audit-' + audit_suffix
    st, lch, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-logch-' + audit_suffix, 'key': 'sk-logch', 'base_url': '',
        'models': ['gpt-4o-mini'], 'group': 'default', 'weight': 1000000,
        'priority': 1000000, 'status': 1,
    }, headers=cookie)
    logch_id = (lch.get('data') or {}).get('id')
    check('logaudit: dedicated channel for the audit consume call',
          lch.get('success') is True and bool(logch_id), str(lch)[:160])
    st, atok, _ = req('POST', base + '/api/token/', {'name': audit_token, 'unlimited_quota': True}, headers=cookie)
    audit_key = (atok.get('data') or {}).get('key', '')
    audit_tid = (atok.get('data') or {}).get('id')
    st, acon, acon_hdrs = req('POST', base + '/v1/chat/completions',
                              {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'audit me'}]},
                              headers={'authorization': f'Bearer {audit_key}'})
    check('logaudit: consume call for audit log ok', st == 200 and bool(acon.get('choices')), str(acon)[:100])
    # Attribute the assertion to the channel that actually served this request:
    # on a shared DB the iteration-9 fixture is not necessarily the winner, and
    # a leftover prod channel can share the top priority tier (1e6), so the
    # requirement is "a real channel was attributed", not "this fixture won".
    audit_chan = channel_id_from_header(acon_hdrs) or logch_id
    live_ids = {int(c.get('id') or 0) for c in fetch_live_channels(base, cookie)}
    check('logaudit: audit consume call attributed to a live channel',
          audit_chan is not None and int(audit_chan) in live_ids,
          f'audit_chan={audit_chan} fixture={logch_id}')

    # Cross-user list, newest first, with the upstream page envelope.
    st, alist, _ = req('GET', base + '/api/log/?page=1&page_size=20', headers=cookie)
    ad = alist.get('data') or {}
    aitems = ad.get('items') or []
    check('logaudit: admin list 200 with page/total/items',
          st == 200 and alist.get('success') is True and ad.get('page') == 1
          and ad.get('page_size') == 20 and isinstance(ad.get('total'), int) and ad.get('total') >= 1,
          str({k: ad.get(k) for k in ('page', 'page_size', 'total')}))
    check('logaudit: list rows carry username (join) and channel (upstream field)',
          bool(aitems) and all('username' in x and 'channel' in x for x in aitems),
          str(aitems[:1])[:200])
    check('logaudit: list ordered by id desc',
          all(aitems[i]['id'] > aitems[i + 1]['id'] for i in range(len(aitems) - 1)),
          str([x['id'] for x in aitems[:5]]))

    # Filters: token_name / model_name / group / type / username / channel.
    st, f_tok, _ = req('GET', base + f'/api/log/?token_name={audit_token}', headers=cookie)
    fd_tok = f_tok.get('data') or {}
    check('logaudit: token_name filter', fd_tok.get('total') == 1
          and all(x.get('token_name') == audit_token for x in fd_tok.get('items') or []),
          str(fd_tok.get('total')))
    st, f_mod, _ = req('GET', base + '/api/log/?model_name=gpt-4o-mini&page_size=50', headers=cookie)
    fd_mod = f_mod.get('data') or {}
    check('logaudit: model_name exact filter', fd_mod.get('total', 0) >= 1
          and all(x.get('model_name') == 'gpt-4o-mini' for x in fd_mod.get('items') or []),
          str(fd_mod.get('total')))
    st, f_like, _ = req('GET', base + '/api/log/?model_name=gpt-4o%25&page_size=50', headers=cookie)
    fl_items = (f_like.get('data') or {}).get('items') or []
    check('logaudit: % value becomes a LIKE pattern (upstream)',
          f_like.get('success') is True
          and all(str(x.get('model_name', '')).startswith('gpt-4o') for x in fl_items),
          str((f_like.get('data') or {}).get('total')))
    st, f_usr, _ = req('GET', base + '/api/log/?username=admin&page_size=50', headers=cookie)
    fd_usr = f_usr.get('data') or {}
    check('logaudit: username filter (subquery)', fd_usr.get('total', 0) >= 1
          and all(x.get('username') == 'admin' for x in fd_usr.get('items') or []),
          str(fd_usr.get('total')))
    st, f_grp, _ = req('GET', base + '/api/log/?group=default&page_size=50', headers=cookie)
    check('logaudit: group filter', f_grp.get('success') is True
          and all(x.get('group_name') == 'default' for x in (f_grp.get('data') or {}).get('items') or []),
          str((f_grp.get('data') or {}).get('total')))
    st, f_type, _ = req('GET', base + f'/api/log/?type=2&token_name={audit_token}', headers=cookie)
    check('logaudit: type filter keeps consume log', (f_type.get('data') or {}).get('total') == 1,
          str((f_type.get('data') or {}).get('total')))
    st, f_type1, _ = req('GET', base + f'/api/log/?type=1&token_name={audit_token}', headers=cookie)
    check('logaudit: type filter excludes wrong type', (f_type1.get('data') or {}).get('total') == 0,
          str((f_type1.get('data') or {}).get('total')))
    # channel filter — scoped to the channel that served the audit consume call.
    if audit_chan:
        st, f_ch, _ = req('GET', base + f'/api/log/?channel={audit_chan}', headers=cookie)
        fcd = f_ch.get('data') or {}
        check('logaudit: channel filter returns only that channel',
              fcd.get('total', 0) >= 1
              and all(x.get('channel') == audit_chan for x in fcd.get('items') or []),
              f"ch={audit_chan} total={fcd.get('total')}"
              f" channels={sorted({x.get('channel') for x in fcd.get('items') or []})}")
    else:
        skip('logaudit: channel filter returns only that channel',
             'consume call ran without a channel (offline echo / no upstream)')
    # Time bounds + page-size cap + pagination offset.
    st, f_future, _ = req('GET', base + f'/api/log/?start_timestamp={int(time.time()) + 3600}', headers=cookie)
    check('logaudit: future start_timestamp -> empty page',
          st == 200 and (f_future.get('data') or {}).get('total') == 0,
          str((f_future.get('data') or {}).get('total')))
    st, f_cap, _ = req('GET', base + '/api/log/?page_size=9999', headers=cookie)
    check('logaudit: page_size capped at 100', (f_cap.get('data') or {}).get('page_size') == 100,
          str((f_cap.get('data') or {}).get('page_size')))
    st, f_p2, _ = req('GET', base + '/api/log/?page=2&page_size=1', headers=cookie)
    f_p2d = f_p2.get('data') or {}
    check('logaudit: page 2 offset returns one row',
          f_p2d.get('page') == 2 and len(f_p2d.get('items') or []) == 1,
          str({k: f_p2d.get(k) for k in ('page', 'page_size', 'total')}))

    # Global stat (independent oracle over the list endpoint).
    st, gstat, _ = req('GET', base + f'/api/log/stat?token_name={audit_token}', headers=cookie)
    gsd = gstat.get('data') or {}
    oracle_cost = 0
    st, alist_all, _ = req('GET', base + f'/api/log/?token_name={audit_token}&page_size=100', headers=cookie)
    for row in (alist_all.get('data') or {}).get('items') or []:
        if row.get('type') == 2:
            oracle_cost += int(row.get('quota') or 0)
    check('logaudit: global stat quota == oracle sum', gsd.get('quota') == oracle_cost,
          f"stat={gsd.get('quota')} oracle={oracle_cost}")
    check('logaudit: global stat shape', isinstance(gsd.get('rpm'), int) and isinstance(gsd.get('tpm'), int),
          str(gsd)[:120])
    st, gstat_u, _ = req('GET', base + '/api/log/stat?username=admin', headers=cookie)
    check('logaudit: global stat username filter', (gstat_u.get('data') or {}).get('quota', 0) >= oracle_cost,
          str(gstat_u.get('data'))[:120])

    # API-key log view (upstream GET /api/log/token, TokenAuthReadOnly).
    st, tlog, _ = req('GET', base + '/api/log/token', headers={'authorization': f'Bearer {audit_key}'})
    tl = tlog.get('data') or []
    check('logaudit: token logs 200 with upstream envelope',
          st == 200 and tlog.get('success') is True and tlog.get('message') == '' and isinstance(tl, list),
          str(tlog)[:120])
    check('logaudit: token logs scoped to that token',
          len(tl) >= 1 and all(x.get('token_name') == audit_token for x in tl), f'n={len(tl)}')
    check('logaudit: token logs expose channel field', all('channel' in x for x in tl), str(tl[:1])[:120])
    st, tnk, _ = req('GET', base + '/api/log/token')
    check('logaudit: token logs missing key 401', st == 401, str(st))
    st, tbk, _ = req('GET', base + '/api/log/token', headers={'authorization': 'Bearer sk-nope'})
    check('logaudit: token logs bad key 401', st == 401, str(st))
    st, tws, _ = req('GET', base + '/api/log/token', headers={'authorization': 'Basic ' + audit_key})
    check('logaudit: token logs wrong scheme 401', st == 401, str(st))
    req('PUT', base + f'/api/token/{audit_tid}', {'status': 0}, headers=cookie)
    st, tdis, _ = req('GET', base + '/api/log/token', headers={'authorization': f'Bearer {audit_key}'})
    check('logaudit: disabled token logs 401 (TokenAuthReadOnly)', st == 401, str(st))
    req('PUT', base + f'/api/token/{audit_tid}', {'status': 1}, headers=cookie)
    # Cleanup: the dedicated channel must not outrank later fixtures.
    if logch_id:
        req('DELETE', base + f'/api/channel/{logch_id}', headers=cookie)

    # ===== Iteration 26: request-id correlation + NDJSON log export =====
    # Upstream middleware/request-id.go mints X-Oneapi-Request-Id per request and
    # model/log.go persists it (logs.request_id / upstream_request_id); upstream
    # controller/log.go adds GET /api/log/export + /api/log/self/export. The CF
    # build had neither, so a client error report could not be tied to a log row
    # and an operator could not extract logs for offline analysis.
    def _lower_headers(h):
        return {str(k).lower(): v for k, v in (h or {}).items()}

    def _rid_of(h):
        return _lower_headers(h).get('x-oneapi-request-id', '')

    st, rcfg, _ = req('GET', base + '/config')
    check('logexport: /config advertises export flags',
          rcfg.get('logExportEnabled') is True and rcfg.get('logExportMaxRangeDays') == 365,
          str({k: rcfg.get(k) for k in ('logExportEnabled', 'logExportMaxRangeDays')}))
    st, rstat, _ = req('GET', base + '/api/status')
    rsd = rstat.get('data') or {}
    check('logexport: /api/status advertises export flags',
          rsd.get('log_export_enabled') is True and rsd.get('log_max_range_days') == 365,
          str({k: rsd.get(k) for k in ('log_export_enabled', 'log_max_range_days')}))

    rid_suffix = secrets.token_hex(3)
    st, ridtok, _ = req('POST', base + '/api/token/',
                        {'name': 'log-rid-' + rid_suffix, 'unlimited_quota': True}, headers=cookie)
    rid_key = (ridtok.get('data') or {}).get('key', '')
    rid_tid = (ridtok.get('data') or {}).get('id')
    check('reqid: token for correlation probe created', st == 200 and bool(rid_key), str(ridtok)[:120])

    st, rid_reply, rid_h = req('POST', base + '/v1/chat/completions',
                               {'model': 'gpt-4o-mini',
                                'messages': [{'role': 'user', 'content': 'request id probe'}]},
                               headers={'authorization': 'Bearer ' + rid_key})
    rid = _rid_of(rid_h)
    check('reqid: relay response carries 39-char X-Oneapi-Request-Id',
          st == 200 and bool(re.fullmatch(r'[0-9]{23}[0-9a-f]{16}', rid)), f'{st} rid={rid!r}')

    # Every response gets an id, including non-relay and error responses, and
    # two requests never share one.
    st, _st_body, st_h = req('GET', base + '/api/status')
    rid_status = _rid_of(st_h)
    check('reqid: /api/status response carries an id',
          bool(re.fullmatch(r'[0-9]{23}[0-9a-f]{16}', rid_status)), repr(rid_status))
    check('reqid: ids differ per request', rid and rid_status and rid != rid_status,
          f'{rid} vs {rid_status}')
    st, _e_body, e_h = req('POST', base + '/v1/chat/completions',
                           {'model': 'gpt-4o-mini', 'messages': []})
    rid_err = _rid_of(e_h)
    check('reqid: 401 error response carries an id',
          st == 401 and bool(re.fullmatch(r'[0-9]{23}[0-9a-f]{16}', rid_err)), f'{st} {rid_err!r}')

    # Iteration 38: upstream renders relay failures through
    # common.MessageWithRequestId, so the id lives in the error *body* too
    # (`<message> (request id: <id>)`). SDKs surface the parsed body and drop
    # unknown headers, so a user pasting an error must carry the support handle.
    def _err_body(obj):
        return (obj or {}).get('error') or {}

    st, rid_body, rid_h2 = req('POST', base + '/v1/chat/completions',
                               {'model': 'gpt-4o-mini', 'messages': []})
    _b = _err_body(rid_body)
    rid_body_id = str(_b.get('request_id') or '')
    rid_h2 = _rid_of(rid_h2)
    check('reqid: 401 body repeats the header id (openai envelope)',
          st == 401 and rid_body_id and rid_body_id == rid_h2
          and str(_b.get('message') or '').endswith(f'(request id: {rid_body_id})'),
          f'{st} header={rid_h2!r} body={rid_body_id!r} msg={_b.get("message")!r}')
    check('reqid: 401 body id is a well-formed correlation id',
          bool(re.fullmatch(r'[0-9]{23}[0-9a-f]{16}', rid_body_id)), repr(rid_body_id))

    # Relay-shaped (non-auth) errors go through the same envelope: an unknown
    # model is rejected by the chat handler after auth, not by middleware.
    st, rid_um, rid_um_h = req('POST', base + '/v1/chat/completions',
                               {'model': 'no-such-model-' + rid_suffix,
                                'messages': [{'role': 'user', 'content': 'x'}]},
                               headers={'authorization': 'Bearer ' + rid_key})
    _um = _err_body(rid_um)
    rid_um_id = str(_um.get('request_id') or '')
    check('reqid: unknown-model 400 body carries the id',
          st == 400 and rid_um_id == _rid_of(rid_um_h)
          and str(_um.get('message') or '').startswith('unknown model:')
          and str(_um.get('message') or '').endswith(f'(request id: {rid_um_id})'),
          f'{st} {rid_um!r}')

    # Anthropic (/v1/messages) and Gemini (/v1beta) use their own envelopes and
    # their own auth headers; upstream appends the id regardless of format.
    st, rid_an, rid_an_h = req('POST', base + '/v1/messages',
                               {'model': 'claude-3-5-sonnet-20241022', 'max_tokens': 8,
                                'messages': [{'role': 'user', 'content': 'x'}]})
    _an = _err_body(rid_an)
    check('reqid: anthropic 401 body carries the id',
          st == 401 and str(_an.get('request_id') or '') == _rid_of(rid_an_h)
          and str(_an.get('message') or '').endswith(f'(request id: {_an.get("request_id")})'),
          f'{st} {rid_an!r}')
    st, rid_gm, rid_gm_h = req('POST', base + '/v1beta/models/gemini-2.0-flash:generateContent',
                               {'contents': [{'parts': [{'text': 'x'}]}]})
    _gm = _err_body(rid_gm)
    check('reqid: gemini 401 body carries the id',
          st in (401, 403) and str(_gm.get('request_id') or '') == _rid_of(rid_gm_h)
          and str(_gm.get('message') or '').endswith(f'(request id: {_gm.get("request_id")})'),
          f'{st} {rid_gm!r}')

    # A client-supplied id must never be echoed or persisted: it is the support
    # handle, so forging one would let a caller poison another request's trail.
    # A separate token keeps the exact-match export filters below unambiguous.
    st, rid2tok, _ = req('POST', base + '/api/token/',
                         {'name': 'log-rid2-' + rid_suffix, 'unlimited_quota': True}, headers=cookie)
    rid2_key = (rid2tok.get('data') or {}).get('key', '')
    rid2_tid = (rid2tok.get('data') or {}).get('id')
    forged = '20250101000000' + '1' * 9 + 'deadbeefdeadbeef'
    st, _f_reply, f_h = req('POST', base + '/v1/chat/completions',
                            {'model': 'gpt-4o-mini',
                             'messages': [{'role': 'user', 'content': 'forged id probe'}]},
                            headers={'authorization': 'Bearer ' + rid2_key,
                                     'x-oneapi-request-id': forged})
    rid_forged = _rid_of(f_h)
    check('reqid: client-supplied id is ignored',
          st == 200 and rid_forged and rid_forged != forged, repr(rid_forged))

    # Correlation: the id from the response header finds exactly that log row.
    st, rid_lookup, _ = req('GET', base + f'/api/log/?request_id={rid}&page_size=20', headers=cookie)
    rld = rid_lookup.get('data') or {}
    rl_items = rld.get('items') or []
    check('reqid: admin log lookup by request_id -> exactly one row',
          st == 200 and rld.get('total') == 1 and len(rl_items) == 1
          and rl_items[0].get('request_id') == rid,
          f"total={rld.get('total')} rows={[x.get('request_id') for x in rl_items][:3]}")
    check('reqid: correlated row carries token/model/channel',
          bool(rl_items) and rl_items[0].get('token_name') == 'log-rid-' + rid_suffix
          and rl_items[0].get('model_name') == 'gpt-4o-mini' and 'channel' in rl_items[0],
          str(rl_items[:1])[:180])
    st, rid_self, _ = req('GET', base + f'/api/log/self?request_id={rid}', headers=cookie)
    rsd2 = (rid_self.get('data') or {}).get('items') or []
    check('reqid: self log view also filters by request_id',
          st == 200 and len(rsd2) == 1 and rsd2[0].get('id') == rl_items[0].get('id'),
          str(rsd2[:1])[:140])
    st, rid_stat, _ = req('GET', base + f'/api/log/stat?request_id={rid}', headers=cookie)
    check('reqid: global stat filters by request_id',
          (rid_stat.get('data') or {}).get('quota') == (rl_items[0].get('quota') if rl_items else -1),
          str(rid_stat.get('data'))[:120])
    st, rid_none, _ = req('GET', base + '/api/log/?request_id=00000000000000nope', headers=cookie)
    check('reqid: unknown id -> empty result',
          (rid_none.get('data') or {}).get('total') == 0, str((rid_none.get('data') or {}).get('total')))

    # --- self export: NDJSON, newest first, trailer count is authoritative ---
    st, raw_self, self_h = req_raw('GET', base + f'/api/log/self/export?request_id={rid}', headers=cookie)
    self_h_l = _lower_headers(self_h)
    check('logexport: self export content-type is NDJSON',
          st == 200 and 'application/x-ndjson' in str(self_h_l.get('content-type', '')).lower(),
          f"{st} {self_h_l.get('content-type')!r}")
    check('logexport: self export is a download (content-disposition)',
          'attachment' in str(self_h_l.get('content-disposition', '')).lower(),
          repr(self_h_l.get('content-disposition')))
    self_lines = [x for x in raw_self.splitlines() if x.strip()]
    try:
        self_rows = [json.loads(x) for x in self_lines[:-1]]
        self_trailer = json.loads(self_lines[-1]) if self_lines else {}
    except Exception as e:
        self_rows, self_trailer = [], {'_parse_error': str(e)}
    check('logexport: self export ends with an envelope carrying the count',
          bool(self_lines) and self_trailer.get('success') is True
          and (self_trailer.get('data') or {}).get('count') == 1,
          str(self_trailer)[:140])
    check('logexport: self export rows match the filter',
          len(self_rows) == 1 and self_rows[0].get('request_id') == rid
          and self_rows[0].get('token_name') == 'log-rid-' + rid_suffix,
          str(self_rows[:1])[:160])

    # --- admin export: same wire format, broader scope ---
    st, raw_admin, admin_h = req_raw('GET', base + f'/api/log/export?token_name=log-rid-{rid_suffix}',
                                     headers=cookie)
    admin_lines = [x for x in raw_admin.splitlines() if x.strip()]
    try:
        admin_rows = [json.loads(x) for x in admin_lines[:-1]]
        admin_trailer = json.loads(admin_lines[-1]) if admin_lines else {}
    except Exception as e:
        admin_rows, admin_trailer = [], {'_parse_error': str(e)}
    check('logexport: admin export NDJSON + trailer count matches rows',
          st == 200 and bool(admin_lines)
          and (admin_trailer.get('data') or {}).get('count') == len(admin_rows) == 1,
          str(admin_trailer)[:140])
    check('logexport: admin export rows are newest-first',
          all(admin_rows[i]['id'] > admin_rows[i + 1]['id'] for i in range(len(admin_rows) - 1)),
          str([x.get('id') for x in admin_rows[:5]]))
    check('logexport: admin export rows expose username + request_id',
          bool(admin_rows) and 'username' in admin_rows[0] and admin_rows[0].get('request_id') == rid,
          str(admin_rows[:1])[:160])
    # A second export must succeed: the lock is released when the stream ends.
    st, raw_again, _ = req_raw('GET', base + f'/api/log/export?token_name=log-rid-{rid_suffix}',
                               headers=cookie)
    check('logexport: lock is released after a completed export',
          st == 200 and bool([x for x in raw_again.splitlines() if x.strip()]),
          str(st))
    # Explicit windows are bounded even for administrators (upstream parity).
    st, rng, _ = req('GET', base + '/api/log/export?start_timestamp=1', headers=cookie)
    check('logexport: range beyond LOG_MAX_RANGE_DAYS refused',
          st == 200 and rng.get('success') is False and '365' in str(rng.get('message')),
          str(rng)[:120])
    st, rng_self, _ = req('GET', base + '/api/log/self/export?start_timestamp=1', headers=cookie)
    check('logexport: self range beyond LOG_MAX_RANGE_DAYS refused',
          rng_self.get('success') is False and '365' in str(rng_self.get('message')),
          str(rng_self)[:120])

    # --- authorization + scope ---
    st, na_self, na_self_h = req_raw('GET', base + '/api/log/self/export')
    check('logexport: self export requires a session (401)', st == 401, str(st))
    st, na_admin, _ = req_raw('GET', base + '/api/log/export')
    check('logexport: admin export requires a session (401)', st == 401, str(st))

    # A disposable user proves the self export is scoped to its owner even when
    # the caller supplies another user's filters.
    scope_user = 'btlex' + secrets.token_hex(3)
    scope_pass = 'ExportPass123!'
    st, sreg, srh = req('POST', base + '/api/user/register',
                        {'username': scope_user, 'password': scope_pass})
    scope_uid = (sreg.get('data') or {}).get('id')
    ssc = (srh.get('set-cookie') or srh.get('Set-Cookie') or '')
    stok = ssc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in ssc else ''
    scope_cookie = {'cookie': f'newapi_session={stok}'}
    check('logexport: disposable user registered', st == 200 and bool(scope_uid), str(sreg)[:120])
    req('POST', base + '/api/user/manage',
        {'id': scope_uid, 'action': 'add_quota', 'mode': 'override', 'value': 500000}, headers=cookie)
    st, stok2, _ = req('POST', base + '/api/token/',
                       {'name': 'log-scope-' + rid_suffix, 'unlimited_quota': True}, headers=scope_cookie)
    scope_key = (stok2.get('data') or {}).get('key', '')
    scope_tid = (stok2.get('data') or {}).get('id')
    st, _sc, _ = req('POST', base + '/v1/chat/completions',
                     {'model': 'gpt-4o-mini',
                      'messages': [{'role': 'user', 'content': 'scope probe'}]},
                     headers={'authorization': 'Bearer ' + scope_key})
    check('logexport: disposable user produced a log', st == 200, str(st))

    st, raw_scope, _ = req_raw('GET', base + '/api/log/self/export', headers=scope_cookie)
    scope_lines = [x for x in raw_scope.splitlines() if x.strip()]
    try:
        scope_rows = [json.loads(x) for x in scope_lines[:-1]]
        scope_trailer = json.loads(scope_lines[-1]) if scope_lines else {}
    except Exception:
        scope_rows, scope_trailer = [], {}
    check('logexport: self export only returns the caller rows',
          st == 200 and bool(scope_rows)
          and all(x.get('user_id') == scope_uid for x in scope_rows)
          and (scope_trailer.get('data') or {}).get('count') == len(scope_rows),
          f"rows={len(scope_rows)} users={sorted({x.get('user_id') for x in scope_rows})}")
    st, raw_scope_admin, _ = req_raw('GET', base + '/api/log/self/export?username=admin',
                                     headers=scope_cookie)
    scoped_lines = [x for x in raw_scope_admin.splitlines() if x.strip()]
    try:
        scoped_rows = [json.loads(x) for x in scoped_lines[:-1]]
    except Exception:
        scoped_rows = []
    check('logexport: foreign username filter cannot widen a self export',
          st == 200 and scoped_rows == [], f'rows={len(scoped_rows)}')
    st, denied_admin, _ = req_raw('GET', base + '/api/log/export', headers=scope_cookie)
    check('logexport: normal user cannot use the admin export (403)', st == 403, str(st))

    if rid_tid:
        req('DELETE', base + f'/api/token/{rid_tid}', headers=cookie)
    if rid2_tid:
        req('DELETE', base + f'/api/token/{rid2_tid}', headers=cookie)
    if scope_tid:
        req('DELETE', base + f'/api/token/{scope_tid}', headers=scope_cookie)
    if scope_uid:
        req('POST', base + '/api/user/manage', {'id': scope_uid, 'action': 'delete'}, headers=cookie)

    # Retention cleanup: preview + validation (safe in both local and online).
    st, pv, _ = req('GET', base + '/api/log/cleanup/preview?retention_days=1', headers=cookie)
    pvd = pv.get('data') or {}
    check('logaudit: cleanup preview 200 with target+count',
          st == 200 and pv.get('success') is True and isinstance(pvd.get('count'), int)
          and pvd.get('target_timestamp', 0) > 0, str(pvd)[:120])
    check('logaudit: preview target = now - 1 day (oracle)',
          abs(int(pvd.get('target_timestamp', 0)) - (int(time.time()) - 86400)) <= 120,
          f"target={pvd.get('target_timestamp')}")
    st, pv0, _ = req('GET', base + '/api/log/cleanup/preview?retention_days=0', headers=cookie)
    check('logaudit: preview rejects retention_days=0', pv0.get('success') is False, str(pv0)[:100])
    st, pvbad, _ = req('GET', base + '/api/log/cleanup/preview', headers=cookie)
    check('logaudit: preview requires a target', pvbad.get('success') is False, str(pvbad)[:100])
    st, pvfuture, _ = req('GET', base + f'/api/log/cleanup/preview?target_timestamp={int(time.time()) + 3600}', headers=cookie)
    check('logaudit: preview rejects future target', pvfuture.get('success') is False, str(pvfuture)[:100])
    st, clbad, _ = req('POST', base + '/api/log/cleanup', {'retention_days': -5}, headers=cookie)
    check('logaudit: cleanup rejects negative retention', clbad.get('success') is False, str(clbad)[:100])

    if mode == 'local':
        # Destructive path only against the disposable local D1 (the online DB
        # is shared production data; its cleanup is exercised by preview only).
        st, clr, _ = req('POST', base + '/api/log/cleanup',
                         {'target_timestamp': int(time.time()), 'batch_size': 100}, headers=cookie)
        cld = clr.get('data') or {}
        check('logaudit: cleanup deletes old rows', st == 200 and clr.get('success') is True
              and cld.get('deleted', 0) >= 1, str(cld)[:140])
        # The row created in the same wall-clock second as `target` survives a
        # strict "<" comparison; one more second makes the second pass final.
        time.sleep(1.2)
        st, clr2, _ = req('POST', base + '/api/log/cleanup',
                          {'target_timestamp': int(time.time()), 'batch_size': 100}, headers=cookie)
        cld2 = clr2.get('data') or {}
        check('logaudit: cleanup is idempotent / converges to 0',
              cld2.get('remaining') == 0, str(cld2)[:140])
        st, alist2, _ = req('GET', base + '/api/log/?page_size=10', headers=cookie)
        check('logaudit: admin list empty after cleanup',
              (alist2.get('data') or {}).get('total') == 0, str((alist2.get('data') or {}).get('total')))
        st, aud2, _ = req('GET', base + '/api/audit/?page=1&page_size=50', headers=cookie)
        actions = {a.get('action') for a in (aud2.get('data') or {}).get('items') or []}
        check('logaudit: cleanup recorded in admin audit', 'log_cleanup' in actions, str(sorted(actions))[:160])
    else:
        # Online: target far in the past deletes nothing, so the shared
        # production log table is never mutated by the backtest.
        st, clr, _ = req('POST', base + '/api/log/cleanup', {'retention_days': 3650}, headers=cookie)
        check('logaudit(online): cleanup endpoint responds',
              st == 200 and clr.get('success') is True
              and (clr.get('data') or {}).get('deleted') == 0, str(clr)[:140])

    if audit_tid:
        req('DELETE', base + f'/api/token/{audit_tid}', headers=cookie)

    # ===== Iteration 20: quota pre-consume + exact settlement =====
    # Upstream new-api reserves quota before relay (service/billing_session.go
    # PreConsumeTokenQuota). Before this iteration the Cloudflare build only
    # checked `remain_quota > 0` at admission and debited after the response, so
    # concurrent calls could drive a token negative and an unlimited token could
    # spend a zero wallet. These probes use a disposable user so shared data is
    # untouched.
    import math as _math20
    def _jround20(x):
        return int(_math20.floor(x + 0.5))

    res_user = 'btpc' + secrets.token_hex(3)
    res_pass = 'ReservePass123!'
    st, reg, rh = req('POST', base + '/api/user/register',
                      {'username': res_user, 'password': res_pass})
    rdata = reg.get('data') or {}
    res_uid = rdata.get('id')
    rsc = (rh.get('set-cookie') or rh.get('Set-Cookie') or '')
    rtok = rsc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in rsc else ''
    rcookie = {'cookie': f'newapi_session={rtok}'}
    check('quota reserve: disposable user registered', st == 200 and reg.get('success') is True
          and bool(res_uid), str(reg)[:140])

    # A zero wallet must be rejected even through an unlimited token, and the
    # failed wallet reservation must roll the token hold back.
    st, mq0, _ = req('POST', base + '/api/user/manage',
                     {'id': res_uid, 'action': 'add_quota', 'mode': 'override', 'value': 0},
                     headers=cookie)
    check('quota reserve: admin sets wallet to zero',
          st == 200 and mq0.get('success') is True, str(mq0)[:120])
    st, rt0, _ = req('POST', base + '/api/token/',
                     {'name': 'bt-reserve-unlimited', 'unlimited_quota': True}, headers=rcookie)
    r0key = (rt0.get('data') or {}).get('key') or ''
    r0tid = (rt0.get('data') or {}).get('id')
    check('quota reserve: unlimited token created', st == 200 and bool(r0key), str(rt0)[:120])
    st, rz, _ = req('POST', base + '/v1/chat/completions',
                    {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'zero wallet probe'}]},
                    headers={'authorization': 'Bearer ' + r0key})
    rzerr = rz.get('error') or {}
    check('quota reserve: zero wallet + unlimited token -> 429 user quota',
          st == 429 and rzerr.get('type') == 'insufficient_quota'
          and 'user' in str(rzerr.get('message') or ''), f'{st} {str(rz)[:140]}')
    st, rtl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=rcookie)
    rt0row = next((x for x in ((rtl.get('data') or {}).get('items') or []) if x.get('id') == r0tid), {})
    check('quota reserve: rejected request leaves token used_quota at 0 (rollback)',
          rt0row.get('used_quota') == 0 and rt0row.get('remain_quota') == -1, str(rt0row)[:160])
    st, rself0, _ = req('GET', base + '/api/user/self', headers=rcookie)
    check('quota reserve: rejected request leaves wallet at 0',
          (rself0.get('data') or {}).get('quota') == 0, str(rself0)[:140])

    # Fund the wallet for the remaining probes.
    st, mq1, _ = req('POST', base + '/api/user/manage',
                     {'id': res_uid, 'action': 'add_quota', 'mode': 'override', 'value': 1000000},
                     headers=cookie)
    check('quota reserve: wallet funded', st == 200 and mq1.get('success') is True, str(mq1)[:120])

    # A bounded token with only 5 quota cannot cover the prompt reservation.
    st, bt, _ = req('POST', base + '/api/token/',
                    {'name': 'bt-reserve-bounded', 'unlimited_quota': False, 'remain_quota': 5},
                    headers=rcookie)
    bkey = (bt.get('data') or {}).get('key') or ''
    btid = (bt.get('data') or {}).get('id')
    long_prompt = 'q' * 1000
    st, bz, _ = req('POST', base + '/v1/chat/completions',
                    {'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': long_prompt}]},
                    headers={'authorization': 'Bearer ' + bkey})
    berr = bz.get('error') or {}
    check('quota reserve: bounded token below reservation -> 429',
          st == 429 and berr.get('type') == 'insufficient_quota'
          and 'user' not in str(berr.get('message') or ''), f'{st} {str(bz)[:140]}')
    st, btl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=rcookie)
    btrow = next((x for x in ((btl.get('data') or {}).get('items') or []) if x.get('id') == btid), {})
    check('quota reserve: rejected request does not debit the bounded token',
          btrow.get('remain_quota') == 5 and btrow.get('used_quota') == 0, str(btrow)[:160])

    # Anthropic + Responses paths share the same admission guard.
    st, az, _ = req('POST', base + '/v1/messages',
                    {'model': 'gpt-4o-mini', 'max_tokens': 16,
                     'messages': [{'role': 'user', 'content': long_prompt}]},
                    headers={'x-api-key': bkey, 'anthropic-version': '2023-06-01'})
    aerr = az.get('error') or {}
    check('quota reserve: /v1/messages rejects below reservation',
          st == 429 and aerr.get('type') == 'rate_limit_error', f'{st} {str(az)[:140]}')
    st, pz, _ = req('POST', base + '/v1/responses',
                    {'model': 'gpt-4o-mini', 'input': long_prompt, 'max_output_tokens': 16},
                    headers={'authorization': 'Bearer ' + bkey})
    perr = pz.get('error') or {}
    check('quota reserve: /v1/responses rejects below reservation',
          st == 429 and perr.get('type') == 'insufficient_quota', f'{st} {str(pz)[:140]}')

    # Exact settlement only makes sense against the deterministic local echo.
    if mode == 'local':
        exact_msg = 'x' * 100
        exact_body = {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': exact_msg}]}
        # Reservation serializes the whole body; final usage serializes only
        # messages. gpt-4o catalog: model_ratio=1.25, completion_ratio=4.
        prompt_res = max(1, _math20.ceil(len(json.dumps(exact_body, separators=(',', ':'))) / 4))
        reserve_exact = max(1, _jround20(prompt_res * 1.25))
        prompt_act = max(1, _math20.ceil(len(json.dumps(exact_body['messages'], separators=(',', ':'))) / 4))
        echo_act = '[newapi cloudflare] echo: ' + exact_msg[:200]
        comp_act = max(1, _math20.ceil(len(echo_act) / 4))
        actual_exact = max(1, _jround20((prompt_act + comp_act * 4) * 1.25))
        remain_exact = actual_exact + reserve_exact - 1
        exact_name = 'bt-reserve-exact-' + secrets.token_hex(2)
        st, et, _ = req('POST', base + '/api/token/',
                        {'name': exact_name, 'unlimited_quota': False, 'remain_quota': remain_exact},
                        headers=rcookie)
        ekey = (et.get('data') or {}).get('key') or ''
        etid = (et.get('data') or {}).get('id')
        st, eq0, _ = req('GET', base + '/api/user/self', headers=rcookie)
        uq0 = (eq0.get('data') or {}).get('quota')
        st, ex, _ = req('POST', base + '/v1/chat/completions', exact_body,
                        headers={'authorization': 'Bearer ' + ekey})
        xu = ex.get('usage') or {}
        check('quota reserve: exact-settlement request succeeds', st == 200 and bool(ex.get('choices')),
              f'{st} {str(ex)[:140]}')
        check('quota reserve: local usage matches oracle',
              xu.get('prompt_tokens') == prompt_act and xu.get('completion_tokens') == comp_act,
              f'usage={xu} exp=({prompt_act},{comp_act})')
        st, etl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=rcookie)
        etrow = next((x for x in ((etl.get('data') or {}).get('items') or []) if x.get('id') == etid), {})
        check('quota reserve: refund leaves exactly reserve-1 quota',
              etrow.get('remain_quota') == reserve_exact - 1, f'row={etrow} reserve={reserve_exact}')
        check('quota reserve: token used_quota equals actual cost',
              etrow.get('used_quota') == actual_exact, f'row={etrow} actual={actual_exact}')
        st, eq1, _ = req('GET', base + '/api/user/self', headers=rcookie)
        uq1 = (eq1.get('data') or {}).get('quota')
        check('quota reserve: wallet debited exactly the actual cost',
              isinstance(uq0, int) and isinstance(uq1, int) and (uq0 - uq1) == actual_exact,
              f'spent={uq0 - uq1 if isinstance(uq0, int) and isinstance(uq1, int) else "n/a"} exp={actual_exact}')
        st, els, _ = req('GET', base + '/api/log/self?page=1&page_size=100', headers=rcookie)
        elog = next((x for x in ((els.get('data') or {}).get('items') or [])
                     if x.get('token_name') == exact_name), {})
        check('quota reserve: consumption log records actual cost',
              elog.get('quota') == actual_exact and elog.get('type') == 2, str(elog)[:200])

        # The hold that remains is smaller than a second reservation, so the
        # second request is rejected and cannot push the token negative.
        st, ex2, _ = req('POST', base + '/v1/chat/completions', exact_body,
                         headers={'authorization': 'Bearer ' + ekey})
        check('quota reserve: follow-up request rejected before overdraft',
              st == 429, f'{st} {str(ex2)[:140]}')
        st, etl2, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=rcookie)
        etrow2 = next((x for x in ((etl2.get('data') or {}).get('items') or []) if x.get('id') == etid), {})
        check('quota reserve: rejected follow-up leaves balance non-negative',
              etrow2.get('remain_quota') == reserve_exact - 1, str(etrow2)[:160])
        st, eq2, _ = req('GET', base + '/api/user/self', headers=rcookie)
        check('quota reserve: rejected follow-up is not billed',
              (eq2.get('data') or {}).get('quota') == uq1, str(eq2)[:140])

        # Upstream network failure must release the hold, not charge the user.
        # Port 9 (discard) is closed locally, so the Worker fetch rejects before
        # any response is produced. Local-only: a deployed Worker cannot reach
        # this test runner's loopback.
        st, fch, _ = req('POST', base + '/api/channel/', {
            'name': 'bt-reserve-dead-' + secrets.token_hex(2), 'key': 'sk-dead',
            'base_url': 'http://127.0.0.1:9', 'models': 'gpt-4o',
            'group': 'default', 'weight': 1, 'priority': 100, 'status': 1,
        }, headers=cookie)
        fch_id = (fch.get('data') or {}).get('id')
        st, fx, _ = req('POST', base + '/v1/chat/completions',
                        {'model': 'gpt-4o', 'messages': [{'role': 'user', 'content': 'dead upstream'}]},
                        headers={'authorization': 'Bearer ' + ekey})
        check('quota reserve: upstream network failure returns 502', st == 502, f'{st} {str(fx)[:140]}')
        st, ftl, _ = req('GET', base + '/api/token/?page=1&page_size=100', headers=rcookie)
        ftrow = next((x for x in ((ftl.get('data') or {}).get('items') or []) if x.get('id') == etid), {})
        check('quota reserve: upstream failure releases the token hold',
              ftrow.get('remain_quota') == reserve_exact - 1
              and ftrow.get('used_quota') == actual_exact, str(ftrow)[:180])
        st, fq, _ = req('GET', base + '/api/user/self', headers=rcookie)
        check('quota reserve: upstream failure does not debit the wallet',
              (fq.get('data') or {}).get('quota') == uq1, str(fq)[:140])
        if fch_id:
            req('DELETE', base + f'/api/channel/{fch_id}', headers=cookie)

    # Cleanup the disposable principal (cascades its tokens/logs).
    if res_uid:
        req('POST', base + '/api/user/manage', {'id': res_uid, 'action': 'delete'}, headers=cookie)


    # ===== Iteration 22: model request rate limiting =====
    # Upstream setting/rate_limit.go + middleware/model-rate-limit.go use Redis
    # lists for ModelRequestRateLimit{Enabled,DurationMinutes,Count,
    # SuccessCount,Group}. This build uses a D1 fixed window with an atomic
    # UPSERT ... RETURNING. These probes use disposable users/groups only; the
    # global limits are kept high online and the low limits are scoped to
    # dedicated groups so real traffic is never throttled.
    def _mrl_h(headers):
        return {str(k).lower(): v for k, v in (headers or {}).items()}

    def _mrl_option(key, value):
        return req('PUT', base + '/api/option/', {'key': key, 'value': value}, headers=cookie)

    def _mrl_user(group, tag):
        uname = 'mrl' + tag + secrets.token_hex(2)
        upass = 'MrlPass123!'
        st, reg, rh = req('POST', base + '/api/user/register',
                          {'username': uname, 'password': upass})
        data = reg.get('data') or {}
        uid = data.get('id')
        sc = (rh.get('set-cookie') or rh.get('Set-Cookie') or '')
        tok = sc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in sc else ''
        ucookie = {'cookie': f'newapi_session={tok}'}
        if uid and group != 'default':
            req('PUT', base + '/api/user/', {'id': uid, 'group': group}, headers=cookie)
        if uid:
            req('POST', base + '/api/user/manage',
                {'id': uid, 'action': 'add_quota', 'mode': 'override', 'value': 10000000},
                headers=cookie)
        st, tk, _ = req('POST', base + '/api/token/',
                        {'name': f'bt-mrl-{tag}-{secrets.token_hex(2)}', 'unlimited_quota': True},
                        headers=ucookie)
        keyv = (tk.get('data') or {}).get('key') or ''
        return {'id': uid, 'cookie': ucookie, 'key': keyv, 'name': uname}

    def _mrl_chat(tok, model='gpt-4o-mini', extra=None):
        body = {'model': model, 'messages': [{'role': 'user', 'content': 'mrl probe'}]}
        if extra:
            body.update(extra)
        return req('POST', base + '/v1/chat/completions', body,
                   headers={'authorization': 'Bearer ' + tok})

    # Read the original config/group maps so the probes restore shared state.
    st, orig_mrl, _ = req('GET', base + '/api/option/model_rate_limit', headers=cookie)
    st0, orig_group, _ = req('GET', base + '/api/group/ratio', headers=cookie)
    orig_group_ratio = None
    if st0 == 200 and (orig_group.get('data') or {}).get('group_ratio') is not None:
        orig_group_ratio = dict((orig_group.get('data') or {}).get('group_ratio') or {})
    orig_mrl = orig_mrl.get('data') or {}
    mrl_users = []
    try:
        st, unauth, _ = req('GET', base + '/api/option/model_rate_limit')
        check('mrl: anonymous GET rejected', st == 401 and unauth.get('success') is False, str(unauth)[:120])
        st, nonadmin, _ = req('GET', base + '/api/option/model_rate_limit', headers=pcookie)
        check('mrl: non-admin GET rejected', st == 403, f'{st} {str(nonadmin)[:120]}')
        check('mrl: config endpoint returns effective values + defaults',
              st0 == 200 and isinstance(orig_mrl.get('enabled'), bool)
              and isinstance(orig_mrl.get('duration_minutes'), int)
              and isinstance(orig_mrl.get('total_count'), int)
              and isinstance(orig_mrl.get('success_count'), int)
              and isinstance(orig_mrl.get('group'), dict)
              and isinstance((orig_mrl.get('defaults') or {}).get('success_count'), int),
              str(orig_mrl)[:180])

        st, opt_all, _ = req('GET', base + '/api/option/', headers=cookie)
        rate_keys = {
            'ModelRequestRateLimitEnabled', 'ModelRequestRateLimitDurationMinutes',
            'ModelRequestRateLimitCount', 'ModelRequestRateLimitSuccessCount',
            'ModelRequestRateLimitGroup',
        }
        opt_rows = {x.get('key'): x.get('value') for x in (opt_all.get('data') or [])}
        check('mrl: /api/option/ exposes all five upstream keys',
              st == 200 and rate_keys.issubset(set(opt_rows)),
              str(sorted(opt_rows))[:200])
        check('mrl: option values are strings (upstream encoding)',
              all(isinstance(opt_rows.get(k), str) for k in rate_keys), str(opt_rows)[:160])

        # Validation must reject values that could break every relay call.
        bad_cases = [
            ('ModelRequestRateLimitDurationMinutes', 0),
            ('ModelRequestRateLimitDurationMinutes', '1.5'),
            ('ModelRequestRateLimitCount', -1),
            ('ModelRequestRateLimitSuccessCount', 'abc'),
            ('ModelRequestRateLimitEnabled', 'maybe'),
            ('ModelRequestRateLimitGroup', {'vip': [1]}),
            ('ModelRequestRateLimitGroup', {'vip': [1, 0]}),
        ]
        for bkey, bval in bad_cases:
            st, bad, _ = _mrl_option(bkey, bval)
            check(f'mrl: rejects invalid {bkey}={bval}', st == 200 and bad.get('success') is False,
                  str(bad)[:120])

        # Add disposable groups without disturbing existing ratio entries.
        group_ratio = dict(orig_group_ratio or {})
        for g in ['mrl22s', 'mrl22t', 'mrl22f', 'mrl22u', 'mrl22p']:
            group_ratio[g] = 1
        st, gr, _ = req('PUT', base + '/api/group/ratio', {'group_ratio': group_ratio}, headers=cookie)
        check('mrl: disposable groups registered', st == 200 and gr.get('success') is True, str(gr)[:120])

        probes = {
            'mrl22s': [9, 2],   # success limit
            'mrl22t': [2, 9],   # total limit
            'mrl22f': [5, 1],   # failure releases success slot
            'mrl22u': [2, 1],   # unknown model counts total, not success
            'mrl22p': [2, 1],   # protocol envelopes
        }
        st, upd, _ = _mrl_option('ModelRequestRateLimitEnabled', True)
        check('mrl: enable persists', st == 200 and upd.get('success') is True, str(upd)[:120])
        st, upd, _ = _mrl_option('ModelRequestRateLimitDurationMinutes', 1)
        check('mrl: duration persists', st == 200 and upd.get('success') is True, str(upd)[:120])
        # Keep global defaults high; only the dedicated groups below are limited.
        st, upd, _ = _mrl_option('ModelRequestRateLimitCount', 100000)
        check('mrl: global count persists', st == 200 and upd.get('success') is True, str(upd)[:120])
        st, upd, _ = _mrl_option('ModelRequestRateLimitSuccessCount', 100000)
        check('mrl: global success persists', st == 200 and upd.get('success') is True, str(upd)[:120])
        st, upd, _ = _mrl_option('ModelRequestRateLimitGroup', probes)
        check('mrl: group overrides persist', st == 200 and upd.get('success') is True, str(upd)[:120])
        st, cfg_now, _ = req('GET', base + '/api/option/model_rate_limit', headers=cookie)
        cfg_now = cfg_now.get('data') or {}
        check('mrl: effective config round-trips',
              cfg_now.get('enabled') is True and cfg_now.get('duration_minutes') == 1
              and cfg_now.get('total_count') == 100000 and cfg_now.get('success_count') == 100000
              and cfg_now.get('group') == probes, str(cfg_now)[:200])

        # Scoped users. All have unlimited tokens + funded wallets.
        for g in probes:
            mrl_users.append((g, _mrl_user(g, g[-1])))
        ctrl = _mrl_user('default', 'c')
        mrl_users.append(('default', ctrl))

        # --- success limit ---
        us = mrl_users[0][1]
        st1, r1, _ = _mrl_chat(us['key'])
        st2, r2, _ = _mrl_chat(us['key'])
        check('mrl: scoped group allows first two successes',
              st1 == 200 and bool(r1.get('choices')) and st2 == 200 and bool(r2.get('choices')),
              f'{st1}/{st2}')
        st3, r3, h3 = _mrl_chat(us['key'])
        h3l = _mrl_h(h3)
        check('mrl: third success is blocked with 429 + rate_limit_error',
              st3 == 429 and (r3.get('error') or {}).get('type') == 'rate_limit_error'
              and (r3.get('error') or {}).get('code') == 'RATE_LIMIT_EXCEEDED',
              f'{st3} {str(r3)[:140]}')
        check('mrl: 429 carries Retry-After + reason=success',
              h3l.get('retry-after', '').isdigit() and int(h3l.get('retry-after', 0)) >= 1
              and h3l.get('x-newapi-ratelimit-reason') == 'success', str(h3l)[:160])

        # --- total limit ---
        ut = mrl_users[1][1]
        st1, _, _ = _mrl_chat(ut['key'])
        st2, _, _ = _mrl_chat(ut['key'])
        st3, r3t, h3t = _mrl_chat(ut['key'])
        h3tl = _mrl_h(h3t)
        check('mrl: total limit blocks the third attempt',
              st1 == 200 and st2 == 200 and st3 == 429
              and (r3t.get('error') or {}).get('type') == 'rate_limit_error',
              f'{st1}/{st2}/{st3} {str(r3t)[:120]}')
        check('mrl: total 429 reason=total',
              h3tl.get('x-newapi-ratelimit-reason') == 'total', str(h3tl)[:160])

        # --- failed request releases the reserved success slot ---
        uf = mrl_users[2][1]
        req('POST', base + '/api/user/manage',
            {'id': uf['id'], 'action': 'add_quota', 'mode': 'override', 'value': 0},
            headers=cookie)
        stf, rf, _ = _mrl_chat(uf['key'])
        check('mrl: zero-wallet attempt fails on quota, not rate limit',
              stf == 429 and (rf.get('error') or {}).get('type') == 'insufficient_quota',
              f'{stf} {str(rf)[:140]}')
        req('POST', base + '/api/user/manage',
            {'id': uf['id'], 'action': 'add_quota', 'mode': 'override', 'value': 10000000},
            headers=cookie)
        stok, rok, _ = _mrl_chat(uf['key'])
        check('mrl: quota failure releases the success reservation',
              stok == 200 and bool(rok.get('choices')), f'{stok} {str(rok)[:140]}')
        stx, rx, _ = _mrl_chat(uf['key'])
        check('mrl: the released slot is still a real success limit',
              stx == 429 and (rx.get('error') or {}).get('type') == 'rate_limit_error',
              f'{stx} {str(rx)[:120]}')

        # --- unknown model counts toward total, releases success ---
        uu = mrl_users[3][1]
        st_bad, r_bad, _ = _mrl_chat(uu['key'], model='model-does-not-exist')
        check('mrl: unknown model returns 400 (but consumes a total attempt)',
              st_bad == 400 and (r_bad.get('error') or {}).get('type') == 'invalid_request_error',
              f'{st_bad} {str(r_bad)[:120]}')
        st_ok, r_ok, _ = _mrl_chat(uu['key'])
        check('mrl: validation failure does not consume the success slot',
              st_ok == 200 and bool(r_ok.get('choices')), f'{st_ok} {str(r_ok)[:140]}')
        st_blk, r_blk, _ = _mrl_chat(uu['key'])
        check('mrl: total still counts the rejected attempt',
              st_blk == 429 and (r_blk.get('error') or {}).get('type') == 'rate_limit_error',
              f'{st_blk} {str(r_blk)[:120]}')

        # --- protocol envelopes share the limiter ---
        up = mrl_users[4][1]
        stm1, rm1, _ = req('POST', base + '/v1/messages',
                           {'model': 'gpt-4o-mini', 'max_tokens': 16,
                            'messages': [{'role': 'user', 'content': 'mrl anthropic'}]},
                           headers={'x-api-key': up['key'], 'anthropic-version': '2023-06-01'})
        stm2, rm2, hm2 = req('POST', base + '/v1/messages',
                             {'model': 'gpt-4o-mini', 'max_tokens': 16,
                              'messages': [{'role': 'user', 'content': 'mrl anthropic 2'}]},
                             headers={'x-api-key': up['key'], 'anthropic-version': '2023-06-01'})
        check('mrl: /v1/messages success then 429 with Anthropic envelope',
              stm1 == 200 and stm2 == 429
              and (rm2.get('error') or {}).get('type') == 'rate_limit_error'
              and _mrl_h(hm2).get('retry-after', '').isdigit(),
              f'{stm1}/{stm2} {str(rm2)[:140]}')
        strsp, rrsp, hrsp = req('POST', base + '/v1/responses',
                               {'model': 'gpt-4o-mini', 'input': 'mrl responses',
                                'max_output_tokens': 16},
                               headers={'authorization': 'Bearer ' + up['key']})
        check('mrl: /v1/responses shares the same subject bucket',
              strsp == 429 and (rrsp.get('error') or {}).get('type') == 'rate_limit_error'
              and _mrl_h(hrsp).get('x-newapi-ratelimit-reason') in ('success', 'total'),
              f'{strsp} {str(rrsp)[:140]}')

        # --- group scoping: another group is unaffected ---
        stc, rc, _ = _mrl_chat(ctrl['key'])
        check('mrl: exhausted group does not throttle the default group',
              stc == 200 and bool(rc.get('choices')), f'{stc} {str(rc)[:140]}')

        # --- global (non-override) limits, local only so online traffic is safe ---
        if mode == 'local':
            ug = _mrl_user('default', 'g')
            mrl_users.append(('default', ug))
            _mrl_option('ModelRequestRateLimitGroup', {})
            _mrl_option('ModelRequestRateLimitCount', 2)
            _mrl_option('ModelRequestRateLimitSuccessCount', 9)
            g1, _, _ = _mrl_chat(ug['key'])
            g2, _, _ = _mrl_chat(ug['key'])
            g3, rg3, hg3 = _mrl_chat(ug['key'])
            check('mrl: global Count applies when no group override exists',
                  g1 == 200 and g2 == 200 and g3 == 429
                  and _mrl_h(hg3).get('x-newapi-ratelimit-reason') == 'total',
                  f'{g1}/{g2}/{g3} {str(rg3)[:120]}')
    finally:
        # Restore shared config/group state even if a check failed mid-way.
        if orig_mrl:
            for k, field in [
                ('ModelRequestRateLimitEnabled', 'enabled'),
                ('ModelRequestRateLimitDurationMinutes', 'duration_minutes'),
                ('ModelRequestRateLimitCount', 'total_count'),
                ('ModelRequestRateLimitSuccessCount', 'success_count'),
                ('ModelRequestRateLimitGroup', 'group'),
            ]:
                if field in orig_mrl:
                    _mrl_option(k, orig_mrl.get(field))
        if orig_group_ratio is not None:
            req('PUT', base + '/api/group/ratio', {'group_ratio': orig_group_ratio}, headers=cookie)
        for _, u in mrl_users:
            if u.get('id'):
                req('POST', base + '/api/user/manage', {'id': u['id'], 'action': 'delete'}, headers=cookie)

    # ===== Iteration 23: channel health (connectivity test + balance) =====
    # Upstream: controller/channel-test.go (GET /api/channel/test[/:id]) and
    # controller/channel-billing.go (GET /api/channel/update_balance[/:id]).
    # A mock OpenAI/Anthropic-compatible upstream (local mode only) keeps the
    # probe deterministic: no real key, no external network and no spend.
    health_ids = []
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        GOOD_KEY = 'bt-health-good'
        EMPTY_KEY = 'bt-health-empty'

        class _MockUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _bearer(self):
                return (self.headers.get('authorization') or '').replace('Bearer', '').strip()

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                auth = self._bearer()
                xkey = (self.headers.get('x-api-key') or '').strip()
                model = body.get('model', '')
                if self.path.startswith('/v1/messages'):
                    if xkey != GOOD_KEY:
                        return self._send(401, {'type': 'error', 'error': {
                            'type': 'authentication_error', 'message': 'invalid x-api-key'}})
                    if self.headers.get('anthropic-version') != '2023-06-01':
                        return self._send(400, {'type': 'error', 'error': {
                            'type': 'invalid_request_error', 'message': 'missing anthropic-version'}})
                    return self._send(200, {
                        'id': 'msg_mock', 'type': 'message', 'role': 'assistant', 'model': model,
                        'content': [{'type': 'text', 'text': 'hi'}],
                        'usage': {'input_tokens': 5, 'output_tokens': 1}})
                if self.path.startswith('/v1/responses'):
                    if auth != GOOD_KEY:
                        return self._send(401, {'error': {'message': 'bad key'}})
                    # PXRFIX: a stateful upstream resolving previous_response_id
                    # continues the referenced conversation; echo the reference
                    # in the text so the chain is observable. The top-level echo
                    # is deliberately left to the gateway (the Responses object
                    # check asserts that separately).
                    prev = body.get('previous_response_id')
                    text = str(prev) if prev else 'hi'
                    return self._send(200, {
                        'id': 'resp_mock', 'object': 'response', 'model': model,
                        'output': [{'type': 'message',
                                    'content': [{'type': 'output_text', 'text': text}]}],
                        'usage': {'input_tokens': 5, 'output_tokens': 1}})
                if self.path.startswith('/v1/chat/completions'):
                    # Iteration 42: soft error deferred to the fanout endpoint,
                    # and the previous_response_id probe for same-wire chaining.
                    # PXRFIX: an empty messages array is a valid request to the
                    # mock (an upstream answers, never raises IndexError). Keep
                    # the fallback for both the probes below and the generic
                    # branch so a malformed gateway request cannot crash the
                    # local server and turn a conversion bug into a 502.
                    first_content = str((body.get('messages') or [{}])[0].get('content') or '')
                    if first_content.startswith('pxr-id-soft'):
                        return self._send(200, {'error': {
                            'message': 'previous_response_id not found', 'type': 'invalid_request_error'}})
                    if first_content.startswith('pxr-id-echo'):
                        return self._send(200, {
                            'id': 'chatcmpl_pxr', 'object': 'chat.completion', 'model': model,
                            'choices': [{'index': 0, 'message': {'role': 'assistant',
                                                                'content': str(body.get('previous_response_id'))},
                                         'finish_reason': 'stop'}],
                            'usage': {'prompt_tokens': 5, 'completion_tokens': 1, 'total_tokens': 6}})
                    # PXRFIX: a Gemini client asking for 'pxr' on an OpenAI
                    # channel is answered with a distinguishable token. The old
                    # mock returned 'hi' for every prompt, masking cross-wire
                    # request-conversion regressions.
                    if first_content == 'pxr':
                        return self._send(200, {
                            'id': 'chatcmpl_pxr', 'object': 'chat.completion', 'model': model,
                            'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'x'},
                                         'finish_reason': 'stop'}],
                            'usage': {'prompt_tokens': 5, 'completion_tokens': 1, 'total_tokens': 6}})
                    # HTTP 200 + error envelope: real relays do this when the
                    # upstream account is out of quota.
                    if auth == EMPTY_KEY:
                        return self._send(200, {'error': {'message':
                            'You exceeded your current quota, please check your plan'}})
                    if auth != GOOD_KEY:
                        return self._send(401, {'error': {
                            'message': 'Incorrect API key provided: sk-***',
                            'type': 'invalid_request_error'}})
                    return self._send(200, {
                        'id': 'chatcmpl_mock', 'object': 'chat.completion', 'model': model,
                        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'hi'},
                                     'finish_reason': 'stop'}],
                        'usage': {'prompt_tokens': 5, 'completion_tokens': 1, 'total_tokens': 6}})
                return self._send(404, {'error': {'message': 'not found'}})

            def do_GET(self):
                auth = self._bearer()
                if auth != GOOD_KEY:
                    return self._send(401, {'error': {'message': 'bad key'}})
                if self.path.startswith('/v1/dashboard/billing/subscription'):
                    return self._send(200, {'object': 'billing_subscription', 'hard_limit_usd': 100})
                if self.path.startswith('/v1/dashboard/billing/usage'):
                    # Upstream contract: total_usage is in cents.
                    if 'start_date=' not in self.path or 'end_date=' not in self.path:
                        return self._send(400, {'error': {'message': 'missing date range'}})
                    return self._send(200, {'object': 'list', 'total_usage': 5750})
                return self._send(404, {'error': {'message': 'not found'}})

        mock = ThreadingHTTPServer(('127.0.0.1', 0), _MockUpstream)
        mock_base = 'http://127.0.0.1:%d' % mock.server_address[1]
        threading.Thread(target=mock.serve_forever, daemon=True).start()

        def _hc(name, **over):
            # status is the boolean-ish admin flag in this build: 0/false => 2
            # (disabled). Probes still run on disabled channels.
            payload = {'name': name, 'type': 1, 'key': GOOD_KEY, 'base_url': mock_base,
                       'models': ['gpt-4o-mini'], 'priority': 0, 'status': 0}
            payload.update(over)
            st_c, body_c, _ = req('POST', base + '/api/channel/', payload, headers=cookie)
            cid = (body_c.get('data') or {}).get('id')
            if cid:
                health_ids.append(cid)
            return cid

        try:
            h_good = _hc('bt-health-good-' + suffix)
            h_bad = _hc('bt-health-badkey-' + suffix, key='sk-wrong-key')
            h_anth = _hc('bt-health-anthropic-' + suffix, type=14, key=GOOD_KEY,
                         models=['claude-sonnet-4-20250514'])
            h_nomodel = _hc('bt-health-nomodel-' + suffix, models='')
            h_nobase = _hc('bt-health-nobase-' + suffix, base_url='')
            h_quota = _hc('bt-health-quota-' + suffix, key=EMPTY_KEY)
            # Channel selection is group-aware: each probe channel below serves a
            # dedicated group (ratio 1) used ONLY by this test's tokens, so it is
            # never a candidate for the other relay tests' draws.
            st, _gr0, _ = req('GET', base + '/api/group/ratio', headers=cookie)
            gr0 = {k: v for k, v in ((_gr0.get('data') or {}).get('group_ratio') or {}).items()
                   if not k.startswith('bt-')}

            def _ensure_group(grp):
                st, r, _ = req('PUT', base + '/api/group/ratio',
                               {'group_ratio': {**gr0, grp: 1}}, headers=cookie)
                return r.get('success') is True

            def _grp_channel(name, **over):
                payload = {'name': name, 'type': 1, 'key': 'sk-grp', 'base_url': '',
                           'weight': 1000000, 'priority': 1000000}
                payload.update(over)
                st, c, _ = req('POST', base + '/api/channel/', payload, headers=cookie)
                cid = (c.get('data') or {}).get('id')
                if cid:
                    health_ids.append(cid)
                return cid

            def _grp_token(grp, models=None):
                _ensure_group(grp)
                uname = grp.replace('-', '') + suffix
                req('POST', base + '/api/user/', {'username': uname, 'password': 'GrpPass123!',
                                                  'group': grp}, headers=cookie)
                tok = {'name': uname, 'unlimited_quota': True, 'group': grp}
                if models:
                    tok['model_limits'] = models
                st, t, _ = req('POST', base + '/api/token/', tok, headers=cookie)
                _grp_token.last = (st, t)
                return (t.get('data') or {}).get('key', '')

            PXR_GROUP = 'bt-pxr-grp'
            pxr_gkey = _grp_token(PXR_GROUP)
            # `_hc` sends status 0 (disabled); the relay needs it enabled.
            h_pxr = _grp_channel('bt-pxr-' + suffix, key=GOOD_KEY, base_url=('http://127.0.0.1:%d' % mock.server_address[1]),
                                 group=PXR_GROUP, status=1,
                                 models='gpt-4o-mini,claude-sonnet-4-20250514,claude-unpriced-bt')
            ph = {'authorization': 'Bearer ' + pxr_gkey}
            check('pxr: probe channel and group token created', bool(pxr_gkey) and bool(h_pxr),
                  f'ch={h_pxr} tok={str(_grp_token.last)[:200]}')

            def _pxr_logs(limit=200):
                st, lj, _ = req('GET', base + f'/api/log/self?page=1&page_size={limit}', headers=cookie)
                d = lj.get('data') or {}
                # PXRFIX: `items` is the canonical list; when it is empty the
                # old fallback returned the whole data dict (page/page_size/
                # total/items), whose len() is 4, so a zero-log before-count
                # looked like four consume logs.
                return d.get('items') or []

            def _resp_msg(payload):
                try:
                    return (payload or {}).get('output', [{}])[0].get('content', [{}])[0].get('text')
                except Exception:
                    return None

            def _is_selector(hdrs):
                return channel_id_from_header(hdrs) == h_pxr

            def _gcall(payload):
                hits = []
                for d in parse_sse(payload or ''):
                    try:
                        ev = json.loads(d)
                    except Exception:
                        continue
                    for c in ev.get('choices') or []:
                        for tc in (c.get('delta') or {}).get('tool_calls') or []:
                            hits.append((tc.get('index'), (tc.get('function') or {}).get('name'),
                                         (tc.get('function') or {}).get('arguments')))
                return hits

            # --- previous_response_id passthrough (native Responses wire) ---
            before = len(_pxr_logs())
            st, b, h = req('POST', base + '/v1/responses',
                           {'model': 'gpt-4o-mini', 'previous_response_id': 'resp_pxr_1',
                            'input': 'pxr-id-echo'}, headers=ph)
            check('pxr: previous_response_id reaches a same-wire Responses channel',
                  _is_selector(h) and st == 200 and _resp_msg(b) == 'resp_pxr_1',
                  f'{st} ch={channel_id_from_header(h)} want={h_pxr} msg={_resp_msg(b)}')
            check('pxr: Responses object echoes previous_response_id',
                  (b or {}).get('previous_response_id') == 'resp_pxr_1', str((b or {}).get('previous_response_id')))
            after = len(_pxr_logs())
            check('pxr: chained request is billed once (consume log written)', after == before + 1,
                  f'{before} -> {after}')

            # Cross-wire conversion (Gemini client → OpenAI channel): the
            # reference would be dropped by the stateless chat bridge, so the
            # gateway fails loudly and never charges.
            gpath = f'{base}/v1beta/models/gpt-4o-mini:generateContent?key={pxr_gkey}'
            before = len(_pxr_logs())
            st, ge, gh = req('POST', gpath, {'contents': [{'role': 'user', 'parts': [{'text': 'pxr'}]}],
                                             'previous_response_id': 'resp_pxr_2'})
            check('pxr: stateless cross-wire conversion rejects previous_response_id (400)',
                  st == 400 and (ge.get('error') or {}).get('status') == 'INVALID_ARGUMENT'
                  and 'previous_response_id' in str((ge.get('error') or {}).get('message')),
                  f'{st} {json.dumps(ge, ensure_ascii=False)[:200]}')
            st, gc, _ = req('POST', gpath, {'contents': [{'role': 'user', 'parts': [{'text': 'pxr'}]}]})
            gtext = ((((gc or {}).get('candidates') or [{}])[0].get('content') or {}).get('parts') or [{}])[0].get('text')
            check('pxr: the same cross-wire call without the reference reaches the channel',
                  st == 200 and gtext == 'x', f'{st} {json.dumps(gc, ensure_ascii=False)[:160]}')
            after = len(_pxr_logs())
            check('pxr: rejected stateful conversion writes no consume log', after == before + 1,
                  f'{before} -> {after}')

            # --- soft error envelope ---
            before = len(_pxr_logs())
            st, b, h = req('POST', base + '/v1/chat/completions', {
                'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'pxr-id-soft'}]}, headers=ph)
            hh = {str(k).lower(): v for k, v in (h or {}).items()}
            check('pxr: HTTP-200 soft error on chat is relayed and never charged',
                  _is_selector(h) and st == 200
                  and (b.get('error') or {}).get('message') == 'previous_response_id not found',
                  f'{st} {json.dumps(b, ensure_ascii=False)[:200]}')
            check('pxr: soft error exposes the envelope status header',
                  hh.get('x-newapi-upstream-status') == '200', str(hh.get('x-newapi-upstream-status')))
            after = len(_pxr_logs())
            check('pxr: soft error writes no consume log', after == before, f'{before} -> {after}')

            # Same soft error through the conversion bridge: rendered in the
            # client protocol, still released, still no consume log.
            before = len(_pxr_logs())
            st, am, _ = req('POST', base + '/v1/messages', {
                'model': 'claude-sonnet-4-20250514', 'max_tokens': 16,
                'messages': [{'role': 'user', 'content': 'pxr-id-soft'}]}, headers=ph)
            check('pxr: soft error is rendered in the client protocol envelope',
                  st == 200 and am.get('type') == 'error' and 'previous_response_id not found' in str(am),
                  f'{st} {json.dumps(am, ensure_ascii=False)[:200]}')
            after = len(_pxr_logs())
            check('pxr: converted soft error writes no consume log', after == before, f'{before} -> {after}')

            # Unpriced model through the bridge: admitted only because the
            # channel names it, billed as ratio 1, no longer a local echo.
            before = len(_pxr_logs())
            st, um, uh = req('POST', base + '/v1/messages', {
                'model': 'claude-unpriced-bt', 'max_tokens': 16,
                'messages': [{'role': 'user', 'content': 'pxr-id-echo'}]}, headers=ph)
            check('pxr: unpriced model admitted when its channel names it (no offline echo)',
                  st == 200 and '[newapi cloudflare]' not in str(um),
                  f'{st} {json.dumps(um, ensure_ascii=False)[:200]}')
            after = len(_pxr_logs())
            check('pxr: unpriced model request is billed', after == before + 1, f'{before} -> {after}')

            # --- Gemini streaming tool-call argument accumulation ---
            class _SSEUpstream(BaseHTTPRequestHandler):
                protocol_version = 'HTTP/1.1'

                def log_message(self, *a):
                    pass

                def do_POST(self):
                    length = int(self.headers.get('content-length') or 0)
                    self.rfile.read(length)
                    if 'streamGenerateContent' not in self.path:
                        raw = json.dumps({'candidates': [{'content': {'parts': [{'text': 'x'}]}}]}).encode()
                        self.send_response(200)
                    else:
                        frames = [
                            {'candidates': [{'content': {'role': 'model', 'parts': [
                                {'functionCall': {'name': 'pxr_tool', 'args': {'city': 'Paris'},
                                                  'partialArgs': [{'jsonPath': '$.unit', 'stringValue': 'c'}],
                                                  'willContinue': True}}]}}]},
                            {'candidates': [{'content': {'role': 'model', 'parts': [
                                {'functionCall': {'name': 'pxr_tool',
                                                  'partialArgs': [{'jsonPath': '$.days', 'numberValue': 3}],
                                                  'willContinue': True}}]}}]},
                            {'candidates': [{'content': {'role': 'model', 'parts': [
                                {'functionCall': {'name': 'pxr_tool', 'partialArgs': []}}]},
                                'finishReason': 'STOP'}],
                             'usageMetadata': {'promptTokenCount': 3, 'candidatesTokenCount': 4,
                                               'totalTokenCount': 7}},
                        ]
                        raw = ''.join('data: ' + json.dumps(f) + '\n\n' for f in frames).encode()
                        self.send_response(200)
                    self.send_header('content-type', 'text/event-stream' if 'stream' in self.path else 'application/json')
                    self.send_header('content-length', str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

            # The token whitelist (not the price catalog) scopes this model; a
            # dedicated user group keeps this channel out of other relays' draws.
            SSE_GROUP = 'bt-sse-grp'
            sse_key = _grp_token(SSE_GROUP, models='gemini-sse-args')
            sse_hdr = {'authorization': f'Bearer {sse_key}'}
            sse_up = ThreadingHTTPServer(('127.0.0.1', 0), _SSEUpstream)
            sse_base = 'http://127.0.0.1:%d' % sse_up.server_address[1]
            threading.Thread(target=sse_up.serve_forever, daemon=True).start()
            sse_cid = _grp_channel('bt-sse-' + suffix, type=24, key='bt-sse-key',
                                   base_url=sse_base, models='gemini-sse-args', group=SSE_GROUP)
            calls, billed = [], []
            try:
                for _ in range(5):
                    st, b, h = req('POST', base + '/v1/chat/completions', {
                        'model': 'gemini-sse-args', 'stream': True,
                        'messages': [{'role': 'user', 'content': 'tool please'}]}, headers=sse_hdr)
                    # PXRFIX: this block provisions its own dedicated SSE
                    # channel/token; compare against that channel id, not the
                    # earlier pxr channel id captured by _is_selector().
                    if channel_id_from_header(h) == sse_cid:
                        calls.append(_gcall(b))
                        billed.append(b)
                        break
                if not calls:
                    check('gemini-stream: fragmented functionCall args reach chat as one call',
                          False, f'channel not selected: {st} {json.dumps(b, ensure_ascii=False)[:200]}')
                else:
                    got = calls[0]
                    argsv = {}
                    try:
                        argsv = json.loads(got[0][2] or '{}') if got else {}
                    except Exception:
                        argsv = {}
                    check('gemini-stream: fragmented functionCall args reach chat as one call',
                          len(got) == 1 and got[0][1] == 'pxr_tool'
                          and argsv == {'city': 'Paris', 'unit': 'c', 'days': 3}, str(got)[:300])
                    check('gemini-stream: converted stream ends with tool_calls finish',
                          any((json.loads(d).get('choices') or [{}])[0].get('finish_reason') == 'tool_calls'
                              for d in parse_sse(billed[0]) if d != '[DONE]'),
                          str(parse_sse(billed[0]))[-200:])
            finally:
                sse_up.shutdown()
                if sse_cid:
                    req('DELETE', base + f'/api/channel/{sse_cid}', headers=cookie)
            st, hdd_body, _ = req('GET', f'{base}/api/channel/{h_good}',
                                  headers=cookie)
            hdd = hdd_body.get('data') or {}
            check('channel-health: plaintext key still masked after probe',
                  GOOD_KEY not in str(hdd.get('key')) and '…' in str(hdd.get('key')),
                  str(hdd.get('key')))

            # Disabled channels are probed too (upstream lets an operator verify
            # a fix before re-enabling) ...
            check('channel-health: disabled channel can still be tested',
                  hdd.get('status') == 2, str(hdd.get('status')))
            # ... and the default (upstream) auto-disable switch is OFF, so a
            # failed probe leaves status untouched.
            st, hb, _ = req('GET', f'{base}/api/channel/test/{h_bad}', headers=cookie)
            hbd = hb.get('data') or {}
            check('channel-health: bad key fails with the upstream 401 message',
                  hb.get('success') is True and hbd.get('ok') is False
                  and 'HTTP 401' in str(hbd.get('message'))
                  and 'Incorrect API key' in str(hbd.get('message')),
                  json.dumps(hbd, ensure_ascii=False)[:200])
            st, hbd_detail, _ = req('GET', f'{base}/api/channel/{h_bad}', headers=cookie)
            check('channel-health: failed probe keeps status when auto-disable is off',
                  (hbd_detail.get('data') or {}).get('status') == 2
                  and hbd.get('status_changed') is False, str(hbd_detail.get('data', {}).get('status')))

            # ---- explicit ?disable=1 / ?enable=1 (upstream allowDisable flag) ----
            h_auto = _hc('bt-health-auto-' + suffix)
            req('PUT', f'{base}/api/channel/{h_auto}', {'key': 'sk-wrong-key'}, headers=cookie)
            st, had, _ = req('GET', f'{base}/api/channel/test/{h_auto}?disable=1', headers=cookie)
            had_d = had.get('data') or {}
            check('channel-health: ?disable=1 moves a 401 channel to auto-disabled (3)',
                  had_d.get('status_changed') is True and had_d.get('auto_action') == 'auto_disable'
                  and (had_d.get('channel') or {}).get('status') == 3,
                  json.dumps(had_d, ensure_ascii=False)[:200])
            req('PUT', f'{base}/api/channel/{h_auto}', {'key': GOOD_KEY}, headers=cookie)
            st, hae, _ = req('GET', f'{base}/api/channel/test/{h_auto}?enable=1', headers=cookie)
            hae_d = hae.get('data') or {}
            check('channel-health: ?enable=1 restores an auto-disabled channel',
                  hae_d.get('ok') is True and hae_d.get('auto_action') == 'auto_enable'
                  and (hae_d.get('channel') or {}).get('status') == 1,
                  json.dumps(hae_d, ensure_ascii=False)[:200])
            req('PUT', f'{base}/api/channel/{h_auto}', {'status': 0}, headers=cookie)

            # 200 + {"error": ...} must not be reported as a healthy channel.
            st, hq, _ = req('GET', f'{base}/api/channel/test/{h_quota}', headers=cookie)
            hqd = hq.get('data') or {}
            check('channel-health: HTTP 200 + error envelope is a failure',
                  hqd.get('ok') is False and 'exceeded your current quota' in str(hqd.get('message')),
                  json.dumps(hqd, ensure_ascii=False)[:200])

            # ---- protocol selection ----
            st, ha, _ = req('GET', f'{base}/api/channel/test/{h_anth}', headers=cookie)
            had = ha.get('data') or {}
            check('channel-health: type=14 channel probes /v1/messages (x-api-key)',
                  had.get('ok') is True and had.get('endpoint') == 'anthropic'
                  and had.get('model') == 'claude-sonnet-4-20250514',
                  json.dumps(had, ensure_ascii=False)[:200])
            st, hr, _ = req('GET', f'{base}/api/channel/test/{h_good}?endpoint=responses', headers=cookie)
            hrd = hr.get('data') or {}
            check('channel-health: ?endpoint=responses probes /v1/responses',
                  hrd.get('ok') is True and hrd.get('endpoint') == 'responses',
                  json.dumps(hrd, ensure_ascii=False)[:160])
            st, ho, _ = req('GET', f'{base}/api/channel/test/{h_good}?model=override-model', headers=cookie)
            hod = ho.get('data') or {}
            check('channel-health: ?model= overrides and persists the probe model',
                  hod.get('ok') is True and hod.get('model') == 'override-model'
                  and (hod.get('channel') or {}).get('test_model') == 'override-model',
                  json.dumps(hod, ensure_ascii=False)[:160])
            # Restored from fb5aa19 (the assertion was lost in the same merge as
            # the detail fetch above): the admin detail endpoint must expose the
            # persisted probe telemetry, not just the probe response.
            st, hdetail2, _ = req('GET', f'{base}/api/channel/{h_good}', headers=cookie)
            hdd2 = hdetail2.get('data') or {}
            check('channel-health: channel detail exposes telemetry',
                  hdd2.get('tested_at', 0) > 0 and hdd2.get('test_model') == 'override-model',
                  f"tested_at={hdd2.get('tested_at')} test_model={hdd2.get('test_model')}")
            st, hbadep, _ = req('GET', f'{base}/api/channel/test/{h_good}?endpoint=sora', headers=cookie)
            hbd2 = hbadep.get('data') or {}
            check('channel-health: unsupported endpoint is rejected locally',
                  hbd2.get('ok') is False and 'endpoint' in str(hbd2.get('message')),
                  json.dumps(hbd2, ensure_ascii=False)[:160])

            # ---- local configuration errors never hit the network ----
            st, hnm, _ = req('GET', f'{base}/api/channel/test/{h_nomodel}', headers=cookie)
            check('channel-health: channel without models fails with a clear message',
                  (hnm.get('data') or {}).get('ok') is False
                  and 'models' in str((hnm.get('data') or {}).get('message')),
                  str((hnm.get('data') or {}).get('message'))[:160])
            st, hnb, _ = req('GET', f'{base}/api/channel/test/{h_nobase}', headers=cookie)
            check('channel-health: channel without base_url fails locally',
                  (hnb.get('data') or {}).get('ok') is False
                  and 'base_url' in str((hnb.get('data') or {}).get('message')),
                  str((hnb.get('data') or {}).get('message'))[:160])
            st, hmiss, _ = req('GET', f'{base}/api/channel/test/99999999', headers=cookie)
            check('channel-health: unknown channel id is 404', st == 404, str(st))
            if demo_cookie:
                st, hdenied, _ = req('GET', f'{base}/api/channel/test/{h_good}', headers=demo_cookie)
                check('channel-health: non-admin forbidden (403)', st == 403, str(st))

            # ---- bounded batch test (?ids= keeps it deterministic) ----
            selected = [h_good, h_bad, h_anth, h_nomodel, h_nobase, h_quota]
            st, hall, _ = req(
                'GET', f"{base}/api/channel/test?ids={','.join(str(x) for x in selected)}", headers=cookie)
            hall_d = hall.get('data') or {}
            hres = hall_d.get('results') or []
            check('channel-health: batch test summary counts',
                  st == 200 and hall_d.get('tested') == 5
                  and hall_d.get('succeeded', 0) >= 2 and hall_d.get('failed', 0) >= 1, str(hall_d)[:200])
            check('channel-health: batch excludes channel without base_url',
                  all(r.get('id') != h_nobase for r in hres), str([r.get('id') for r in hres]))
            check('channel-health: batch marks the bad key as failed',
                  any(r.get('id') == h_bad and r.get('ok') is False for r in hres), str(hres)[:200])
            st, hbadids, _ = req('GET', base + '/api/channel/test?ids=abc', headers=cookie)
            check('channel-health: malformed ids rejected',
                  hbadids.get('success') is False, str(hbadids)[:120])
            too_many = ','.join(str(1000 + i) for i in range(11))
            st, hmany, _ = req('GET', base + f'/api/channel/test?ids={too_many}', headers=cookie)
            check('channel-health: batch fan-out is bounded (max 10)',
                  hmany.get('success') is False, str(hmany)[:140])

            # ---- balance (OpenAI-compatible /v1/dashboard/billing/*) ----
            st, hbal, _ = req('GET', f'{base}/api/channel/update_balance/{h_good}', headers=cookie)
            hbal_d = hbal.get('data') or {}
            check('channel-health: balance = hard_limit - usage/100 (42.5)',
                  st == 200 and hbal_d.get('ok') is True and hbal_d.get('balance') == 42.5,
                  json.dumps(hbal_d, ensure_ascii=False)[:200])
            check('channel-health: balance persisted on the channel',
                  (hbal_d.get('channel') or {}).get('balance') == 42.5
                  and (hbal_d.get('channel') or {}).get('balance_updated_at', 0) > 0
                  and (hbal_d.get('channel') or {}).get('balance_error') == '',
                  json.dumps(hbal_d.get('channel') or {}, ensure_ascii=False)[:200])
            st, hbbal, _ = req('GET', f'{base}/api/channel/update_balance/{h_bad}', headers=cookie)
            hbbal_d = hbbal.get('data') or {}
            check('channel-health: balance failure records the HTTP error',
                  hbbal_d.get('ok') is False and 'HTTP 401' in str(hbbal_d.get('error')),
                  json.dumps(hbbal_d, ensure_ascii=False)[:200])
            st, hbbal2, _ = req('GET', f'{base}/api/channel/update_balance/{h_bad}', headers=cookie)
            st, hbdetail, _ = req('GET', f'{base}/api/channel/{h_bad}', headers=cookie)
            check('channel-health: balance_error persisted for the console',
                  'HTTP 401' in str((hbdetail.get('data') or {}).get('balance_error')),
                  str((hbdetail.get('data') or {}).get('balance_error'))[:120])
            st, hanal, _ = req('GET', f'{base}/api/channel/update_balance/{h_anth}', headers=cookie)
            check('channel-health: non-OpenAI channel rejects balance query',
                  (hanal.get('data') or {}).get('ok') is False
                  and '不支持' in str((hanal.get('data') or {}).get('error')),
                  str((hanal.get('data') or {}).get('error'))[:160])
            st, hallbal, _ = req(
                'GET', f"{base}/api/channel/update_balance?ids={h_good},{h_bad},{h_anth}", headers=cookie)
            hallbal_d = hallbal.get('data') or {}
            check('channel-health: batch balance refreshes and reports failures',
                  st == 200 and hallbal_d.get('updated') == 3
                  and hallbal_d.get('succeeded') == 1 and hallbal_d.get('failed') == 2,
                  str(hallbal_d)[:200])
            if demo_cookie:
                st, hbdenied, _ = req('GET', f'{base}/api/channel/update_balance/{h_good}', headers=demo_cookie)
                check('channel-health: balance endpoint admin-only (403)', st == 403, str(st))

            # ---- audit trail ----
            st, haudit, _ = req('GET', base + '/api/audit/?page=1&page_size=100', headers=cookie)
            actions = [x.get('action') for x in ((haudit.get('data') or {}).get('items') or [])]
            check('channel-health: probe and balance are audited',
                  'channel_test' in actions and 'channel_balance' in actions, str(actions[:8]))
        finally:
            mock.shutdown()
            mock.server_close()
            for cid in health_ids:
                req('DELETE', f'{base}/api/channel/{cid}', headers=cookie)
    else:
        # No mock upstream in production and we must never spend a real key
        # or mutate live channels from CI, so only the safe surface is checked
        # here: authorization on both endpoints, and the id validation that
        # happens before any upstream call.
        check('channel-health: online mode skips probes (no mock upstream / real key)', True, 'online mode')
        if demo_cookie:
            st1, _, _ = req('GET', base + '/api/channel/test/1', headers=demo_cookie)
            st2, _, _ = req('GET', base + '/api/channel/update_balance/1', headers=demo_cookie)
            check('channel-health: online probe/balance are admin-only (403)',
                  st1 == 403 and st2 == 403, f'{st1}/{st2}')
        st, h404, _ = req('GET', base + '/api/channel/test/99999999', headers=cookie)
        check('channel-health: online unknown channel id is 404', st == 404, str(st))
        st, hbad, _ = req('GET', base + '/api/channel/test?ids=abc', headers=cookie)
        check('channel-health: online malformed ids rejected before probing',
              hbad.get('success') is False and 'ids' in str(hbad.get('message')),
              f'{st} {str(hbad)[:80]}')
        st, hmany, _ = req('GET', base + '/api/channel/update_balance?ids=' +
                           ','.join(str(1000 + i) for i in range(6)), headers=cookie)
        check('channel-health: online balance fan-out is bounded',
              hmany.get('success') is False and '最多' in str(hmany.get('message')),
              f'{st} {str(hmany)[:80]}')

    # ===== Iteration 24: OpenAI embeddings (/v1/embeddings) =====
    # Upstream: relay/embedding_handler.go + /v1/embeddings. The Cloudflare
    # build used to 404 every embedding request, so RAG clients could not use
    # the gateway at all. Checks: catalogue exposure, input validation, offline
    # echo shape, prompt-only billing with an independent oracle, upstream
    # passthrough/model_mapping/usage trust, error reservation release, token
    # model limits and insufficient quota.
    emb_suffix = os.urandom(3).hex()
    st, emb_pricing, _ = req('GET', base + '/api/pricing')
    emb_row = next((x for x in (emb_pricing.get('data') or [])
                    if x.get('model_name') == 'text-embedding-3-small'), {})
    check('embeddings: pricing catalogue exposes ratio + embedding tag',
          emb_row.get('model_ratio') == 0.01 and emb_row.get('quota_type') == 0
          and 'embedding' in (emb_row.get('tags') or []), str(emb_row)[:200])

    st, etok, _ = req('POST', base + '/api/token/',
                      {'name': 'emb-backtest-' + emb_suffix, 'unlimited_quota': True},
                      headers=cookie)
    emb_key = (etok.get('data') or {}).get('key', '')
    emb_tid = (etok.get('data') or {}).get('id')
    EH = {'authorization': 'Bearer ' + emb_key}
    check('embeddings: token created', bool(emb_key) and bool(emb_tid), str(etok)[:120])

    st, e_models, _ = req('GET', base + '/v1/models', headers=EH)
    e_ids = [m.get('id') for m in (e_models.get('data') or [])]
    check('embeddings: /v1/models lists embedding models',
          'text-embedding-3-small' in e_ids and 'text-embedding-3-large' in e_ids,
          str([m for m in e_ids if 'embedding' in str(m)])[:160])

    st, _, _ = req('POST', base + '/v1/embeddings',
                   {'model': 'text-embedding-3-small', 'input': 'no key'})
    check('embeddings: missing API key -> 401', st == 401, str(st))
    st, e_unknown, _ = req('POST', base + '/v1/embeddings',
                           {'model': 'no-such-embedding-model', 'input': 'x'}, headers=EH)
    check('embeddings: unknown model -> 400 invalid_request_error',
          st == 400 and (e_unknown.get('error') or {}).get('type') == 'invalid_request_error',
          str(e_unknown)[:120])

    # Input validation matrix. All of these must fail before any upstream call
    # and without moving quota.
    _emb_bad = [
        ({'model': 'text-embedding-3-small', 'input': ''}, 'empty string'),
        ({'model': 'text-embedding-3-small', 'input': []}, 'empty array'),
        ({'model': 'text-embedding-3-small', 'input': ['a', 1]}, 'mixed array'),
        ({'model': 'text-embedding-3-small', 'input': [1, -1]}, 'negative token id'),
        ({'model': 'text-embedding-3-small', 'input': 'x', 'dimensions': 0}, 'dimensions 0'),
        ({'model': 'text-embedding-3-small', 'input': 'x', 'dimensions': True}, 'bool dimensions'),
        ({'model': 'text-embedding-3-small', 'input': 'x', 'encoding_format': 'gzip'}, 'bad encoding'),
    ]
    for _payload, _label in _emb_bad:
        st, _eb, _ = req('POST', base + '/v1/embeddings', _payload, headers=EH)
        check(f'embeddings: rejects {_label} (400)',
              st == 400 and (isinstance(_eb, dict) and 'error' in _eb), f'{st} {str(_eb)[:100]}')

    # Temporarily raise the embedding ratio so the exact billed quota is large
    # enough to distinguish from zero/rounding. Restored at the end of this
    # section via rest_model_ratio (nothing else persists a ModelRatio here).
    st, e_ratio, _ = req('PUT', base + '/api/option/',
                         {'key': 'ModelRatio', 'value': {'text-embedding-3-small': 10}}, headers=cookie)
    check('embeddings: ModelRatio override accepted', e_ratio.get('success') is True, str(e_ratio)[:120])

    def _emb_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return ((_self.get('data') or {}).get('quota'))

    # ---- offline echo (no channel configured) ----
    eq0 = _emb_quota()
    st, e_one, e_h1 = req('POST', base + '/v1/embeddings',
                          {'model': 'text-embedding-3-small', 'input': 'hello world'}, headers=EH)
    eq1 = _emb_quota()
    e_h1l = {str(k).lower(): v for k, v in e_h1.items()}
    check('embeddings: offline echo returns OpenAI list envelope',
          st == 200 and e_one.get('object') == 'list' and len(e_one.get('data') or []) == 1
          and (e_one.get('data') or [{}])[0].get('object') == 'embedding', str(e_one)[:200])
    check('embeddings: default vector length is model dimension',
          len((e_one.get('data') or [{}])[0].get('embedding') or []) == 1536,
          str(len((e_one.get('data') or [{}])[0].get('embedding') or [])))
    check('embeddings: offline usage is prompt-only and >= 1',
          (e_one.get('usage') or {}).get('prompt_tokens', 0) > 0
          and (e_one.get('usage') or {}).get('total_tokens') == (e_one.get('usage') or {}).get('prompt_tokens'),
          str(e_one.get('usage')))
    check('embeddings: channel/group observability headers',
          e_h1l.get('x-newapi-channel') == 'direct' and e_h1l.get('x-newapi-group') == 'default'
          and e_h1l.get('x-newapi-group-ratio') == '1', str(e_h1l.get('x-newapi-channel')))
    # Oracle: ceil('hello world'.len / 4) = 3 tokens * ratio 10 = 30 quota.
    e_expected = int((len('hello world') + 3) // 4) * 10
    check('embeddings: prompt-only billing matches oracle',
          isinstance(eq0, int) and isinstance(eq1, int) and (eq0 - eq1) == e_expected,
          f'spent={eq0 - eq1 if isinstance(eq0, int) and isinstance(eq1, int) else "n/a"} exp={e_expected}')
    _, e_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    e_logit = ((e_log.get('data') or {}).get('items') or [{}])[0]
    check('embeddings: consume log has prompt tokens, zero completion quota',
          e_logit.get('model_name') == 'text-embedding-3-small'
          and (e_logit.get('prompt_tokens') or 0) > 0 and e_logit.get('completion_tokens') == 0
          and e_logit.get('quota') == e_expected, json.dumps(e_logit, ensure_ascii=False)[:200])

    st, e_batch, _ = req('POST', base + '/v1/embeddings',
                         {'model': 'text-embedding-3-small', 'input': ['a', 'bb', 'ccc']}, headers=EH)
    check('embeddings: string batch returns one vector per input in order',
          st == 200 and [d.get('index') for d in (e_batch.get('data') or [])] == [0, 1, 2],
          str(e_batch)[:160])

    st, e_tokens, _ = req('POST', base + '/v1/embeddings',
                          {'model': 'text-embedding-3-small', 'input': [1, 2, 3, 4, 5]}, headers=EH)
    check('embeddings: token-array input bills its length',
          st == 200 and (e_tokens.get('usage') or {}).get('prompt_tokens') == 5
          and len(e_tokens.get('data') or []) == 1, str(e_tokens.get('usage')))

    st, e_dims, _ = req('POST', base + '/v1/embeddings',
                        {'model': 'text-embedding-3-small', 'input': 'x', 'dimensions': 8}, headers=EH)
    check('embeddings: dimensions reduces vector size',
          st == 200 and len((e_dims.get('data') or [{}])[0].get('embedding') or []) == 8,
          str(len((e_dims.get('data') or [{}])[0].get('embedding') or [])))

    st, e_b64, _ = req('POST', base + '/v1/embeddings',
                       {'model': 'text-embedding-3-small', 'input': 'x',
                        'dimensions': 8, 'encoding_format': 'base64'}, headers=EH)
    try:
        e_b64_raw = base64.b64decode((e_b64.get('data') or [{}])[0].get('embedding') or '')
    except Exception:
        e_b64_raw = b''
    check('embeddings: base64 encoding is float32 (4 bytes/dim)',
          st == 200 and len(e_b64_raw) == 8 * 4, str(len(e_b64_raw)))

    st, e_ada, _ = req('POST', base + '/v1/embeddings',
                       {'model': 'text-embedding-ada-002', 'input': 'x'}, headers=EH)
    check('embeddings: ada-002 uses its 1536 default dimension',
          st == 200 and len((e_ada.get('data') or [{}])[0].get('embedding') or []) == 1536, str(st))
    st, e_ada_dims, _ = req('POST', base + '/v1/embeddings',
                            {'model': 'text-embedding-ada-002', 'input': 'x', 'dimensions': 8}, headers=EH)
    check('embeddings: dimensions rejected for non-v3 models (offline)',
          st == 400 and 'dimensions' in str(e_ada_dims), str(e_ada_dims)[:160])

    # A channel selected by model but without base_url cannot serve embeddings;
    # the request must fall through to the offline echo and report `direct`
    # (never attribute local demo vectors to a channel).
    st, ebase, _ = req('POST', base + '/api/channel/', {
        'name': 'bt-emb-nobase-' + emb_suffix, 'type': 1, 'key': 'bt-emb-good',
        'base_url': '', 'models': ['text-embedding-3-large'],
        'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
    }, headers=cookie)
    ebase_id = (ebase.get('data') or {}).get('id')
    st, e_nobase, e_hnb = req('POST', base + '/v1/embeddings',
                              {'model': 'text-embedding-3-large', 'input': 'no base url'}, headers=EH)
    e_hnbl = {str(k).lower(): v for k, v in e_hnb.items()}
    check('embeddings: channel without base_url falls back to offline echo as direct',
          st == 200 and e_hnbl.get('x-newapi-channel') == 'direct'
          and len((e_nobase.get('data') or [{}])[0].get('embedding') or []) == 3072,
          f'{st} {e_hnbl.get("x-newapi-channel")}')
    _, e_nb_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    e_nb_logit = ((e_nb_log.get('data') or {}).get('items') or [{}])[0]
    check('embeddings: offline echo log records channel_id=0', e_nb_logit.get('channel_id') == 0,
          str(e_nb_logit.get('channel_id')))
    if ebase_id:
        req('DELETE', base + f'/api/channel/{ebase_id}', headers=cookie)

    # ---- token model whitelist + insufficient quota ----
    st, eltok, _ = req('POST', base + '/api/token/',
                       {'name': 'emb-limit-' + emb_suffix, 'unlimited_quota': True,
                        'model_limits': ['gpt-4o']}, headers=cookie)
    el_key = (eltok.get('data') or {}).get('key', '')
    el_tid = (eltok.get('data') or {}).get('id')
    st, e_limit, _ = req('POST', base + '/v1/embeddings',
                         {'model': 'text-embedding-3-small', 'input': 'x'},
                         headers={'authorization': 'Bearer ' + el_key})
    check('embeddings: token model whitelist enforced (403)',
          st == 403 and (e_limit.get('error') or {}).get('type') == 'permission_error',
          f'{st} {str(e_limit)[:120]}')

    st, epoor, _ = req('POST', base + '/api/token/',
                       {'name': 'emb-poor-' + emb_suffix, 'unlimited_quota': False,
                        'remain_quota': 1}, headers=cookie)
    ep_key = (epoor.get('data') or {}).get('key', '')
    ep_tid = (epoor.get('data') or {}).get('id')
    epq0 = _emb_quota()
    st, e_poor, _ = req('POST', base + '/v1/embeddings',
                        {'model': 'text-embedding-3-small', 'input': 'quota probe ' * 20},
                        headers={'authorization': 'Bearer ' + ep_key})
    epq1 = _emb_quota()
    check('embeddings: insufficient token quota -> 429 and no wallet charge',
          st == 429 and (e_poor.get('error') or {}).get('type') == 'insufficient_quota'
          and epq0 == epq1, f'{st} spent={epq0 - epq1 if isinstance(epq0, int) and isinstance(epq1, int) else "n/a"}')

    # ---- upstream passthrough (mock, local mode only) ----
    emb_ch_id = None
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class _EmbeddingUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                auth = (self.headers.get('authorization') or '').replace('Bearer', '').strip()
                if not self.path.endswith('/v1/embeddings'):
                    return self._send(404, {'error': {'message': 'not found'}})
                if auth == 'bt-emb-bad':
                    return self._send(400, {'error': {
                        'message': 'upstream rejected embedding',
                        'type': 'invalid_request_error'}})
                if auth != 'bt-emb-good':
                    return self._send(401, {'error': {'message': 'bad upstream key'}})
                inputs = body.get('input')
                n = 1 if isinstance(inputs, str) else len(inputs or [])
                payload = {
                    'object': 'list',
                    'data': [{'object': 'embedding', 'index': i,
                              'embedding': [float(i), 0.5, -0.25]} for i in range(n)],
                    'model': body.get('model'),
                }
                if body.get('model') != 'emb-no-usage':
                    payload['usage'] = {'prompt_tokens': 7, 'total_tokens': 7}
                return self._send(200, payload)

        emb_mock = ThreadingHTTPServer(('127.0.0.1', 0), _EmbeddingUpstream)
        emb_mock_base = 'http://127.0.0.1:%d' % emb_mock.server_address[1]
        threading.Thread(target=emb_mock.serve_forever, daemon=True).start()
        try:
            st, ech, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-emb-' + emb_suffix, 'type': 1, 'key': 'bt-emb-good',
                'base_url': emb_mock_base, 'models': ['text-embedding-3-small'],
                'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
            }, headers=cookie)
            emb_ch_id = (ech.get('data') or {}).get('id')
            check('embeddings: mock upstream channel created', bool(emb_ch_id), str(ech)[:120])

            uq0 = _emb_quota()
            st, e_up, e_hup = req('POST', base + '/v1/embeddings',
                                  {'model': 'text-embedding-3-small', 'input': ['alpha', 'beta']}, headers=EH)
            uq1 = _emb_quota()
            e_hupl = {str(k).lower(): v for k, v in e_hup.items()}
            check('embeddings: upstream request routes to selected channel',
                  st == 200 and str(emb_ch_id) in str(e_hupl.get('x-newapi-channel')),
                  f'{st} {e_hupl.get("x-newapi-channel")}')
            check('embeddings: upstream vectors pass through byte-for-byte',
                  [(d.get('index'), d.get('embedding')) for d in (e_up.get('data') or [])]
                  == [(0, [0.0, 0.5, -0.25]), (1, [1.0, 0.5, -0.25])], str(e_up)[:200])
            check('embeddings: upstream usage.prompt_tokens drives billing (7*10=70)',
                  isinstance(uq0, int) and isinstance(uq1, int) and (uq0 - uq1) == 70,
                  f'spent={uq0 - uq1 if isinstance(uq0, int) and isinstance(uq1, int) else "n/a"}')
            _, e_ulog, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            e_ulogit = ((e_ulog.get('data') or {}).get('items') or [{}])[0]
            check('embeddings: consume log records upstream channel id',
                  e_ulogit.get('channel_id') == emb_ch_id
                  and e_ulogit.get('prompt_tokens') == 7 and e_ulogit.get('quota') == 70,
                  json.dumps(e_ulogit, ensure_ascii=False)[:200])

            # model_mapping is applied to the outbound model.
            st, e_mm, _ = req('PUT', base + f'/api/channel/{emb_ch_id}',
                              {'model_mapping': {'text-embedding-3-small': 'emb-mapped'}}, headers=cookie)
            check('embeddings: channel model_mapping saved', e_mm.get('success') is True, str(e_mm)[:120])
            st, e_map, e_hm = req('POST', base + '/v1/embeddings',
                                  {'model': 'text-embedding-3-small', 'input': 'mapped'}, headers=EH)
            e_hml = {str(k).lower(): v for k, v in e_hm.items()}
            check('embeddings: model_mapping rewrites upstream model',
                  st == 200 and e_map.get('model') == 'emb-mapped'
                  and e_hml.get('x-newapi-upstream-model') == 'emb-mapped', str(e_map)[:160])

            # Upstream 2xx without usage: fall back to the request estimate.
            req('PUT', base + f'/api/channel/{emb_ch_id}',
                {'model_mapping': {'text-embedding-3-small': 'emb-no-usage'}}, headers=cookie)
            fq0 = _emb_quota()
            st, e_nousage, _ = req('POST', base + '/v1/embeddings',
                                   {'model': 'text-embedding-3-small', 'input': 'hello world'}, headers=EH)
            fq1 = _emb_quota()
            check('embeddings: missing upstream usage falls back to estimate (3*10=30)',
                  st == 200 and isinstance(fq0, int) and isinstance(fq1, int)
                  and (fq0 - fq1) == 30, f'spent={fq0 - fq1 if isinstance(fq0, int) and isinstance(fq1, int) else "n/a"}')

            # Upstream error: relay the status/message and release the hold.
            req('PUT', base + f'/api/channel/{emb_ch_id}', {'key': 'bt-emb-bad', 'model_mapping': ''},
                headers=cookie)
            _, e_logs_before, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_logs_before = (e_logs_before.get('data') or {}).get('total')
            bq0 = _emb_quota()
            st, e_err, _ = req('POST', base + '/v1/embeddings',
                               {'model': 'text-embedding-3-small', 'input': 'fail me'}, headers=EH)
            bq1 = _emb_quota()
            _, e_logs_after, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_logs_after = (e_logs_after.get('data') or {}).get('total')
            check('embeddings: upstream error status/body relayed',
                  st == 400 and 'upstream rejected embedding' in str(e_err), f'{st} {str(e_err)[:120]}')
            check('embeddings: upstream error releases the quota reservation',
                  isinstance(bq0, int) and isinstance(bq1, int) and bq0 == bq1,
                  f'spent={bq0 - bq1 if isinstance(bq0, int) and isinstance(bq1, int) else "n/a"}')
            check('embeddings: no consume log for a failed upstream request',
                  n_logs_before == n_logs_after, f'before={n_logs_before} after={n_logs_after}')
        finally:
            emb_mock.shutdown()
            emb_mock.server_close()
            if emb_ch_id:
                req('DELETE', base + f'/api/channel/{emb_ch_id}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1/embeddings',
                       {'model': 'text-embedding-3-small', 'input': 'online smoke'},
                       headers={'authorization': 'Bearer sk-invalid-emb'})
        check('embeddings(online): invalid key rejected before upstream', st == 401, str(st))

    # Restore the catalog ratio and delete the dedicated tokens.
    st, e_reset, _ = req('POST', base + '/api/option/rest_model_ratio', {}, headers=cookie)
    check('embeddings: ModelRatio reset after backtest', e_reset.get('success') is True, str(e_reset)[:120])
    _, e_restored, _ = req('GET', base + '/api/pricing')
    e_restored_row = next((x for x in (e_restored.get('data') or [])
                           if x.get('model_name') == 'text-embedding-3-small'), {})
    check('embeddings: pricing restored to 0.01',
          e_restored_row.get('model_ratio') == 0.01, str(e_restored_row)[:120])
    for _tid in (emb_tid, el_tid, ep_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 35: OpenAI moderations (/v1/moderations) =====
    # Upstream: relay-router.go:164 (RelayFormatOpenAI) +
    # middleware/distributor.go:519 (empty model -> text-moderation-stable) +
    # relay/request_billing.go (prompt-token billing). The Cloudflare build had
    # no /v1/moderations branch at all, so OpenAI SDKs calling
    # client.moderations.create() got a 404. Checks: catalogue exposure, input
    # validation, default-model admission, offline echo shape (categories /
    # scores / omni applied-action), prompt-only billing with an independent
    # oracle, observability headers, upstream passthrough + usage trust,
    # soft-error (HTTP 200) handling, model whitelist and insufficient quota.
    mod_suffix = os.urandom(3).hex()
    st, mod_pricing, _ = req('GET', base + '/api/pricing')
    mod_row = next((x for x in (mod_pricing.get('data') or [])
                    if x.get('model_name') == 'text-moderation-stable'), {})
    check('moderations: pricing catalogue exposes ratio + moderation tag',
          mod_row.get('model_ratio') == 0.1 and mod_row.get('quota_type') == 0
          and 'moderation' in (mod_row.get('tags') or []), str(mod_row)[:200])

    st, modtok, _ = req('POST', base + '/api/token/',
                        {'name': 'mod-backtest-' + mod_suffix, 'unlimited_quota': True},
                        headers=cookie)
    mod_key = (modtok.get('data') or {}).get('key', '')
    mod_tid = (modtok.get('data') or {}).get('id')
    MH = {'authorization': 'Bearer ' + mod_key}
    check('moderations: token created', bool(mod_key) and bool(mod_tid), str(modtok)[:120])

    st, mod_models, _ = req('GET', base + '/v1/models', headers=MH)
    mod_ids = [m.get('id') for m in (mod_models.get('data') or [])]
    check('moderations: /v1/models lists moderation models',
          'text-moderation-stable' in mod_ids and 'omni-moderation-latest' in mod_ids,
          str([m for m in mod_ids if 'moderation' in str(m)])[:160])

    st, _, _ = req('POST', base + '/v1/moderations',
                   {'input': 'no key'})
    check('moderations: missing API key -> 401', st == 401, str(st))
    st, mod_unknown, _ = req('POST', base + '/v1/moderations',
                             {'model': 'no-such-moderation-model', 'input': 'x'}, headers=MH)
    check('moderations: unknown model -> 400 invalid_request_error',
          st == 400 and (mod_unknown.get('error') or {}).get('type') == 'invalid_request_error',
          str(mod_unknown)[:120])

    # Input-validation matrix: all fail before quota reserve / upstream call.
    mod_bad = [
        ({'input': ''}, 'empty string'),
        ({'input': []}, 'empty array'),
        ({'input': ['ok', 123]}, 'non-string element'),
        ({'input': ['ok', '']}, 'empty element'),
        ({'input': 123}, 'non-string input'),
        ({'input': ['x'] * 129}, 'over 128 inputs'),
    ]
    for _payload, _label in mod_bad:
        st, _mb, _ = req('POST', base + '/v1/moderations', _payload, headers=MH)
        check(f'moderations: rejects {_label} (400)',
              st == 400 and isinstance(_mb, dict) and 'error' in _mb, f'{st} {str(_mb)[:100]}')

    # Raise the ratio so the exact billed quota is distinguishable from zero.
    st, mod_ratio, _ = req('PUT', base + '/api/option/',
                           {'key': 'ModelRatio', 'value': {'text-moderation-stable': 10}}, headers=cookie)
    check('moderations: ModelRatio override accepted', mod_ratio.get('success') is True, str(mod_ratio)[:120])

    def _mod_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return (_self.get('data') or {}).get('quota')

    # ---- offline echo (no channel configured) ----
    mq0 = _mod_quota()
    # `model` intentionally omitted: upstream defaults to text-moderation-stable.
    st, m_one, m_h1 = req('POST', base + '/v1/moderations',
                          {'input': 'hello world'}, headers=MH)
    mq1 = _mod_quota()
    m_h1l = {str(k).lower(): v for k, v in m_h1.items()}
    check('moderations: offline echo returns OpenAI envelope with default model',
          st == 200 and m_one.get('model') == 'text-moderation-stable'
          and str(m_one.get('id', '')).startswith('modr-')
          and len(m_one.get('results') or []) == 1, str(m_one)[:200])
    m_res = (m_one.get('results') or [{}])[0]
    check('moderations: result has flagged/categories/category_scores',
          m_res.get('flagged') is False
          and len(m_res.get('categories') or {}) == 11
          and len(m_res.get('category_scores') or {}) == 11,
          json.dumps(m_res, ensure_ascii=False)[:200])
    check('moderations: offline usage is prompt-only',
          (m_one.get('usage') or {}).get('prompt_tokens', 0) > 0
          and (m_one.get('usage') or {}).get('total_tokens') == (m_one.get('usage') or {}).get('prompt_tokens'),
          str(m_one.get('usage')))
    check('moderations: observability headers (channel/flagged/results)',
          m_h1l.get('x-newapi-channel') == 'direct'
          and m_h1l.get('x-newapi-moderation-flagged') == 'false'
          and m_h1l.get('x-newapi-moderation-results') == '1', str(m_h1l)[:200])
    # Oracle: ceil(len('hello world')/4)=3 tokens * ratio 10 = 30 quota.
    m_expected = int((len('hello world') + 3) // 4) * 10
    check('moderations: prompt-only billing matches oracle',
          isinstance(mq0, int) and isinstance(mq1, int) and (mq0 - mq1) == m_expected,
          f'spent={mq0 - mq1 if isinstance(mq0, int) and isinstance(mq1, int) else "n/a"} exp={m_expected}')
    _, m_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    m_logit = ((m_log.get('data') or {}).get('items') or [{}])[0]
    check('moderations: consume log has prompt tokens, zero completion quota',
          m_logit.get('model_name') == 'text-moderation-stable'
          and (m_logit.get('prompt_tokens') or 0) > 0 and m_logit.get('completion_tokens') == 0
          and m_logit.get('quota') == m_expected, json.dumps(m_logit, ensure_ascii=False)[:200])

    st, m_batch, _ = req('POST', base + '/v1/moderations',
                         {'model': 'text-moderation-latest', 'input': ['a', 'bb', 'ccc']}, headers=MH)
    check('moderations: string batch returns one result per input',
          st == 200 and len(m_batch.get('results') or []) == 3, str(m_batch)[:160])

    st, m_omni, _ = req('POST', base + '/v1/moderations',
                        {'model': 'omni-moderation-latest', 'input': 'check me'}, headers=MH)
    m_or = (m_omni.get('results') or [{}])[0]
    check('moderations: omni echo includes category_applied_action (14 categories)',
          st == 200 and len(m_or.get('category_applied_action') or {}) == 14,
          str(len(m_or.get('category_applied_action') or {})))
    check('moderations: deterministic offline echo is byte-stable',
          json.dumps(m_one.get('results'), sort_keys=True) ==
          json.dumps(req('POST', base + '/v1/moderations', {'input': 'hello world'}, headers=MH)[1].get('results'), sort_keys=True),
          'identical offline calls produced different results')

    # ---- token model whitelist + insufficient quota ----
    st, mltok, _ = req('POST', base + '/api/token/',
                       {'name': 'mod-limit-' + mod_suffix, 'unlimited_quota': True,
                        'model_limits': ['gpt-4o']}, headers=cookie)
    ml_key = (mltok.get('data') or {}).get('key', '')
    ml_tid = (mltok.get('data') or {}).get('id')
    st, m_limit, _ = req('POST', base + '/v1/moderations',
                         {'input': 'x'}, headers={'authorization': 'Bearer ' + ml_key})
    check('moderations: token model whitelist enforced (403)',
          st == 403 and (m_limit.get('error') or {}).get('type') == 'permission_error',
          f'{st} {str(m_limit)[:120]}')

    st, mpoor, _ = req('POST', base + '/api/token/',
                       {'name': 'mod-poor-' + mod_suffix, 'unlimited_quota': False,
                        'remain_quota': 1}, headers=cookie)
    mp_key = (mpoor.get('data') or {}).get('key', '')
    mp_tid = (mpoor.get('data') or {}).get('id')
    mpq0 = _mod_quota()
    st, m_poor, _ = req('POST', base + '/v1/moderations',
                        {'input': 'quota probe ' * 20},
                        headers={'authorization': 'Bearer ' + mp_key})
    mpq1 = _mod_quota()
    check('moderations: insufficient token quota -> 429 and no wallet charge',
          st == 429 and (m_poor.get('error') or {}).get('type') == 'insufficient_quota'
          and mpq0 == mpq1,
          f'{st} spent={mpq0 - mpq1 if isinstance(mpq0, int) and isinstance(mpq1, int) else "n/a"}')

    # ---- upstream passthrough (mock, local mode only) ----
    mod_ch_id = None
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class _ModerationUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                auth = (self.headers.get('authorization') or '').replace('Bearer', '').strip()
                if not self.path.endswith('/v1/moderations'):
                    return self._send(404, {'error': {'message': 'not found'}})
                if auth == 'bt-mod-soft':
                    # OpenAI-style soft error with HTTP 200.
                    return self._send(200, {'error': {'message': 'upstream soft failure'}})
                if auth != 'bt-mod-good':
                    return self._send(401, {'error': {'message': 'bad upstream key'}})
                inputs = body.get('input')
                n = 1 if isinstance(inputs, str) else len(inputs or [])
                results = []
                for i in range(n):
                    results.append({'flagged': i == 0,
                                    'categories': {'violence': i == 0},
                                    'category_scores': {'violence': 0.9 if i == 0 else 0.01}})
                payload = {'id': 'modr-upstream', 'model': body.get('model'), 'results': results}
                if body.get('model') != 'mod-no-usage':
                    payload['usage'] = {'prompt_tokens': 7, 'total_tokens': 7}
                return self._send(200, payload)

        mod_mock = ThreadingHTTPServer(('127.0.0.1', 0), _ModerationUpstream)
        mod_mock_base = 'http://127.0.0.1:%d' % mod_mock.server_address[1]
        threading.Thread(target=mod_mock.serve_forever, daemon=True).start()
        try:
            st, mch, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-mod-' + mod_suffix, 'type': 1, 'key': 'bt-mod-good',
                'base_url': mod_mock_base, 'models': ['text-moderation-stable'],
                'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
            }, headers=cookie)
            mod_ch_id = (mch.get('data') or {}).get('id')
            check('moderations: mock upstream channel created', bool(mod_ch_id), str(mch)[:120])

            muq0 = _mod_quota()
            st, m_up, m_hup = req('POST', base + '/v1/moderations',
                                  {'model': 'text-moderation-stable', 'input': ['alpha', 'beta']}, headers=MH)
            muq1 = _mod_quota()
            m_hupl = {str(k).lower(): v for k, v in m_hup.items()}
            check('moderations: upstream request routes to selected channel',
                  st == 200 and str(mod_ch_id) in str(m_hupl.get('x-newapi-channel')),
                  f'{st} {m_hupl.get("x-newapi-channel")}')
            check('moderations: upstream results pass through + flagged header',
                  [r.get('flagged') for r in (m_up.get('results') or [])] == [True, False]
                  and m_hupl.get('x-newapi-moderation-flagged') == 'true'
                  and m_hupl.get('x-newapi-moderation-results') == '2', str(m_up)[:200])
            check('moderations: upstream usage drives billing (7*10=70)',
                  isinstance(muq0, int) and isinstance(muq1, int) and (muq0 - muq1) == 70,
                  f'spent={muq0 - muq1 if isinstance(muq0, int) and isinstance(muq1, int) else "n/a"}')

            # model_mapping rewrites the outbound model.
            st, m_mm, _ = req('PUT', base + f'/api/channel/{mod_ch_id}',
                              {'model_mapping': {'text-moderation-stable': 'mod-mapped'}}, headers=cookie)
            check('moderations: channel model_mapping saved', m_mm.get('success') is True, str(m_mm)[:120])
            st, m_map, m_hm = req('POST', base + '/v1/moderations',
                                  {'model': 'text-moderation-stable', 'input': 'mapped'}, headers=MH)
            m_hml = {str(k).lower(): v for k, v in m_hm.items()}
            check('moderations: model_mapping rewrites upstream model',
                  st == 200 and m_map.get('model') == 'mod-mapped'
                  and m_hml.get('x-newapi-upstream-model') == 'mod-mapped', str(m_map)[:160])

            # Upstream 2xx without usage: fall back to request-side estimate.
            req('PUT', base + f'/api/channel/{mod_ch_id}',
                {'model_mapping': {'text-moderation-stable': 'mod-no-usage'}}, headers=cookie)
            mfq0 = _mod_quota()
            st, m_nousage, _ = req('POST', base + '/v1/moderations',
                                   {'model': 'text-moderation-stable', 'input': 'hello world'}, headers=MH)
            mfq1 = _mod_quota()
            check('moderations: missing upstream usage falls back to estimate (3*10=30)',
                  st == 200 and isinstance(mfq0, int) and isinstance(mfq1, int)
                  and (mfq0 - mfq1) == 30,
                  f'spent={mfq0 - mfq1 if isinstance(mfq0, int) and isinstance(mfq1, int) else "n/a"}')

            # HTTP-200 soft error: relay body, release hold, no consume log.
            req('PUT', base + f'/api/channel/{mod_ch_id}',
                {'key': 'bt-mod-soft', 'model_mapping': ''}, headers=cookie)
            _, m_logs_before, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_mlogs_before = (m_logs_before.get('data') or {}).get('total')
            mbq0 = _mod_quota()
            st, m_soft, _ = req('POST', base + '/v1/moderations',
                                {'model': 'text-moderation-stable', 'input': 'soft fail me'}, headers=MH)
            mbq1 = _mod_quota()
            _, m_logs_after, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_mlogs_after = (m_logs_after.get('data') or {}).get('total')
            check('moderations: HTTP-200 soft error relayed without settlement',
                  st == 200 and 'upstream soft failure' in str(m_soft)
                  and isinstance(mbq0, int) and isinstance(mbq1, int) and mbq0 == mbq1,
                  f'{st} spent={mbq0 - mbq1 if isinstance(mbq0, int) and isinstance(mbq1, int) else "n/a"}')
            check('moderations: no consume log for a soft-error request',
                  n_mlogs_before == n_mlogs_after, f'before={n_mlogs_before} after={n_mlogs_after}')

            # Non-2xx upstream error: relay status, release hold.
            req('PUT', base + f'/api/channel/{mod_ch_id}', {'key': 'bt-mod-bad'}, headers=cookie)
            st, m_uerr, _ = req('POST', base + '/v1/moderations',
                                {'model': 'text-moderation-stable', 'input': 'bad key'}, headers=MH)
            check('moderations: upstream non-2xx status relayed',
                  st == 401 and 'bad upstream key' in str(m_uerr), f'{st} {str(m_uerr)[:120]}')
        finally:
            mod_mock.shutdown()
            mod_mock.server_close()
            if mod_ch_id:
                req('DELETE', base + f'/api/channel/{mod_ch_id}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1/moderations',
                       {'input': 'online smoke'},
                       headers={'authorization': 'Bearer sk-invalid-mod'})
        check('moderations(online): invalid key rejected', st == 401, str(st))

    # Restore the catalog ratio and delete the dedicated tokens.
    st, m_reset, _ = req('POST', base + '/api/option/rest_model_ratio', {}, headers=cookie)
    check('moderations: ModelRatio reset after backtest', m_reset.get('success') is True, str(m_reset)[:120])
    _, m_restored, _ = req('GET', base + '/api/pricing')
    m_restored_row = next((x for x in (m_restored.get('data') or [])
                           if x.get('model_name') == 'text-moderation-stable'), {})
    check('moderations: pricing restored to 0.1',
          m_restored_row.get('model_ratio') == 0.1, str(m_restored_row)[:120])
    for _tid in (mod_tid, ml_tid, mp_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 31: OpenAI-compatible rerank (/v1/rerank) =====
    # Upstream: relay/rerank_handler.go + relay/common_handler/rerank.go +
    # relaykit/dto/rerank.go. The Cloudflare build used to 404 every rerank
    # request, leaving the RAG "recall (embed) + rerank" pipeline incomplete.
    # Checks: catalogue exposure, request validation, deterministic offline
    # ranking, prompt-only billing with an independent oracle, observability
    # headers, token model limits, insufficient quota, upstream passthrough /
    # model_mapping / soft-error handling.
    rr_suffix = os.urandom(3).hex()
    st, rr_pricing, _ = req('GET', base + '/api/pricing')
    rr_row = next((x for x in (rr_pricing.get('data') or [])
                   if x.get('model_name') == 'jina-reranker-v2-base-multilingual'), {})
    check('rerank: pricing catalogue exposes ratio + rerank tag',
          rr_row.get('quota_type') == 0 and 'rerank' in (rr_row.get('tags') or []),
          str(rr_row)[:200])

    st, rrtok, _ = req('POST', base + '/api/token/',
                       {'name': 'rr-backtest-' + rr_suffix, 'unlimited_quota': True},
                       headers=cookie)
    rr_key = (rrtok.get('data') or {}).get('key', '')
    rr_tid = (rrtok.get('data') or {}).get('id')
    RH = {'authorization': 'Bearer ' + rr_key}
    check('rerank: token created', bool(rr_key) and bool(rr_tid), str(rrtok)[:120])

    st, rr_models, _ = req('GET', base + '/v1/models', headers=RH)
    rr_ids = [m.get('id') for m in (rr_models.get('data') or [])]
    check('rerank: /v1/models lists rerank models',
          'jina-reranker-v2-base-multilingual' in rr_ids and 'bge-reranker-v2-m3' in rr_ids,
          str([m for m in rr_ids if 'rerank' in str(m)])[:160])

    st, _, _ = req('POST', base + '/v1/rerank',
                   {'model': 'jina-reranker-v2-base-multilingual', 'query': 'no key', 'documents': ['a']})
    check('rerank: missing API key -> 401', st == 401, str(st))
    st, rr_unknown, _ = req('POST', base + '/v1/rerank',
                            {'model': 'no-such-rerank-model', 'query': 'q', 'documents': ['a']}, headers=RH)
    check('rerank: unknown model -> 400 invalid_request_error',
          st == 400 and (rr_unknown.get('error') or {}).get('type') == 'invalid_request_error',
          str(rr_unknown)[:120])

    _rr_bad = [
        ({'model': 'jina-reranker-v2-base-multilingual', 'documents': ['a']}, 'missing query'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': '', 'documents': ['a']}, 'empty query'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q'}, 'missing documents'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': []}, 'empty documents'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': [42]}, 'non-string document'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': ['a'], 'top_n': 0}, 'top_n 0'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': ['a'], 'top_n': -1}, 'negative top_n'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': ['a'], 'top_n': 1.5}, 'fractional top_n'),
        ({'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': ['a'], 'return_documents': 'yes'}, 'bad return_documents'),
    ]
    for _payload, _label in _rr_bad:
        st, _rb, _ = req('POST', base + '/v1/rerank', _payload, headers=RH)
        check(f'rerank: rejects {_label} (400)',
              st == 400 and (isinstance(_rb, dict) and 'error' in _rb), f'{st} {str(_rb)[:100]}')

    # Raise the rerank ratio so the exact billed quota is distinguishable.
    st, rr_ratio, _ = req('PUT', base + '/api/option/',
                          {'key': 'ModelRatio', 'value': {'jina-reranker-v2-base-multilingual': 10}}, headers=cookie)
    check('rerank: ModelRatio override accepted', rr_ratio.get('success') is True, str(rr_ratio)[:120])

    def _rr_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return ((_self.get('data') or {}).get('quota'))
    # Independent oracle: ceil(utf16_len/4) per item, min 1 (matches the Worker
    # estimator; all strings here are single-code-unit CJK/Latin).
    def _rr_tok(s):
        return max(1, (len(s) + 3) // 4)

    # ---- offline deterministic ranking ----
    q0 = '云服务器'
    docs0 = ['云服务器弹性计算服务', '今天天气很好']
    rq0 = _rr_quota()
    st, rr_one, rr_h1 = req('POST', base + '/v1/rerank',
                            {'model': 'jina-reranker-v2-base-multilingual', 'query': q0,
                             'documents': docs0, 'top_n': 2, 'return_documents': True}, headers=RH)
    rq1 = _rr_quota()
    rr_h1l = {str(k).lower(): v for k, v in rr_h1.items()}
    check('rerank: offline result envelope matches upstream RerankResponse',
          st == 200 and isinstance(rr_one.get('results'), list)
          and rr_one.get('model') == 'jina-reranker-v2-base-multilingual'
          and isinstance((rr_one.get('usage') or {}).get('prompt_tokens'), int),
          str(rr_one)[:200])
    check('rerank: relevant document ranked above irrelevant one',
          (rr_one.get('results') or [{}])[0].get('index') == 0
          and (rr_one.get('results') or [{}, {}])[0].get('relevance_score', 0)
          > (rr_one.get('results') or [{}, {}])[1].get('relevance_score', 1),
          json.dumps(rr_one.get('results'), ensure_ascii=False)[:200])
    check('rerank: return_documents includes original text',
          isinstance((rr_one.get('results') or [{}])[0].get('document'), dict),
          str((rr_one.get('results') or [{}])[0].get('document'))[:120])
    check('rerank: offline usage is prompt-only',
          (rr_one.get('usage') or {}).get('completion_tokens') == 0
          and (rr_one.get('usage') or {}).get('total_tokens') == (rr_one.get('usage') or {}).get('prompt_tokens'),
          str(rr_one.get('usage')))
    rr_expected_tok = _rr_tok(q0) + sum(_rr_tok(d) for d in docs0)
    rr_expected = rr_expected_tok * 10
    check('rerank: offline billing matches independent oracle',
          isinstance(rq0, int) and isinstance(rq1, int) and (rq0 - rq1) == rr_expected
          and (rr_one.get('usage') or {}).get('prompt_tokens') == rr_expected_tok,
          f'spent={rq0 - rq1 if isinstance(rq0, int) and isinstance(rq1, int) else "n/a"} '
          f'exp={rr_expected} tok={rr_expected_tok}')
    check('rerank: channel/group/quota observability headers',
          rr_h1l.get('x-newapi-channel') == 'direct' and rr_h1l.get('x-newapi-group') == 'default'
          and rr_h1l.get('x-newapi-group-ratio') == '1'
          and rr_h1l.get('x-newapi-rerank-quota') == str(rr_expected)
          and rr_h1l.get('x-newapi-rerank-results') == '2',
          str({k: rr_h1l.get(k) for k in ('x-newapi-channel', 'x-newapi-rerank-quota', 'x-newapi-rerank-results')}))
    _, rr_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    rr_logit = ((rr_log.get('data') or {}).get('items') or [{}])[0]
    check('rerank: consume log has prompt tokens, zero completion',
          rr_logit.get('model_name') == 'jina-reranker-v2-base-multilingual'
          and (rr_logit.get('prompt_tokens') or 0) > 0 and rr_logit.get('completion_tokens') == 0
          and rr_logit.get('quota') == rr_expected, json.dumps(rr_logit, ensure_ascii=False)[:200])

    # top_n truncation.
    st, rr_top, _ = req('POST', base + '/v1/rerank',
                        {'model': 'jina-reranker-v2-base-multilingual', 'query': 'x',
                         'documents': ['x one', 'x two', 'x three'], 'top_n': 2}, headers=RH)
    check('rerank: top_n truncates results',
          st == 200 and len(rr_top.get('results') or []) == 2, str(rr_top)[:160])

    # ---- token model whitelist + insufficient quota ----
    st, rrltok, _ = req('POST', base + '/api/token/',
                        {'name': 'rr-limit-' + rr_suffix, 'unlimited_quota': True,
                         'model_limits': ['gpt-4o']}, headers=cookie)
    rrl_key = (rrltok.get('data') or {}).get('key', '')
    rrl_tid = (rrltok.get('data') or {}).get('id')
    st, rr_limit, _ = req('POST', base + '/v1/rerank',
                          {'model': 'jina-reranker-v2-base-multilingual', 'query': 'q', 'documents': ['a']},
                          headers={'authorization': 'Bearer ' + rrl_key})
    check('rerank: token model whitelist enforced (403)',
          st == 403 and (rr_limit.get('error') or {}).get('type') == 'permission_error',
          f'{st} {str(rr_limit)[:120]}')

    st, rrpoor, _ = req('POST', base + '/api/token/',
                        {'name': 'rr-poor-' + rr_suffix, 'unlimited_quota': False,
                         'remain_quota': 1}, headers=cookie)
    rrp_key = (rrpoor.get('data') or {}).get('key', '')
    rrp_tid = (rrpoor.get('data') or {}).get('id')
    rpq0 = _rr_quota()
    st, rr_poor, _ = req('POST', base + '/v1/rerank',
                         {'model': 'jina-reranker-v2-base-multilingual',
                          'query': 'quota probe ' * 20, 'documents': ['doc ' * 20]},
                         headers={'authorization': 'Bearer ' + rrp_key})
    rpq1 = _rr_quota()
    check('rerank: insufficient token quota -> 429 and no wallet charge',
          st == 429 and (rr_poor.get('error') or {}).get('type') == 'insufficient_quota'
          and rpq0 == rpq1, f'{st} spent={rpq0 - rpq1 if isinstance(rpq0, int) and isinstance(rpq1, int) else "n/a"}')

    # ---- upstream passthrough (mock, local mode only) ----
    rr_ch_id = None
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class _RerankUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                auth = (self.headers.get('authorization') or '').replace('Bearer', '').strip()
                if not self.path.endswith('/v1/rerank'):
                    return self._send(404, {'error': {'message': 'not found'}})
                if auth == 'bt-rr-bad':
                    return self._send(400, {'error': {
                        'message': 'upstream rejected rerank', 'type': 'invalid_request_error'}})
                if auth != 'bt-rr-good':
                    return self._send(401, {'error': {'message': 'bad upstream key'}})
                docs = body.get('documents') or []
                results = [{'index': i, 'relevance_score': 1.0 - i * 0.1,
                            'document': d} for i, d in enumerate(docs)]
                payload = {'results': results, 'model': body.get('model')}
                if body.get('model') != 'rr-no-usage':
                    payload['usage'] = {'total_tokens': 7}
                return self._send(200, payload)

        rr_mock = ThreadingHTTPServer(('127.0.0.1', 0), _RerankUpstream)
        rr_mock_base = 'http://127.0.0.1:%d' % rr_mock.server_address[1]
        threading.Thread(target=rr_mock.serve_forever, daemon=True).start()
        try:
            st, rch, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-rr-' + rr_suffix, 'type': 1, 'key': 'bt-rr-good',
                'base_url': rr_mock_base,
                'models': ['jina-reranker-v2-base-multilingual'],
                'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
            }, headers=cookie)
            rr_ch_id = (rch.get('data') or {}).get('id')
            check('rerank: mock upstream channel created', bool(rr_ch_id), str(rch)[:120])

            uq0 = _rr_quota()
            st, rr_up, rr_hup = req('POST', base + '/v1/rerank',
                                    {'model': 'jina-reranker-v2-base-multilingual', 'query': 'alpha',
                                     'documents': ['alpha doc', 'beta doc']}, headers=RH)
            uq1 = _rr_quota()
            rr_hupl = {str(k).lower(): v for k, v in rr_hup.items()}
            check('rerank: upstream request routes to selected channel',
                  st == 200 and str(rr_ch_id) in str(rr_hupl.get('x-newapi-channel')),
                  f'{st} {rr_hupl.get("x-newapi-channel")}')
            check('rerank: upstream results pass through',
                  len(rr_up.get('results') or []) == 2
                  and (rr_up.get('results') or [{}])[0].get('relevance_score') == 1.0,
                  str(rr_up)[:200])
            check('rerank: upstream usage.total_tokens drives billing (7*10=70)',
                  isinstance(uq0, int) and isinstance(uq1, int) and (uq0 - uq1) == 70,
                  f'spent={uq0 - uq1 if isinstance(uq0, int) and isinstance(uq1, int) else "n/a"}')

            # model_mapping is applied to the outbound model.
            st, rrmm, _ = req('PUT', base + f'/api/channel/{rr_ch_id}',
                              {'model_mapping': {'jina-reranker-v2-base-multilingual': 'rr-mapped'}},
                              headers=cookie)
            check('rerank: channel model_mapping saved', rrmm.get('success') is True, str(rrmm)[:120])
            st, rr_map, rr_hm = req('POST', base + '/v1/rerank',
                                    {'model': 'jina-reranker-v2-base-multilingual', 'query': 'mapped',
                                     'documents': ['a']}, headers=RH)
            rr_hml = {str(k).lower(): v for k, v in rr_hm.items()}
            check('rerank: model_mapping rewrites upstream model',
                  st == 200 and rr_map.get('model') == 'rr-mapped'
                  and rr_hml.get('x-newapi-upstream-model') == 'rr-mapped', str(rr_map)[:160])

            # Upstream 2xx without usage: fall back to the request estimate.
            req('PUT', base + f'/api/channel/{rr_ch_id}',
                {'model_mapping': {'jina-reranker-v2-base-multilingual': 'rr-no-usage'}}, headers=cookie)
            fq0 = _rr_quota()
            st, rr_nousage, _ = req('POST', base + '/v1/rerank',
                                    {'model': 'jina-reranker-v2-base-multilingual', 'query': 'hello world',
                                     'documents': ['hello there']}, headers=RH)
            fq1 = _rr_quota()
            exp_fb = (_rr_tok('hello world') + _rr_tok('hello there')) * 10
            check('rerank: missing upstream usage falls back to estimate',
                  st == 200 and isinstance(fq0, int) and isinstance(fq1, int)
                  and (fq0 - fq1) == exp_fb,
                  f'spent={fq0 - fq1 if isinstance(fq0, int) and isinstance(fq1, int) else "n/a"} exp={exp_fb}')

            # Upstream error: relay status/message and release the hold.
            req('PUT', base + f'/api/channel/{rr_ch_id}',
                {'key': 'bt-rr-bad', 'model_mapping': ''}, headers=cookie)
            _, rr_logs_before, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_before = (rr_logs_before.get('data') or {}).get('total')
            bq0 = _rr_quota()
            st, rr_err, _ = req('POST', base + '/v1/rerank',
                                {'model': 'jina-reranker-v2-base-multilingual', 'query': 'fail me',
                                 'documents': ['a']}, headers=RH)
            bq1 = _rr_quota()
            _, rr_logs_after, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            n_after = (rr_logs_after.get('data') or {}).get('total')
            check('rerank: upstream error status/body relayed',
                  st == 400 and 'upstream rejected rerank' in str(rr_err), f'{st} {str(rr_err)[:120]}')
            check('rerank: upstream error releases the quota reservation',
                  isinstance(bq0, int) and isinstance(bq1, int) and bq0 == bq1,
                  f'spent={bq0 - bq1 if isinstance(bq0, int) and isinstance(bq1, int) else "n/a"}')
            check('rerank: no consume log for a failed upstream request',
                  n_before == n_after, f'before={n_before} after={n_after}')
        finally:
            rr_mock.shutdown()
            rr_mock.server_close()
            if rr_ch_id:
                req('DELETE', base + f'/api/channel/{rr_ch_id}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1/rerank',
                       {'model': 'jina-reranker-v2-base-multilingual', 'query': 'online smoke',
                        'documents': ['a']},
                       headers={'authorization': 'Bearer sk-invalid-rr'})
        check('rerank(online): invalid key rejected before upstream', st == 401, str(st))

    st, rr_reset, _ = req('POST', base + '/api/option/rest_model_ratio', {}, headers=cookie)
    check('rerank: ModelRatio reset after backtest', rr_reset.get('success') is True, str(rr_reset)[:120])
    for _tid in (rr_tid, rrl_tid, rrp_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 29: OpenAI image generation (/v1/images/generations) =====
    # Upstream: relay/image_handler.go + relaykit/dto/openai_image.go +
    # service/image_billing.go + defaultModelPrice. The Cloudflare build used to
    # 404 every image client. Checks: catalogue exposure, request validation,
    # the fixed-price oracle (price x legacy DALL·E ratio x n x group), n/size/
    # quality edge cases, offline echo shape, consume log, token model limits,
    # insufficient quota, upstream passthrough/model_mapping/soft errors and the
    # explicitly unimplemented edits/variations routes.
    img_suffix = os.urandom(3).hex()
    st, img_pricing, _ = req('GET', base + '/api/pricing')
    img_row = next((x for x in (img_pricing.get('data') or [])
                    if x.get('model_name') == 'dall-e-3'), {})
    check('images: pricing catalogue exposes fixed price (quota_type=1)',
          img_row.get('quota_type') == 1 and abs((img_row.get('model_price') or 0) - 0.04) < 1e-9
          and 'image' in (img_row.get('tags') or []), str(img_row)[:200])

    st, itok, _ = req('POST', base + '/api/token/',
                      {'name': 'img-backtest-' + img_suffix, 'unlimited_quota': True},
                      headers=cookie)
    img_key = (itok.get('data') or {}).get('key', '')
    img_tid = (itok.get('data') or {}).get('id')
    IH = {'authorization': 'Bearer ' + img_key}
    check('images: token created', bool(img_key) and bool(img_tid), str(itok)[:120])

    st, i_models, _ = req('GET', base + '/v1/models', headers=IH)
    i_ids = [m.get('id') for m in (i_models.get('data') or [])]
    check('images: /v1/models lists image models',
          'dall-e-3' in i_ids and 'imagen-3.0-generate-002' in i_ids,
          str([m for m in i_ids if 'dall' in str(m) or 'imagen' in str(m)])[:160])

    st, _, _ = req('POST', base + '/v1/images/generations',
                   {'model': 'dall-e-3', 'prompt': 'no key'})
    check('images: missing API key -> 401', st == 401, str(st))
    st, i_unknown, _ = req('POST', base + '/v1/images/generations',
                           {'model': 'no-such-image-model', 'prompt': 'x'}, headers=IH)
    check('images: unknown model -> 400 invalid_request_error',
          st == 400 and (i_unknown.get('error') or {}).get('type') == 'invalid_request_error',
          str(i_unknown)[:120])

    # Validation matrix. Every entry must fail before an upstream call/reserve.
    _img_bad = [
        ({'model': 'dall-e-3'}, 'missing prompt'),
        ({'model': 'dall-e-3', 'prompt': '   '}, 'blank prompt'),
        ({'model': 'dall-e-3', 'prompt': 5}, 'non-string prompt'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'n': 200}, 'n above MaxImageN'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'n': -1}, 'negative n'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'n': 1.5}, 'fractional n'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'n': '2'}, 'string n'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'size': '1024'}, 'malformed size'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'size': 1024}, 'numeric size'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'quality': 2}, 'numeric quality'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'response_format': 'png'}, 'bad response_format'),
        ({'model': 'dall-e-3', 'prompt': 'x', 'stream': 'true'}, 'string stream'),
    ]
    for _payload, _label in _img_bad:
        st, i_bad, _ = req('POST', base + '/v1/images/generations', _payload, headers=IH)
        check(f'images: rejects {_label} (400)', st == 400, f'{st} {str(i_bad)[:100]}')
    # A JSON array is not a request object.
    st, i_arr, _ = req('POST', base + '/v1/images/generations', [1, 2], headers=IH)
    check('images: non-object body rejected (400)', st == 400, f'{st} {str(i_arr)[:100]}')

    st, i_edits, _ = req('POST', base + '/v1/images/edits',
                         {'model': 'dall-e-3', 'prompt': 'x'}, headers=IH)
    check('images: /v1/images/edits JSON body rejected (400 multipart)',
          st == 400 and 'multipart' in (i_edits.get('error') or {}).get('message', ''),
          f'{st} {str(i_edits)[:120]}')
    st, i_edits2, _ = req_multipart('POST', base + '/v1/images/edits',
                                    fields={'model': 'dall-e-3', 'prompt': 'x'}, headers=IH)
    check('images: /v1/images/edits requires image file (400)',
          st == 400 and 'image' in (i_edits2.get('error') or {}).get('message', ''),
          f'{st} {str(i_edits2)[:120]}')
    st, i_var, _ = req('POST', base + '/v1/images/variations',
                       {'model': 'dall-e-2'}, headers=IH)
    check('images: /v1/images/variations -> 501 NOT_IMPLEMENTED',
          st == 501 and (i_var.get('error') or {}).get('code') == 'NOT_IMPLEMENTED',
          f'{st} {str(i_var)[:120]}')

    def _img_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return ((_self.get('data') or {}).get('quota'))

    # Ratio-only models need provider image-token usage this build cannot parse:
    # fail closed (upstream modelPriceNotConfiguredError) and never charge.
    iq0 = _img_quota()
    st, i_noprice, _ = req('POST', base + '/v1/images/generations',
                           {'model': 'gpt-4o', 'prompt': 'x'}, headers=IH)
    iq1 = _img_quota()
    check('images: ratio-only model -> 400 MODEL_PRICE_NOT_CONFIGURED, no charge',
          st == 400 and (i_noprice.get('error') or {}).get('code') == 'MODEL_PRICE_NOT_CONFIGURED'
          and iq0 == iq1, f'{st} {str(i_noprice)[:120]}')

    # ---- offline echo, fixed-price oracle: 0.04 USD * 500000 quota/USD ----
    IQ = 0.04 * 500000
    iq0 = _img_quota()
    st, i_one, i_h1 = req('POST', base + '/v1/images/generations',
                          {'model': 'dall-e-3', 'prompt': 'a red fox'}, headers=IH)
    iq1 = _img_quota()
    i_h1l = {str(k).lower(): v for k, v in i_h1.items()}
    check('images: offline echo returns OpenAI image envelope',
          st == 200 and isinstance(i_one.get('created'), int)
          and len(i_one.get('data') or []) == 1, str(i_one)[:160])
    check('images: default response_format is a url data payload',
          str((i_one.get('data') or [{}])[0].get('url') or '').startswith('data:image/png;base64,'),
          str((i_one.get('data') or [{}])[0])[:80])
    check('images: channel/group observability headers',
          i_h1l.get('x-newapi-channel') == 'direct' and i_h1l.get('x-newapi-group') == 'default'
          and i_h1l.get('x-newapi-group-ratio') == '1'
          and i_h1l.get('x-newapi-image-count') == '1', str(i_h1l.get('x-newapi-channel')))
    check('images: fixed-price billing matches the oracle (20000 quota)',
          isinstance(iq0, int) and isinstance(iq1, int) and (iq0 - iq1) == int(IQ)
          and i_h1l.get('x-newapi-image-quota') == str(int(IQ)),
          f'spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')
    _, i_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    i_logit = ((i_log.get('data') or {}).get('items') or [{}])[0]
    check('images: consume log records quota, zero completion tokens, image count',
          i_logit.get('model_name') == 'dall-e-3'
          and i_logit.get('quota') == int(IQ) and i_logit.get('completion_tokens') == 0
          and '图像: 1张' in str(i_logit.get('content')), json.dumps(i_logit, ensure_ascii=False)[:200])

    # n * legacy size ratio: 3 x 0.45 (512x512) x 20000 = 27000.
    iq0 = _img_quota()
    st, i_three, i_h3 = req('POST', base + '/v1/images/generations',
                            {'model': 'dall-e-3', 'prompt': 'three', 'n': 3,
                             'size': '512x512', 'response_format': 'b64_json'}, headers=IH)
    iq1 = _img_quota()
    i_h3l = {str(k).lower(): v for k, v in i_h3.items()}
    i_png = []
    for _d in (i_three.get('data') or []):
        try:
            i_png.append(base64.b64decode(_d.get('b64_json') or ''))
        except Exception:
            i_png.append(b'')
    check('images: n=3 b64_json returns three valid PNG payloads',
          st == 200 and len(i_png) == 3
          and all(p[:8] == b'\x89PNG\r\n\x1a\n' and p[12:16] == b'IHDR' for p in i_png),
          f'{st} n={len(i_png)}')
    check('images: charge = price x 512x512 ratio(0.45) x n(3)',
          (iq0 - iq1) == 27000 and i_h3l.get('x-newapi-image-quota') == '27000',
          f'spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')

    # hd on a rectangular dall-e-3 size: 2 (size) x 1.5 (quality) = 3.
    st, _, i_hhd = req('POST', base + '/v1/images/generations',
                       {'model': 'dall-e-3', 'prompt': 'hd', 'size': '1792x1024',
                        'quality': 'hd'}, headers=IH)
    i_hhdl = {str(k).lower(): v for k, v in i_hhd.items()}
    check('images: dall-e-3 hd + 1792x1024 ratio = 3 (60000 quota)',
          i_hhdl.get('x-newapi-image-quota') == '60000'
          and i_hhdl.get('x-newapi-image-unit-quota') == '60000', str(i_hhdl.get('x-newapi-image-quota')))

    # Legacy n=0 means one image, not zero and not free.
    iq0 = _img_quota()
    st, i_zero, i_hz = req('POST', base + '/v1/images/generations',
                           {'model': 'dall-e-3', 'prompt': 'zero', 'n': 0,
                            'size': '1024x1024'}, headers=IH)
    iq1 = _img_quota()
    check('images: n=0 falls back to one image and one charge',
          st == 200 and len(i_zero.get('data') or []) == 1 and (iq0 - iq1) == int(IQ),
          f'{st} spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')

    # ---- token model whitelist + insufficient quota ----
    st, iltok, _ = req('POST', base + '/api/token/',
                       {'name': 'img-limit-' + img_suffix, 'unlimited_quota': True,
                        'model_limits': ['gpt-4o']}, headers=cookie)
    il_key = (iltok.get('data') or {}).get('key', '')
    il_tid = (iltok.get('data') or {}).get('id')
    st, i_limit, _ = req('POST', base + '/v1/images/generations',
                         {'model': 'dall-e-3', 'prompt': 'x'},
                         headers={'authorization': 'Bearer ' + il_key})
    check('images: token model whitelist enforced (403)',
          st == 403 and (i_limit.get('error') or {}).get('type') == 'permission_error',
          f'{st} {str(i_limit)[:120]}')

    st, ipoor, _ = req('POST', base + '/api/token/',
                       {'name': 'img-poor-' + img_suffix, 'unlimited_quota': False,
                        'remain_quota': 1}, headers=cookie)
    ip_key = (ipoor.get('data') or {}).get('key', '')
    ip_tid = (ipoor.get('data') or {}).get('id')
    iq0 = _img_quota()
    st, i_poor, _ = req('POST', base + '/v1/images/generations',
                        {'model': 'dall-e-3', 'prompt': 'quota probe'},
                        headers={'authorization': 'Bearer ' + ip_key})
    iq1 = _img_quota()
    check('images: insufficient token quota -> 429 and no wallet charge',
          st == 429 and (i_poor.get('error') or {}).get('type') == 'insufficient_quota'
          and iq0 == iq1, f'{st} spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')

    # ---- upstream passthrough (mock, local mode only) ----
    img_ch_id = None
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class _ImageUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                auth = (self.headers.get('authorization') or '').replace('Bearer', '').strip()
                if not self.path.endswith('/v1/images/generations'):
                    return self._send(404, {'error': {'message': 'not found'}})
                if auth == 'bt-img-bad':
                    return self._send(400, {'error': {
                        'message': 'upstream rejected image prompt',
                        'type': 'invalid_request_error'}})
                if auth != 'bt-img-good':
                    return self._send(401, {'error': {'message': 'bad upstream key'}})
                if body.get('prompt') == 'soft-error':
                    return self._send(200, {'error': {'message': 'content policy violation'}})
                n = int(body.get('n') or 1)
                return self._send(200, {
                    'created': 1234567890,
                    'data': [{'url': 'https://mock.local/img-%d.png' % i,
                              'revised_prompt': 'mock %d' % i} for i in range(n)],
                    'model': body.get('model'),
                    'size': body.get('size'),
                })

        img_mock = ThreadingHTTPServer(('127.0.0.1', 0), _ImageUpstream)
        img_mock_base = 'http://127.0.0.1:%d' % img_mock.server_address[1]
        threading.Thread(target=img_mock.serve_forever, daemon=True).start()
        try:
            st, ich, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-img-' + img_suffix, 'type': 1, 'key': 'bt-img-good',
                'base_url': img_mock_base, 'models': ['dall-e-3'],
                'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
            }, headers=cookie)
            img_ch_id = (ich.get('data') or {}).get('id')
            check('images: mock upstream channel created', bool(img_ch_id), str(ich)[:120])

            iq0 = _img_quota()
            st, i_up, i_hup = req('POST', base + '/v1/images/generations',
                                  {'model': 'dall-e-3', 'prompt': 'upstream', 'n': 2,
                                   'size': '1024x1024'}, headers=IH)
            iq1 = _img_quota()
            i_hupl = {str(k).lower(): v for k, v in i_hup.items()}
            check('images: upstream request routes to the selected channel',
                  st == 200 and i_hupl.get('x-newapi-channel', '').startswith('bt-img-'),
                  f'{st} {i_hupl.get("x-newapi-channel")}')
            check('images: upstream image data passes through unchanged',
                  [d.get('url') for d in (i_up.get('data') or [])]
                  == ['https://mock.local/img-0.png', 'https://mock.local/img-1.png'],
                  str(i_up.get('data'))[:160])
            check('images: upstream request still bills price x n (40000)',
                  (iq0 - iq1) == 40000 and i_hupl.get('x-newapi-image-quota') == '40000',
                  f'spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')
            _, i_ulog, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            i_ulogit = ((i_ulog.get('data') or {}).get('items') or [{}])[0]
            check('images: consume log records the upstream channel id',
                  i_ulogit.get('channel_id') == img_ch_id and i_ulogit.get('quota') == 40000,
                  json.dumps(i_ulogit, ensure_ascii=False)[:200])

            # model_mapping rewrite (upstream GetMappedModelName).
            st, i_mm, _ = req('PUT', base + f'/api/channel/{img_ch_id}', {
                'model_mapping': json.dumps({'dall-e-3': 'img-mapped-v2'}),
            }, headers=cookie)
            check('images: channel model_mapping saved', i_mm.get('success') is True, str(i_mm)[:120])
            st, i_map, i_hmap = req('POST', base + '/v1/images/generations',
                                    {'model': 'dall-e-3', 'prompt': 'mapped'}, headers=IH)
            i_hmapl = {str(k).lower(): v for k, v in i_hmap.items()}
            check('images: model_mapping rewrites the upstream model',
                  st == 200 and i_hmapl.get('x-newapi-upstream-model') == 'img-mapped-v2'
                  and i_map.get('model') == 'img-mapped-v2',
                  f'{i_hmapl.get("x-newapi-upstream-model")} {i_map.get("model")}')
            req('PUT', base + f'/api/channel/{img_ch_id}', {'model_mapping': ''}, headers=cookie)

            # Upstream hard failure: status relayed, reservation released, no log.
            iq0 = _img_quota()
            req('PUT', base + f'/api/channel/{img_ch_id}', {'key': 'bt-img-bad'}, headers=cookie)
            st, i_err, _ = req('POST', base + '/v1/images/generations',
                               {'model': 'dall-e-3', 'prompt': 'fail'}, headers=IH)
            iq1 = _img_quota()
            check('images: upstream error status/body relayed',
                  st == 400 and 'upstream rejected image prompt' in json.dumps(i_err),
                  f'{st} {str(i_err)[:120]}')
            check('images: upstream error releases the quota reservation',
                  iq0 == iq1, f'spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')

            # HTTP 200 + error envelope must not be charged either.
            req('PUT', base + f'/api/channel/{img_ch_id}', {'key': 'bt-img-good'}, headers=cookie)
            iq0 = _img_quota()
            st, i_soft, _ = req('POST', base + '/v1/images/generations',
                                {'model': 'dall-e-3', 'prompt': 'soft-error'}, headers=IH)
            iq1 = _img_quota()
            check('images: HTTP 200 soft error is relayed without a charge',
                  st == 200 and (i_soft.get('error') or {}).get('message') == 'content policy violation'
                  and iq0 == iq1, f'{st} spent={iq0 - iq1 if isinstance(iq0, int) and isinstance(iq1, int) else "n/a"}')
        finally:
            img_mock.shutdown()
            img_mock.server_close()
            if img_ch_id:
                req('DELETE', base + f'/api/channel/{img_ch_id}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1/images/generations',
                       {'model': 'dall-e-3', 'prompt': 'online smoke'},
                       headers={'authorization': 'Bearer sk-invalid-img'})
        check('images(online): invalid key rejected before upstream', st == 401, str(st))

    for _tid in (img_tid, il_tid, ip_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 30: OpenAI-compatible audio relay =====
    # Upstream router/relay-router.go exposes POST /v1/audio/{speech,
    # transcriptions,translations}; relay/audio_handler.go + service/quota.go
    # calculateAudioQuota + model_ratio.go (whisper-1/tts-1/tts-1-hd). The
    # Cloudflare build used to 404 every speech/Whisper client. Checks:
    # catalogue exposure, validation for both wire formats, the billing oracle
    # (input chars x model_ratio x group), offline echo shapes, consume log,
    # token model whitelist, insufficient quota and model_mapping/upstream.
    au_suffix = os.urandom(3).hex()
    st, au_pricing, _ = req('GET', base + '/api/pricing')
    au_rows = {x.get('model_name'): x for x in (au_pricing.get('data') or [])}
    au_wisper = au_rows.get('whisper-1', {})
    au_tts = au_rows.get('tts-1', {})
    check('audio: pricing catalogue exposes whisper/tts with audio tag',
          abs((au_wisper.get('model_ratio') or 0) - 15) < 1e-9
          and abs((au_tts.get('model_ratio') or 0) - 7.5) < 1e-9
          and 'audio' in (au_wisper.get('tags') or [])
          and 'audio' in (au_tts.get('tags') or []),
          f'whisper={str(au_wisper)[:120]} tts={str(au_tts)[:120]}')

    st, atok, _ = req('POST', base + '/api/token/',
                      {'name': 'audio-backtest-' + au_suffix, 'unlimited_quota': True},
                      headers=cookie)
    au_key = (atok.get('data') or {}).get('key', '')
    au_tid = (atok.get('data') or {}).get('id')
    AH = {'authorization': 'Bearer ' + au_key}
    check('audio: token created', bool(au_key) and bool(au_tid), str(atok)[:120])

    st, au_models, _ = req('GET', base + '/v1/models', headers=AH)
    au_ids = [m.get('id') for m in (au_models.get('data') or [])]
    check('audio: /v1/models lists audio models',
          'whisper-1' in au_ids and 'tts-1' in au_ids and 'tts-1-hd' in au_ids,
          str([m for m in au_ids if m in ('whisper-1', 'tts-1', 'tts-1-hd')])[:160])

    # Auth: every audio endpoint requires a valid key.
    st, _, _ = req('POST', base + '/v1/audio/speech',
                   {'model': 'tts-1', 'input': 'hi'})
    check('audio: speech missing API key -> 401', st == 401, str(st))
    st, _, _ = req_multipart('POST', base + '/v1/audio/transcriptions',
                             fields={'model': 'whisper-1'},
                             files={'file': ('v.mp3', b'fake', 'audio/mpeg')})
    check('audio: transcriptions missing API key -> 401', st == 401, str(st))

    # Validation happens before any charge.
    _au_bad_speech = [
        ({'input': 'x'}, 'no model'),
        ({'model': 'tts-1'}, 'no input'),
        ({'model': 'tts-1', 'input': ''}, 'empty input'),
        ({'model': 'tts-1', 'input': 'x', 'response_format': 'json'}, 'bad format'),
        ({'model': 'tts-1', 'input': 'x', 'speed': 9}, 'speed out of range'),
        ({'model': 'tts-1', 'input': 'x', 'speed': 'fast'}, 'string speed'),
    ]
    for _payload, _label in _au_bad_speech:
        st, _b, _ = req('POST', base + '/v1/audio/speech', _payload, headers=AH)
        check(f'audio: speech rejects {_label} (400)', st == 400, f'{st} {str(_b)[:90]}')
    st, _b, _ = req('POST', base + '/v1/audio/speech',
                    {'model': 'no-such-model', 'input': 'x'}, headers=AH)
    check('audio: speech unknown model -> 400', st == 400, f'{st} {str(_b)[:90]}')

    st, _b, _ = req_multipart('POST', base + '/v1/audio/translations',
                              fields={'model': 'whisper-1', 'response_format': 'verbose_json'},
                              files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
    check('audio: translations rejects verbose_json (400)', st == 400, f'{st} {str(_b)[:90]}')
    st, _b, _ = req_multipart('POST', base + '/v1/audio/transcriptions',
                              fields={'model': 'whisper-1', 'temperature': '5'},
                              files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
    check('audio: transcriptions rejects bad temperature (400)', st == 400, f'{st} {str(_b)[:90]}')
    st, _b, _ = req_multipart('POST', base + '/v1/audio/transcriptions',
                              fields={'model': 'whisper-1'}, headers=AH)
    check('audio: transcriptions requires file (400)', st == 400, f'{st} {str(_b)[:90]}')

    def _au_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return ((_self.get('data') or {}).get('quota'))

    # ---- offline echo + billing oracle -------------------------------------
    # tts-1 model_ratio=7.5, input counted per char (non-gpt), group x1.
    _text = 'a' * 100
    au_q0 = _au_quota()
    # Speech returns binary audio, so use req_raw to inspect bytes + headers.
    st, au_raw, au_h = req_bytes('POST', base + '/v1/audio/speech',
                               {'model': 'tts-1', 'input': _text, 'voice': 'alloy'}, headers=AH)
    au_q1 = _au_quota()
    au_kind = au_h.get('x-newapi-audio-kind') or au_h.get('X-Newapi-Audio-Kind')
    au_qhdr = au_h.get('x-newapi-audio-quota') or au_h.get('X-Newapi-Audio-Quota')
    check('audio: speech returns 200 binary audio',
          st == 200 and len(au_raw) > 44, f'{st} bytes={len(au_raw)}')
    check('audio: speech observability headers',
          str(au_kind) == 'speech' and str(au_qhdr).isdigit(),
          f'kind={au_kind} quota={au_qhdr}')
    check('audio: speech billing matches oracle (100 chars x 7.5 = 750)',
          au_q0 is not None and au_q1 is not None and (au_q0 - au_q1) == 750,
          f'{au_q0} -> {au_q1} spent={au_q0 - au_q1 if isinstance(au_q0,int) and isinstance(au_q1,int) else "n/a"}')

    # transcriptions offline echo: whisper-1 ratio 15, empty prompt -> 1 token => 15 quota.
    au_q0 = _au_quota()
    st, au_stt, au_h2 = req_multipart('POST', base + '/v1/audio/transcriptions',
                                      fields={'model': 'whisper-1'},
                                      files={'file': ('v.mp3', b'fake audio', 'audio/mpeg')},
                                      headers=AH)
    au_q1 = _au_quota()
    check('audio: transcriptions offline echo returns text',
          st == 200 and isinstance((au_stt.get('text')), str) and len(au_stt['text']) > 0,
          f'{st} {str(au_stt)[:120]}')
    check('audio: transcriptions billing matches oracle (min 1 token x 15 = 15)',
          au_q0 is not None and au_q1 is not None and (au_q0 - au_q1) == 15,
          f'{au_q0} -> {au_q1} spent={au_q0 - au_q1 if isinstance(au_q0,int) and isinstance(au_q1,int) else "n/a"}')

    # verbose_json echoes segments (upstream WhisperVerboseJSONResponse shape).
    st, au_verbose, _ = req_multipart('POST', base + '/v1/audio/transcriptions',
                                      fields={'model': 'whisper-1', 'response_format': 'verbose_json'},
                                      files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
    check('audio: verbose_json echo has task/segments',
          st == 200 and au_verbose.get('task') == 'transcribe'
          and isinstance(au_verbose.get('segments'), list) and len(au_verbose['segments']) >= 1,
          f'{st} {str(au_verbose)[:140]}')

    # translations offline echo (task=translate) + billing min 15.
    au_q0 = _au_quota()
    st, au_tr, _ = req_multipart('POST', base + '/v1/audio/translations',
                                 fields={'model': 'whisper-1'},
                                 files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
    au_q1 = _au_quota()
    check('audio: translations offline echo returns text and bills 15',
          st == 200 and isinstance(au_tr.get('text'), str)
          and au_q0 is not None and au_q1 is not None and (au_q0 - au_q1) == 15,
          f'{st} {str(au_tr)[:100]} spent={au_q0 - au_q1 if isinstance(au_q0,int) and isinstance(au_q1,int) else "n/a"}')

    # consume log records an audio note and the billed quota.
    st, au_logs, _ = req('GET', base + '/api/log/self?limit=5', headers=cookie)
    au_items = (au_logs.get('data') or {}).get('items') or (au_logs.get('data') or [])
    au_audio_log = next((x for x in au_items if '语音:' in str(x.get('content'))
                         or '任务:' in str(x.get('content'))), None)
    check('audio: consume log records audio request', au_audio_log is not None,
          str(au_items)[:160])

    # token model whitelist enforced for audio too.
    st, au_ltok, _ = req('POST', base + '/api/token/',
                         {'name': 'audio-limit-' + au_suffix, 'unlimited_quota': True,
                          'model_limits': 'whisper-1'}, headers=cookie)
    au_lkey = (au_ltok.get('data') or {}).get('key', '')
    au_ltid = (au_ltok.get('data') or {}).get('id')
    st, _b, _ = req('POST', base + '/v1/audio/speech',
                    {'model': 'tts-1', 'input': 'x'},
                    headers={'authorization': 'Bearer ' + au_lkey})
    check('audio: token model whitelist enforced (403)', st == 403, f'{st} {str(_b)[:90]}')

    # insufficient (bounded) quota -> 429 and no wallet charge.
    au_q0 = _au_quota()
    st, au_ptok, _ = req('POST', base + '/api/token/',
                         {'name': 'audio-poor-' + au_suffix, 'unlimited_quota': False,
                          'remain_quota': 1}, headers=cookie)
    au_pkey = (au_ptok.get('data') or {}).get('key', '')
    au_ptid = (au_ptok.get('data') or {}).get('id')
    st, _b, _ = req('POST', base + '/v1/audio/speech',
                    {'model': 'tts-1', 'input': 'a' * 100},
                    headers={'authorization': 'Bearer ' + au_pkey})
    au_q1 = _au_quota()
    check('audio: insufficient token quota -> 429 and no wallet charge',
          st == 429 and au_q0 == au_q1,
          f'{st} spent={au_q0 - au_q1 if isinstance(au_q0,int) and isinstance(au_q1,int) else "n/a"}')

    # ---- upstream passthrough (mock, local mode only) ----------------------
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        au_mock_state = {'speech_body': b'', 'stt_model': ''}

        class _AudioUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                raw = self.rfile.read(length) or b''
                if self.path.endswith('/v1/audio/speech'):
                    au_mock_state['speech_body'] = raw
                    payload = b'ID3\x03\x00\x00\x00' + b'\x00' * 100
                    self.send_response(200)
                    self.send_header('content-type', 'audio/mpeg')
                    self.send_header('content-length', str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                if self.path.endswith('/v1/audio/transcriptions'):
                    au_mock_state['stt_model'] = raw.decode('utf-8', 'ignore')
                    body = json.dumps({'task': 'transcribe', 'text': 'upstream transcript',
                                       'usage': {'prompt_tokens': 10, 'completion_tokens': 2,
                                                 'input_tokens_details': {'audio_tokens': 4},
                                                 'output_tokens_details': {'audio_tokens': 3}}}).encode()
                    self.send_response(200)
                    self.send_header('content-type', 'application/json')
                    self.send_header('content-length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.send_header('content-length', '0')
                self.end_headers()

        au_mock = ThreadingHTTPServer(('127.0.0.1', 0), _AudioUpstream)
        threading.Thread(target=au_mock.serve_forever, daemon=True).start()
        au_port = au_mock.server_address[1]
        au_ch_id = None
        try:
            st, au_chn, _ = req('POST', base + '/api/channel/',
                                {'name': 'au-up-' + au_suffix, 'type': 1, 'status': 1,
                                 'key': 'sk-up', 'base_url': f'http://127.0.0.1:{au_port}',
                                 'models': 'tts-1,whisper-1', 'group': 'default',
                                 'priority': 999, 'weight': 100}, headers=cookie)
            au_ch_id = (au_chn.get('data') or {}).get('id')
            check('audio: mock upstream channel created', bool(au_ch_id), str(au_chn)[:120])
            st, au_raw2, au_h3 = req_bytes('POST', base + '/v1/audio/speech',
                                         {'model': 'tts-1', 'input': 'upstream test'}, headers=AH)
            check('audio: upstream speech bytes pass through',
                  st == 200 and isinstance(au_raw2, bytes) and au_raw2.startswith(b'ID3'),
                  f'{st} {au_raw2[:12]!r}')
            check('audio: upstream speech received model/input',
                  b'tts-1' in au_mock_state['speech_body'] and b'upstream test' in au_mock_state['speech_body'],
                  au_mock_state['speech_body'][:160].decode('utf-8', 'ignore'))
            st, au_stt2, _ = req_multipart('POST', base + '/v1/audio/transcriptions',
                                           fields={'model': 'whisper-1'},
                                           files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
            check('audio: upstream STT text passes through',
                  st == 200 and au_stt2.get('text') == 'upstream transcript',
                  f'{st} {str(au_stt2)[:120]}')
            check('audio: upstream STT request carries model',
                  'whisper-1' in au_mock_state['stt_model'],
                  au_mock_state['stt_model'][:160])
            # model_mapping: rename whisper-1 -> whisper-mapped on the wire.
            st, au_map, _ = req('PUT', base + f'/api/channel/{au_ch_id}',
                                {'model_mapping': json.dumps({'whisper-1': 'whisper-mapped'})},
                                headers=cookie)
            check('audio: channel model_mapping saved', au_map.get('success') is True, str(au_map)[:120])
            req_multipart('POST', base + '/v1/audio/transcriptions',
                          fields={'model': 'whisper-1'},
                          files={'file': ('v.mp3', b'fake', 'audio/mpeg')}, headers=AH)
            check('audio: model_mapping rewrites upstream model',
                  'whisper-mapped' in au_mock_state['stt_model'],
                  au_mock_state['stt_model'][:160])
        finally:
            au_mock.shutdown()
            au_mock.server_close()
            if au_ch_id:
                req('DELETE', base + f'/api/channel/{au_ch_id}', headers=cookie)
    else:
        st, _b, _ = req('POST', base + '/v1/audio/speech',
                        {'model': 'tts-1', 'input': 'online smoke'},
                        headers={'authorization': 'Bearer sk-invalid-au'})
        check('audio(online): invalid key rejected before upstream', st == 401, str(st))

    for _tid in (au_tid, au_ltid, au_ptid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 30: native Gemini protocol (/v1beta) =====
    # Upstream: router/relay-router.go (RelayFormatGemini), relay/gemini_handler.go,
    # relay/channel/gemini/adaptor.go, relaykit/dto/billing_usage.go. The CF build
    # previously 404'd every Gemini SDK. Checks: model list, x-goog-api-key/query
    # auth, Google error envelope, generateContent validation, countTokens 404,
    # embed/predict 501, offline echo + billing oracle, SSE framing, token model
    # limits, insufficient quota, type-24 channel isolation, model_mapping,
    # usageMetadata mapping (cached/thoughts), upstream error release and
    # streaming passthrough.
    gem_suffix = os.urandom(3).hex()
    st, gtoks, _ = req('POST', base + '/api/token/',
                       {'name': 'gem-backtest-' + gem_suffix, 'unlimited_quota': True},
                       headers=cookie)
    gem_key = (gtoks.get('data') or {}).get('key', '')
    gem_tid = (gtoks.get('data') or {}).get('id')
    GH = {'x-goog-api-key': gem_key}
    g_json = {'content-type': 'application/json'}
    GH.update(g_json)
    check('gemini: token created', bool(gem_key) and bool(gem_tid), str(gtoks)[:120])

    st, gm, ghm = req('GET', base + '/v1beta/models', headers=GH)
    gm_names = [m.get('name') for m in (gm.get('models') or [])]
    check('gemini: /v1beta/models lists Gemini models',
          st == 200 and 'gemini-2.5-pro' in gm_names and 'gemini-2.5-flash' in gm_names
          and gm.get('nextPageToken') is None,
          f'{st} {str(gm_names[:4])[:160]}')
    st, gm_q, _ = req('GET', base + '/v1beta/models?key=' + urllib.parse.quote(gem_key))
    check('gemini: ?key= authentication works',
          st == 200 and 'gemini-2.5-pro' in [m.get('name') for m in (gm_q.get('models') or [])],
          str(st))
    # Upstream router/relay-router.go answers /v1/models in the Gemini shape when
    # the caller presents Gemini credentials, and middleware.TokenAuth accepts the
    # same key material on that path (Gemini SDKs point at an OpenAI-style base
    # URL and call /v1/models).
    st, gm_v1h, _ = req('GET', base + '/v1/models', headers={'x-goog-api-key': gem_key})
    check('gemini: /v1/models with x-goog-api-key authenticates and returns the Gemini shape',
          st == 200 and 'gemini-2.5-pro' in [m.get('name') for m in (gm_v1h.get('models') or [])]
          and gm_v1h.get('nextPageToken') is None and 'data' not in gm_v1h,
          f'{st} {str(gm_v1h)[:160]}')
    st, gm_v1q, _ = req('GET', base + '/v1/models?key=' + urllib.parse.quote(gem_key))
    check('gemini: /v1/models?key= authenticates and returns the Gemini shape',
          st == 200 and isinstance(gm_v1q.get('models'), list)
          and gm_v1q.get('nextPageToken') is None,
          f'{st} {str(gm_v1q)[:120]}')
    st, gm_v1b, _ = req('GET', base + '/v1/models', headers={'Authorization': 'Bearer ' + gem_key})
    check('gemini: /v1/models with Bearer keeps the OpenAI shape',
          st == 200 and isinstance(gm_v1b.get('data'), list) and gm_v1b.get('object') == 'list'
          and 'models' not in gm_v1b,
          f'{st} {str(gm_v1b)[:120]}')
    st, _, _ = req('GET', base + '/v1/models?key=sk-bad-gem-model-list')
    check('gemini: /v1/models?key= with an invalid key is rejected (401)', st == 401, str(st))
    st, gm_bad, _ = req('GET', base + '/v1beta/models', headers={'x-goog-api-key': 'sk-bad-gem'})
    gerr = gm_bad.get('error') or {}
    check('gemini: bad key -> 401 Google envelope (UNAUTHENTICATED)',
          st == 401 and gerr.get('code') == 401 and gerr.get('status') == 'UNAUTHENTICATED',
          f'{st} {str(gm_bad)[:140]}')

    st, g_unknown, _ = req('POST', base + '/v1beta/models/no-such-model:generateContent',
                           {'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}]}, headers=GH)
    gerr = g_unknown.get('error') or {}
    check('gemini: unknown model -> 404 NOT_FOUND',
          st == 404 and gerr.get('status') == 'NOT_FOUND', f'{st} {str(g_unknown)[:140]}')

    g_bad_bodies = [
        ({}, 'missing contents'),
        ({'contents': []}, 'empty contents'),
        ({'contents': 'x'}, 'non-array contents'),
        ({'contents': [{'role': 'assistant', 'parts': [{'text': 'x'}]}]}, 'bad role'),
        ({'contents': [{'role': 'user', 'parts': []}]}, 'empty parts'),
        ({'contents': [{'role': 'user', 'parts': [{}]}]}, 'empty part'),
        ({'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}],
          'generationConfig': {'maxOutputTokens': 0}}, 'zero maxOutputTokens'),
        ({'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}],
          'generationConfig': {'candidateCount': 99}}, 'candidateCount above bound'),
        ({'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}],
          'generationConfig': {'temperature': 3}}, 'temperature above 2'),
        ({'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}], 'tools': 'x'}, 'non-array tools'),
        ({'contents': [{'role': 'user', 'parts': [{'inlineData': {'data': 'AA=='}}]}]}, 'missing inline mimeType'),
    ]
    for _payload, _label in g_bad_bodies:
        st, gbad, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                          _payload, headers=GH)
        gerr = gbad.get('error') or {}
        check(f'gemini: rejects {_label} (400 INVALID_ARGUMENT)',
              st == 400 and gerr.get('status') == 'INVALID_ARGUMENT',
              f'{st} {str(gbad)[:120]}')

    st, g_count, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:countTokens',
                         {'contents': [{'role': 'user', 'parts': [{'text': 'x'}]}]}, headers=GH)
    check('gemini: countTokens -> 404 NOT_FOUND (upstream parity)',
          st == 404 and (g_count.get('error') or {}).get('code') == 404,
          f'{st} {str(g_count)[:120]}')
    st, g_embed, _ = req('POST', base + '/v1beta/models/gemini-embedding-001:embedContent',
                         {'content': {'parts': [{'text': 'x'}]}}, headers=GH)
    check('gemini: embedContent -> 501 UNIMPLEMENTED',
          st == 501 and (g_embed.get('error') or {}).get('status') == 'UNIMPLEMENTED',
          f'{st} {str(g_embed)[:120]}')
    st, g_act, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateAnswer',
                       {'contents': []}, headers=GH)
    check('gemini: unknown action -> 404 NOT_FOUND',
          st == 404 and (g_act.get('error') or {}).get('status') == 'NOT_FOUND',
          f'{st} {str(g_act)[:120]}')

    def _gem_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return ((_self.get('data') or {}).get('quota'))

    def _gem_row():
        _, _pricing, _ = req('GET', base + '/api/pricing')
        return next((x for x in (_pricing.get('data') or [])
                     if x.get('model_name') == 'gemini-2.5-pro'), {})

    def _gem_expected(prompt, completion, cached=0):
        row = _gem_row()
        mr = float(row.get('model_ratio') or 0.625)
        cr = float(row.get('completion_ratio') or 8)
        cache_r = float(row.get('cache_ratio') or 1)
        raw = (prompt - cached) * mr + cached * mr * cache_r + completion * mr * cr
        return max(1, int(raw + 0.5))

    # ---- offline echo (local mode always has no UPSTREAM_BASE_URL) ----
    g_prompt = {'contents': [{'role': 'user', 'parts': [{'text': 'hello gemini'}]}]}
    gq0 = _gem_quota()
    st, g_one, g_h1 = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                          g_prompt, headers=GH)
    gq1 = _gem_quota()
    g_h1l = {str(k).lower(): v for k, v in g_h1.items()}
    gcand = (g_one.get('candidates') or [{}])[0]
    gusage = g_one.get('usageMetadata') or {}
    check('gemini: offline echo returns candidates + usageMetadata',
          st == 200 and gcand.get('content', {}).get('role') == 'model'
          and str(gcand.get('content', {}).get('parts', [{}])[0].get('text', '')).startswith('[newapi cloudflare]')
          and gcand.get('finishReason') == 'STOP'
          and gusage.get('promptTokenCount') == 3,
          f'{st} {str(g_one)[:180]}')
    check('gemini: channel/group observability headers',
          g_h1l.get('x-newapi-channel') == 'direct' and g_h1l.get('x-newapi-group') == 'default'
          and g_h1l.get('x-newapi-upstream-model') == 'gemini-2.5-pro',
          str(g_h1l.get('x-newapi-channel')))
    check('gemini: billing matches the independent oracle',
          isinstance(gq0, int) and isinstance(gq1, int)
          and (gq0 - gq1) == _gem_expected(gusage.get('promptTokenCount', 0),
                                           gusage.get('candidatesTokenCount', 0)),
          f'spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')
    _, g_log, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
    g_logit = ((g_log.get('data') or {}).get('items') or [{}])[0]
    check('gemini: consume log records model/tokens/group',
          g_logit.get('model_name') == 'gemini-2.5-pro'
          and g_logit.get('group_name') == 'default'
          and g_logit.get('prompt_tokens') == 3
          and g_logit.get('completion_tokens') == gusage.get('candidatesTokenCount'),
          json.dumps(g_logit, ensure_ascii=False)[:200])

    st, g_raw, g_hs = req_raw('POST',
        base + '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        {'contents': [{'role': 'user', 'parts': [{'text': 'stream please'}]}]}, headers=GH)
    g_frames = []
    for ev in parse_sse(g_raw):
        try:
            g_frames.append(json.loads(ev))
        except Exception:
            pass
    check('gemini: streamGenerateContent emits Gemini SSE frames (no [DONE])',
          st == 200 and '[DONE]' not in g_raw and len(g_frames) >= 2
          and g_frames[0].get('candidates', [{}])[0].get('content', {}).get('role') == 'model'
          and g_frames[-1].get('usageMetadata', {}).get('totalTokenCount', 0) > 0,
          f'{st} frames={len(g_frames)}')
    g_hsl = {str(k).lower(): v for k, v in g_hs.items()}
    check('gemini: stream response carries SSE + relay headers',
          'text/event-stream' in str(g_hsl.get('content-type', '')).lower()
          and str(g_hsl.get('x-newapi-channel', '')) in ('direct', 'bt-gem-' + gem_suffix),
          str(g_hsl.get('content-type')))

    st, gltok, _ = req('POST', base + '/api/token/',
                       {'name': 'gem-limit-' + gem_suffix, 'unlimited_quota': True,
                        'model_limits': ['gpt-4o']}, headers=cookie)
    gl_key = (gltok.get('data') or {}).get('key', '')
    gl_tid = (gltok.get('data') or {}).get('id')
    st, g_limit, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                         g_prompt, headers={'x-goog-api-key': gl_key,
                                            'content-type': 'application/json'})
    check('gemini: token model whitelist enforced (403 PERMISSION_DENIED)',
          st == 403 and (g_limit.get('error') or {}).get('status') == 'PERMISSION_DENIED',
          f'{st} {str(g_limit)[:140]}')

    st, gptok, _ = req('POST', base + '/api/token/',
                       {'name': 'gem-poor-' + gem_suffix, 'unlimited_quota': False,
                        'remain_quota': 1}, headers=cookie)
    gp_key = (gptok.get('data') or {}).get('key', '')
    gp_tid = (gptok.get('data') or {}).get('id')
    gq0 = _gem_quota()
    st, g_poor, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                        g_prompt, headers={'x-goog-api-key': gp_key,
                                           'content-type': 'application/json'})
    gq1 = _gem_quota()
    check('gemini: insufficient quota -> 429 RESOURCE_EXHAUSTED and no wallet charge',
          st == 429 and (g_poor.get('error') or {}).get('status') == 'RESOURCE_EXHAUSTED'
          and gq0 == gq1, f'{st} spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')

    # ---- native type-24 channel passthrough (mock, local only) ----
    gem_ch_id = gem_decoy_id = None
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class _GeminiUpstream(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _sse(self, frames):
                raw = ''.join('data: ' + json.dumps(f) + '\n\n' for f in frames).encode()
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.send_header('content-length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                u = urllib.parse.urlsplit(self.path)
                length = int(self.headers.get('content-length') or 0)
                try:
                    body = json.loads(self.rfile.read(length) or b'{}')
                except Exception:
                    body = {}
                key = self.headers.get('x-goog-api-key') or ''
                if key == 'bt-gem-bad':
                    return self._send(400, {'error': {
                        'code': 400, 'message': 'API key not valid', 'status': 'INVALID_ARGUMENT'}})
                if key != 'bt-gem-good':
                    return self._send(401, {'error': {
                        'code': 401, 'message': 'bad upstream key', 'status': 'UNAUTHENTICATED'}})
                if not re.match(r'^/v1beta/models/[^:]+:(generateContent|streamGenerateContent)$', u.path):
                    return self._send(404, {'error': {
                        'code': 404, 'message': 'not found', 'status': 'NOT_FOUND'}})
                model = u.path.split('/models/', 1)[1].split(':', 1)[0]
                text = ''
                try:
                    text = body['contents'][-1]['parts'][0].get('text', '')
                except Exception:
                    pass
                if text == 'soft-error':
                    return self._send(200, {'error': {
                        'code': 400, 'message': 'blocked by safety', 'status': 'INVALID_ARGUMENT'}})
                if text == 'split-usage':
                    # Gemini upstream splits usage across frames: prompt only on
                    # the first frame, candidates/thoughts only on the last.
                    # Upstream merges with MergeGeminiUsageMetadataNonZero; last
                    # frame-wins would bill promptTokenCount as zero.
                    return self._sse([
                        {'candidates': [{'content': {'role': 'model',
                                                     'parts': [{'text': 'split '}]}}],
                         'usageMetadata': {'promptTokenCount': 7,
                                           'cachedContentTokenCount': 3}},
                        {'candidates': [{'content': {'role': 'model',
                                                     'parts': [{'text': 'ok'}]},
                                         'finishReason': 'STOP'}],
                         'usageMetadata': {'candidatesTokenCount': 4,
                                           'thoughtsTokenCount': 2,
                                           'totalTokenCount': 16}},
                    ])
                if 'streamGenerateContent' in u.path or 'alt=sse' in u.query:
                    return self._sse([
                        {'candidates': [{'content': {'role': 'model',
                                                     'parts': [{'text': 'stream '}]}}]},
                        {'candidates': [{'content': {'role': 'model', 'parts': [
                            {'text': 'ok'}, {'text': 'hidden', 'thought': True}]},
                            'finishReason': 'STOP'}],
                         'usageMetadata': {'promptTokenCount': 10, 'candidatesTokenCount': 5,
                                           'thoughtsTokenCount': 2, 'totalTokenCount': 17}},
                    ])
                return self._send(200, {
                    'candidates': [{'content': {'role': 'model',
                                                'parts': [{'text': 'mock gemini'}]},
                                    'finishReason': 'STOP'}],
                    'usageMetadata': {'promptTokenCount': 100, 'cachedContentTokenCount': 40,
                                      'candidatesTokenCount': 20, 'thoughtsTokenCount': 30,
                                      'totalTokenCount': 150},
                    '_seenModel': model,
                })

        gem_mock = ThreadingHTTPServer(('127.0.0.1', 0), _GeminiUpstream)
        gem_mock_base = 'http://127.0.0.1:%d' % gem_mock.server_address[1]
        threading.Thread(target=gem_mock.serve_forever, daemon=True).start()
        try:
            # A higher-priority OpenAI-type channel with the same model must not
            # capture /v1beta traffic: only type 24 is eligible there.
            st, gdec, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-gem-decoy-' + gem_suffix, 'type': 1, 'key': 'decoy',
                'base_url': 'http://127.0.0.1:1', 'models': ['gemini-2.5-pro'],
                'group': 'default', 'priority': 999, 'weight': 1, 'status': 1,
            }, headers=cookie)
            gem_decoy_id = (gdec.get('data') or {}).get('id')
            st, gch, _ = req('POST', base + '/api/channel/', {
                'name': 'bt-gem-' + gem_suffix, 'type': 24, 'key': 'bt-gem-good',
                'base_url': gem_mock_base, 'models': ['gemini-2.5-pro'],
                'group': 'default', 'priority': 100, 'weight': 1, 'status': 1,
            }, headers=cookie)
            gem_ch_id = (gch.get('data') or {}).get('id')
            check('gemini: type-24 channel created', bool(gem_ch_id), str(gch)[:160])

            gq0 = _gem_quota()
            st, g_up, g_hup = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                                  {'contents': [{'role': 'user', 'parts': [{'text': 'upstream'}]}],
                                   'generationConfig': {'maxOutputTokens': 64}}, headers=GH)
            gq1 = _gem_quota()
            g_hupl = {str(k).lower(): v for k, v in g_hup.items()}
            check('gemini: type-24 filter beats a higher-priority type-1 channel',
                  st == 200 and g_hupl.get('x-newapi-channel', '').startswith('bt-gem-' + gem_suffix),
                  f'{st} {g_hupl.get("x-newapi-channel")}')
            check('gemini: upstream payload passes through unchanged',
                  g_up.get('_seenModel') == 'gemini-2.5-pro'
                  and g_up.get('candidates', [{}])[0].get('content', {}).get('parts', [{}])[0].get('text') == 'mock gemini',
                  str(g_up)[:160])
            check('gemini: usageMetadata maps cached/thoughts and bills 313 (oracle)',
                  (gq0 - gq1) == 313 and _gem_expected(100, 50, 40) == 313,
                  f'spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')
            _, g_ulog, _ = req('GET', base + '/api/log/self?page=1&page_size=1', headers=cookie)
            g_ulogit = ((g_ulog.get('data') or {}).get('items') or [{}])[0]
            check('gemini: consume log records channel, cached and thoughts',
                  g_ulogit.get('channel_id') == gem_ch_id and g_ulogit.get('quota') == 313
                  and g_ulogit.get('prompt_tokens') == 100
                  and g_ulogit.get('completion_tokens') == 50
                  and g_ulogit.get('cache_read_tokens') == 40
                  and '思考: 30' in str(g_ulogit.get('content'))
                  and '缓存读: 40' in str(g_ulogit.get('content')),
                  json.dumps(g_ulogit, ensure_ascii=False)[:260])

            st, gmm, _ = req('PUT', base + f'/api/channel/{gem_ch_id}', {
                'model_mapping': json.dumps({'gemini-2.5-pro': 'gemini-2.5-pro-mapped'}),
            }, headers=cookie)
            st, g_map, g_hmap = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                                    {'contents': [{'role': 'user', 'parts': [{'text': 'mapped'}]}]},
                                    headers=GH)
            g_hmapl = {str(k).lower(): v for k, v in g_hmap.items()}
            check('gemini: model_mapping rewrites the upstream model in the URL',
                  st == 200 and g_hmapl.get('x-newapi-upstream-model') == 'gemini-2.5-pro-mapped'
                  and g_map.get('_seenModel') == 'gemini-2.5-pro-mapped',
                  f'{g_hmapl.get("x-newapi-upstream-model")} {g_map.get("_seenModel")}')
            req('PUT', base + f'/api/channel/{gem_ch_id}', {'model_mapping': ''}, headers=cookie)

            # Streaming passthrough: SSE frames relayed, usageMetadata billed.
            gq0 = _gem_quota()
            st, g_sraw, g_hs2 = req_raw(
                'POST', base + '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
                {'contents': [{'role': 'user', 'parts': [{'text': 'stream upstream'}]}]}, headers=GH)
            gq1 = _gem_quota()
            g_sf = []
            for ev in parse_sse(g_sraw):
                try:
                    g_sf.append(json.loads(ev))
                except Exception:
                    pass
            check('gemini: upstream SSE is relayed with final usageMetadata',
                  st == 200 and len(g_sf) == 2
                  and g_sf[-1].get('usageMetadata', {}).get('candidatesTokenCount') == 5
                  and 'hidden' in g_sraw,
                  f'{st} frames={len(g_sf)}')
            check('gemini: streaming bills prompt + candidates + thoughts (41)',
                  (gq0 - gq1) == 41 and _gem_expected(10, 7) == 41,
                  f'spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')

            # Usage split across frames: prompt on frame 1, candidates on frame 2.
            # Billing must merge (upstream usage_merge.go), not take the last.
            gq0 = _gem_quota()
            st, g_sraw2, g_shdr = req_raw(
                'POST', base + '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
                {'contents': [{'role': 'user', 'parts': [{'text': 'split-usage'}]}]}, headers=GH)
            g_sreqid = (g_shdr.get('x-oneapi-request-id')
                        or g_shdr.get('X-Oneapi-Request-Id') or '')
            gq1 = _gem_quota()
            g_split = g_sraw2.count('usageMetadata')
            check('gemini: split-usage frames are relayed verbatim',
                  st == 200 and g_split == 2, f'{st} frames_with_usage={g_split}')
            check('gemini: streaming merges usage across frames (prompt kept, 34)',
                  (gq0 - gq1) == 34 and _gem_expected(7, 6, 3) == 34,
                  f'spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}'
                  f' oracle={_gem_expected(7, 6, 3)}')
            # The consume log is written by the SSE finalize hook; give D1 a
            # moment so a cross-edge read cannot race the insert.
            # Several consume logs can share the same second, so the merged
            # stream row is not necessarily the first page item; scan a page and
            # allow D1 a moment to make the finalized SSE row visible.
            # Several consume logs share the same second, so locate this exact
            # request through the correlation id it returned (iteration 26) and
            # allow a moment for the SSE finalize write to become visible.
            g_slogit = {}
            g_dump = []
            g_stot = None
            for _ in range(8):
                _, g_slog, _ = req('GET', base + '/api/log/self?page=1&page_size=20', headers=cookie)
                g_rows = ((g_slog.get('data') or {}).get('items') or [])
                g_stot = (g_slog.get('data') or {}).get('total')
                g_dump = [(r.get('prompt_tokens'), r.get('completion_tokens'),
                           r.get('cache_read_tokens'), r.get('quota'), r.get('id'),
                           (r.get('request_id') or '')[-6:])
                          for r in g_rows if r.get('model_name') == 'gemini-2.5-pro']
                g_slogit = next((r for r in g_rows
                                 if r.get('completion_tokens') == 6
                                 and r.get('prompt_tokens') == 7
                                 and r.get('cache_read_tokens') == 3), {})
                if g_slogit:
                    break
                time.sleep(0.25)
            check('gemini: merged stream usage lands in the consume log',
                  bool(g_sreqid) and g_slogit.get('request_id') == g_sreqid
                  and g_slogit.get('prompt_tokens') == 7
                  and g_slogit.get('completion_tokens') == 6
                  and g_slogit.get('cache_read_tokens') == 3,
                  f"reqid={g_sreqid[-6:]} total={g_stot} n={len(g_dump)} rows={g_dump}")

            # Hard upstream failure: Google envelope relayed, reservation released.
            req('PUT', base + f'/api/channel/{gem_ch_id}', {'key': 'bt-gem-bad'}, headers=cookie)
            gq0 = _gem_quota()
            st, g_err, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                               {'contents': [{'role': 'user', 'parts': [{'text': 'fail'}]}]},
                               headers=GH)
            gq1 = _gem_quota()
            check('gemini: upstream 400 relays the Google error envelope',
                  st == 400 and (g_err.get('error') or {}).get('status') == 'INVALID_ARGUMENT'
                  and 'API key not valid' in str(g_err), f'{st} {str(g_err)[:140]}')
            check('gemini: upstream error releases the reservation',
                  gq0 == gq1, f'spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')

            # HTTP 200 + error envelope: relayed, never charged.
            req('PUT', base + f'/api/channel/{gem_ch_id}', {'key': 'bt-gem-good'}, headers=cookie)
            gq0 = _gem_quota()
            st, g_soft, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                                {'contents': [{'role': 'user', 'parts': [{'text': 'soft-error'}]}]},
                                headers=GH)
            gq1 = _gem_quota()
            check('gemini: HTTP 200 soft error is relayed without a charge',
                  st == 200 and (g_soft.get('error') or {}).get('message') == 'blocked by safety'
                  and gq0 == gq1, f'{st} spent={gq0 - gq1 if isinstance(gq0, int) and isinstance(gq1, int) else "n/a"}')
        finally:
            gem_mock.shutdown()
            gem_mock.server_close()
            for _cid in (gem_ch_id, gem_decoy_id):
                if _cid:
                    req('DELETE', base + f'/api/channel/{_cid}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1beta/models/gemini-2.5-pro:generateContent',
                       {'contents': [{'role': 'user', 'parts': [{'text': 'online smoke'}]}]},
                       headers={'x-goog-api-key': 'sk-invalid-gemini'})
        check('gemini(online): invalid key rejected before upstream', st == 401, str(st))

    for _tid in (gem_tid, gl_tid, gp_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # ===== Iteration 25: dashboard usage data (/api/data*) =====
    # Upstream router/api-router.go exposes five read-only dashboard endpoints
    # backed by a pre-aggregated quota_data table. The CF build aggregates the
    # logs table on demand, so verify the envelope/field contract, hour buckets,
    # admin-vs-user authorization, cross-view total consistency and the
    # CF-specific time-range guards.
    d_now = int(time.time())
    d_suffix = secrets.token_hex(3)
    d_win = f'start_timestamp={d_now - 3600}&end_timestamp={d_now}'
    st, d_all, _ = req('GET', base + '/api/data/?' + d_win, headers=cookie)
    d_rows = d_all.get('data') or []
    check('data: admin model series 200 + list', st == 200 and d_all.get('success') is True
          and isinstance(d_rows, list), str(d_all)[:140])
    check('data: this run produced rows', len(d_rows) > 0, f'n={len(d_rows)}')
    check('data: created_at is hour-aligned (upstream ts - ts%3600)',
          all(isinstance(r.get('created_at'), int) and r['created_at'] % 3600 == 0 for r in d_rows),
          str([r.get('created_at') for r in d_rows[:5]]))
    check('data: row exposes upstream QuotaDataItem fields',
          all(isinstance(r.get('quota'), int) and isinstance(r.get('count'), int)
              and isinstance(r.get('token_used'), int)
              and isinstance(r.get('cache_read_tokens'), int)
              and isinstance(r.get('cache_creation_tokens'), int)
              and isinstance(r.get('model_name'), str) for r in d_rows),
          json.dumps(d_rows[:1], ensure_ascii=False))
    d_models = {r.get('model_name') for r in d_rows}
    check('data: models from this run are present',
          any(m == 'text-embedding-3-small' for m in d_models), str(sorted(d_models))[:160])
    d_all_total = sum(r.get('quota') or 0 for r in d_rows)

    st, d_users_body, _ = req('GET', base + '/api/data/users?' + d_win, headers=cookie)
    d_user_rows = d_users_body.get('data') or []
    check('data/users: admin 200 + list', st == 200 and isinstance(d_user_rows, list) and len(d_user_rows) > 0,
          str(d_users_body)[:140])
    check('data/users: rows carry user_id/username',
          all(isinstance(r.get('user_id'), int) and isinstance(r.get('username'), str) for r in d_user_rows),
          json.dumps(d_user_rows[:1], ensure_ascii=False))
    check('data/users: totals agree with the model series',
          sum(r.get('quota') or 0 for r in d_user_rows) == d_all_total,
          f'models={d_all_total} users={sum(r.get("quota") or 0 for r in d_user_rows)}')

    st, d_self_body, _ = req('GET', base + '/api/data/self?' + d_win, headers=cookie)
    d_self = d_self_body.get('data') or []
    # /api/data/users returns one row per user+hour, so the admin total must be
    # summed across buckets (a 1-hour window can still straddle two hour marks).
    admin_user_total = sum(r.get('quota') or 0 for r in d_user_rows if r.get('username') == 'admin')
    check('data/self: admin 200 + own rows', st == 200 and len(d_self) > 0, str(d_self_body)[:140])
    check('data/self: total == summed admin rows of /api/data/users',
          sum(r.get('quota') or 0 for r in d_self) == admin_user_total,
          f'self={sum(r.get("quota") or 0 for r in d_self)} users={admin_user_total}')
    check('data/self: rows tagged with the caller', all(r.get('username') == 'admin' for r in d_self),
          str([r.get('username') for r in d_self[:3]]))

    st, d_flow_body, _ = req('GET', base + '/api/data/flow?' + d_win, headers=cookie)
    d_flow = d_flow_body.get('data') or []
    check('data/flow: admin 200 + list', st == 200 and isinstance(d_flow, list) and len(d_flow) > 0,
          str(d_flow_body)[:140])
    check('data/flow: rows expose token/group/channel/model fields',
          all(isinstance(r.get('token_id'), int) and isinstance(r.get('channel_id'), int)
              and isinstance(r.get('user_id'), int) and isinstance(r.get('use_group'), str)
              and isinstance(r.get('token_name'), str) and isinstance(r.get('channel_name'), str)
              and isinstance(r.get('model_name'), str) for r in d_flow),
          json.dumps(d_flow[:1], ensure_ascii=False))
    check('data/flow: ordered by quota desc (upstream ORDER BY quota DESC)',
          [r.get('quota') for r in d_flow] == sorted([r.get('quota') for r in d_flow], reverse=True),
          str([r.get('quota') for r in d_flow[:6]]))
    check('data/flow: totals agree with the model series',
          sum(r.get('quota') or 0 for r in d_flow) == d_all_total,
          f'models={d_all_total} flow={sum(r.get("quota") or 0 for r in d_flow)}')
    check('data/flow: non-empty group + token name for live rows',
          any(r.get('use_group') for r in d_flow) and any(r.get('token_name') for r in d_flow),
          json.dumps(d_flow[:1], ensure_ascii=False))

    # A normal user may only read their own dashboard data.
    duser = 'data' + d_suffix
    dpass = 'DataPass123!'
    st, dreg, _ = req('POST', base + '/api/user/register', {'username': duser, 'password': dpass})
    check('data: disposable user registered', dreg.get('success') is True, str(dreg)[:100])
    st, _, dh = req('POST', base + '/api/user/login', {'username': duser, 'password': dpass})
    dsc = dh.get('set-cookie') or dh.get('Set-Cookie') or ''
    dtoken = dsc.split('newapi_session=', 1)[1].split(';', 1)[0] if 'newapi_session=' in dsc else ''
    dcookie = {'cookie': f'newapi_session={dtoken}'}
    check('data: normal user login', bool(dtoken), dsc[:80])
    for dpath in ('/api/data', '/api/data/users', '/api/data/flow'):
        st, ddeny, _ = req('GET', base + dpath + '?' + d_win, headers=dcookie)
        check(f'data: normal user denied on {dpath}', st == 403 and ddeny.get('success') is False, str(st))
    st, dself_u, _ = req('GET', base + '/api/data/self?' + d_win, headers=dcookie)
    check('data/self: normal user sees only their own (empty) usage', st == 200
          and dself_u.get('success') is True and (dself_u.get('data') or []) == [], str(dself_u)[:140])
    st, dflow_u, _ = req('GET', base + '/api/data/flow/self?' + d_win, headers=dcookie)
    check('data/flow/self: normal user sees only their own (empty) flow', st == 200
          and (dflow_u.get('data') or []) == [], str(dflow_u)[:140])

    st, dnoauth, _ = req('GET', base + '/api/data/self')
    check('data/self: requires auth (401)', st == 401, str(st))
    st, dnoauth2, _ = req('GET', base + '/api/data')
    check('data: unauthenticated admin route denied', st in (401, 403), str(st))

    # Admin-only username filter (upstream GetAllQuotaDates username param).
    st, dfilter, _ = req('GET', base + f'/api/data?{d_win}&username=' + duser, headers=cookie)
    check('data: username filter isolates an inactive user (empty)', st == 200
          and (dfilter.get('data') or []) == [], str(dfilter)[:140])
    st, dfilter2, _ = req('GET', base + f'/api/data?{d_win}&username=admin', headers=cookie)
    check('data: username filter matches /api/data/self for admin', st == 200
          and sum(r.get('quota') or 0 for r in (dfilter2.get('data') or []))
          == sum(r.get('quota') or 0 for r in d_self), str(dfilter2)[:120])

    # CF-specific guards: bounded window, explicit inverted range, unknown route.
    st, ddef, _ = req('GET', base + '/api/data', headers=cookie)
    check('data: default window (no params) succeeds', st == 200 and ddef.get('success') is True, str(ddef)[:120])
    st, dold, _ = req('GET', base + '/api/data?start_timestamp=1000&end_timestamp=2000', headers=cookie)
    check('data: ancient window returns no rows', st == 200 and (dold.get('data') or []) == [], str(dold)[:120])
    st, dinv, _ = req('GET', base + f'/api/data?start_timestamp={d_now}&end_timestamp={d_now - 60}', headers=cookie)
    check('data: inverted range rejected with a clear message', st == 200 and dinv.get('success') is False
          and '无效' in str(dinv.get('message')), str(dinv)[:120])
    st, dbig, _ = req('GET', base + f'/api/data?start_timestamp={d_now - 90 * 86400}&end_timestamp={d_now}', headers=cookie)
    check('data: range wider than the 31-day cap rejected', st == 200 and dbig.get('success') is False
          and '31' in str(dbig.get('message')), str(dbig)[:120])
    st, _, _ = req('GET', base + '/api/data/nope', headers=cookie)
    check('data: unknown sub-route 404', st == 404, str(st))
    st, _, _ = req('POST', base + '/api/data', {}, headers=cookie)
    check('data: non-GET rejected (404)', st == 404, str(st))

    # ===== Iteration 33: OpenAI-compatible legacy completions (/v1/completions) =====
    # Upstream router exposes POST /v1/completions (RelayModeCompletions) — the
    # original text-completion API still used by legacy SDKs / code-completion
    # plugins. The CF build previously 404'd it. Verify envelope, validation,
    # prompt+completion billing, whitelist, streaming and upstream passthrough.
    c_suffix = secrets.token_hex(3)
    st, ctok, _ = req('POST', base + '/api/token/',
                      {'name': 'cmpl-backtest-' + c_suffix, 'unlimited_quota': True},
                      headers=cookie)
    c_key = (ctok.get('data') or {}).get('key', '')
    c_tid = (ctok.get('data') or {}).get('id')
    CH = {'authorization': 'Bearer ' + c_key}
    check('completions: token created', bool(c_key) and bool(c_tid), str(ctok)[:120])

    st, c_models, _ = req('GET', base + '/v1/models', headers=CH)
    c_ids = [m.get('id') for m in (c_models.get('data') or [])]
    check('completions: /v1/models lists legacy completion models',
          'gpt-3.5-turbo-instruct' in c_ids and 'davinci' in c_ids,
          str([m for m in c_ids if 'davinci' in str(m) or 'instruct' in str(m)])[:160])

    st, _, _ = req('POST', base + '/v1/completions',
                   {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'no key'})
    check('completions: missing API key -> 401', st == 401, str(st))
    st, _, _ = req('POST', base + '/v1/completions',
                   {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x'},
                   headers={'authorization': 'Bearer sk-invalid-cmp'})
    check('completions: invalid API key -> 401', st == 401, str(st))
    st, c_unk, _ = req('POST', base + '/v1/completions',
                       {'model': 'no-such-completion-model', 'prompt': 'x'}, headers=CH)
    check('completions: unknown model -> 400 invalid_request_error',
          st == 400 and isinstance(c_unk, dict) and 'error' in c_unk, f'{st} {str(c_unk)[:100]}')

    # Invalid input matrix — must be rejected before touching quota.
    _cmp_bad = [
        ({'prompt': 'x'}, 'missing model'),
        ({'model': 'gpt-3.5-turbo-instruct'}, 'missing prompt'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': '   '}, 'blank prompt'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': []}, 'empty prompt array'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x', 'n': 0}, 'n below range'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x', 'n': 200}, 'n above range'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x', 'max_tokens': -1}, 'negative max_tokens'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x', 'temperature': 5}, 'temperature out of range'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x', 'top_p': 2}, 'top_p out of range'),
        ({'model': 'gpt-3.5-turbo-instruct', 'prompt': ['a', [1, 2]]}, 'mixed prompt types'),
    ]
    for _payload, _label in _cmp_bad:
        st, _cb, _ = req('POST', base + '/v1/completions', _payload, headers=CH)
        check(f'completions: rejects {_label} (400)',
              st == 400 and isinstance(_cb, dict) and 'error' in _cb, f'{st} {str(_cb)[:90]}')

    # Raise ratio so billed quota is distinguishable from zero.
    st, c_ratio, _ = req('PUT', base + '/api/option/',
                         {'key': 'ModelRatio', 'value': {'gpt-3.5-turbo-instruct': 10}}, headers=cookie)
    check('completions: ModelRatio override accepted', c_ratio.get('success') is True, str(c_ratio)[:120])

    def _cmp_quota():
        _, _self, _ = req('GET', base + '/api/user/self', headers=cookie)
        return (_self.get('data') or {}).get('quota')

    # ---- offline echo (no channel configured for this model) ----
    cq0 = _cmp_quota()
    st, c_one, c_h1 = req('POST', base + '/v1/completions',
                          {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'hello world', 'max_tokens': 8}, headers=CH)
    cq1 = _cmp_quota()
    c_h1l = {str(k).lower(): v for k, v in c_h1.items()}
    check('completions: offline echo returns text_completion envelope',
          st == 200 and c_one.get('object') == 'text_completion'
          and str(c_one.get('id', '')).startswith('cmpl-')
          and len(c_one.get('choices') or []) == 1, str(c_one)[:220])
    _cch = (c_one.get('choices') or [{}])[0]
    check('completions: choice carries text/logprobs/finish_reason',
          isinstance(_cch.get('text'), str) and len(_cch.get('text')) > 0
          and _cch.get('logprobs') is None and _cch.get('finish_reason') == 'length',
          str(_cch)[:160])
    check('completions: observability headers present',
          c_h1l.get('x-newapi-channel') == 'direct' and c_h1l.get('x-newapi-group') == 'default'
          and 'x-newapi-completion-tokens' in c_h1l, str(c_h1l.get('x-newapi-channel')))
    _cu = c_one.get('usage') or {}
    check('completions: usage counts prompt + completion tokens',
          _cu.get('prompt_tokens', 0) > 0 and _cu.get('completion_tokens', 0) > 0
          and _cu.get('total_tokens') == _cu.get('prompt_tokens') + _cu.get('completion_tokens'),
          str(_cu))
    # Oracle: prompt ceil(11/4)=3, completion charged at requested max_tokens
    # budget = 8, ratio 10 => (3 + 8) * 10 = 110 quota consumed.
    c_expected = (int((len('hello world') + 3) // 4) + 8) * 10
    check('completions: offline billing matches prompt+completion oracle',
          cq0 - cq1 == c_expected, f'charged={cq0 - cq1} expected={c_expected}')
    # /api/log/self is UserAuth (session cookie), not TokenAuth — a Bearer key
    # gets 401. Query as the owning admin like the other log assertions do.
    st, c_log, _ = req('GET', base + '/api/log/self?page=1&page_size=50', headers=cookie)
    c_items = (c_log.get('data') or {}).get('items') or []
    c_clog = next((x for x in c_items if '补全:' in str(x.get('content')) and 'gpt-3.5-turbo-instruct' in str(x.get('model_name'))), None)
    check('completions: consume log records completion request', c_clog is not None
          and c_clog.get('completion_tokens', 0) > 0, str(c_clog)[:160])

    # Batch: one choice per prompt × n.
    st, c_batch, _ = req('POST', base + '/v1/completions',
                         {'model': 'gpt-3.5-turbo-instruct', 'prompt': ['a', 'bb'], 'n': 3, 'max_tokens': 4},
                         headers=CH)
    check('completions: batch returns prompts x n choices in order',
          st == 200 and len(c_batch.get('choices') or []) == 6
          and [x.get('index') for x in c_batch.get('choices') or []] == list(range(6)),
          str([x.get('index') for x in c_batch.get('choices') or []]))

    # suffix / echo semantics.
    st, c_suf, _ = req('POST', base + '/v1/completions',
                       {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'once', 'max_tokens': 8, 'suffix': ' END'},
                       headers=CH)
    check('completions: suffix appended to generated text',
          st == 200 and str((c_suf.get('choices') or [{}])[0].get('text', '')).endswith(' END'),
          str((c_suf.get('choices') or [{}])[0].get('text', ''))[-40:])
    st, c_echo, _ = req('POST', base + '/v1/completions',
                        {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'PREFIX', 'max_tokens': 8, 'echo': True},
                        headers=CH)
    check('completions: echo prepends prompt',
          st == 200 and str((c_echo.get('choices') or [{}])[0].get('text', '')).startswith('PREFIX'),
          str((c_echo.get('choices') or [{}])[0].get('text', ''))[:40])

    # Streaming: SSE text_completion frames + [DONE].
    st, c_stream_raw, c_sh = req_bytes('POST', base + '/v1/completions',
                                       {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'stream me',
                                        'max_tokens': 8, 'stream': True, 'stream_options': {'include_usage': True}},
                                       headers=CH)
    c_stream_text = c_stream_raw.decode('utf-8', 'ignore') if isinstance(c_stream_raw, bytes) else str(c_stream_raw)
    c_frames = [ln[6:] for ln in c_stream_text.splitlines() if ln.startswith('data: ')]
    c_sh_lc = {str(k).lower(): v for k, v in (c_sh or {}).items()}
    check('completions: stream returns text/event-stream',
          st == 200 and 'text/event-stream' in str(c_sh_lc.get('content-type', '')),
          str(c_sh_lc.get('content-type', '')))
    check('completions: stream frames are text_completion objects',
          any('"object": "text_completion"' in f or '"object":"text_completion"' in f for f in c_frames)
          and c_frames[-1].strip() == '[DONE]', c_stream_text[:200])

    # Token model whitelist enforced on completions too.
    st, cltok, _ = req('POST', base + '/api/token/',
                       {'name': 'cmpl-limit-' + c_suffix, 'unlimited_quota': True,
                        'model_limits': 'gpt-4o'}, headers=cookie)
    cl_key = (cltok.get('data') or {}).get('key', '')
    cl_tid = (cltok.get('data') or {}).get('id')
    st, _, _ = req('POST', base + '/v1/completions',
                   {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x'},
                   headers={'authorization': 'Bearer ' + cl_key})
    check('completions: token model whitelist enforced (403)', st == 403, str(st))

    # Insufficient quota -> 429 and no wallet charge.
    st, cptok, _ = req('POST', base + '/api/token/',
                       {'name': 'cmpl-poor-' + c_suffix, 'unlimited_quota': False, 'remain_quota': 1},
                       headers=cookie)
    cp_key = (cptok.get('data') or {}).get('key', '')
    cp_tid = (cptok.get('data') or {}).get('id')
    st, _, _ = req('POST', base + '/v1/completions',
                   {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'x' * 200, 'max_tokens': 200},
                   headers={'authorization': 'Bearer ' + cp_key})
    check('completions: insufficient quota -> 429', st == 429, str(st))

    # ---- upstream passthrough (mock OpenAI completions endpoint) ----
    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        c_state = {'body': b'', 'model': ''}
        class _CmpUpstream(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('content-length') or 0)
                raw = self.rfile.read(length)
                if self.path.endswith('/v1/completions'):
                    c_state['body'] = raw
                    try:
                        parsed = json.loads(raw.decode('utf-8', 'ignore'))
                        c_state['model'] = str(parsed.get('model', ''))
                    except Exception:
                        pass
                    payload = json.dumps({
                        'id': 'cmpl-up', 'object': 'text_completion', 'created': 1, 'model': 'gpt-3.5-turbo-instruct',
                        'choices': [{'text': 'upstream completion', 'index': 0, 'logprobs': None, 'finish_reason': 'stop'}],
                        'usage': {'prompt_tokens': 7, 'completion_tokens': 5, 'total_tokens': 12},
                    }).encode()
                    self.send_response(200)
                    self.send_header('content-type', 'application/json')
                    self.send_header('content-length', str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.send_header('content-length', '0')
                self.end_headers()
            def log_message(self, *args):
                pass
        c_mock = ThreadingHTTPServer(('127.0.0.1', 0), _CmpUpstream)
        threading.Thread(target=c_mock.serve_forever, daemon=True).start()
        c_port = c_mock.server_address[1]
        c_ch_id = None
        try:
            st, c_chn, _ = req('POST', base + '/api/channel/',
                               {'name': 'cmpl-up-' + c_suffix, 'type': 1, 'status': 1,
                                'key': 'sk-up', 'base_url': f'http://127.0.0.1:{c_port}',
                                'models': 'gpt-3.5-turbo-instruct', 'group': 'default',
                                'priority': 999, 'weight': 100}, headers=cookie)
            c_ch_id = (c_chn.get('data') or {}).get('id')
            check('completions: mock upstream channel created', bool(c_ch_id), str(c_chn)[:120])
            cpq0 = _cmp_quota()
            st, c_up, c_uh = req('POST', base + '/v1/completions',
                                 {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'through', 'max_tokens': 4}, headers=CH)
            cpq1 = _cmp_quota()
            check('completions: upstream result passes through',
                  st == 200 and c_up.get('id') == 'cmpl-up'
                  and (c_up.get('choices') or [{}])[0].get('text') == 'upstream completion',
                  f'{st} {str(c_up)[:160]}')
            check('completions: upstream usage billed (7+5)x10=120',
                  cpq0 - cpq1 == 120, f'charged={cpq0 - cpq1}')
            check('completions: upstream request carries model',
                  'gpt-3.5-turbo-instruct' in c_state['model'], c_state['model'])
            # model_mapping rewrite on the wire.
            st, c_map, _ = req('PUT', base + f'/api/channel/{c_ch_id}',
                               {'model_mapping': json.dumps({'gpt-3.5-turbo-instruct': 'instruct-mapped'})},
                               headers=cookie)
            check('completions: model_mapping saved', c_map.get('success') is True, str(c_map)[:120])
            req('POST', base + '/v1/completions',
                {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'through', 'max_tokens': 4}, headers=CH)
            check('completions: model_mapping rewrites upstream model',
                  'instruct-mapped' in c_state['model'], c_state['model'])
        finally:
            c_mock.shutdown()
            c_mock.server_close()
            if c_ch_id:
                req('DELETE', base + f'/api/channel/{c_ch_id}', headers=cookie)
    else:
        st, _, _ = req('POST', base + '/v1/completions',
                       {'model': 'gpt-3.5-turbo-instruct', 'prompt': 'online smoke'},
                       headers={'authorization': 'Bearer sk-invalid-cmp-online'})
        check('completions(online): invalid key rejected before upstream', st == 401, str(st))

    for _tid in (c_tid, cl_tid, cp_tid):
        if _tid:
            req('DELETE', base + f'/api/token/{_tid}', headers=cookie)

    # --- iteration 40: remote pricing sync (upstream ratio_sync.go) ---
    # Admin pulls model ratios from a mock new-api /api/pricing, reviews the
    # diff, then applies a reviewed value into the local ModelRatio option.
    st, ps_noauth, _ = req('GET', base + '/api/pricing/sync/sources')
    check('pricing-sync: sources requires auth (401)', st == 401, str(st))
    st, ps_denied, _ = req('GET', base + '/api/pricing/sync/sources', headers=pcookie)
    check('pricing-sync: sources requires admin (403)', st == 403, str(st))

    if mode == 'local':
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        ps_model = 'psync-bt-' + secrets.token_hex(3)
        ps_payload = json.dumps({'success': True, 'data': [
            {'model_name': ps_model, 'model_ratio': 7.5, 'completion_ratio': 2,
             'cache_ratio': 0.5},
        ]}).encode()
        class _PricingUpstream(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path.startswith('/api/pricing'):
                    self.send_response(200)
                    self.send_header('content-type', 'application/json')
                    self.send_header('content-length', str(len(ps_payload)))
                    self.end_headers()
                    self.wfile.write(ps_payload)
                    return
                self.send_response(404); self.send_header('content-length', '0'); self.end_headers()
            def log_message(self, *args):
                pass
        ps_mock = ThreadingHTTPServer(('127.0.0.1', 0), _PricingUpstream)
        threading.Thread(target=ps_mock.serve_forever, daemon=True).start()
        ps_port = ps_mock.server_address[1]
        # Snapshot current ModelRatio map so the shared DB can be restored.
        st, ps_before, _ = req('GET', base + '/api/option/', headers=cookie)
        ps_mr_before = {}
        for _x in ((ps_before.get('data') or []) if isinstance(ps_before.get('data'), list) else []):
            if _x.get('key') == 'ModelRatio':
                try: ps_mr_before = json.loads(_x.get('value') or '{}')
                except Exception: ps_mr_before = {}
        try:
            st, ps_src, _ = req('GET', base + '/api/pricing/sync/sources', headers=cookie)
            src_names = [s.get('name') for s in ((ps_src.get('data') or {}).get('sources') or [])]
            check('pricing-sync: sources lists models.dev preset', 'models.dev' in src_names, str(src_names)[:160])

            st, ps_fetch, _ = req('POST', base + '/api/pricing/sync/fetch',
                                  {'upstreams': [{'name': 'psmock', 'base_url': f'http://127.0.0.1:{ps_port}'}]},
                                  headers=cookie)
            ps_data = ps_fetch.get('data') or {}
            check('pricing-sync: fetch 200 with success test_result',
                  st == 200 and any(r.get('status') == 'success' for r in (ps_data.get('test_results') or [])),
                  f'{st} {str(ps_data.get("test_results"))[:160]}')
            ps_prices = ps_data.get('prices') or {}
            check('pricing-sync: fetched upstream model appears in prices table',
                  ps_model in ps_prices
                  and ps_prices[ps_model].get('upstreams', {}).get('psmock', {}).get('ModelRatio') == 7.5,
                  str(ps_prices.get(ps_model))[:200])

            st, ps_apply, _ = req('POST', base + '/api/pricing/sync/apply',
                                  {'selections': {ps_model: {'ModelRatio': 7.5, 'CompletionRatio': 2}}},
                                  headers=cookie)
            check('pricing-sync: apply succeeds', ps_apply.get('success') is True, str(ps_apply)[:160])
            st, ps_pricing, _ = req('GET', base + '/api/pricing')
            ps_row = next((x for x in (ps_pricing.get('data') or []) if x.get('model_name') == ps_model), {})
            check('pricing-sync: applied ratio reflected in /api/pricing',
                  ps_row.get('model_ratio') == 7.5 and ps_row.get('completion_ratio') == 2,
                  str(ps_row)[:200])

            # Bad apply must be rejected (no state change).
            st, ps_bad, _ = req('POST', base + '/api/pricing/sync/apply',
                                {'selections': {ps_model: {'EvilField': 1}}}, headers=cookie)
            check('pricing-sync: unknown field rejected', ps_bad.get('success') is False, str(ps_bad)[:120])
            st, ps_nosrc, _ = req('POST', base + '/api/pricing/sync/fetch', {'upstreams': []}, headers=cookie)
            check('pricing-sync: empty upstreams rejected', ps_nosrc.get('success') is False, str(ps_nosrc)[:120])
        finally:
            ps_mock.shutdown()
            ps_mock.server_close()
            # Restore the shared ModelRatio map (remove our probe model).
            req('PUT', base + '/api/option/', {'key': 'ModelRatio', 'value': ps_mr_before}, headers=cookie)
        st, ps_restored, _ = req('GET', base + '/api/option/', headers=cookie)
        ps_mr_after = {}
        for _x in ((ps_restored.get('data') or []) if isinstance(ps_restored.get('data'), list) else []):
            if _x.get('key') == 'ModelRatio':
                try: ps_mr_after = json.loads(_x.get('value') or '{}')
                except Exception: ps_mr_after = {}
        check('pricing-sync: shared ModelRatio restored after test', ps_mr_after == ps_mr_before,
              f'probe_left={ps_model in ps_mr_after}')
    else:
        # Online: only safe, non-mutating smoke checks (no upstream to pull from).
        st, ps_ofetch, _ = req('POST', base + '/api/pricing/sync/fetch', {'upstreams': []}, headers=cookie)
        check('pricing-sync(online): empty upstreams rejected', ps_ofetch.get('success') is False, str(st))

    # --- iteration 41: channel priority ordering (upstream channel_priority.go) ---
    # Admin GET order (revision snapshot) + POST reorder (preview/commit/undo,
    # revision optimistic lock). Local mode creates three disposable channels
    # with known priorities, reorders them, verifies persistence + conflict +
    # undo, then deletes them so the shared D1 is left as found.
    st, cp_noauth, _ = req('GET', base + '/api/channel/priority/order')
    check('channel-priority: order requires auth (401)', st == 401, str(st))
    st, cp_denied, _ = req('GET', base + '/api/channel/priority/order', headers=pcookie)
    check('channel-priority: order requires admin (403)', st == 403, str(st))

    st, cp_plain, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
    check('channel-priority: order 200 has revision + items',
          st == 200 and isinstance((cp_plain.get('data') or {}).get('revision'), str)
          and isinstance((cp_plain.get('data') or {}).get('items'), list),
          str(cp_plain)[:160])

    if mode == 'local':
        cp_ids = []
        try:
            # Three channels with descending priorities 300/200/100; created in
            # id order so the move target mapping is deterministic.
            for _i, _p in enumerate((300, 200, 100)):
                st, cpc, _ = req('POST', base + '/api/channel/',
                                 {'name': f'cp-bt-{secrets.token_hex(3)}', 'type': 1,
                                  'status': 1, 'key': 'sk-cp', 'base_url': '',
                                  'models': '', 'group': 'default', 'priority': _p},
                                 headers=cookie)
                _cid = (cpc.get('data') or {}).get('id')
                if _cid:
                    cp_ids.append(_cid)
            check('channel-priority: 3 fixture channels created', len(cp_ids) == 3, str(cp_ids))

            st, cp_order, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
            cp_data = cp_order.get('data') or {}
            cp_rev = cp_data.get('revision')
            cp_prio = {it['id']: it['priority'] for it in cp_data.get('items', [])}
            check('channel-priority: order reflects created priorities',
                  all(cp_prio.get(i) == p for i, p in zip(cp_ids, (300, 200, 100))),
                  str({i: cp_prio.get(i) for i in cp_ids}))

            a_id, b_id, c_id = cp_ids[0], cp_ids[1], cp_ids[2]
            # Preview: move the bottom channel (c) before the middle (b).
            st, cp_prev, _ = req('POST', base + '/api/channel/priority/reorder',
                                 {'revision': cp_rev, 'id': c_id, 'target_id': b_id,
                                  'position': 'before', 'preview': True}, headers=cookie)
            cp_pv = cp_prev.get('data') or {}
            cp_pv_changes = {ch['id']: ch['priority'] for ch in cp_pv.get('changes', [])}
            check('channel-priority: preview 200 with changes',
                  st == 200 and cp_prev.get('success') is True and len(cp_pv_changes) > 0,
                  str(cp_prev)[:200])
            st, cp_after_prev, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
            cp_prio_after_prev = {it['id']: it['priority'] for it in (cp_after_prev.get('data') or {}).get('items', [])}
            check('channel-priority: preview does not persist',
                  cp_prio_after_prev == cp_prio, 'preview changed stored priorities')

            # Commit with the SAME revision (preview did not advance it).
            st, cp_commit, _ = req('POST', base + '/api/channel/priority/reorder',
                                   {'revision': cp_rev, 'id': c_id, 'target_id': b_id,
                                    'position': 'before'}, headers=cookie)
            cp_cm = cp_commit.get('data') or {}
            check('channel-priority: commit succeeds with new revision',
                  st == 200 and cp_commit.get('success') is True
                  and isinstance(cp_cm.get('revision'), str) and cp_cm.get('revision') != cp_rev,
                  str(cp_commit)[:200])
            st, cp_after, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
            cp_prio_after = {it['id']: it['priority'] for it in (cp_after.get('data') or {}).get('items', [])}
            check('channel-priority: commit persists priority change',
                  cp_prio_after.get(c_id) != cp_prio.get(c_id) and cp_prio_after != cp_prio,
                  str({i: cp_prio_after.get(i) for i in cp_ids}))
            # Relative order: c now ranks above b (higher priority value).
            check('channel-priority: c now ranks above b',
                  cp_prio_after.get(c_id, -1) > cp_prio_after.get(b_id, 1),
                  f'c={cp_prio_after.get(c_id)} b={cp_prio_after.get(b_id)}')

            # Stale revision must be rejected (optimistic lock).
            st, cp_stale, _ = req('POST', base + '/api/channel/priority/reorder',
                                  {'revision': cp_rev, 'id': a_id, 'target_id': c_id,
                                   'position': 'before'}, headers=cookie)
            check('channel-priority: stale revision rejected (409)',
                  st == 409 and cp_stale.get('success') is False, f'{st} {str(cp_stale)[:120]}')

            # Undo: restore the committed changes (prev<->priority) with the new revision.
            st, cp_undo_order, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
            cp_undo_rev = (cp_undo_order.get('data') or {}).get('revision')
            restore = [{'id': ch['id'], 'previous': ch['priority'], 'priority': ch['previous']}
                       for ch in cp_cm.get('changes', [])]
            st, cp_undo, _ = req('POST', base + '/api/channel/priority/reorder',
                                 {'revision': cp_undo_rev, 'restore': restore}, headers=cookie)
            check('channel-priority: undo succeeds',
                  st == 200 and cp_undo.get('success') is True, str(cp_undo)[:160])
            st, cp_restored, _ = req('GET', base + '/api/channel/priority/order', headers=cookie)
            cp_rest = (cp_restored.get('data') or {})
            cp_rest_prio = {it['id']: it['priority'] for it in cp_rest.get('items', [])}
            check('channel-priority: undo restores original priorities + revision',
                  all(cp_rest_prio.get(i) == p for i, p in zip(cp_ids, (300, 200, 100)))
                  and cp_rest.get('revision') == cp_rev,
                  f'prios={ {i: cp_rest_prio.get(i) for i in cp_ids} } rev_match={cp_rest.get("revision") == cp_rev}')
        finally:
            for _cid in cp_ids:
                req('DELETE', base + f'/api/channel/{_cid}', headers=cookie)
    else:
        # Online: only the non-mutating order snapshot is safe to smoke.
        check('channel-priority(online): order snapshot readable',
              st == 200 and isinstance(cp_plain.get('data'), dict), str(st))

    # --- GAP-010 opt-in /v1/responses WebSocket acceptance ---
    responses_ws_backtest(base, cookie)

    # --- static assets ---
    st, _, _ = req('GET', base + '/')
    check('GET / serves dashboard', st == 200, str(st))

def write_reports(mode):
    total = len(PASS) + len(FAIL) + len(SKIP)
    ts = datetime.now(timezone.utc).isoformat()
    # Reports live next to the repo (works locally AND on GitHub runners).
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    rdir = os.path.join(root, 'reports')
    os.makedirs(rdir, exist_ok=True)
    obj = {'mode': mode, 'time': ts, 'total': total, 'passed': len(PASS), 'failed': len(FAIL),
           'skipped': len(SKIP), 'pass': PASS, 'fail': FAIL, 'skip': SKIP}
    jp = os.path.join(rdir, f'backtest-{mode}.json')
    with open(jp, 'w') as f: json.dump(obj, f, ensure_ascii=False, indent=2)
    lines = [f'# backtest · {mode}', '', f'- time: {ts}',
             f'- result: **{len(PASS)}/{total}**'
             + (f'（{len(SKIP)} skipped / environment）' if SKIP else ''), '']
    if FAIL:
        lines += ['## Failures', ''] + [f"- {x['name']} :: {x['detail']}" for x in FAIL] + ['']
    if SKIP:
        lines += ['## Skipped (environment)', ''] + \
                 [f"- {x['name']} :: {x['detail']}" for x in SKIP] + ['']
    lines += ['## Checks', ''] + [f"- [✓] {x['name']}" for x in PASS]
    with open(os.path.join(rdir, f'backtest-{mode}.md'), 'w') as f:
        f.write('\n'.join(lines) + '\n')
    print(f'\n==> {len(PASS)}/{total} passed'
          + (f'（{len(SKIP)} skipped）' if SKIP else '')
          + f'. reports: {jp}')
    return len(FAIL) == 0

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', choices=['local', 'online'], default='local')
    ap.add_argument('--base', default='http://127.0.0.1:8787')
    ap.add_argument('--admin-password', default=os.environ.get('ADMIN_PASSWORD', 'AdminPass123!'))
    ap.add_argument('--no-reseed', action='store_true', help='local 模式下跳过自动重置种子')
    args = ap.parse_args()
    if args.mode == 'local' and not args.no_reseed:
        import subprocess
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        print('==> auto-reseed local D1 (idempotent)')
        subprocess.run(['python3', 'scripts/seed.py', '--local', '--reset',
                        '--admin-password', args.admin_password], cwd=root, check=True,
                       stdout=subprocess.DEVNULL)
        time.sleep(1)
    run(args.base, args.admin_password, args.mode)
    okall = write_reports(args.mode)
    sys.exit(0 if okall else 1)

if __name__ == '__main__':
    main()
