#!/usr/bin/env python3
"""Directed e2e for the D2 rec.usage wiring fix (streams without a usage frame).

The full backtest cannot express this: its mock upstreams all send a usage
frame, so a stream that carries none is never billed. This script drives a real
Worker against a mock upstream that streams chat chunks *without* usage, then
proves the consume log row (the usage record) got non-zero tokens/quota.

  # A/B: run the same script against a pristine-main instance and the fix branch
  python3 tests/backtest_stream_usage_e2e.py --base http://127.0.0.1:18788
  python3 tests/backtest_stream_usage_e2e.py --base http://127.0.0.1:18787

Exit 0 iff every check passes.
"""
import argparse, json, secrets, sys, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UA = 'Mozilla/5.0 (X11; Linux x86_64) newapi-stream-usage-e2e/1.0'
PASS, FAIL = [], []


def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + ((' :: ' + detail) if detail else ''))


def parse_json(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {'_raw': raw}


def req(method, url, data=None, headers=None):
    headers = dict(headers or {})
    headers.setdefault('user-agent', UA)
    headers.setdefault('accept', 'application/json')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status, parse_json(resp.read().decode()), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, parse_json(e.read().decode()), dict(e.headers)


def parse_sse(raw):
    return [ln[5:].strip() for ln in raw.splitlines() if ln.startswith('data:')]


class _Upstream(BaseHTTPRequestHandler):
    """OpenAI-compatible SSE upstream. `usage` is emitted only when the client
    body asks for stream_options.include_usage (real OpenAI behaviour)."""

    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get('content-length') or 0)
        body = json.loads(self.rfile.read(length) or b'{}')
        marker = str((body.get('messages') or [{}])[0].get('content') or '')
        include_usage = bool((body.get('stream_options') or {}).get('include_usage'))
        frames = [
            {'id': 'chatcmpl-e2e', 'object': 'chat.completion.chunk', 'created': 1,
             'model': body.get('model'), 'choices': [{'index': 0, 'delta': {'role': 'assistant'}}]},
            # 40 characters of content -> the 4-chars-per-token estimate is 10.
            {'id': 'chatcmpl-e2e', 'object': 'chat.completion.chunk', 'created': 1,
             'model': body.get('model'),
             'choices': [{'index': 0, 'delta': {'content': 'x' * 40}}]},
            {'id': 'chatcmpl-e2e', 'object': 'chat.completion.chunk', 'created': 1,
             'model': body.get('model'),
             'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]},
        ]
        if include_usage:
            frames.append({'id': 'chatcmpl-e2e', 'object': 'chat.completion.chunk', 'created': 1,
                           'model': body.get('model'), 'choices': [],
                           'usage': {'prompt_tokens': 7, 'completion_tokens': 5, 'total_tokens': 12}})
        raw = ''.join('data: %s\n\n' % json.dumps(f, separators=(',', ':')) for f in frames)
        raw += 'data: [DONE]\n\n'
        payload = raw.encode()
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.send_header('content-length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
        self.wfile.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8787')
    ap.add_argument('--admin-password', default='AdminPass123!')
    args = ap.parse_args()
    base = args.base.rstrip('/')
    suffix = secrets.token_hex(3)

    mock = ThreadingHTTPServer(('127.0.0.1', 0), _Upstream)
    mock_base = 'http://127.0.0.1:%d' % mock.server_address[1]
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    st, login, hdrs = req('POST', base + '/api/user/login',
                          {'username': 'admin', 'password': args.admin_password})
    cookie_raw = hdrs.get('set-cookie') or hdrs.get('Set-Cookie') or ''
    if login.get('success') is not True or 'newapi_session=' not in cookie_raw:
        print('cannot log in as admin: %s %s' % (st, login))
        return 2
    cookie = {'cookie': 'newapi_session=' + cookie_raw.split('newapi_session=', 1)[1].split(';', 1)[0]}

    group = 'd2-recusage-' + suffix
    st, g, _ = req('PUT', base + '/api/group/ratio', {'group_ratio': {group: 1}}, headers=cookie)
    check('group created', g.get('success') is True, str(g)[:120])
    req('POST', base + '/api/user/', {'username': 'u' + suffix, 'password': 'GrpPass123!',
                                     'group': group}, headers=cookie)
    st, tok, _ = req('POST', base + '/api/token/', {'name': 'd2-' + suffix, 'unlimited_quota': True,
                                                    'group': group}, headers=cookie)
    key = (tok.get('data') or {}).get('key', '')
    check('token created', bool(key), str(tok)[:120])
    st, ch, _ = req('POST', base + '/api/channel/', {
        'name': 'd2-stream-' + suffix, 'type': 1, 'key': 'sk-upstream-e2e',
        'base_url': mock_base, 'models': 'gpt-4o-mini', 'group': group,
        'weight': 1000000, 'priority': 1000000, 'status': 1,
    }, headers=cookie)
    ch_id = (ch.get('data') or {}).get('id')
    check('channel created', bool(ch_id), str(ch)[:120])
    h = {'authorization': 'Bearer ' + key}

    def newest_log(model):
        st, body, _ = req('GET', base + '/api/log/self?page=1&page_size=5', headers=cookie)
        items = (body.get('data') or {}).get('items') or []
        rows = [r for r in items if r.get('model_name') == model and r.get('type') == 2]
        return rows[0] if rows else {}

    try:
        # --- A: stream without include_usage (the broken case before the fix) ---
        model = 'gpt-4o-mini'
        st, _, _ = req('POST', base + '/v1/chat/completions',
                       {'model': model, 'stream': True, 'messages': [{'role': 'user', 'content': 'pxr-nousage'}]},
                       headers=h)
        check('A: usage-less stream returns 200', st == 200, str(st))
        # The client must receive the content and [DONE] with no injected usage.
        time.sleep(0.5)
        row = newest_log(model)
        pt = int(row.get('prompt_tokens') or 0)
        ct = int(row.get('completion_tokens') or 0)
        quota = int(row.get('quota') or 0)
        check('A: consume log row exists', bool(row), json.dumps(row, ensure_ascii=False)[:200])
        check('A: prompt_tokens recorded (>0)', pt > 0, 'prompt_tokens=%s' % pt)
        check('A: completion_tokens recorded (10 from 40 chars)', ct == 10, 'completion_tokens=%s' % ct)
        check('A: quota charged (>0)', quota > 0, 'quota=%s' % quota)

        # --- B: stream with include_usage -> the real usage frame wins ---
        st, _, _ = req('POST', base + '/v1/chat/completions',
                       {'model': model, 'stream': True,
                        'stream_options': {'include_usage': True},
                        'messages': [{'role': 'user', 'content': 'pxr-usage'}]},
                       headers=h)
        check('B: include_usage stream returns 200', st == 200, str(st))
        time.sleep(0.5)
        row = newest_log(model)
        check('B: upstream usage frame is used verbatim (7/5), not the estimate',
              int(row.get('prompt_tokens') or 0) == 7 and int(row.get('completion_tokens') or 0) == 5,
              'prompt=%s completion=%s' % (row.get('prompt_tokens'), row.get('completion_tokens')))
    finally:
        if ch_id:
            req('DELETE', base + '/api/channel/%s' % ch_id, headers=cookie)
        mock.shutdown()

    print('\n== stream_usage_e2e: %d passed, %d failed ==' % (len(PASS), len(FAIL)))
    return 0 if not FAIL else 1


if __name__ == '__main__':
    sys.exit(main())
