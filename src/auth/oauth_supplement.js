// newapi · GAP-027 · authentication supplement.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   router/api-router.go, controller/{oauth,custom_oauth,email_binding,user}.go,
//   oauth/{provider,registry,generic,discord,oidc,linuxdo,telegram}.go,
//   model/{custom_oauth_provider,user_oauth_binding}.go.
//
// The Worker port keeps the upstream envelope (`{success,message,data}`), the
// same flow-token shape (`{flow_token,expires_at}`), the same root-only custom
// provider surface and the same one-time server-side auth_flow store. What is
// deliberately not ported is the Redis-backed sync-topic registry: in a single
// Worker every request reads provider configuration from D1, so no cross-node
// reload is needed.
//
// Secrets are read ONLY from env (built-in providers / `env:` references) or
// from root admin submissions stored in D1 (custom providers, as upstream).
// No credential literal exists in this file, the tests or the report.

import {
  fail, ok, json, nowSec, sha256Hex, signOAuthState,
} from '../lib.js';
import * as db from '../db.js';
import { normalizeEmail, validEmail, randomCode, deliverCode, notifyAccountSecurityChange } from '../verification.js';
// Reuse the existing verification-code store and the existing mock mail
// channel; no second code store is introduced for email binding.
import { AUTH_SCHEMA } from './schema.js';
import { loginEncryptionKey } from './password_encryption.js';
import { jwtSecret } from '../jwt_secret.js';
import {
  ACCOUNT_BINDING_UNBIND_SCOPE, ADMIN_USER_BINDING_CLEAR_SCOPE,
  consumeSecurityProof, normalizeAdminUserBindingContext, sessionInfoForRequest,
} from './step_up.js';

const OAUTH_TTL = 600; // upstream oauthAuthFlowTTL = 10 minutes
const EMAIL_BIND_TTL = 600;
const EMAIL_BIND_RESEND_DELAY = 60; // upstream model.EmailBindingResendDelay
const EMAIL_BIND_MAX_ATTEMPTS = 5; // upstream model.EmailBindingMaxAttempts
const BUILTIN_SLUGS = new Set(['github', 'discord', 'oidc', 'linuxdo', 'telegram', 'wechat']);
const BUILTIN_COLUMNS = Object.freeze({
  github: 'github_id', discord: 'discord_id', oidc: 'oidc_id',
  linuxdo: 'linux_do_id', telegram: 'telegram_id', wechat: 'wechat_id',
});

// ---- DDL ------------------------------------------------------------------
const DDL = [
  `CREATE TABLE IF NOT EXISTS custom_oauth_providers (
     id                    INTEGER PRIMARY KEY AUTOINCREMENT,
     name                  TEXT NOT NULL,
     slug                  TEXT NOT NULL UNIQUE,
     icon                  TEXT NOT NULL DEFAULT '',
     enabled               INTEGER NOT NULL DEFAULT 0,
     client_id             TEXT NOT NULL DEFAULT '',
     client_secret         TEXT NOT NULL DEFAULT '',
     authorization_endpoint TEXT NOT NULL DEFAULT '',
     token_endpoint        TEXT NOT NULL DEFAULT '',
     user_info_endpoint    TEXT NOT NULL DEFAULT '',
     scopes                TEXT NOT NULL DEFAULT 'openid profile email',
     user_id_field         TEXT NOT NULL DEFAULT 'sub',
     username_field        TEXT NOT NULL DEFAULT 'preferred_username',
     display_name_field    TEXT NOT NULL DEFAULT 'name',
     email_field           TEXT NOT NULL DEFAULT 'email',
     well_known            TEXT NOT NULL DEFAULT '',
     auth_style            INTEGER NOT NULL DEFAULT 0,
     access_policy         TEXT NOT NULL DEFAULT '',
     access_denied_message TEXT NOT NULL DEFAULT '',
     created_at            INTEGER NOT NULL,
     updated_at            INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS user_oauth_bindings (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id         INTEGER NOT NULL,
     provider_id     INTEGER NOT NULL,
     provider_user_id TEXT NOT NULL,
     created_at      INTEGER NOT NULL,
     UNIQUE (user_id, provider_id),
     UNIQUE (provider_id, provider_user_id)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_user_oauth_bindings_user ON user_oauth_bindings(user_id)',
];
const schemaReady = new WeakSet();

export async function ensureOAuthSupplementSchema(env) {
  const DB = env.DB;
  if (!DB) return null;
  if (!schemaReady.has(DB)) {
    // auth_flows is the existing one-time flow store; reuse its schema and the
    // daily cleanup task instead of inventing a second table.
    for (const sql of AUTH_SCHEMA.filter((s) => /auth_flows/.test(s))) await DB.prepare(sql).run();
    for (const sql of DDL) await DB.prepare(sql).run();
    schemaReady.add(DB);
  }
  return DB;
}

// ---- provider configuration (all credentials from env / root config) -------
function envFirst(env, keys) {
  for (const k of keys) {
    const v = env?.[k];
    if (v !== undefined && String(v) !== '') return String(v);
  }
  return '';
}
function mockEnabled(env, slug) {
  return String(env.OAUTH_MOCK || '') === '1'
    || String(env[`${String(slug).toUpperCase()}_OAUTH_MOCK`] || '') === '1';
}
const BUILTIN_META = {
  discord: {
    name: 'Discord', authorize: 'https://discord.com/oauth2/authorize',
    token: 'https://discord.com/api/oauth2/token', userinfo: 'https://discord.com/api/users/@me',
    scopes: 'identify email', fields: { id: 'id', username: 'username', email: 'email' },
    idKeys: ['DISCORD_CLIENT_ID'], secretKeys: ['DISCORD_CLIENT_SECRET'],
  },
  oidc: {
    name: 'OIDC', scopes: 'openid profile email',
    fields: { id: 'sub', username: 'preferred_username', email: 'email' },
    idKeys: ['OIDC_CLIENT_ID'], secretKeys: ['OIDC_CLIENT_SECRET'],
  },
  linuxdo: {
    name: 'LinuxDO', authorize: 'https://connect.linux.do/oauth2/authorize',
    token: 'https://connect.linux.do/oauth2/token', userinfo: 'https://connect.linux.do/api/user',
    scopes: 'user', fields: { id: 'id', username: 'username', email: 'email' },
    idKeys: ['LINUXDO_CLIENT_ID', 'LINUX_DO_CLIENT_ID'],
    secretKeys: ['LINUXDO_CLIENT_SECRET', 'LINUX_DO_CLIENT_SECRET'],
  },
  telegram: {
    name: 'Telegram', scopes: '', fields: { id: 'id', username: 'username', email: 'email' },
    secretKeys: ['TELEGRAM_BOT_TOKEN'],
  },
  wechat: {
    name: 'WeChat', authorize: 'https://open.weixin.qq.com/connect/qrconnect',
    token: 'https://api.weixin.qq.com/sns/oauth2/access_token',
    userinfo: 'https://api.weixin.qq.com/sns/userinfo', scopes: 'snsapi_login',
    fields: { id: 'unionid', username: 'nickname', email: 'email' },
    idKeys: ['WECHAT_APP_ID', 'WECHAT_CLIENT_ID'], secretKeys: ['WECHAT_APP_SECRET', 'WECHAT_CLIENT_SECRET'],
  },
};

function builtinDefinition(env, slug, githubCfg) {
  if (slug === 'github') {
    const cfg = githubCfg || {
      enabled: !!(env.GITHUB_CLIENT_ID || env.GITHUB_OAUTH_CLIENT_ID),
      clientId: envFirst(env, ['GITHUB_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_ID']),
      clientSecret: envFirst(env, ['GITHUB_CLIENT_SECRET', 'GITHUB_OAUTH_CLIENT_SECRET']),
      tokenUrl: env.GITHUB_TOKEN_URL || 'https://github.com/login/oauth/access_token',
      apiBase: (env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, ''),
      mock: String(env.GITHUB_OAUTH_MOCK || '') === '1',
    };
    return {
      slug, name: 'GitHub', enabled: cfg.enabled || mockEnabled(env, slug),
      clientId: cfg.clientId, clientSecret: cfg.clientSecret,
      authorize: 'https://github.com/login/oauth/authorize', token: cfg.tokenUrl,
      userinfo: `${cfg.apiBase}/user`, scopes: 'read:user user:email',
      fields: { id: 'id', username: 'login', email: 'email' },
      column: 'github_id', prefix: 'github_', mock: cfg.mock || mockEnabled(env, slug),
    };
  }
  const meta = BUILTIN_META[slug];
  if (!meta) return null;
  const clientId = envFirst(env, meta.idKeys || []);
  const clientSecret = envFirst(env, meta.secretKeys || []);
  const mock = mockEnabled(env, slug);
  const enabled = !!(clientId || clientSecret) || mock;
  const authorize = meta.authorize || envFirst(env, [`${slug.toUpperCase()}_AUTHORIZATION_ENDPOINT`]);
  const token = meta.token || envFirst(env, [`${slug.toUpperCase()}_TOKEN_ENDPOINT`]);
  const userinfo = meta.userinfo || envFirst(env, [`${slug.toUpperCase()}_USERINFO_ENDPOINT`]);
  return {
    slug, name: meta.name, enabled, clientId, clientSecret,
    authorize, token, userinfo, scopes: envFirst(env, [`${slug.toUpperCase()}_SCOPES`]) || meta.scopes,
    fields: meta.fields, column: BUILTIN_COLUMNS[slug] || '', prefix: `${slug}_`, mock,
  };
}

function customDefinition(env, row) {
  return {
    slug: row.slug, name: row.name, enabled: Number(row.enabled) === 1,
    clientId: row.client_id, clientSecret: row.client_secret,
    authorize: row.authorization_endpoint, token: row.token_endpoint,
    userinfo: row.user_info_endpoint, scopes: row.scopes || 'openid profile email',
    fields: {
      id: row.user_id_field || 'sub', username: row.username_field || 'preferred_username',
      email: row.email_field || 'email', displayName: row.display_name_field || 'name',
    },
    column: '', prefix: `${row.slug}_`, mock: mockEnabled(env, row.slug), customProviderId: row.id,
    accessPolicy: row.access_policy || '', accessDeniedMessage: row.access_denied_message || '',
    authStyle: Number(row.auth_style || 0),
  };
}

async function resolveProvider(env, slug, githubCfg) {
  if (!slug || typeof slug !== 'string') return null;
  if (BUILTIN_SLUGS.has(slug)) return builtinDefinition(env, slug, githubCfg);
  const DB = await ensureOAuthSupplementSchema(env);
  if (!DB) return null;
  const row = await DB.prepare('SELECT * FROM custom_oauth_providers WHERE slug = ?').bind(slug).first();
  return row ? customDefinition(env, row) : null;
}

function secret(env) { return jwtSecret(env); }
function randomFlowToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function b64urlDecode(s) {
  let str = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(out);
}
function mockIdentity(code) {
  if (!String(code || '').startsWith('mock:')) return null;
  try {
    const payload = JSON.parse(b64urlDecode(String(code).slice(5)));
    return payload && String(payload.id || '') ? payload : null;
  } catch { return null; }
}

// ---- auth_flow backed one-time flow tokens ---------------------------------
async function createFlow(env, { purpose, provider = '', userId = 0, payload = {}, ttl = OAUTH_TTL, token }) {
  const DB = await ensureOAuthSupplementSchema(env);
  const flowToken = token || randomFlowToken();
  await DB.prepare(
    `INSERT INTO auth_flows (token_hash, purpose, user_id, user_handle, allowed_creds,
       rp_id, challenge, scope, context_json, created_at, expires_at)
     VALUES (?, ?, ?, '', '[]', '', '', ?, ?, ?, ?)`
  ).bind(await sha256Hex(flowToken), purpose, Number(userId) || 0, provider,
    JSON.stringify(payload), nowSec(), nowSec() + ttl).run();
  return { token: flowToken, expiresAt: nowSec() + ttl };
}
async function peekFlow(env, token, purpose) {
  if (!token) return null;
  const DB = await ensureOAuthSupplementSchema(env);
  return DB.prepare(
    'SELECT * FROM auth_flows WHERE token_hash = ? AND purpose = ? AND expires_at > ?'
  ).bind(await sha256Hex(String(token)), purpose, nowSec()).first();
}
async function consumeFlow(env, token, purpose) {
  if (!token) return null;
  const DB = await ensureOAuthSupplementSchema(env);
  return DB.prepare(
    'DELETE FROM auth_flows WHERE token_hash = ? AND purpose = ? AND expires_at > ? RETURNING *'
  ).bind(await sha256Hex(String(token)), purpose, nowSec()).first();
}
function flowPayload(row) {
  try { return JSON.parse(row?.context_json || '{}'); } catch { return {}; }
}

function authorizationUrl(def, flowToken, origin, redirectUri) {
  if (def.slug === 'telegram') return `https://oauth.telegram.org/auth?bot_id=${encodeURIComponent(def.clientId || '0')}&origin=${encodeURIComponent(origin || '')}&return_to=${encodeURIComponent(flowToken)}`;
  if (!def.authorize) return '';
  const u = new URL(def.authorize);
  u.searchParams.set('client_id', def.clientId || '');
  u.searchParams.set('response_type', 'code');
  if (def.scopes) u.searchParams.set('scope', def.scopes);
  u.searchParams.set('state', flowToken);
  u.searchParams.set('redirect_uri', redirectUri || `${origin || ''}/oauth/${def.slug}`);
  return u.toString();
}

// ---- OAuth code exchange / user info (generic provider, upstream generic.go) -
function tokenValue(token, path) {
  return String(path.split('.').reduce((o, key) => (o && o[key] !== undefined ? o[key] : ''), token) || '');
}
async function exchangeToken(env, def, code, { redirectUri = '' } = {}) {
  if (!code) throw new Error('缺少授权 code');
  const mock = def.mock ? mockIdentity(code) : null;
  if (mock) return { access_token: 'mock-oauth-token', token_type: 'Bearer', identity: mock };
  if (!def.token) throw new Error('OAuth token endpoint 未配置');
  const values = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
  if (def.authStyle === 2) {
    headers.authorization = `Basic ${btoa(`${def.clientId}:${def.clientSecret}`)}`;
  } else {
    values.set('client_id', def.clientId || '');
    values.set('client_secret', def.clientSecret || '');
  }
  const res = await fetch(def.token, {
    method: 'POST', headers, body: values.toString(), signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = Object.fromEntries(new URLSearchParams(text)); }
  if (!res.ok || data.error || !data.access_token) {
    throw new Error(data.error_description || data.error || `换取 token 失败 (${res.status})`);
  }
  return data;
}
function identityFromJson(def, data) {
  const id = tokenValue(data, def.fields.id);
  if (!id) return null;
  return {
    id, username: tokenValue(data, def.fields.username),
    email: tokenValue(data, def.fields.email),
    displayName: tokenValue(data, def.fields.displayName || 'name'),
  };
}
async function fetchIdentity(env, def, token) {
  if (token.identity) return token.identity;
  if (!def.userinfo) throw new Error('OAuth user info endpoint 未配置');
  const res = await fetch(def.userinfo, {
    headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`获取用户信息失败 (${res.status})`);
  const identity = identityFromJson(def, await res.json());
  if (!identity) throw new Error('OAuth 返回的用户信息缺少用户 ID');
  return identity;
}

// ---- find-or-create / bind --------------------------------------------------
async function userByProviderId(DB, def, providerUserId) {
  if (!providerUserId) return null;
  if (def.column) {
    return DB.prepare(`SELECT * FROM users WHERE ${def.column} = ? LIMIT 1`).bind(String(providerUserId)).first();
  }
  return DB.prepare(
    `SELECT u.* FROM user_oauth_bindings b JOIN users u ON u.id = b.user_id
      WHERE b.provider_id = ? AND b.provider_user_id = ? LIMIT 1`
  ).bind(def.customProviderId, String(providerUserId)).first();
}
async function bindProviderIdentity(env, def, userId, providerUserId) {
  const DB = await ensureOAuthSupplementSchema(env);
  const taken = await userByProviderId(DB, def, providerUserId);
  if (taken && Number(taken.id) !== Number(userId)) return false;
  if (def.column) {
    await DB.prepare(`UPDATE users SET ${def.column} = ?, updated_at = ? WHERE id = ?`)
      .bind(String(providerUserId), nowSec(), Number(userId)).run();
  } else {
    await DB.prepare(
      `INSERT INTO user_oauth_bindings (user_id, provider_id, provider_user_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, provider_id) DO UPDATE SET provider_user_id = excluded.provider_user_id`
    ).bind(Number(userId), def.customProviderId, String(providerUserId), nowSec()).run();
  }
  return true;
}
async function findOrCreate(env, def, identity, affCode = '') {
  const DB = await ensureOAuthSupplementSchema(env);
  const providerUserId = String(identity.id);
  let user = await userByProviderId(DB, def, providerUserId);
  let created = false;
  if (!user && identity.email) {
    const byEmail = await db.getUserByEmail(DB, normalizeEmail(identity.email));
    if (byEmail && Number(byEmail.deleted_at || 0) === 0) {
      user = byEmail;
      await bindProviderIdentity(env, def, user.id, providerUserId);
    }
  }
  if (!user) {
    let username = String(identity.username || '').slice(0, 30) || `${def.prefix}${Date.now().toString(36)}`;
    if (await db.getUserByUsername(DB, username)) username = `${def.prefix}${randomFlowToken().slice(0, 10)}`;
    const email = identity.email ? normalizeEmail(identity.email) : '';
    if (email && await db.getUserByEmail(DB, email)) {
      throw new Error('邮箱已被其它账号使用');
    }
    const aff = String(affCode || '').slice(0, 32);
    user = await db.createUser(DB, {
      username, password_hash: `oauth-${def.slug}`, email, aff_code: aff, quota: 500000,
    });
    await bindProviderIdentity(env, def, user.id, providerUserId);
    created = true;
    if (aff) {
      const inviter = await DB.prepare('SELECT id FROM users WHERE aff_code = ?').bind(aff).first();
      if (inviter && Number(inviter.id) !== Number(user.id)) {
        await db.updateUserQuota(DB, inviter.id, 100000, 0, 0);
        await DB.prepare(
          'UPDATE users SET aff_count = aff_count + 1, aff_quota = aff_quota + 100000, aff_history_quota = aff_history_quota + 100000 WHERE id = ?'
        ).bind(inviter.id).run();
      }
    }
  }
  if (Number(user.status) !== 1) throw new Error('账号已被禁用');
  return { user, created };
}

async function loginResponse(request, env, user, created, opts) {
  try {
    await env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowSec(), user.id).run();
  } catch { /* legacy schema */ }
  const body = ok(
    { id: user.id, username: user.username, created: created ? 1 : 0 },
    created ? '注册并登录成功' : '登录成功',
  );
  if (typeof opts.issueCookie === 'function') return opts.issueCookie(body, user, request);
  return body;
}

// ---- login verification flow (controller/login_verification.go) -------------
// A 2FA login challenge is also stored as a one-time auth_flow so the browser
// sees the upstream-shaped `flow_token` and can call /api/user/login/verify.
export async function createLoginVerifyFlow(env, userId, challenge) {
  await ensureOAuthSupplementSchema(env);
  const flow = await createFlow(env, {
    purpose: 'login-verify', userId, payload: { challenge }, ttl: OAUTH_TTL,
  });
  return flow.token;
}
export async function consumeLoginVerifyFlow(env, token, userId = 0) {
  const flow = await consumeFlow(env, token, 'login-verify');
  if (!flow || (userId && Number(flow.user_id) !== Number(userId))) return null;
  return flowPayload(flow);
}

// ---- POST /api/oauth/state --------------------------------------------------
async function handleState(request, env, url, opts) {
  const body = await request.json().catch(() => ({}));
  const provider = String(body.provider || '').trim().toLowerCase();
  const intent = String(body.intent || 'login').trim().toLowerCase();
  const def = await resolveProvider(env, provider, opts.githubConfig);
  if (!def) return fail('Unknown OAuth provider', 400);
  if (!['login', 'bind', 'verify'].includes(intent)) return fail('Invalid parameters', 400);
  const aff = String(body.aff || '').trim();
  if (aff.length > 32 || (intent !== 'login' && aff)) return fail('Invalid parameters', 400);
  const redirectUri = String(body.redirect_uri || '').slice(0, 512);
  let user = null;
  if (intent !== 'login') {
    user = await opts.currentUser(request, env);
    if (!user) return fail('Sign in to bind an account', 401);
  }
  // GitHub keeps the legacy HMAC state so the existing /api/oauth/github
  // callback (and the backtest oracle) continues to work unchanged.
  const legacyState = provider === 'github' && intent === 'login'
    ? await signOAuthState({ aff, redirectUri }, secret(env)) : null;
  const flow = await createFlow(env, {
    purpose: 'oauth-state', provider, userId: user?.id || 0,
    payload: {
      intent, aff, redirectUri, scope: String(body.scope || ''),
      context: body.context ?? null, user_id: user?.id || 0,
    },
    token: legacyState || undefined,
  });
  const data = { flow_token: flow.token, expires_at: flow.expiresAt };
  const authUrl = authorizationUrl(def, flow.token, url.origin, redirectUri);
  if (authUrl) data.authorization_url = authUrl;
  return ok(data);
}

// ---- generic provider callback ---------------------------------------------
async function handleProviderCallback(request, env, url, provider, opts) {
  const def = await resolveProvider(env, provider, opts.githubConfig);
  if (!def) return fail('Unknown OAuth provider', 400);
  if (!def.enabled && !def.mock) return fail(`${def.name} login and registration has not been enabled by administrator`);
  const state = url.searchParams.get('state') || '';
  const error = url.searchParams.get('error');
  const flow = await peekFlow(env, state, 'oauth-state');
  if (!flow || flow.scope !== provider) return fail('State parameter is empty or mismatched', 403);
  const payload = flowPayload(flow);
  const intent = payload.intent || 'login';
  if (error) {
    await consumeFlow(env, state, 'oauth-state');
    return ok({ success: false }, url.searchParams.get('error_description') || error);
  }
  let current = null;
  if (intent !== 'login') {
    current = await opts.currentUser(request, env);
    if (!current || Number(current.id) !== Number(flow.user_id || payload.user_id || 0)) {
      return fail('State parameter is empty or mismatched', 403);
    }
  }
  const code = url.searchParams.get('code') || '';
  let identity;
  try {
    const token = await exchangeToken(env, def, code, {
      redirectUri: payload.redirectUri || `${url.origin}/oauth/${provider}`,
    });
    identity = await fetchIdentity(env, def, token);
  } catch (e) {
    return fail(`${def.name} 授权失败：${e?.message || String(e)}`, 401);
  }
  if (!identity?.id) return fail(`无法获取 ${def.name} 用户信息`, 401);
  if (intent === 'bind') {
    const okBind = await bindProviderIdentity(env, def, current.id, identity.id);
    await consumeFlow(env, state, 'oauth-state');
    if (!okBind) return fail(`该 ${def.name} 账号已被绑定`);
    return ok({ action: 'bind', provider, provider_user_id: String(identity.id) }, 'Binding successful');
  }
  if (intent !== 'login') return fail('Invalid parameters', 400);
  const { user, created } = await findOrCreate(env, def, identity, payload.aff || '');
  await consumeFlow(env, state, 'oauth-state');
  return loginResponse(request, env, user, created, opts);
}

// ---- Telegram / WeChat legacy helpers --------------------------------------
async function telegramStart(request, env, url, opts, intent) {
  const def = await resolveProvider(env, 'telegram', opts.githubConfig);
  if (!def?.enabled) return fail('Telegram OAuth 未配置', 501);
  let user = null;
  if (intent === 'bind') {
    user = await opts.currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
  }
  const flow = await createFlow(env, {
    purpose: 'oauth-state', provider: 'telegram', userId: user?.id || 0,
    payload: { intent, user_id: user?.id || 0 }, ttl: OAUTH_TTL,
  });
  return ok({
    flow_token: flow.token, expires_at: flow.expiresAt,
    authorization_url: authorizationUrl(def, flow.token, url.origin, ''),
  });
}
async function telegramBindFinish(request, env, flowToken, opts) {
  const flow = await consumeFlow(env, flowToken, 'oauth-state');
  if (!flow || flow.scope !== 'telegram' || flowPayload(flow).intent !== 'bind') {
    return fail('Telegram 绑定流程无效或已过期', 400);
  }
  const user = await opts.currentUser(request, env);
  if (!user || Number(user.id) !== Number(flow.user_id || 0)) return fail('unauthorized', 401);
  const def = await resolveProvider(env, 'telegram', opts.githubConfig);
  const url = new URL(request.url);
  const code = url.searchParams.get('code') || '';
  let identity;
  try {
    const token = await exchangeToken(env, def, code, { redirectUri: url.origin });
    identity = await fetchIdentity(env, def, token);
  } catch (e) {
    return fail(`Telegram 授权失败：${e?.message || String(e)}`, 401);
  }
  const bound = await bindProviderIdentity(env, def, user.id, identity.id);
  if (!bound) return fail('该 Telegram 账号已被绑定');
  return ok({ action: 'bind', provider: 'telegram', provider_user_id: String(identity.id) }, 'Binding successful');
}
async function handleWechat(request, env, url, opts) {
  const def = await resolveProvider(env, 'wechat', opts.githubConfig);
  if (!def?.enabled) return fail('微信登录未配置', 501);
  const code = url.searchParams.get('code') || '';
  if (!code) {
    const flow = await createFlow(env, {
      purpose: 'oauth-state', provider: 'wechat', payload: { intent: 'login' },
    });
    return ok({
      flow_token: flow.token, expires_at: flow.expiresAt,
      authorization_url: authorizationUrl(def, flow.token, url.origin, ''),
    });
  }
  let identity;
  try {
    const token = await exchangeToken(env, def, code, { redirectUri: `${url.origin}/oauth/wechat` });
    identity = await fetchIdentity(env, def, token);
  } catch (e) {
    return fail(`微信授权失败：${e?.message || String(e)}`, 401);
  }
  const { user, created } = await findOrCreate(env, def, identity, '');
  return loginResponse(request, env, user, created, opts);
}
async function handleWechatBind(request, env, opts) {
  const user = await opts.currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const def = await resolveProvider(env, 'wechat', opts.githubConfig);
  if (!def?.enabled) return fail('微信登录未配置', 501);
  const body = await request.json().catch(() => ({}));
  let identity;
  try {
    const token = await exchangeToken(env, def, String(body.code || ''), { redirectUri: body.redirect_uri || '' });
    identity = await fetchIdentity(env, def, token);
  } catch (e) {
    return fail(`微信授权失败：${e?.message || String(e)}`, 401);
  }
  const bound = await bindProviderIdentity(env, def, user.id, identity.id);
  if (!bound) return fail('该微信账号已被绑定');
  return ok({ action: 'bind', provider: 'wechat', provider_user_id: String(identity.id) }, 'Binding successful');
}

// ---- email binding (controller/email_binding.go) ---------------------------
function issueEmailCodes(env) {
  const ttl = Number(env.EMAIL_CODE_TTL ?? 600);
  return { ttl: Number.isFinite(ttl) && ttl > 0 && ttl <= 86400 ? ttl : 600, mock: String(env.EMAIL_MOCK || '') === '1' };
}
async function issueCode(env, email, purpose, ttl) {
  const code = randomCode(6);
  await db.createVerificationCode(env.DB, {
    email, codeHash: await sha256Hex(code), purpose, expiresAt: nowSec() + ttl,
  });
  await deliverCode(env, { to: email, code, purpose, ttl });
  return code;
}

// Upstream maps known business errors to a fixed English message plus a
// top-level `code` (controller/secure_verification.go:37-135). Keep the legacy
// Worker messages while attaching the same code for parity.
function bindFail(code, message, status = 200) {
  return json({ success: false, message, code }, status);
}

// Production uses upstream's 60s resend delay. The mock code channel stays
// immediate so the existing deterministic backtest can resend in the same
// second; an explicit EMAIL_BIND_RESEND_DELAY always wins.
function emailBindResendDelay(env) {
  const raw = env.EMAIL_BIND_RESEND_DELAY;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 3600 ? Math.trunc(n) : EMAIL_BIND_RESEND_DELAY;
  }
  return String(env.EMAIL_MOCK || '') === '1' ? 0 : EMAIL_BIND_RESEND_DELAY;
}

// auth_flows.context_json is the Worker's EmailBindingState: the resend
// deadline and failed-attempt counter survive a resend, only hashes change.
async function updateBindFlow(env, token, mutate) {
  const DB = await ensureOAuthSupplementSchema(env);
  const row = await DB.prepare(
    'SELECT context_json FROM auth_flows WHERE token_hash = ? AND purpose = ? AND expires_at > ?'
  ).bind(await sha256Hex(String(token)), 'email-bind', nowSec()).first();
  if (!row) return null;
  const next = mutate(flowPayload(row));
  if (!next) return null;
  const res = await DB.prepare(
    'UPDATE auth_flows SET context_json = ? WHERE token_hash = ? AND purpose = ? AND expires_at > ?'
  ).bind(JSON.stringify(next), await sha256Hex(String(token)), 'email-bind', nowSec()).run();
  return (res.meta?.changes ?? 0) > 0 ? next : null;
}

async function emailBindStart(request, env, opts) {
  const user = await opts.currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email || '');
  if (!validEmail(email)) return fail('请输入有效的邮箱地址');
  const cfg = issueEmailCodes(env);
  const taken = await db.getUserByEmail(env.DB, email);
  if (taken && Number(taken.id) !== Number(user.id)) return fail('邮箱已被注册');
  const oldEmail = normalizeEmail(user.email || '');
  const requiresOld = !!oldEmail && oldEmail !== email;
  const resendAt = nowSec() + emailBindResendDelay(env);
  const flow = await createFlow(env, {
    purpose: 'email-bind', userId: user.id, ttl: EMAIL_BIND_TTL,
    payload: {
      email, old_email: oldEmail, failed_attempts: 0, resend_at: resendAt,
    },
  });
  const newCode = await issueCode(env, email, 'email-bind-new', cfg.ttl);
  const data = {
    flow_token: flow.token, expires_at: flow.expiresAt, email,
    requires_old_code: requiresOld,
    old_email_required: requiresOld, // upstream EmailBindingData field
    resend_at: resendAt,
  };
  if (cfg.mock) data.new_code = newCode;
  if (oldEmail && oldEmail !== email) {
    const oldCode = await issueCode(env, oldEmail, 'email-bind-old', cfg.ttl);
    if (cfg.mock) data.old_code = oldCode;
  }
  return ok(data, '验证码已发送');
}
async function emailBindResend(request, env, opts) {
  const user = await opts.currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const body = await request.json().catch(() => ({}));
  const token = String(body.flow_token || '');
  const flow = await peekFlow(env, token, 'email-bind');
  if (!flow || Number(flow.user_id) !== Number(user.id)) {
    return bindFail('AUTH_FLOW_INVALID', 'Verification flow expired');
  }
  const payload = flowPayload(flow);
  if (Number(payload.failed_attempts || 0) >= EMAIL_BIND_MAX_ATTEMPTS) {
    return bindFail('EMAIL_BINDING_LOCKED', 'Too many incorrect codes. Start email verification again.');
  }
  if (Number(payload.resend_at || 0) > nowSec()) {
    return bindFail('EMAIL_BINDING_RESEND_WAIT', 'Please wait before requesting another verification code.', 429);
  }
  const cfg = issueEmailCodes(env);
  const recent = await db.countRecentCodes(env.DB, payload.email, nowSec() - 60);
  if (recent >= 10) return fail('请求过于频繁，请稍后再试', 429);
  const resendAt = nowSec() + emailBindResendDelay(env);
  const updated = await updateBindFlow(env, token, (p) => ({ ...p, resend_at: resendAt }));
  if (!updated) return bindFail('AUTH_FLOW_INVALID', 'Verification flow expired');
  const data = {
    expires_in: cfg.ttl, resend_at: resendAt,
    expires_at: flow.expires_at, email: updated.email,
    old_email_required: !!(updated.old_email && updated.old_email !== updated.email),
  };
  const newCode = await issueCode(env, updated.email, 'email-bind-new', cfg.ttl);
  if (cfg.mock) data.new_code = newCode;
  if (updated.old_email && updated.old_email !== updated.email) {
    const oldCode = await issueCode(env, updated.old_email, 'email-bind-old', cfg.ttl);
    if (cfg.mock) data.old_code = oldCode;
  }
  return ok(data, '验证码已重新发送');
}
async function emailBindFinish(request, env, opts) {
  const user = await opts.currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const body = await request.json().catch(() => ({}));
  const token = String(body.flow_token || '');
  const flow = await peekFlow(env, token, 'email-bind');
  if (!flow || Number(flow.user_id) !== Number(user.id)) {
    return bindFail('AUTH_FLOW_INVALID', 'Verification flow expired');
  }
  const payload = flowPayload(flow);
  const email = payload.email;
  if (Number(payload.failed_attempts || 0) >= EMAIL_BIND_MAX_ATTEMPTS) {
    return bindFail('EMAIL_BINDING_LOCKED', 'Too many incorrect codes. Start email verification again.');
  }
  const rejectCode = async (expired) => {
    const next = await updateBindFlow(env, token, (p) => ({
      ...p, failed_attempts: Number(p.failed_attempts || 0) + 1,
    }));
    if (next && Number(next.failed_attempts) >= EMAIL_BIND_MAX_ATTEMPTS) {
      return bindFail('EMAIL_BINDING_LOCKED', 'Too many incorrect codes. Start email verification again.');
    }
    return bindFail('EMAIL_BINDING_CODE_INVALID', expired ? 'Verification code has expired.' : 'Email verification code is incorrect.');
  };
  const newCheck = await db.consumeVerificationCode(env.DB, {
    email, codeHash: await sha256Hex(String(body.new_code || '')), purpose: 'email-bind-new',
  });
  if (!newCheck.ok) return rejectCode(newCheck.reason === 'expired');
  if (payload.old_email && payload.old_email !== email) {
    const oldCheck = await db.consumeVerificationCode(env.DB, {
      email: payload.old_email, codeHash: await sha256Hex(String(body.old_code || '')), purpose: 'email-bind-old',
    });
    if (!oldCheck.ok) return rejectCode(oldCheck.reason === 'expired');
  }
  const taken = await db.getUserByEmail(env.DB, email);
  if (taken && Number(taken.id) !== Number(user.id)) {
    return bindFail('EMAIL_ALREADY_TAKEN', 'This email address is already in use.');
  }
  // Upstream consumes the flow in the same transaction as the email UPDATE.
  // Consume first here so a replayed token can never reach the UPDATE, even
  // under concurrent requests.
  const consumed = await consumeFlow(env, token, 'email-bind');
  if (!consumed) return bindFail('AUTH_FLOW_INVALID', 'Verification flow expired');
  await env.DB.prepare('UPDATE users SET email = ?, updated_at = ? WHERE id = ?')
    .bind(email, nowSec(), user.id).run();
  // GAP-033 slice3 (upstream EmailBind finish): after the UPDATE commits,
  // notify the old inbox (email_changed) then the new inbox
  // (email_confirmed). Both sends are attempted independently — a first-
  // send failure never skips the second — and either failure sets the
  // warning. Recipients come from the server-side flow payload, never the
  // request body. An empty old inbox simply contributes no failure.
  const oldFailed = await notifyAccountSecurityChange(env, payload.old_email || '', 'email_changed');
  const newFailed = await notifyAccountSecurityChange(env, email, 'email_confirmed');
  const notificationFailed = oldFailed || newFailed;
  await audit(env, user, 'user.binding_bind', user.id, {
    provider: 'email', success: true, notification_failed: notificationFailed,
  });
  return ok({ email, notification_warning: notificationFailed }, 'Binding successful');
}

// ---- custom OAuth provider CRUD (root only) --------------------------------
const PROVIDER_RESPONSE_FIELDS = [
  'id', 'name', 'slug', 'icon', 'enabled', 'client_id', 'authorization_endpoint',
  'token_endpoint', 'user_info_endpoint', 'scopes', 'user_id_field', 'username_field',
  'display_name_field', 'email_field', 'well_known', 'auth_style', 'access_policy',
  'access_denied_message',
];
function providerView(row) {
  const out = {};
  for (const key of PROVIDER_RESPONSE_FIELDS) out[key] = row[key] ?? (key === 'enabled' || key === 'auth_style' ? 0 : '');
  out.enabled = Number(row.enabled) === 1;
  out.auth_style = Number(row.auth_style || 0);
  return out;
}
function validateProvider(body, { partial = false } = {}) {
  const slug = String(body.slug || '').trim().toLowerCase();
  if (!partial || body.slug !== undefined) {
    if (!/^[a-z0-9-]{1,64}$/.test(slug)) return { error: 'provider slug must contain only lowercase letters, numbers, and hyphens' };
    if (slug === 'telegram' || BUILTIN_SLUGS.has(slug)) return { error: 'This slug conflicts with a built-in OAuth provider' };
  }
  if (!partial) {
    for (const key of ['name', 'client_id', 'authorization_endpoint', 'token_endpoint', 'user_info_endpoint']) {
      if (!String(body[key] || '').trim()) return { error: `${key} is required` };
    }
  }
  return { slug };
}
function providerSecret(env, body, current = '') {
  const value = String(body.client_secret ?? '');
  if (value.startsWith('env:')) return String(env[value.slice(4)] || '');
  return value || current;
}
async function providerBySlug(env, slug, excludeId = 0) {
  const DB = await ensureOAuthSupplementSchema(env);
  return DB.prepare('SELECT * FROM custom_oauth_providers WHERE slug = ? AND id != ?')
    .bind(slug, Number(excludeId)).first();
}
async function providerById(env, id) {
  const DB = await ensureOAuthSupplementSchema(env);
  return DB.prepare('SELECT * FROM custom_oauth_providers WHERE id = ?').bind(Number(id)).first();
}
async function handleCustomProvider(request, env, path, url, opts) {
  const user = await opts.currentUser(request, env);
  if (!user || user.role !== 100) return fail('需要超级管理员权限', 403);
  const DB = await ensureOAuthSupplementSchema(env);
  const method = request.method;
  const sub = path.replace(/^\/api\/custom-oauth-provider\/?/, '');

  if (sub === 'discovery' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const wellKnown = String(body.well_known_url || '').trim();
    const issuer = String(body.issuer_url || '').trim().replace(/\/$/, '');
    if (!wellKnown && !issuer) return fail('Enter the Discovery URL or Issuer URL first');
    const target = wellKnown || `${issuer}/.well-known/openid-configuration`;
    let parsed;
    try { parsed = new URL(target); } catch { return fail('Invalid Discovery URL. Only http and https are supported'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) return fail('Invalid Discovery URL. Only http and https are supported');
    let discovery;
    try {
      const res = await fetch(target, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return fail(`Failed to fetch the Discovery configuration: HTTP ${res.status}`);
      discovery = await res.json();
    } catch (e) {
      return fail(`Failed to fetch the Discovery configuration: ${e?.message || String(e)}`);
    }
    return ok({ well_known_url: target, discovery });
  }

  if (!sub && method === 'GET') {
    const rows = await DB.prepare('SELECT * FROM custom_oauth_providers ORDER BY id ASC').all();
    return ok(rows.results.map(providerView));
  }
  if (!sub && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const v = validateProvider(body);
    if (v.error) return fail(v.error);
    if (await providerBySlug(env, v.slug)) return fail('This slug is already in use');
    const now = nowSec();
    await DB.prepare(
      `INSERT INTO custom_oauth_providers (name, slug, icon, enabled, client_id, client_secret,
        authorization_endpoint, token_endpoint, user_info_endpoint, scopes, user_id_field,
        username_field, display_name_field, email_field, well_known, auth_style, access_policy,
        access_denied_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      String(body.name).slice(0, 64), v.slug, String(body.icon || '').slice(0, 128),
      body.enabled ? 1 : 0, String(body.client_id || '').slice(0, 256),
      providerSecret(env, body).slice(0, 512),
      String(body.authorization_endpoint || '').slice(0, 512),
      String(body.token_endpoint || '').slice(0, 512),
      String(body.user_info_endpoint || '').slice(0, 512),
      String(body.scopes || 'openid profile email').slice(0, 256),
      String(body.user_id_field || 'sub').slice(0, 128),
      String(body.username_field || 'preferred_username').slice(0, 128),
      String(body.display_name_field || 'name').slice(0, 128),
      String(body.email_field || 'email').slice(0, 128),
      String(body.well_known || '').slice(0, 512), Number(body.auth_style || 0),
      String(body.access_policy || '').slice(0, 4096),
      String(body.access_denied_message || '').slice(0, 512), now, now,
    ).run();
    const row = await providerBySlug(env, v.slug);
    return ok(providerView(row), 'Provider created successfully');
  }
  const match = /^(\d+)$/.exec(sub);
  if (match) {
    const id = Number(match[1]);
    const row = await providerById(env, id);
    if (!row) return fail('OAuth provider not found');
    if (method === 'GET') return ok(providerView(row));
    if (method === 'DELETE') {
      const bindings = await DB.prepare('SELECT COUNT(*) AS n FROM user_oauth_bindings WHERE provider_id = ?').bind(id).first();
      if (Number(bindings?.n || 0) > 0) return fail('This OAuth provider still has linked users and cannot be deleted. Unbind all users first.');
      await DB.prepare('DELETE FROM custom_oauth_providers WHERE id = ?').bind(id).run();
      return ok(null, 'Provider deleted successfully');
    }
    if (method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const v = validateProvider(body, { partial: true });
      if (v.error) return fail(v.error);
      const slug = v.slug || row.slug;
      if (slug !== row.slug && await providerBySlug(env, slug, id)) return fail('This slug is already in use');
      const fields = {
        name: body.name !== undefined ? body.name : row.name,
        slug, icon: body.icon !== undefined ? body.icon : row.icon,
        enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled,
        client_id: body.client_id !== undefined ? body.client_id : row.client_id,
        client_secret: providerSecret(env, body, row.client_secret),
        authorization_endpoint: body.authorization_endpoint !== undefined ? body.authorization_endpoint : row.authorization_endpoint,
        token_endpoint: body.token_endpoint !== undefined ? body.token_endpoint : row.token_endpoint,
        user_info_endpoint: body.user_info_endpoint !== undefined ? body.user_info_endpoint : row.user_info_endpoint,
        scopes: body.scopes !== undefined ? body.scopes : row.scopes,
        user_id_field: body.user_id_field !== undefined ? body.user_id_field : row.user_id_field,
        username_field: body.username_field !== undefined ? body.username_field : row.username_field,
        display_name_field: body.display_name_field !== undefined ? body.display_name_field : row.display_name_field,
        email_field: body.email_field !== undefined ? body.email_field : row.email_field,
        well_known: body.well_known !== undefined ? body.well_known : row.well_known,
        auth_style: body.auth_style !== undefined ? Number(body.auth_style) : row.auth_style,
        access_policy: body.access_policy !== undefined ? body.access_policy : row.access_policy,
        access_denied_message: body.access_denied_message !== undefined ? body.access_denied_message : row.access_denied_message,
      };
      await DB.prepare(
        `UPDATE custom_oauth_providers SET name=?, slug=?, icon=?, enabled=?, client_id=?, client_secret=?,
          authorization_endpoint=?, token_endpoint=?, user_info_endpoint=?, scopes=?, user_id_field=?,
          username_field=?, display_name_field=?, email_field=?, well_known=?, auth_style=?,
          access_policy=?, access_denied_message=?, updated_at=? WHERE id=?`
      ).bind(
        String(fields.name).slice(0, 64), slug, String(fields.icon).slice(0, 128), Number(fields.enabled),
        String(fields.client_id).slice(0, 256), String(fields.client_secret).slice(0, 512),
        String(fields.authorization_endpoint).slice(0, 512), String(fields.token_endpoint).slice(0, 512),
        String(fields.user_info_endpoint).slice(0, 512), String(fields.scopes).slice(0, 256),
        String(fields.user_id_field).slice(0, 128), String(fields.username_field).slice(0, 128),
        String(fields.display_name_field).slice(0, 128), String(fields.email_field).slice(0, 128),
        String(fields.well_known).slice(0, 512), Number(fields.auth_style),
        String(fields.access_policy).slice(0, 4096), String(fields.access_denied_message).slice(0, 512),
        nowSec(), id,
      ).run();
      return ok(providerView(await providerById(env, id)), 'Provider updated successfully');
    }
  }
  return fail('not found', 404);
}

// ---- binding management ----------------------------------------------------
async function bindingsFor(DB, userId) {
  const rows = await DB.prepare(
    `SELECT b.provider_id, b.provider_user_id, p.name AS provider_name, p.slug AS provider_slug,
            p.icon AS provider_icon
       FROM user_oauth_bindings b LEFT JOIN custom_oauth_providers p ON p.id = b.provider_id
      WHERE b.user_id = ? ORDER BY b.provider_id ASC`
  ).bind(Number(userId)).all();
  return rows.results.map((r) => ({
    provider_id: r.provider_id, provider_name: r.provider_name || '',
    provider_slug: r.provider_slug || '', provider_icon: r.provider_icon || '',
    provider_user_id: r.provider_user_id,
  }));
}
async function audit(env, operator, action, targetId, detail) {
  try {
    await env.DB.prepare(
      'INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(operator.id, operator.role, action, Number(targetId) || 0, JSON.stringify(detail || {}), nowSec()).run();
  } catch { /* audit table may be absent on a legacy deployment */ }
}
// GAP-033 slice1: upstream model/account_security.go
// UnbindUserOAuthForSession refuses to remove the user's last remaining
// login method. A login method counts when it is present in D1: a password
// hash, any built-in OAuth identity column, a registered passkey, or
// another binding to an *enabled* custom provider. (Upstream additionally
// gates each category on the corresponding global enable flag; the local
// Worker has no such flags for these columns, and step_up's
// getVerificationMethods already counts presence the same way.)
async function hasOtherLoginMethod(DB, userRow, excludeProviderId) {
  if (String(userRow.password_hash || '')) return true;
  for (const column of ['github_id', 'discord_id', 'oidc_id', 'linux_do_id', 'telegram_id', 'wechat_id']) {
    if (String(userRow[column] || '')) return true;
  }
  try {
    const passkey = await DB.prepare('SELECT COUNT(*) AS n FROM auth_passkeys WHERE user_id = ?')
      .bind(Number(userRow.id)).first();
    if (Number(passkey?.n || 0) > 0) return true;
  } catch { /* passkey table absent on a legacy deployment: no passkey login */ }
  const other = await DB.prepare(
    `SELECT COUNT(*) AS n FROM user_oauth_bindings b
       JOIN custom_oauth_providers p ON p.id = b.provider_id
      WHERE b.user_id = ? AND b.provider_id <> ? AND p.enabled = 1`
  ).bind(Number(userRow.id), Number(excludeProviderId)).first();
  return Number(other?.n || 0) > 0;
}
// GAP-033 slice2: admin binding clear step-up. Upstream's requireAdminUserProof
// (controller/secure_verification.go:144-155) consumes one
// VerificationScopeAdminUserBindingClear proof whose context names the managed
// user plus exactly one binding, and hands its method to the audit row. The
// proof is single-use and is consumed before the row is touched, like upstream.
// Invalid context shapes are a 400 (SECURITY_CONTEXT_INVALID) and never reach
// the table.
async function requireAdminBindingProof(env, request, operator, context) {
  let normalized;
  try {
    normalized = normalizeAdminUserBindingContext(context);
  } catch (e) {
    return { rejected: fail(e.message || 'Invalid parameters', 400, { code: e.code || 'SECURITY_CONTEXT_INVALID' }) };
  }
  const sessionInfo = await sessionInfoForRequest(env, request);
  const proof = await consumeSecurityProof(env, request.headers.get('x-security-proof'), {
    user: operator,
    sessionBasis: sessionInfo.ok ? sessionInfo.basis : '',
    scope: ADMIN_USER_BINDING_CLEAR_SCOPE,
    context: normalized,
  });
  if (!proof.ok) {
    const status = proof.code === 'SECURITY_CONTEXT_INVALID' ? 400 : 403;
    return { rejected: json({ success: false, message: proof.message, code: proof.code }, status) };
  }
  return { method: proof.method };
}

async function handleBindings(request, env, path, opts) {
  const DB = await ensureOAuthSupplementSchema(env);
  const method = request.method;
  const selfMatch = /^\/api\/user\/oauth\/bindings(?:\/(\d+))?$/.exec(path);
  if (selfMatch) {
    const user = await opts.currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    if (!selfMatch[1]) return method === 'GET' ? ok(await bindingsFor(DB, user.id)) : fail('method not allowed', 405);
    if (method !== 'DELETE') return fail('method not allowed', 405);
    const providerId = Number(selfMatch[1]);
    if (!(providerId > 0)) return fail('Invalid provider ID');
    // GAP-033 slice1: upstream UnbindCustomOAuth consumes a step-up proof
    // bound to {provider_id} under scope account.binding.unbind before any
    // binding row is touched (controller/custom_oauth.go:538,
    // middleware RequireSecurityProof). The proof is single-use, so a
    // request rejected later (stale binding / last login method) still
    // burns it, exactly as upstream.
    const sessionInfo = await sessionInfoForRequest(env, request);
    const proof = await consumeSecurityProof(env, request.headers.get('x-security-proof'), {
      user, sessionBasis: sessionInfo.ok ? sessionInfo.basis : '',
      scope: ACCOUNT_BINDING_UNBIND_SCOPE, context: { provider_id: providerId },
    });
    if (!proof.ok) return json({ success: false, message: proof.message, code: proof.code }, 403);
    const actor = await DB.prepare(
      `SELECT id, password_hash, github_id, discord_id, oidc_id, linux_do_id, telegram_id, wechat_id
         FROM users WHERE id = ?`
    ).bind(user.id).first() || user;
    const binding = await DB.prepare(
      'SELECT provider_id FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?'
    ).bind(user.id, providerId).first();
    if (!binding) {
      await audit(env, user, 'user.binding_unbind', user.id, {
        provider_id: providerId, success: false, notification_failed: false,
      });
      return bindFail('ACCOUNT_SECURITY_STATE_CHANGED', 'Account bindings have changed. Start this operation again.', 409);
    }
    if (!(await hasOtherLoginMethod(DB, actor, providerId))) {
      await audit(env, user, 'user.binding_unbind', user.id, {
        provider_id: providerId, success: false, notification_failed: false,
      });
      return bindFail('LAST_LOGIN_METHOD', 'Add another login method before unlinking this account.');
    }
    const res = await DB.prepare('DELETE FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?')
      .bind(user.id, providerId).run();
    if (!res.meta?.changes) {
      await audit(env, user, 'user.binding_unbind', user.id, {
        provider_id: providerId, success: false, notification_failed: false,
      });
      return bindFail('ACCOUNT_SECURITY_STATE_CHANGED', 'Account bindings have changed. Start this operation again.', 409);
    }
    // GAP-033 slice3 (upstream UnbindCustomOAuth): only after the DELETE
    // commits, re-read the user and send the security notice to the stored
    // email (never a request-supplied recipient). A missing/unreadable row
    // counts as a notification failure but never rolls back the unbind.
    // Proof-consumption failures above return before any audit row (D6,
    // carried over from slice1).
    let notificationFailed;
    try {
      const freshUser = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(user.id).first();
      notificationFailed = !freshUser
        ? true
        : await notifyAccountSecurityChange(env, freshUser.email || '', 'login_unlinked');
    } catch { notificationFailed = true; }
    await audit(env, user, 'user.binding_unbind', user.id, {
      provider_id: providerId, success: true, notification_failed: notificationFailed,
    });
    return ok({ notification_warning: notificationFailed }, 'Unbound successfully');
  }
  const adminMatch = /^\/api\/user\/(\d+)\/(oauth\/bindings(?:\/(\d+))?|bindings\/([a-z0-9_-]+))$/.exec(path);
  if (!adminMatch) return null;
  const operator = await opts.currentUser(request, env);
  const denied = await opts.requirePermission(env, operator, method === 'GET' ? 'user:read' : 'user:write');
  if (denied) return denied;
  const targetId = Number(adminMatch[1]);
  const target = await DB.prepare('SELECT id, username, role FROM users WHERE id = ?').bind(targetId).first();
  if (!target) return fail('用户不存在');
  if (!opts.canManageTarget(operator, target.role)) return fail('No permission to access users of same or higher level', 403);
  const isCustomRoute = adminMatch[2].startsWith('oauth/');
  if (isCustomRoute) {
    // /api/user/:id/oauth/bindings[/:provider_id]
    if (method === 'GET' && adminMatch[3] === undefined) return ok(await bindingsFor(DB, targetId));
    if (method === 'DELETE' && adminMatch[3] !== undefined) {
      const providerId = Number(adminMatch[3]);
      if (!(providerId > 0)) return fail('Invalid provider ID');
      // Step-up before the binding row is touched: the context must name
      // exactly this target user and this provider.
      const authorization = await requireAdminBindingProof(env, request, operator, { user_id: targetId, provider_id: providerId });
      if (authorization.rejected) return authorization.rejected;
      const res = await DB.prepare('DELETE FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?')
        .bind(targetId, providerId).run();
      if (!res.meta?.changes) return fail('OAuth binding not found');
      await audit(env, operator, 'user.binding_clear', targetId, {
        binding_type: 'custom_oauth', provider_id: providerId, username: target.username,
        verification_method: authorization.method,
      });
      return ok({ success: true }, 'success');
    }
    return fail('method not allowed', 405);
  }
  // /api/user/:id/bindings/:binding_type (upstream ClearBinding whitelist)
  if (method !== 'DELETE') return fail('method not allowed', 405);
  const type = String(adminMatch[4] || '').trim().toLowerCase();
  const column = type === 'email' ? 'email' : BUILTIN_COLUMNS[type];
  if (!column) return fail('invalid binding type');
  // The concrete clear target is validated above, then bound into the proof:
  // the same target user and exactly this normalized binding type.
  const authorization = await requireAdminBindingProof(env, request, operator, { user_id: targetId, binding_type: type });
  if (authorization.rejected) return authorization.rejected;
  await DB.prepare(`UPDATE users SET ${column} = '', updated_at = ? WHERE id = ?`).bind(nowSec(), targetId).run();
  if (type === 'telegram') {
    await DB.prepare('DELETE FROM user_oauth_bindings WHERE user_id = ? AND provider_id IN (SELECT id FROM custom_oauth_providers WHERE slug = ?)')
      .bind(targetId, 'telegram').run();
  }
  await audit(env, operator, 'user.binding_clear', targetId, {
    binding_type: type, username: target.username, verification_method: authorization.method,
  });
  return ok({ success: true }, 'success');
}

// ---- main dispatcher -------------------------------------------------------
export async function handleOAuthSupplement(request, env, path, url, opts = {}) {
  const method = request.method;
  if (!(path.startsWith('/api/oauth/') || path.startsWith('/api/custom-oauth-provider')
    || path.startsWith('/api/user/oauth/bindings')
    || /^\/api\/user\/\d+\/(oauth\/bindings|bindings\/)/.test(path)
    || path === '/api/user/login/encryption-key')) return null;
  await ensureOAuthSupplementSchema(env);

  if (path === '/api/user/login/encryption-key' && method === 'GET') {
    return ok(await loginEncryptionKey(env));
  }
  if (path.startsWith('/api/custom-oauth-provider')) {
    return handleCustomProvider(request, env, path, url, opts);
  }
  const binding = await handleBindings(request, env, path, opts);
  if (binding) return binding;

  if (path === '/api/oauth/state' && method === 'POST') return handleState(request, env, url, opts);
  if (path === '/api/oauth/email/bind/start' && method === 'POST') return emailBindStart(request, env, opts);
  if (path === '/api/oauth/email/bind/resend' && method === 'POST') return emailBindResend(request, env, opts);
  if (path === '/api/oauth/email/bind' && method === 'POST') return emailBindFinish(request, env, opts);
  if (path === '/api/oauth/wechat' && method === 'GET') return handleWechat(request, env, url, opts);
  if (path === '/api/oauth/wechat/bind' && method === 'POST') return handleWechatBind(request, env, opts);
  if (path === '/api/oauth/telegram/login' && method === 'GET') return telegramStart(request, env, url, opts, 'login');
  if (path === '/api/oauth/telegram/bind/start' && method === 'POST') return telegramStart(request, env, url, opts, 'bind');
  const telegramBind = /^\/api\/oauth\/telegram\/bind\/([^/]+)$/.exec(path);
  if (telegramBind && method === 'GET') return telegramBindFinish(request, env, telegramBind[1], opts);
  // GET /api/oauth/:provider — GitHub *login* stays with the legacy handler so
  // its backtest-verified HMAC callback is untouched. Bind/verify flows issued
  // by POST /api/oauth/state, however, must reach the unified callback;
  // otherwise their flow tokens have no consumer at all.
  const providerMatch = /^\/api\/oauth\/([A-Za-z0-9_-]+)$/.exec(path);
  if (providerMatch && method === 'GET' && providerMatch[1].toLowerCase() !== 'state') {
    const provider = providerMatch[1].toLowerCase();
    if (provider === 'github') {
      const pending = await peekFlow(env, url.searchParams.get('state') || '', 'oauth-state');
      if (!pending || pending.scope !== 'github'
        || (flowPayload(pending).intent || 'login') === 'login') return null;
    }
    return handleProviderCallback(request, env, url, provider, opts);
  }
  return null;
}
