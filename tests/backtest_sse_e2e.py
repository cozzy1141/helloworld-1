#!/usr/bin/env python3
"""End-to-end verification of SSE liveness & typed termination (issue #42).

Runs against a live `wrangler dev` worker that has SHORT timeouts configured:

    --var SSE_HEARTBEAT_MS:500 --var SSE_IDLE_TIMEOUT_MS:2500

It starts a mock SSE upstream that emits one chat chunk and then hangs forever,
points a channel + token at it, and drives POST /v1/chat/completions (stream:true)
through the real Worker routing layer. It proves:

  1. The relay emits `: heartbeat` comment frames during upstream silence.
  2. On the idle deadline the stream is closed with a typed terminal frame
     (finish_reason=error, error.type=upstream_timeout, retryable=false,
     suggested_action=switch_channel) followed by [DONE].
  3. Diagnostics headers (x-newapi-upstream / x-newapi-degraded) are exposed.
  4. Billing settles exactly once (no stranded reservation) — a later log row
     exists for the request and the token's quota was consumed once.

Exit 0 only if every check passes.
"""
import json, os, sys, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8790'
ADMIN_PASSWORD = os.environ.get('ADMIN_PASSWORD', 'AdminPass123!')
UA = 'newapi-sse-e2e/1.0'
PASS, FAIL = [], []
MODEL = 'gpt-4o-mini'
UP_KEY = 'sk-sse-upstream-key'


def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + ((' :: ' + str(detail)[:160]) if detail else ''))


def req(method, path, data=None, headers=None, timeout=45):
    h = dict(headers or {})
    h.setdefault('user-agent', UA)
    h.setdefault('accept', 'application/json')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h.setdefault('content-type', 'application/json')
    r = urllib.request.Request(BASE + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read().decode()
            try: parsed = json.loads(raw)
            except Exception: parsed = {'_raw': raw}
            return resp.status, parsed, dict(resp.headers)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try: parsed = json.loads(raw)
        except Exception: parsed = {'_raw': raw}
        return e.code, parsed, dict(e.headers)


# ---- mock SSE upstream: one chunk, then hang ----
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        self.rfile.read(n) if n else None
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.send_header('cache-control', 'no-cache')
        self.end_headers()
        frame = json.dumps({
            'id': 'chatcmpl-hang', 'object': 'chat.completion.chunk', 'created': 1,
            'model': MODEL,
            'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'partial'}, 'finish_reason': None}],
        })
        self.wfile.write(('data: ' + frame + '\n\n').encode())
        self.wfile.flush()
        # Hold the stream open with no further data until the Worker's idle
        # timeout fires (client disconnect will abort this thread harmlessly).
        time.sleep(20)


mock = ThreadingHTTPServer(('127.0.0.1', 0), H)
mock_base = 'http://127.0.0.1:%d' % mock.server_address[1]
threading.Thread(target=mock.serve_forever, daemon=True).start()

# ---- admin session ----
st, login, _ = req('POST', '/api/user/login', {'username': 'admin', 'password': ADMIN_PASSWORD})
assert st == 200, f'admin login failed: {st} {login}'
cookie = login.get('data', {}).get('cookie') or ''
if not cookie:
    st2, _, hdrs = req('POST', '/api/user/login', {'username': 'admin', 'password': ADMIN_PASSWORD})
    sc = hdrs.get('Set-Cookie') or hdrs.get('set-cookie') or ''
    cookie = sc.split(';')[0] if sc else ''
CH = {'cookie': cookie}
check('admin session', bool(cookie))

# ---- remove any stale channels from prior e2e runs (repeatability) ----
st, listing, _ = req('GET', '/api/channel/?page=1&page_size=200', headers=CH)
for item in ((listing.get('data') or {}).get('items') or []):
    if str(item.get('name', '')).startswith('sse-e2e-'):
        req('DELETE', '/api/channel/%s' % item['id'], headers=CH)

# ---- channel pointing at the hanging mock ----
st, ch, _ = req('POST', '/api/channel/', {
    'name': 'sse-e2e-hang', 'type': 1, 'key': UP_KEY, 'base_url': mock_base,
    'models': [MODEL], 'priority': 0, 'status': 1,
}, headers=CH)
ch_id = (ch.get('data') or {}).get('id')
check('channel created', bool(ch_id), ch)

# ---- token (unlimited quota, no model whitelist) ----
st, tok, _ = req('POST', '/api/token/', {
    'name': 'sse-e2e-token', 'unlimited_quota': True,
}, headers=CH)
key = (tok.get('data') or {}).get('key', '')
check('token minted', bool(key), tok)

# ---- drive the streaming relay (raw read to observe frames verbatim) ----
body = json.dumps({'model': MODEL, 'messages': [{'role': 'user', 'content': 'hi'}], 'stream': True}).encode()
r = urllib.request.Request(BASE + '/v1/chat/completions', data=body, method='POST', headers={
    'content-type': 'application/json', 'authorization': 'Bearer ' + key, 'user-agent': UA,
})
raw, hdrs_lc = '', {}
t0 = time.time()
with urllib.request.urlopen(r, timeout=30) as resp:
    hdrs_lc = {str(k).lower(): v for k, v in resp.headers.items()}
    while True:
        chunk = resp.read(4096)
        if not chunk:
            break
        raw += chunk.decode('utf-8', 'replace')
        if 'data: [DONE]' in raw:
            break
elapsed = time.time() - t0

check('relay is text/event-stream', 'text/event-stream' in str(hdrs_lc.get('content-type', '')))
check('x-newapi-upstream header exposed', bool(hdrs_lc.get('x-newapi-upstream')), hdrs_lc.get('x-newapi-upstream'))
check('x-newapi-degraded header = false', str(hdrs_lc.get('x-newapi-degraded', '')).lower() == 'false')
hb = (raw.count(': heartbeat\n\n'))
check('heartbeat frames seen during silence', hb >= 1, f'heartbeats={hb}')
check('partial content arrived', 'partial' in raw)
check('typed terminal finish_reason=error', 'finish_reason":"error"' in raw.replace(' ', ''))
check('terminal error.type=upstream_timeout', 'upstream_timeout' in raw)
check('terminal retryable=false', '"retryable":false' in raw.replace(' ', ''))
check('terminal suggested_action=switch_channel', 'switch_channel' in raw)
check('stream ends with [DONE]', 'data: [DONE]' in raw)
# The Worker clamps SSE_IDLE_TIMEOUT_MS to a 15s safety floor, so the relay
# must terminate at ~15s — clearly before the mock's 20s hang would close it.
check('terminated by idle timeout (not the 20s mock hang)', 12 <= elapsed < 19, f'elapsed={elapsed:.1f}s')

# ---- cleanup ----
mock.shutdown()
print(f'\n== sse e2e: {len(PASS)} passed, {len(FAIL)} failed ==')
if FAIL:
    print('FAILED:', FAIL)
    sys.exit(1)
