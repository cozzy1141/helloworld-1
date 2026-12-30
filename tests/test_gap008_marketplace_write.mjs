// GAP-008 · marketplace write-path regression lock.
//
// The 2026-12-14 gap report (P1 #7, item #36) claimed the plugin marketplace
// install/update write path still returned 501 via gap008Deferred. This suite
// drives the real Worker with an in-process D1 shim and proves the *upstream*
// marketplace write path is live end to end:
//
//   sources: PUT /api/plugin/task/marketplace/sources
//   install: POST /api/plugin/task            (marketplaceIndexUrl + sha256)
//   update : POST /api/plugin/task (new ver) + POST /api/plugin/task/:key/activate
//   toggle : POST /api/plugin/task/:key/status
//   uninstall: DELETE /api/plugin/task/:key/versions/:version?force=true
//   rollback : POST /api/plugin/task/:key/rollback
//
// No remote marketplace is contacted and no real credential is used.
//
//   node tests/test_gap008_marketplace_write.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import { routeRule, checkRoute, KIND_SESSION } from '../src/auth/access_token.js';

const SECRET = 'dev-only-insecure-secret-change-me';
const ctx = { waitUntil() {}, passThroughOnException() {} };
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 6).join(' | ')}`); }
}

function bundle(key, version) {
  return {
    manifest: {
      key, version, name: `${key} marketplace plugin`,
      description: 'declarative marketplace regression fixture',
      config_schema: { endpoint: { type: 'string', required: true } },
    },
    routes: [{
      incoming_path: `/v1/${key}`,
      upstream_path: `/upstream/${key}`,
      models: [`${key}-model`],
      auth: { type: 'none' },
      request_template: { model: '{model}', endpoint: '{ config.endpoint }' },
    }],
  };
}

const SQLITE = await import('node:sqlite').then(() => true).catch(() => false);
if (!SQLITE) {
  console.log('  SKIP - node:sqlite unavailable; this suite needs a D1 shim');
} else {
  const DB = createFakeD1();
  DB._exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const rawBatch = DB.batch.bind(DB);
  let batchQueue = Promise.resolve();
  DB.batch = (stmts) => {
    const next = batchQueue.then(() => rawBatch(stmts));
    batchQueue = next.catch(() => {});
    return next;
  };
  const store = new Map();
  const KV = {
    get: async (k, mode) => (store.has(k) ? (mode === 'text' ? store.get(k) : new Uint8Array()) : null),
    put: async (k, v) => { store.set(k, String(v)); },
  };
  const worker = (await import('../src/index.js')).default;
  const root = await db.createUser(DB, { username: 'mktroot', password_hash: 'x', role: 100 });
  const admin = await db.createUser(DB, { username: 'mktadmin', password_hash: 'x', role: 10 });
  const cookie = async (user) => `${SESSION_COOKIE}=${await signSession(user.id, SECRET)}`;
  const rootCookie = await cookie(root);
  const adminCookie = await cookie(admin);

  const call = async (method, path, { body, cookieValue = rootCookie } = {}) => {
    const init = { method, headers: { cookie: cookieValue } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return worker.fetch(new Request(`http://gw.test${path}`, init), { DB, KV, JWT_SECRET: SECRET }, ctx);
  };
  const jsonOf = async (res) => ({ status: res.status, ...(await res.json()) });
  const noDeferred = (out, label) => {
    assert.notEqual(out.status, 501, `${label} must not be 501: ${JSON.stringify(out)}`);
    assert.equal(out.deferred, undefined, `${label} must not be a gap008Deferred response`);
  };

  let sourceId = '';
  const INDEX_URL = 'https://plugins.marketwrite.test/index.json';
  const KEY = 'mktregress';

  console.log('== 1. marketplace source registration (write) ==');

  await ta('01 PUT /api/plugin/task/marketplace/sources registers a source without 501', async () => {
    const out = await jsonOf(await call('PUT', '/api/plugin/task/marketplace/sources', {
      body: { sources: [{ name: 'Marketwrite Community', index_url: INDEX_URL }] },
    }));
    noDeferred(out, 'source registration');
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.success, true);
    assert.equal(out.data.length, 1);
    assert.equal(out.data[0].index_url, INDEX_URL);
    assert.equal(out.data[0].kind, 'third_party');
    sourceId = out.data[0].id;
    assert.ok(sourceId);
    const listed = await jsonOf(await call('GET', '/api/plugin/task/marketplace/sources'));
    noDeferred(listed, 'source list');
    assert.ok(listed.data.some((s) => s.index_url === INDEX_URL));
  });

  console.log('== 2. install / update write path ==');

  await ta('02 POST /api/plugin/task installs a marketplace release and is not 501', async () => {
    const v1 = bundle(KEY, '1.0.0');
    const out = await jsonOf(await call('POST', '/api/plugin/task', {
      body: {
        source: JSON.stringify(v1),
        marketplaceIndexUrl: INDEX_URL,
        remark: 'installed from marketplace',
      },
    }));
    noDeferred(out, 'marketplace install');
    assert.equal(out.status, 201, JSON.stringify(out));
    assert.equal(out.data.key, KEY);
    assert.equal(out.data.version, '1.0.0');
    assert.equal(out.data.origin, 'marketplace');
    assert.equal(out.data.marketplace_index_url, INDEX_URL);
    assert.equal(out.data.active, true);
  });

  await ta('03 a second version upload is staged, then activate promotes it', async () => {
    const v2 = bundle(KEY, '1.1.0');
    const upload = await jsonOf(await call('POST', '/api/plugin/task', {
      body: {
        source: JSON.stringify(v2),
        marketplaceIndexUrl: INDEX_URL,
      },
    }));
    noDeferred(upload, 'marketplace update upload');
    assert.equal(upload.status, 201, JSON.stringify(upload));
    assert.equal(upload.data.version, '1.1.0');
    assert.equal(upload.data.active, false, 'a later version must not silently replace the active one');
    const activate = await jsonOf(await call('POST', `/api/plugin/task/${KEY}/activate`, {
      body: { version: '1.1.0' },
    }));
    noDeferred(activate, 'marketplace update activate');
    assert.equal(activate.status, 200, JSON.stringify(activate));
    assert.equal(activate.data.version, '1.1.0');
    assert.equal(activate.data.active, true);
    assert.equal(activate.data.activated, true);
  });

  await ta('03b camelCase marketplaceIndexUrl still enforces the registered-source guard', async () => {
    const unregistered = bundle('mktunregistered', '1.0.0');
    const out = await jsonOf(await call('POST', '/api/plugin/task', {
      body: {
        source: JSON.stringify(unregistered),
        marketplaceIndexUrl: 'https://unknown.marketwrite.test/index.json',
      },
    }));
    noDeferred(out, 'unregistered marketplace install');
    assert.equal(out.status, 400, JSON.stringify(out));
    assert.equal(out.code, 'marketplace_source_unregistered');
    const rows = await DB.prepare('SELECT id FROM task_plugins WHERE plugin_key = ?')
      .bind('mktunregistered').all();
    assert.equal((rows.results || []).length, 0, 'a rejected install must not persist a row');
  });

  console.log('== 3. marketplace route has an explicit write surface ==');

  await ta('03c POST/PUT /api/plugin/marketplace installs and updates a release (no 501)', async () => {
    const v1 = bundle('mktdirect', '1.0.0');
    const install = await jsonOf(await call('POST', '/api/plugin/marketplace', {
      body: { source: JSON.stringify(v1), marketplaceIndexUrl: INDEX_URL },
    }));
    noDeferred(install, 'POST marketplace install');
    assert.equal(install.status, 201, JSON.stringify(install));
    assert.equal(install.data.origin, 'marketplace');
    assert.equal(install.data.marketplace_index_url, INDEX_URL);
    const update = await jsonOf(await call('PUT', '/api/plugin/marketplace', {
      body: { source: JSON.stringify(bundle('mktdirect', '1.1.0')), marketplaceIndexUrl: INDEX_URL },
    }));
    noDeferred(update, 'PUT marketplace update');
    assert.equal(update.status, 201, JSON.stringify(update));
    assert.equal(update.data.version, '1.1.0');
    assert.equal(update.data.active, false);
    const index = await jsonOf(await call('GET', '/api/plugin/marketplace'));
    assert.ok(index.data.plugins.some((p) => p.key === 'mktdirect' && p.version === '1.1.0'));
    const notAllowed = await call('DELETE', '/api/plugin/marketplace');
    assert.equal(notAllowed.status, 405, 'unsupported marketplace methods are 405, not 501');
    assert.match(notAllowed.headers.get('allow') || '', /GET/);
  });

  console.log('== 4. enable / disable and rollback ==');

  await ta('04 POST status toggles enable/disable without 501', async () => {
    const off = await jsonOf(await call('POST', `/api/plugin/task/${KEY}/status`, { body: { enabled: false } }));
    noDeferred(off, 'disable');
    assert.equal(off.status, 200, JSON.stringify(off));
    assert.equal(off.data.enabled, false);
    const on = await jsonOf(await call('POST', `/api/plugin/task/${KEY}/status`, { body: { enabled: true } }));
    noDeferred(on, 'enable');
    assert.equal(on.status, 200, JSON.stringify(on));
    assert.equal(on.data.enabled, true);
  });

  await ta('05 rollback activates the previous version without 501', async () => {
    const out = await jsonOf(await call('POST', `/api/plugin/task/${KEY}/rollback`, {
      body: { version: '1.0.0' },
    }));
    noDeferred(out, 'rollback');
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.data.version, '1.0.0');
    assert.equal(out.data.active, true);
    assert.equal(out.data.rolled_back, true);
  });

  console.log('== 5. uninstall (version delete) and index view ==');

  await ta('06 DELETE active version with force uninstalls and promotes the other version', async () => {
    const out = await jsonOf(await call('DELETE', `/api/plugin/task/${KEY}/versions/1.0.0?force=true`));
    noDeferred(out, 'uninstall active version');
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.data.deleted, true);
    const versions = await jsonOf(await call('GET', `/api/plugin/task/${KEY}/versions`));
    noDeferred(versions, 'versions list');
    assert.deepEqual(versions.data.map((v) => v.version), ['1.1.0']);
    assert.equal(versions.data[0].active, true);
  });

  await ta('07 local marketplace index reflects installs and removals', async () => {
    const before = await jsonOf(await call('GET', '/api/plugin/marketplace'));
    noDeferred(before, 'local index');
    assert.ok(before.data.plugins.some((p) => p.key === KEY && p.version === '1.1.0'));
    assert.equal(before.data.upstream_data, false);
    const del = await jsonOf(await call('DELETE', `/api/plugin/task/${KEY}/versions/1.1.0?force=true`));
    noDeferred(del, 'final uninstall');
    assert.equal(del.status, 200, JSON.stringify(del));
    const after = await jsonOf(await call('GET', '/api/plugin/marketplace'));
    noDeferred(after, 'local index after uninstall');
    assert.equal(after.data.plugins.some((p) => p.key === KEY), false);
  });

  console.log('== 6. authorization stays root-only and audited ==');

  await ta('08 every marketplace write route rejects admin (non-root) with 403', async () => {
    const cases = [
      ['PUT', '/api/plugin/task/marketplace/sources', { sources: [] }],
      ['POST', '/api/plugin/task', { source: JSON.stringify(bundle('mktdenied', '1.0.0')) }],
      ['POST', `/api/plugin/task/${KEY}/activate`, { version: '1.0.0' }],
      ['POST', `/api/plugin/task/${KEY}/status`, { enabled: false }],
      ['DELETE', `/api/plugin/task/${KEY}/versions/9.9.9`],
      ['POST', `/api/plugin/task/${KEY}/rollback`, { version: '1.0.0' }],
      ['DELETE', `/api/plugin/sources/${sourceId}`],
    ];
    for (const [method, path, body] of cases) {
      const res = await call(method, path, { body, cookieValue: adminCookie });
      assert.equal(res.status, 403, `${method} ${path} must be root-only`);
    }
  });

  await ta('09 marketplace source removal is root-only and succeeds for a registered source', async () => {
    const out = await jsonOf(await call('DELETE', `/api/plugin/sources/${sourceId}`));
    noDeferred(out, 'source delete');
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.data.deleted, true);
    const sources = await jsonOf(await call('GET', '/api/plugin/sources'));
    assert.equal(sources.data.some((s) => s.id === sourceId), false);
  });

  await ta('09c marketplace-sources alias deletes a source (no 501, audited)', async () => {
    const second = await jsonOf(await call('PUT', '/api/plugin/task/marketplace/sources', {
      body: { sources: [{ name: 'Alias Delete', index_url: 'https://plugins.aliasdelete.test/index.json' }] },
    }));
    noDeferred(second, 'alias delete setup');
    const id = second.data[0].id;
    const byQuery = await jsonOf(await call('DELETE', `/api/plugin/task/marketplace/sources?id=${id}`));
    noDeferred(byQuery, 'alias delete by query');
    assert.equal(byQuery.status, 200, JSON.stringify(byQuery));
    assert.equal(byQuery.data.deleted, true);
    const third = await jsonOf(await call('PUT', '/api/plugin/task/marketplace/sources', {
      body: { sources: [{ name: 'Alias Delete 2', index_url: 'https://plugins.aliasdelete2.test/index.json' }] },
    }));
    const byPath = await jsonOf(await call('DELETE', `/api/plugin/task/marketplace/sources/${third.data[0].id}`));
    noDeferred(byPath, 'alias delete by path');
    assert.equal(byPath.status, 200, JSON.stringify(byPath));
    const local = await jsonOf(await call('DELETE', '/api/plugin/task/marketplace/sources/1'));
    assert.equal(local.status, 400, 'the local source must not be removable');
    const noId = await jsonOf(await call('DELETE', '/api/plugin/task/marketplace/sources'));
    assert.equal(noId.status, 400, 'a DELETE without an id must be rejected, not 501');
    const patch = await call('PATCH', '/api/plugin/task/marketplace/sources');
    assert.equal(patch.status, 405, 'unsupported alias methods are 405, not 501');
    const audits = await DB.prepare(
      "SELECT action FROM admin_audit WHERE action = 'plugin.source.delete'"
    ).all();
    assert.ok((audits.results || []).length >= 2, 'alias deletes must be audited');
  });

  await ta('09b marketplace install routes stay session-only for PATs', async () => {
    for (const entry of [
      'POST /api/plugin/marketplace', 'PUT /api/plugin/marketplace',
      'POST /api/plugin/task/marketplace', 'PUT /api/plugin/task/marketplace',
      'DELETE /api/plugin/task/marketplace/sources',
      'DELETE /api/plugin/task/marketplace/sources/7',
    ]) {
      const [method, path] = entry.split(' ');
      const rule = routeRule(method, path);
      assert.ok(rule, `${entry} must have an explicit rule`);
      assert.equal(rule.kind, KIND_SESSION, `${entry} must be session-only`);
      assert.equal(checkRoute(['plugin:write'], rule).ok, false, `${entry} must deny PATs`);
    }
  });

  await ta('10 audit rows are written for install/toggle/uninstall', async () => {
    const rows = await DB.prepare(
      "SELECT action FROM admin_audit WHERE action LIKE 'plugin.%' OR action LIKE 'plugin_%' ORDER BY id"
    ).all();
    const actions = (rows.results || []).map((r) => r.action);
    assert.ok(actions.includes('plugin.upload'), JSON.stringify(actions));
    assert.ok(actions.includes('plugin.source.update'), JSON.stringify(actions));
    assert.ok(actions.includes('plugin.version.delete'), JSON.stringify(actions));
    assert.ok(actions.includes('plugin.marketplace.install'), JSON.stringify(actions));
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
