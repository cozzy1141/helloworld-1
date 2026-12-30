// newapi · D1 realtime prep · local OAuth provider mock (offline contract only).
//
// A loopback HTTP server that implements the *wire contract* the Worker's
// generic OAuth client speaks:
//
//   GET  /authorize  -> a URL the Worker only links to (not dialled by tests)
//   POST /token      -> exchange an authorization code for an access token
//   GET  /userinfo   -> return the provider identity for a Bearer token
//
// It is deliberately dependency-free (node:http only), binds 127.0.0.1 on an
// ephemeral port, and records every request so a test can assert exactly what
// the Worker sent. All credentials in callers must be dummy literals; this
// module never reads env or a real secret.
//
// It does NOT prove anything about a real provider's quirks, consent screens,
// token rotation or rate limits — those stay on the live checklist.

import http from 'node:http';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * Start the mock provider.
 *
 * Options (all optional):
 *   clientId / clientSecret   expected values; token requests with another
 *                             pair get invalid_client.
 *   identity                  JSON returned by /userinfo (defaults to a dummy
 *                             OIDC subject).
 *   token                     extra fields merged into the token response.
 *   tokenStatus               force a non-200 token response.
 *
 * Returns { base, requests, state, close, last }.
 */
export async function startMockOAuthProvider(options = {}) {
  const state = {
    clientId: options.clientId ?? 'mock-client-id',
    clientSecret: options.clientSecret ?? 'mock-client-secret-for-tests-only',
    identity: options.identity ?? {
      sub: 'mock-subject-1',
      preferred_username: 'mock-user',
      email: 'mock-user@example.test',
      name: 'Mock User',
    },
    token: options.token ?? {},
    tokenStatus: options.tokenStatus ?? 200,
    userinfoStatus: options.userinfoStatus ?? 200,
    authStyle: options.authStyle ?? 'post', // 'post' | 'basic'
    failUserinfo: options.failUserinfo ?? false,
  };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: { ...req.headers },
      body: '',
    };
    requests.push(record);

    if (req.method === 'GET' && url.pathname === '/authorize') {
      return sendJson(res, 200, { ok: true, state: url.searchParams.get('state') || '' });
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      record.body = await readBody(req);
      const form = new URLSearchParams(record.body);
      record.form = Object.fromEntries(form);
      if (state.tokenStatus !== 200) {
        return sendJson(res, state.tokenStatus, {
          error: 'invalid_grant',
          error_description: 'mock token endpoint rejected the code',
        });
      }
      if (form.get('grant_type') !== 'authorization_code') {
        return sendJson(res, 400, { error: 'unsupported_grant_type' });
      }
      if (state.authStyle === 'basic') {
        const expected = `Basic ${Buffer.from(`${state.clientId}:${state.clientSecret}`).toString('base64')}`;
        if (record.headers.authorization !== expected) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'basic auth mismatch' });
        }
      } else {
        if (form.get('client_id') !== state.clientId || form.get('client_secret') !== state.clientSecret) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'client mismatch' });
        }
      }
      if (!form.get('code')) return sendJson(res, 400, { error: 'invalid_request' });
      return sendJson(res, 200, {
        access_token: 'mock-access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid profile email',
        ...state.token,
      });
    }

    if (req.method === 'GET' && url.pathname === '/userinfo') {
      if (state.failUserinfo || state.userinfoStatus !== 200) {
        return sendJson(res, state.userinfoStatus, { error: 'invalid_token' });
      }
      if (record.headers.authorization !== 'Bearer mock-access-token') {
        return sendJson(res, 401, { error: 'invalid_token' });
      }
      return sendJson(res, 200, state.identity);
    }

    return sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  return {
    base,
    port,
    requests,
    state,
    last(path) {
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].path === path) return requests[i];
      }
      return null;
    },
    async close() {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/** Provider row fields for D1 (all endpoints point at the loopback mock). */
export function mockProviderRow(base, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    name: 'Mock OIDC',
    slug: 'mock-oidc',
    icon: '',
    enabled: 1,
    client_id: 'mock-client-id',
    client_secret: 'mock-client-secret-for-tests-only',
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    user_info_endpoint: `${base}/userinfo`,
    scopes: 'openid profile email',
    user_id_field: 'sub',
    username_field: 'preferred_username',
    display_name_field: 'name',
    email_field: 'email',
    well_known: '',
    auth_style: 0,
    access_policy: '',
    access_denied_message: '',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}
