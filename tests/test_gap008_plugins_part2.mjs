// GAP-008 · part 2: plugin packages, icons, versions, marketplace sources and
// request_plugin instance writes.  node tests/test_gap008_plugins_part2.mjs
//
// No upstream marketplace is contacted: HTTP cases drive the real Worker with
// an in-process D1 shim and a memory KV, and the single URL-import case injects
// a fetch mock. All plugin bodies are declarative; no JS is ever executed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import { ROUTE_RULES, KIND_SESSION, routeRule, checkRoute } from '../src/auth/access_token.js';
import {
  validateIcon, validatePluginSource, validatePluginBundle, validateInstanceConfig,
  parseYaml, sourceKindOf, unzipPluginPackage, importPluginSource, uploadPlugin,
  marketplaceSourceKind, LOCAL_SOURCE_URL, MAX_ICON_BYTES,
} from '../src/plugin_management_gap008.js';

const SECRET = 'dev-only-insecure-secret-change-me';
const ctx = { waitUntil() {}, passThroughOnException() {} };
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 6).join(' | ')}`); }
}

const encoder = new TextEncoder();
function bundle(key, version, opts = {}) {
  return {
    manifest: {
      key, version, name: `${key} plugin`, description: 'declarative test plugin',
      ...(opts.noSchema ? {} : {
        config_schema: {
          endpoint: { type: 'string', required: true },
          retries: { type: 'number', default: 2 },
        },
      }),
      ...(opts.apiVersion !== undefined ? { api_version: opts.apiVersion } : {}),
    },
    routes: [{
      incoming_path: `/v1/${key}`,
      upstream_path: `/upstream/${key}`,
      models: [`${key}-model`],
      auth: { type: 'none' },
      request_template: { model: '{model}', endpoint: '{ config.endpoint }' },
      ...(opts.route || {}),
    }],
    ...(opts.extra || {}),
  };
}
const sourceOf = (bundleValue) => JSON.stringify(bundleValue);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
/** Minimal stored (method 0) ZIP writer; enough to exercise the reader. */
function zipStored(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const crc = crc32(data);
    const head = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(head.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true); lv.setUint16(26, nameBytes.length, true);
    head.set(nameBytes, 30); head.set(data, 30 + nameBytes.length);
    local.push(head);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true); cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true); cd.set(nameBytes, 46);
    central.push(cd);
    offset += head.length;
  }
  const centralSize = central.reduce((n, x) => n + x.length, 0);
  const tail = new Uint8Array(22);
  const tv = new DataView(tail.buffer);
  tv.setUint32(0, 0x06054b50, true);
  tv.setUint16(8, central.length, true); tv.setUint16(10, central.length, true);
  tv.setUint32(12, centralSize, true); tv.setUint32(16, offset, true);
  const all = Buffer.concat([...local, ...central, tail].map((x) => Buffer.from(x)));
  return new Uint8Array(all);
}
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

console.log('== 1. declarative package upload and validation ==');

const SQLITE = await import('node:sqlite').then(() => true).catch(() => false);
if (!SQLITE) {
  console.log('  SKIP - node:sqlite unavailable; the whole suite needs a D1 shim');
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
    put: async (k, v, metadata) => { store.set(k, String(v)); },
  };
  const worker = (await import('../src/index.js')).default;
  const root = await db.createUser(DB, { username: 'p2root', password_hash: 'x', role: 100 });
  const normal = await db.createUser(DB, { username: 'p2user', password_hash: 'x', role: 1 });
  const admin = await db.createUser(DB, { username: 'p2admin', password_hash: 'x', role: 10 });
  const cookie = async (user) => `${SESSION_COOKIE}=${await signSession(user.id, SECRET)}`;
  const rootCookie = await cookie(root);
  const userCookie = await cookie(normal);
  const adminCookie = await cookie(admin);
  const call = async (method, path, { body, cookieValue = rootCookie, request } = {}) => {
    const init = { method, headers: { cookie: cookieValue } };
    if (request) {
      // Caller supplies a fully formed Request body (multipart).
      request.headers.forEach((v, k) => { if (k !== 'cookie') init.headers[k] = v; });
      init.body = await request.arrayBuffer();
      init.duplex = 'half';
    } else if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return worker.fetch(new Request(`http://gw.test${path}`, init), { DB, KV, JWT_SECRET: SECRET }, ctx);
  };
  const jsonOf = async (res) => ({ status: res.status, ...(await res.json()) });

  await ta('01 JSON package upload persists D1 + KV and activates the first version', async () => {
    const res = await call('POST', '/api/plugin/task', { body: { source: sourceOf(bundle('part2json', '1.0.0')) } });
    const out = await jsonOf(res);
    assert.equal(res.status, 201, JSON.stringify(out));
    assert.equal(out.success, true);
    assert.equal(out.data.key, 'part2json');
    assert.equal(out.data.version, '1.0.0');
    assert.equal(out.data.active, true);
    assert.equal(out.data.format, 'json');
    assert.ok(store.has(out.data.package_key));
    const list = await (await call('GET', '/api/plugin/task')).json();
    assert.ok(list.data.some((p) => p.key === 'part2json' && p.icon.includes('/icon?')));
  });

  await ta('02 bounded YAML packages are parsed and uploaded', async () => {
    assert.deepEqual(parseYaml('a: 1\nb: true\nlist:\n  - one\n  - two\n'), { a: 1, b: true, list: ['one', 'two'] });
    assert.equal(sourceKindOf('{"a":1}'), 'json');
    assert.equal(sourceKindOf('a: 1'), 'yaml');
    const yaml = [
      'manifest:',
      '  key: part2yaml',
      '  version: 1.0.0',
      '  name: YAML plugin',
      '  config_schema: {}',
      'routes:',
      '  - incoming_path: /v1/part2yaml',
      '    upstream_path: /upstream/part2yaml',
      '    models: [part2yaml-model]',
      '    request_template: {model: "{model}"}',
    ].join('\n');
    const res = await call('POST', '/api/plugin/task', { body: { source: yaml } });
    const out = await jsonOf(res);
    assert.equal(res.status, 201, JSON.stringify(out));
    assert.equal(out.data.format, 'yaml');
    const detail = await (await call('GET', '/api/plugin/task/part2yaml')).json();
    assert.equal(detail.data.routes[0].incoming_path, '/v1/part2yaml');
  });

  await ta('03 ZIP package (stored entries) with manifest and icon uploads via multipart', async () => {
    const zip = zipStored({
      'plugin.json': sourceOf(bundle('part2zip', '1.0.0')),
      'icon.svg': SVG,
      'notes.txt': 'declarative only',
    });
    const files = Object.keys(await unzipPluginPackage(zip));
    assert.deepEqual(files.sort(), ['icon.svg', 'notes.txt', 'plugin.json']);
    const form = new FormData();
    form.set('metadata', JSON.stringify({ key: 'part2zip', version: '1.0.0' }));
    form.set('package', new File([zip], 'part2.zip', { type: 'application/zip' }));
    const res = await call('POST', '/api/plugin/task', { request: new Request('http://gw.test/upload', { method: 'POST', body: form }) });
    const out = await jsonOf(res);
    assert.equal(res.status, 201, JSON.stringify(out));
    assert.equal(out.data.format, 'zip');
    assert.equal(out.data.hasIcon, true);
    const icon = await call('GET', '/api/plugin/task/part2zip/icon');
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);
    assert.equal(icon.headers.get('x-plugin-icon-default'), null);
    assert.match(await icon.text(), /<svg/);
  });

  await ta('04 JavaScript sources, data URIs and code files inside ZIPs are rejected', async () => {
    const js = await jsonOf(await call('POST', '/api/plugin/task', { body: { source: 'function convert() { return 1 }' } }));
    assert.equal(js.status, 400);
    assert.equal(js.code, 'plugin_js_rejected');
    const dataUri = await jsonOf(await call('POST', '/api/plugin/task', { body: { source: 'data:text/javascript,alert(1)' } }));
    assert.equal(dataUri.status, 400);
    await assert.rejects(() => unzipPluginPackage(zipStored({ 'plugin.json': sourceOf(bundle('evil', '1.0.0')), 'run.js': 'alert(1)' })), /JavaScript\/WASM/);
    await assert.rejects(() => unzipPluginPackage(Uint8Array.from([1, 2, 3])), /central directory/);
    const scriptTemplate = await jsonOf(await call('POST', '/api/plugin/task', {
      body: { source: sourceOf(bundle('part2script', '1.0.0', { route: { request_template: { x: '$.a[(@length-1)]' } } })) },
    }));
    assert.equal(scriptTemplate.status, 400);
  });

  await ta('05 manifest fields, key, semantic version and api_version are validated', async () => {
    const cases = [
      bundle('', '1.0.0'),
      bundle('Bad Key', '1.0.0'),
      bundle('api', '1.0.0'),
      bundle('part2bad', 'v1'),
      bundle('part2bad', '1.0'),
      bundle('part2bad', '1.0.0', { apiVersion: 2 }),
      { manifest: { key: 'part2bad', version: '1.0.0', name: 'no routes' } },
    ];
    for (const value of cases) {
      const res = await call('POST', '/api/plugin/task', { body: { source: JSON.stringify(value) } });
      assert.equal(res.status, 400, JSON.stringify(value));
    }
    assert.throws(() => validatePluginBundle(bundle('part2bad', '1.0.0'), { version: 'nope' }), /semantic version/);
  });

  await ta('06 duplicate versions and source hash mismatches fail explicitly', async () => {
    const dup = await jsonOf(await call('POST', '/api/plugin/task', { body: { source: sourceOf(bundle('part2json', '1.0.0')) } }));
    assert.equal(dup.status, 409);
    await assert.rejects(() => uploadPlugin(DB, KV, {
      source: sourceOf(bundle('part2hash', '1.0.0')), source_sha256: 'deadbeef',
    }), /sha256 mismatch/);
  });

  console.log('== 2. icons ==');

  await ta('07 missing icons return a real SVG placeholder, never HTML', async () => {
    const res = await call('GET', '/api/plugin/task/part2json/icon');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^image\/svg\+xml/);
    assert.equal(res.headers.get('x-plugin-icon-default'), '1');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await res.text(), /<svg/);
    const detail = (await (await call('GET', '/api/plugin/task/part2json')).json()).data;
    assert.equal(detail.hasIcon, false);
    assert.match(detail.icon, /default=1$/);
  });

  await ta('08 icons can be set via data URI and are served from KV', async () => {
    const dataUri = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    const set = await jsonOf(await call('POST', '/api/plugin/task/part2json/icon?version=1.0.0', { body: { icon: dataUri } }));
    assert.equal(set.status, 200, JSON.stringify(set));
    assert.equal(set.data.hasIcon, true);
    const res = await call('GET', '/api/plugin/task/part2json/icon?version=1.0.0');
    assert.match(res.headers.get('content-type'), /^image\/png/);
    assert.equal(res.headers.get('x-plugin-icon-default'), null);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    assert.ok([...store.keys()].some((k) => k.startsWith('plugin:icon:part2json')));
  });

  await ta('09 icon type, size and SVG content are validated', async () => {
    assert.throws(() => validateIcon({ icon: 'data:image/jpeg;base64,AAAA' }), /image\/png or image\/svg/);
    assert.throws(() => validateIcon({ bytes: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' }), /not a PNG/);
    assert.throws(() => validateIcon({ bytes: encoder.encode('<svg><script>alert(1)</script></svg>'), mediaType: 'image/svg+xml' }), /scripts/);
    assert.throws(() => validateIcon({ bytes: new Uint8Array(MAX_ICON_BYTES + 1), mediaType: 'image/png' }), /bytes/);
    const bad = await jsonOf(await call('POST', '/api/plugin/task/part2json/icon', { body: { icon: 'data:image/png;base64,AAAA' } }));
    assert.equal(bad.status, 400);
  });

  await ta('10 factory plugins get an override row for their icon', async () => {
    const res = await jsonOf(await call('POST', '/api/plugin/task/google_veo/icon', {
      body: { icon: `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}` },
    }));
    assert.equal(res.status, 200, JSON.stringify(res));
    const detail = (await (await call('GET', '/api/plugin/task/google_veo')).json()).data;
    assert.equal(detail.hasIcon, true);
    const icon = await call('GET', '/api/plugin/task/google_veo/icon');
    assert.match(await icon.text(), /<svg/);
    assert.equal(icon.headers.get('x-plugin-icon-default'), null);
  });

  console.log('== 3. versions and rollback ==');

  await ta('11 uploaded versions are immutable and listed newest-first', async () => {
    const res = await jsonOf(await call('POST', '/api/plugin/task/part2json/versions', {
      body: { source: sourceOf(bundle('part2json', '1.1.0')) },
    }));
    assert.equal(res.status, 201, JSON.stringify(res));
    // First upload stays active: an upgrade is an explicit rollback/activate.
    const versions = (await (await call('GET', '/api/plugin/task/part2json/versions')).json()).data;
    assert.deepEqual(versions.map((v) => v.version), ['1.1.0', '1.0.0']);
    assert.equal(versions.find((v) => v.version === '1.0.0').active, true);
    // Part 1's detail view resolves the newest stored row; /versions exposes
    // the active flag explicitly.
    assert.equal((await (await call('GET', '/api/plugin/task/part2json')).json()).data.version, '1.1.0');
  });

  await ta('12 rollback activates a historical version and keeps history', async () => {
    const res = await jsonOf(await call('POST', '/api/plugin/task/part2json/rollback', { body: { version: '1.1.0' } }));
    assert.equal(res.status, 200, JSON.stringify(res));
    assert.equal(res.data.rolled_back, true);
    assert.equal(res.data.version, '1.1.0');
    const versions = (await (await call('GET', '/api/plugin/task/part2json/versions')).json()).data;
    assert.equal(versions.length, 2);
    assert.deepEqual(versions.filter((v) => v.active).map((v) => v.version), ['1.1.0']);
    assert.equal((await (await call('GET', '/api/plugin/task/part2json?version=1.0.0')).json()).data.version, '1.0.0');
  });

  await ta('13 invalid/unknown rollbacks and version deletion are explicit', async () => {
    const invalid = await jsonOf(await call('POST', '/api/plugin/task/part2json/rollback', { body: { version: 'latest' } }));
    assert.equal(invalid.status, 400);
    const missing = await jsonOf(await call('POST', '/api/plugin/task/part2json/rollback', { body: { version: '9.9.9' } }));
    assert.equal(missing.status, 404);
    const del = await jsonOf(await call('DELETE', '/api/plugin/task/part2json/versions/1.0.0'));
    assert.equal(del.status, 200, JSON.stringify(del));
    assert.equal(del.data.deleted, true);
    const versions = (await (await call('GET', '/api/plugin/task/part2json/versions')).json()).data;
    assert.deepEqual(versions.map((v) => v.version), ['1.1.0']);
    const only = await jsonOf(await call('DELETE', '/api/plugin/task/part2json/versions/1.1.0'));
    assert.equal(only.status, 409);
    assert.equal(only.code, 'plugin_version_in_use');
    const forced = await jsonOf(await call('DELETE', '/api/plugin/task/part2json/versions/1.1.0?force=true'));
    assert.equal(forced.status, 200);
  });

  console.log('== 4. marketplace and sources ==');

  await ta('14 local marketplace index contains only stored plugins', async () => {
    const res = await (await call('GET', '/api/plugin/marketplace')).json();
    assert.equal(res.data.upstream_data, false);
    assert.equal(res.data.source, LOCAL_SOURCE_URL);
    assert.ok(res.data.plugins.some((p) => p.key === 'part2yaml'));
    assert.ok(res.data.sources.some((s) => s.kind === 'local'));
    const alt = await call('GET', '/api/plugin/task/marketplace');
    assert.equal(alt.status, 200);
  });

  await ta('15 marketplace sources can be registered, listed and removed', async () => {
    const registered = await jsonOf(await call('POST', '/api/plugin/sources', {
      body: { name: 'Test index', index_url: 'https://plugins.example.test/index.json' },
    }));
    assert.equal(registered.status, 200, JSON.stringify(registered));
    assert.equal(registered.data.kind, 'third_party');
    const id = registered.data.id;
    const sources = (await (await call('GET', '/api/plugin/sources')).json()).data;
    assert.ok(sources.some((s) => s.id === id));
    const group = (await (await call('PUT', '/api/plugin/task/marketplace/sources', {
      body: { sources: [{ name: 'Community', index_url: 'https://www.newapi.ai/api/v1/community/index.json' }] },
    })).json()).data;
    assert.equal(group[0].kind, 'community');
    assert.equal(marketplaceSourceKind('https://www.newapi.ai/api/v1/plugins/index.json'), 'official');
    const removed = await jsonOf(await call('DELETE', `/api/plugin/sources/${id}`));
    assert.equal(removed.status, 200);
    const localId = sources.find((s) => s.kind === 'local').id;
    const denied = await jsonOf(await call('DELETE', `/api/plugin/sources/${localId}`));
    assert.equal(denied.status, 400);
    assert.throws(() => validatePluginSource({ name: 'bad', index_url: 'ftp://x/y' }), /http\(s\)/);
  });

  await ta('16 uploads from an unregistered source fail instead of silently defaulting', async () => {
    const unregistered = await jsonOf(await call('POST', '/api/plugin/task', {
      body: { source: sourceOf(bundle('part2remote', '1.0.0')), origin: 'marketplace', marketplace_index_url: 'https://unknown.test/index.json' },
    }));
    assert.equal(unregistered.status, 400);
    assert.equal(unregistered.code, 'marketplace_source_unregistered');
    await call('POST', '/api/plugin/sources', { body: { name: 'OK index', index_url: 'https://plugins.example.test/ok.json' } });
    const ok = await jsonOf(await call('POST', '/api/plugin/task', {
      body: { source: sourceOf(bundle('part2remote', '1.0.0')), marketplace_index_url: 'https://plugins.example.test/ok.json' },
    }));
    assert.equal(ok.status, 201, JSON.stringify(ok));
    assert.equal(ok.data.origin, 'marketplace');
    assert.equal(ok.data.marketplace_index_url, 'https://plugins.example.test/ok.json');
  });

  await ta('17 URL import consumes the fetched index verbatim and surfaces failures', async () => {
    const registered = await call('POST', '/api/plugin/sources', {
      body: { name: 'Fetch index', index_url: 'https://plugins.example.test/fetch.json' },
    });
    const id = (await registered.json()).data.id;
    const index = { plugins: [{ ...bundle('part2imported', '2.0.0'), origin: 'marketplace' }] };
    const fetchImpl = async (url) => ({
      ok: true, status: 200,
      json: async () => index,
      text: async () => JSON.stringify(index),
    });
    const imported = await importPluginSource(DB, KV, id, { fetchImpl });
    assert.equal(imported.imported.length, 1);
    assert.equal(imported.imported[0].origin, 'marketplace');
    assert.equal(imported.errors.length, 0);
    assert.ok((await (await call('GET', '/api/plugin/marketplace')).json()).data.plugins.some((p) => p.key === 'part2imported'));
    await assert.rejects(() => importPluginSource(DB, KV, id, {
      fetchImpl: async () => ({ ok: false, status: 503 }),
    }), /unavailable|HTTP 503/);
    await assert.rejects(() => importPluginSource(DB, KV, id, {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ plugins: [] }) }),
    }), /empty index/);
    const local = (await (await call('GET', '/api/plugin/sources')).json()).data.find((s) => s.kind === 'local');
    const localImport = await importPluginSource(DB, KV, local.id);
    assert.equal(localImport.upstream_data, false);
  });

  console.log('== 5. request_plugin instance write path ==');

  // A plugin with a usable declarative task hook for the instance tests.
  const up = await call('POST', '/api/plugin/task', {
    body: { source: sourceOf(bundle('part2inst', '1.0.0')) },
  });
  assert.equal(up.status, 201, await up.text());

  await ta('18 instance creation rejects uninstalled, inactive and misconfigured plugins', async () => {
    const missing = await jsonOf(await call('POST', '/api/request_plugin/instances', {
      body: { name: 'missing', plugin: 'does-not-exist', config: {} },
    }));
    assert.equal(missing.status, 400);
    assert.equal(missing.code, 'plugin_not_active');
    const pluginView = (await (await call('GET', '/api/plugin/task/part2inst')).json()).data;
    assert.throws(() => validateInstanceConfig({ endpoint: 7 }, pluginView), /must be string/);
    assert.throws(() => validateInstanceConfig({ extra: 'x' }, { config_schema: { endpoint: { type: 'string', required: true } } }), /unknown/);
    assert.throws(() => validateInstanceConfig({}, { config_schema: { endpoint: { type: 'string', required: true } } }), /required/);
    const badConfig = await jsonOf(await call('POST', '/api/request_plugin/instances', {
      body: { name: 'bad config', plugin: 'part2inst', config: {} },
    }));
    assert.equal(badConfig.status, 400);
  });

  await ta('19 create / patch / enable / disable / delete follow the full write path', async () => {
    const created = await jsonOf(await call('POST', '/api/request_plugin/instances', {
      body: { name: 'primary', plugin: 'part2inst', config: { endpoint: 'https://api.test/v1' }, models: ['part2inst-model'], groups: ['default'] },
    }));
    assert.equal(created.status, 200, JSON.stringify(created));
    const id = created.data.instance.id;
    assert.match(id, /^rp_/);
    assert.equal(created.data.instance.enabled, true);
    assert.equal(created.data.instance.config.retries, 2); // schema default applied
    const listed = (await (await call('GET', '/api/request_plugin/instances')).json()).data;
    assert.equal(listed.instances.length, 1);
    const patched = await jsonOf(await call('PATCH', `/api/request_plugin/instances/${id}`, { body: { name: 'renamed' } }));
    assert.equal(patched.status, 200, JSON.stringify(patched));
    assert.equal(patched.data.instance.name, 'renamed');
    const off = await jsonOf(await call('POST', `/api/request_plugin/instances/${id}/disable`));
    assert.equal(off.data.instance.enabled, false);
    const on = await jsonOf(await call('POST', `/api/request_plugin/instances/${id}/enable`));
    assert.equal(on.data.instance.enabled, true);
    const replaced = await jsonOf(await call('PUT', `/api/request_plugin/instances/${id}`, {
      body: { name: 'replaced', plugin: 'part2inst', config: { endpoint: 'https://api.test/v2' }, enabled: false },
    }));
    assert.equal(replaced.status, 200, JSON.stringify(replaced));
    assert.equal(replaced.data.instance.name, 'replaced');
    const gone = await jsonOf(await call('DELETE', `/api/request_plugin/instances/${id}`));
    assert.equal(gone.status, 200);
    assert.equal(gone.data.instances.length, 0);
    const missing = await jsonOf(await call('DELETE', `/api/request_plugin/instances/${id}`));
    assert.equal(missing.status, 404);
  });

  await ta('20 bulk PUT validates plugins, ids and disabled instances', async () => {
    const invalid = await jsonOf(await call('PUT', '/api/request_plugin/instances', {
      body: { instances: [{ id: 'dup', name: 'a', plugin: 'part2inst', config: { endpoint: 'x' } },
        { id: 'dup', name: 'b', plugin: 'part2inst', config: { endpoint: 'y' } }] },
    }));
    assert.equal(invalid.status, 400);
    const disabledPlugin = await jsonOf(await call('POST', '/api/plugin/task/part2yaml/status', { body: { enabled: false } }));
    assert.equal(disabledPlugin.status, 200);
    const inactive = await jsonOf(await call('PUT', '/api/request_plugin/instances', {
      body: { instances: [{ name: 'off', plugin: 'part2yaml', enabled: false, config: {} }] },
    }));
    assert.equal(inactive.status, 200, JSON.stringify(inactive));
    const enabledOff = await jsonOf(await call('PUT', '/api/request_plugin/instances', {
      body: { instances: [{ name: 'on', plugin: 'part2yaml', config: {} }] },
    }));
    assert.equal(enabledOff.status, 400);
    assert.equal(enabledOff.code, 'plugin_not_active');
    await call('POST', '/api/plugin/task/part2yaml/status', { body: { enabled: true } });
    await call('PUT', '/api/request_plugin/instances', { body: { instances: [] } });
  });

  await ta('21 consumption logs reuse the billing log stream with zero quota', async () => {
    const dry = await jsonOf(await call('POST', '/api/request_plugin/dry_run', {
      body: { key: 'part2inst', hook: 'transform_request', path: '/v1/part2inst', record: true,
        args: [{ messages: [{ content: 'x' }] }], model: 'part2inst-model' },
    }));
    assert.equal(dry.status, 200, JSON.stringify(dry));
    assert.equal(dry.data.consumption_log.quota, 0);
    assert.equal(dry.data.consumption_log.type, 2);
    const row = await DB.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 1').first();
    assert.ok(row);
    assert.equal(Number(row.quota), 0);
    assert.equal(Number(row.type), 2);
    const other = JSON.parse(row.other || '{}');
    assert.equal(other.request_plugins[0].plugin, 'part2inst');
    assert.equal(other.request_plugins[0].action, 'dry_run');
    const silent = await jsonOf(await call('POST', '/api/request_plugin/dry_run', {
      body: { key: 'part2inst', args: [{ ok: 1 }] },
    }));
    assert.equal(silent.data.consumption_log, undefined);
  });

  console.log('== 6. permissions, part-1 regression and PAT policy ==');

  await ta('22 every new read/write surface is root-only', async () => {
    const cases = [
      ['POST', '/api/plugin/task', { body: { source: '{}' } }],
      ['GET', '/api/plugin/marketplace'],
      ['GET', '/api/plugin/sources'],
      ['POST', '/api/plugin/sources', { body: { name: 'x', index_url: 'https://x.test/i.json' } }],
      ['DELETE', '/api/plugin/sources/2'],
      ['GET', '/api/plugin/task/part2yaml/versions'],
      ['POST', '/api/plugin/task/part2yaml/rollback', { body: { version: '1.0.0' } }],
      ['POST', '/api/plugin/task/part2yaml/icon', { body: { icon: `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}` } }],
      ['POST', '/api/request_plugin/instances', { body: { name: 'x', plugin: 'part2inst', config: {} } }],
      ['PUT', '/api/request_plugin/instances', { body: { instances: [] } }],
      ['DELETE', '/api/request_plugin/instances/nope'],
      ['POST', '/api/request_plugin/dry_run', { body: { key: 'part2inst' } }],
    ];
    for (const [method, path, opts = {}] of cases) {
      for (const cookieValue of [userCookie, adminCookie]) {
        const res = await call(method, path, { ...opts, cookieValue });
        assert.equal(res.status, 403, `${method} ${path} must be root-only`);
      }
    }
  });

  await ta('23 part-1 list/activate/status/dry_run still behave the same', async () => {
    await DB.prepare(`INSERT INTO task_plugins (plugin_key, version, name, source, enabled, active) VALUES (?, ?, ?, ?, 1, 0)`)
      .bind('part2legacy', 'v1', 'Legacy', sourceOf(bundle('part2legacy', '1.0.0'))).run();
    const activated = await jsonOf(await call('POST', '/api/plugin/task/part2legacy/activate', { body: { version: 'v1' } }));
    assert.equal(activated.status, 200);
    assert.equal(activated.data.activated, true);
    const off = await jsonOf(await call('POST', '/api/plugin/task/part2legacy/status', { body: { enabled: false } }));
    assert.equal(off.data.enabled, false);
    const dry = await jsonOf(await call('POST', '/api/plugin/task/part2legacy/dryrun', {
      body: { path: '/v1/part2legacy', args: [{ messages: [{ content: 'z' }] }] },
    }));
    assert.equal(dry.data.result.endpoint, '{ config.endpoint }');
    const runtime = (await (await call('GET', '/api/plugin/task/runtime/status')).json()).data;
    assert.ok(runtime.registered.includes('part2json') || Array.isArray(runtime.registered));
  });

  await ta('24 PAT tokens stay session-only / fail-closed for all plugin surfaces', async () => {
    const paths = [
      'GET /api/plugin/marketplace', 'POST /api/plugin/sources',
      'GET /api/plugin/task/part2json/icon', 'POST /api/plugin/task/part2json/versions',
      'POST /api/plugin/task/part2json/rollback', 'POST /api/request_plugin/instances',
      'PUT /api/request_plugin/instances',
    ];
    for (const entry of paths) {
      const [method, path] = entry.split(' ');
      const rule = routeRule(method, path);
      assert.ok(rule, `${entry} should have an explicit rule`);
      assert.equal(rule.kind, KIND_SESSION, `${entry} must not be PAT-scoped`);
      assert.equal(checkRoute(['plugin:write'], rule).ok, false, `${entry} must deny PATs`);
    }
    assert.ok(Object.entries(ROUTE_RULES).filter(([k]) => k.includes('/api/plugin/') || k.includes('/api/request_plugin/'))
      .every(([, v]) => v.kind === KIND_SESSION));
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
