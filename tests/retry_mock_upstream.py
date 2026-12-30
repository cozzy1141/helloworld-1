#!/usr/bin/env python3
"""Mock LLM upstream for retry e2e. First call per key returns a retryable 500,
subsequent calls return a valid chat.completion. Exposes /state and /reset."""
import json, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

STATE = {}
LOCK = threading.Lock()

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        with LOCK:
            if path == '/state':
                self._json(dict(STATE))
            elif path == '/reset':
                STATE.clear()
                self._json({'ok': True})
            else:
                self._json({'ok': True})

    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(n) if n else b'{}'
        try:
            body = json.loads(raw or b'{}')
        except Exception:
            body = {}
        auth = self.headers.get('authorization', '')
        key = auth.split(' ', 1)[1] if ' ' in auth else auth
        with LOCK:
            cnt = STATE.get(key, 0) + 1
            STATE[key] = cnt
        if cnt == 1:  # first call per key fails with retryable 500
            self._json({'error': {'message': 'upstream busy', 'type': 'server_error'}}, 500)
            return
        model = body.get('model', 'gpt-4o-mini')
        reply = {
            'id': 'chatcmpl-mock', 'object': 'chat.completion', 'created': 1, 'model': model,
            'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'ok-after-retry'}, 'finish_reason': 'stop'}],
            'usage': {'prompt_tokens': 2, 'completion_tokens': 1, 'total_tokens': 3},
        }
        self._json(reply, 200)

if __name__ == '__main__':
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8799
    ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
