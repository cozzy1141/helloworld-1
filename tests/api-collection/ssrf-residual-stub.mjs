// Local-only stub: DoH JSON resolver + upstream endpoints + dial recorder.
// Binds 127.0.0.1:8899. No external network. Used by the re-verification lane.
import http from 'node:http';

const state = {
  // host -> { A: [ips], AAAA: [ips], fail?: true }
  answers: {},
  requests: [],   // every inbound request (method, url, headers subset, bodyLen)
  dohQueries: [],
  mode: 'ok',     // one-shot upstream behaviour selector (see /up handler)
};

function json(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', ...extra });
  res.end(body);
}

function okChat() {
  return {
    id: 'chatcmpl-wd', object: 'chat.completion', created: 1, model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}
function okAnthropic() {
  return {
    id: 'msg_wd', type: 'message', role: 'assistant', model: 'gpt-4o-mini',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}
function okResponses() {
  return {
    id: 'resp_wd', object: 'response', created_at: 1, model: 'gpt-4o-mini', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1:8899');
  if (u.pathname === '/ctl/reset') {
    state.requests = []; state.dohQueries = []; json(res, 200, { ok: true });
    return;
  }
  if (u.pathname === '/ctl/mode' && req.method === 'POST') {
    let raw = '';
    for await (const c of req) raw += c;
    state.mode = JSON.parse(raw || '{}').mode || 'ok';
    json(res, 200, { ok: true, mode: state.mode });
    return;
  }
  if (u.pathname === '/ctl/config' && req.method === 'POST') {
    let raw = '';
    for await (const c of req) raw += c;
    state.answers = JSON.parse(raw || '{}').answers || {};
    json(res, 200, { ok: true, hosts: Object.keys(state.answers) });
    return;
  }
  if (u.pathname === '/ctl/state') {
    json(res, 200, state);
    return;
  }

  if (u.pathname === '/dns-query') {
    const host = String(u.searchParams.get('name') || '').toLowerCase();
    const type = String(u.searchParams.get('type') || 'A').toUpperCase();
    state.dohQueries.push({ host, type });
    const rec = state.answers[host];
    if (!rec || rec.fail) { json(res, 503, { error: 'doh unavailable' }); return; }
    const list = type === 'A' ? (rec.A || []) : (rec.AAAA || []);
    json(res, 200, {
      Status: 0,
      Answer: list.map((ip) => ({
        name: host, type: type === 'A' ? 1 : 28, TTL: 30, data: ip,
      })),
    }, { 'content-type': 'application/dns-json' });
    return;
  }

  // ---- upstream surface ----
  let bodyLen = 0;
  for await (const c of req) bodyLen += c.length;
  state.requests.push({
    method: req.method, url: req.url,
    authorization: req.headers.authorization ? 'present' : null,
    xApiKey: req.headers['x-api-key'] ? 'present' : null,
    host: req.headers.host || null, bodyLen,
  });

  // one-shot mode: the redirected target carries ?done=1 and gets a plain 200
  const mode = u.searchParams.get('done') ? 'ok' : state.mode;
  const n = Number(u.searchParams.get('n') || 0);
  const max = Number(u.searchParams.get('max') || 10);
  const hop = (k) => `/up/v1/chat/completions?n=${k}&max=${max}&done=1`;
  if (mode === 'private302') { res.writeHead(302, { location: 'http://127.0.0.1:8443/up/v1/chat/completions?done=1' }); res.end(); return; }
  if (mode === 'badport302') { res.writeHead(302, { location: 'http://public.cdn.ssrfverify.test:2375/up/ok?done=1' }); res.end(); return; }
  if (mode === 'dns302') { res.writeHead(302, { location: 'http://inner.ssrfverify.test:8080/up/ok?done=1' }); res.end(); return; }
  if (mode === 'noloc') { res.writeHead(302); res.end('moved'); return; }
  if (mode === 'hop') {
    if (n < max) { res.writeHead(302, { location: hop(n + 1) }); res.end(); return; }
    json(res, 200, okChat()); return;
  }
  if (mode === '307') { res.writeHead(307, { location: '/up/v1/chat/completions?done=1' }); res.end(); return; }
  if (mode === 'redir') { res.writeHead(302, { location: '/up/v1/chat/completions?done=1' }); res.end(); return; }
  if (mode === 'dohfail') { json(res, 503, { error: 'doh unavailable' }); return; }
  json(res, 200, okChat());
});

server.listen(8899, '127.0.0.1', () => console.log('stub listening 127.0.0.1:8899'));
// Second listener on 8080 (an SSRF-allowed port) so the *baseline* build can
// actually complete its default redirect follow to a loopback address, which is
// the exposure this lane has to demonstrate two-sidedly.
http.createServer(server.listeners('request')[0]).listen(8443, '127.0.0.1', () => console.log('stub listening 127.0.0.1:8443'));
