#!/usr/bin/env node
// P0-1 static contract tests: front-end login second factor + security center.
//
// These assertions pin the *contract* between the CF front end and the worker
// routes that already exist in src/ (no new backend surface is introduced):
//   * POST /api/user/login   -> { twofa_required, challenge, flow_token }
//   * POST /api/user/login/2fa (alias /api/user/login/verify) -> session
//   * GET/POST /api/user/2fa/*, GET/DELETE /api/user/passkey, passkey ceremonies
//   * GET /api/user/sessions, DELETE /api/user/sessions/:sid, POST revoke-others
//   * GET/POST/PUT/DELETE /api/user/access_tokens*
//
// Run: node tests/test_fe_2fa_security.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
let fail = 0;
async function t(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  - ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`  NOT OK - ${name} :: ${error && error.message ? error.message : error}`);
  }
}

const loginHtml = read('public/login.html');
const loginJs = read('public/js/login.js');
const loginCss = read('public/styles/login.css');
const securityHtml = read('public/pages/security.html');
const securityJs = read('public/js/security.js');
const uiJs = read('public/js/ui.js');
const backend = read('src/index.js');

await t('login page ships a second-factor form with a single code field', () => {
  assert.match(loginHtml, /<form id="twofaForm"/, 'missing #twofaForm');
  assert.match(loginHtml, /id="twofa-code"/, 'missing #twofa-code');
  assert.match(loginHtml, /id="twofa-back"/, 'missing back link');
  assert.match(loginHtml, /maxlength="32"/, 'code field must accept recovery codes');
  // The verification view must not advertise OAuth / register entry points.
  assert.match(loginCss, /body\[data-auth-mode="twofa"\]/, 'missing twofa view styling');
});

await t('login.js branches on twofa_required before completing the login', () => {
  const branch = loginJs.indexOf('json.data.twofa_required');
  const finish = loginJs.indexOf('finishLogin(json.data)');
  assert.ok(branch > 0, 'no twofa_required branch');
  assert.ok(finish > branch, 'session must only be completed after the branch');
  assert.match(loginJs, /startTwoFA\(json\.data\)/, 'missing startTwoFA call');
  assert.match(loginJs, /setAuthMode\('twofa'\)/, 'second-factor mode is never entered');
  assert.match(loginJs, /\/api\/user\/login\/2fa/, 'exchange endpoint not called');
  assert.match(loginJs, /body: JSON\.stringify\(\{ challenge: pendingTwoFA\.challenge, code \}\)/,
    'exchange must post { challenge, code }');
});

await t('worker keeps both second-factor aliases on the same verifier', () => {
  assert.match(backend, /sub === 'login\/2fa' && method === 'POST'/, 'missing /api/user/login/2fa route');
  assert.match(backend, /sub === 'login\/verify' && method === 'POST'/, 'missing /api/user/login/verify route');
  assert.equal((backend.match(/exchangeLoginTwoFactor\(/g) || []).length >= 2, true,
    'both aliases must share exchangeLoginTwoFactor');
  assert.match(backend, /twofa_required: true, challenge, flow_token/, 'login response shape changed');
  // A password-only login must not hand out a session cookie.
  const gate = backend.indexOf('const tf = await db.getTwoFA(env.DB, user.id);');
  const cookie = backend.indexOf('issueLoginCookie(request, env, user, ok({ id: user.id', gate);
  assert.ok(gate > 0 && cookie > gate, 'login cookie must be issued only after the 2FA gate');
});

await t('security center exposes sessions, passkey and 2FA endpoints only', () => {
  for (const endpoint of ['/api/user/2fa/status', '/api/user/sessions', '/api/user/passkey']) {
    assert.ok(securityJs.includes(endpoint), `security.js never calls ${endpoint}`);
  }
  assert.match(securityJs, /'\/api\/user\/sessions\/' \+ encodeURIComponent\(sid\)/, 'missing single-session revoke');
  assert.match(securityJs, /'\/api\/user\/sessions\/revoke-others'/, 'missing revoke-others');
  assert.match(securityJs, /passkeyProof\('passkey:delete'\)/, 'passkey delete must be proof-gated');
  assert.match(securityJs, /'x-security-proof': verified\.proof/, 'proof header not sent');
  assert.match(backend, /x-security-proof/, 'backend no longer reads the proof header');
  // Every data-action in the page must have a handler.
  const actions = new Set([...securityHtml.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1]));
  for (const action of actions) {
    assert.ok(securityJs.includes(`PageActions['${action}']`), `no handler for ${action}`);
  }
});

await t('session list hides revoked rows and marks the current device', () => {
  assert.match(securityJs, /filter\(function \(item\) \{ return !item\.revoked; \}\)/, 'revoked rows are rendered');
  assert.match(securityJs, /item\.current/, 'current device is not marked');
  assert.match(securityHtml, /id="session-list"/, 'missing session table body');
  assert.match(securityHtml, /class="security-table-wrap"/, 'sessions table is not scrollable on mobile');
});

await t('security page markup stays style-first compatible and CSP clean', () => {
  assert.equal(/\son[a-z]+="/.test(securityHtml), false, 'inline on*="" handler found');
  assert.equal(/<script(?![^>]*\ssrc=)[^>]*>/.test(securityHtml), false, 'inline <script> found');
  assert.ok(uiJs.includes('const nodes = Array.from(tempDiv.children);'),
    'switchTab still drops the container of style-first fragments');
  assert.ok(securityHtml.trimStart().startsWith('<!--'), 'security fragment is expected to start with a comment');
});

await t('all seven locale packs cover the new labels', () => {
  const packs = ['en', 'zhCN', 'zhTW', 'ja', 'fr', 'ru', 'vi'];
  const tables = packs.map((code) => JSON.parse(read(`public/i18n/${code}.json`)).translation);
  const keys = tables.map((table) => Object.keys(table).sort().join('\n'));
  for (let i = 1; i < keys.length; i += 1) {
    assert.equal(keys[i], keys[0], `locale ${packs[i]} has a different key set`);
  }
  const required = ['Two-factor verification', 'Code / backup code', 'Verify', 'Login sessions',
    'Passkey', 'Revoke', 'Not registered', 'Sign in again to continue'];
  for (const code of packs) {
    const table = JSON.parse(read(`public/i18n/${code}.json`)).translation;
    for (const key of required) assert.ok(table[key], `${code} is missing "${key}"`);
  }
  assert.ok(!packs.includes('ko'), 'ko must stay untranslated (upstream has no ko locale)');
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
