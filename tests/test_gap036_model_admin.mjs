// GAP-036: model metadata / vendor / prefill-group admin surface unit suite.
// Run with: node tests/test_gap036_model_admin.mjs
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { fail } from '../src/lib.js';
import {
  NAME_RULE_EXACT, NAME_RULE_PREFIX, SQUARE_VISIBLE,
  createModel, getModel, updateModel, deleteModels, listModels,
  allMetadata, enrichRows, configuredFromChannels, connectionsFromChannels,
  missingNames, resolveModelMetadata,
} from '../src/model_meta.js';
import {
  createVendor, getVendor, updateVendor, searchVendors,
  buildVendorOperationPreview, applyVendorOperation, deleteVendors,
} from '../src/vendor_meta.js';
import {
  createPrefillGroup, listPrefillGroups, updatePrefillGroup, deletePrefillGroup,
} from '../src/prefill_group.js';
import { fetchCatalog, buildSyncPreview, applyMetadataSync, normalizeLocale } from '../src/model_sync_gap036.js';
import { ensureModelMetaSchema } from '../src/model_admin_schema.js';
import { handleModelAdmin } from '../src/model_admin_route.js';
import { NOT_ENABLED_MESSAGE } from '../src/ionet_deployments.js';
import {
  isKnownOptionKey, isPrivateOptionKey, validateOptionWrite,
} from '../src/option_registry.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}\n     ${err.stack || err.message}`); }
}

const NOW = 1000;

async function freshDb() {
  const db = createFakeD1();
  db._exec(`CREATE TABLE channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    type INTEGER NOT NULL DEFAULT 1,
    models TEXT NOT NULL DEFAULT '',
    group_name TEXT NOT NULL DEFAULT 'default',
    status INTEGER NOT NULL DEFAULT 1,
    base_url TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL DEFAULT ''
  )`);
  db._exec("CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
  await ensureModelMetaSchema(db);
  return db;
}

const esc = (s) => String(s).replace(/'/g, "''");
function addChannel(db, { name = 'chan', type = 1, models = '', group = 'default', status = 1 } = {}) {
  db._exec(`INSERT INTO channels (name,type,models,group_name,status) VALUES ('${esc(name)}',${Number(type)},'${esc(models)}','${esc(group)}',${Number(status)})`);
}
async function channelsOf(db) {
  return (await db.prepare('SELECT * FROM channels ORDER BY id').all()).results || [];
}

async function seedModel(db, fields) {
  const res = await createModel(db, fields, NOW);
  assert.equal(res.ok, true, res.ok ? '' : `createModel: ${res.error}`);
  return res.model;
}
async function seedVendor(db, name) {
  const res = await createVendor(db, { name }, NOW);
  assert.equal(res.ok, true, res.ok ? '' : `createVendor: ${res.error}`);
  return res.vendor;
}

// ---------------- module: model metadata CRUD ----------------

await test('model: create/get/update/status_only + validation', async () => {
  const db = await freshDb();
  const created = await seedModel(db, {
    model_name: 'gpt-test', description: 'd', icon: 'i', tags: 'a,b',
    endpoints: JSON.stringify(['chat']), name_rule: NAME_RULE_EXACT,
  });
  assert.ok(created.id > 0);
  assert.equal(created.status, 1);
  assert.equal(created.sync_official, 1);

  await assert.rejects(async () => {
    const dup = await createModel(db, { model_name: 'gpt-test' }, NOW);
    assert.equal(dup.ok, false);
    throw new Error(dup.error);
  }, /already exists/);

  const badRule = await createModel(db, { model_name: 'x', name_rule: 9 }, NOW);
  assert.equal(badRule.ok, false);
  const badEndpoints = await createModel(db, { model_name: 'y', endpoints: '"scalar"' }, NOW);
  assert.equal(badEndpoints.ok, false);

  const upd = await updateModel(db, { id: created.id, model_name: 'gpt-test', description: 'updated' }, {}, NOW);
  assert.equal(upd.ok, true, upd.error);
  assert.equal(upd.model.description, 'updated');

  const st = await updateModel(db, { id: created.id, status: 0 }, { statusOnly: true }, NOW);
  assert.equal(st.model.status, 0);
  const stBad = await updateModel(db, { id: created.id, status: 5 }, { statusOnly: true }, NOW);
  assert.equal(stBad.ok, false);

  assert.equal((await getModel(db, created.id)).status, 0);
  const { items, total } = await listModels(db, { offset: 0, limit: 10 });
  assert.equal(total, 1);
  assert.equal(items[0].model_name, 'gpt-test');
});

await test('model: name rules resolve, enrich derives channels/groups', async () => {
  const db = await freshDb();
  addChannel(db, { name: 'c1', models: 'gpt-a,gpt-b,text-embedding-3-small', group: 'default' });
  addChannel(db, { name: 'c2', models: 'gpt-a', group: 'vip', status: 0 });
  await seedModel(db, { model_name: 'gpt-a', name_rule: NAME_RULE_EXACT });
  await seedModel(db, { model_name: 'gpt-', name_rule: NAME_RULE_PREFIX });

  const channels = await channelsOf(db);
  const all = await allMetadata(db);
  const configured = configuredFromChannels(channels);
  const connections = connectionsFromChannels(channels);
  assert.equal(configured.get('gpt-a').length, 2);
  // connections only enabled channels
  assert.deepEqual(
    connections.filter((c) => c.model === 'gpt-a').map((c) => c.group).sort(),
    ['default'],
  );

  const resolved = resolveModelMetadata(all, ['gpt-a', 'gpt-b', 'gpt-c']);
  assert.equal(resolved.get('gpt-a').model_name, 'gpt-a'); // exact wins
  assert.equal(resolved.get('gpt-b').model_name, 'gpt-'); // prefix rule
  assert.equal(resolved.get('gpt-c').model_name, 'gpt-');

  enrichRows(all, { channels, allMetadata: all });
  const exact = all.find((m) => m.model_name === 'gpt-a');
  assert.equal(exact.square_state, SQUARE_VISIBLE);
  assert.equal(exact.configured_channel_count, 2);
  assert.deepEqual(exact.enable_groups, ['default']);
  assert.equal(exact.bound_channels.length, 1);
  const prefix = all.find((m) => m.model_name === 'gpt-');
  assert.equal(prefix.matched_count, 2);
  assert.deepEqual(prefix.matched_models, ['gpt-a', 'gpt-b']);

  const missing = missingNames(['gpt-a', 'gpt-b', 'zzz'], all.map((m) => m.model_name));
  assert.deepEqual(missing, ['gpt-b', 'zzz']);
});

await test('model: delete with remove_from_channels strips exact names', async () => {
  const db = await freshDb();
  addChannel(db, { name: 'c1', models: 'gpt-a,gpt-b' });
  const m = await seedModel(db, { model_name: 'gpt-a' });
  const res = await deleteModels(db, [m.id], { removeFromChannels: true }, NOW);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.result.deleted_count, 1);
  assert.equal(res.result.updated_channels, 1);
  assert.equal((await channelsOf(db))[0].models, 'gpt-b');
  assert.equal(await getModel(db, m.id), null);

  const prefix = await seedModel(db, { model_name: 'gpt-', name_rule: NAME_RULE_PREFIX });
  const bad = await deleteModels(db, [prefix.id], { removeFromChannels: true }, NOW);
  assert.equal(bad.ok, false);
});

// ---------------- module: vendors ----------------

await test('vendor: CRUD, case-insensitive dup, version conflict', async () => {
  const db = await freshDb();
  const a = await seedVendor(db, 'Acme');
  const dup = await createVendor(db, { name: 'acme' }, NOW);
  assert.equal(dup.ok, false);

  const saved = await getVendor(db, a.id);
  assert.ok(saved.version);
  const conflict = await updateVendor(db, { id: a.id, name: 'Acme', version: 'stale' }, NOW);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'VENDOR_CONFLICT');
  const upd = await updateVendor(db, { id: a.id, name: 'Acme2', version: saved.version }, NOW);
  assert.equal(upd.ok, true, upd.error);
  assert.equal(upd.vendor.name, 'Acme2');

  const m = await seedModel(db, { model_name: 'gpt-z', vendor_id: a.id });
  const linked = await searchVendors(db, { association: 'linked', offset: 0, limit: -1 });
  assert.ok(linked.items.some((v) => v.id === a.id));
  const unlinked = await searchVendors(db, { association: 'unlinked', offset: 0, limit: -1 });
  assert.ok(!unlinked.items.some((v) => v.id === a.id));

  const delReferenced = await deleteVendors(db, [a.id], NOW);
  assert.equal(delReferenced.ok, false);
  assert.equal(delReferenced.code, 'VENDOR_REFERENCED');
  assert.equal(delReferenced.reference_counts[a.id], 1);

  await updateModel(db, { id: m.id, model_name: 'gpt-z', vendor_id: 0 }, {}, NOW);
  const del = await deleteVendors(db, [a.id], NOW);
  assert.equal(del.ok, true, del.error);
  assert.equal(await getVendor(db, a.id), null);
});

await test('vendor operations: assign preview/apply/conflict, merge, delete', async () => {
  const db = await freshDb();
  const a = await seedVendor(db, 'A');
  const b = await seedVendor(db, 'B');
  const m = await seedModel(db, { model_name: 'gpt-op', vendor_id: a.id });

  const preview = await buildVendorOperationPreview(db, { action: 'assign', model_ids: [m.id], target_vendor_id: b.id });
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.preview.models[0].vendor_id, a.id);
  assert.ok(preview.preview.version);

  const applied = await applyVendorOperation(db, {
    action: 'assign', model_ids: [m.id], target_vendor_id: b.id, expected_version: preview.preview.version,
  }, NOW);
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(applied.result.updated_models, [m.id]);
  assert.equal((await getModel(db, m.id)).vendor_id, b.id);

  const stale = await applyVendorOperation(db, {
    action: 'assign', model_ids: [m.id], target_vendor_id: b.id, expected_version: preview.preview.version,
  }, NOW);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'VENDOR_CONFLICT');

  const c = await seedVendor(db, 'C');
  const mergePreview = await buildVendorOperationPreview(db, { action: 'merge', vendor_ids: [a.id], target_vendor_id: c.id });
  assert.equal(mergePreview.ok, true, mergePreview.error);
  const merged = await applyVendorOperation(db, {
    action: 'merge', vendor_ids: [a.id], target_vendor_id: c.id, expected_version: mergePreview.preview.version,
  }, NOW);
  assert.equal(merged.ok, true, merged.error);
  assert.deepEqual(merged.result.deleted_vendors, [a.id]);
  assert.equal(await getVendor(db, a.id), null);
});

// ---------------- module: prefill groups ----------------

await test('prefill: create/list(type)/update/delete + dup', async () => {
  const db = await freshDb();
  const g = await createPrefillGroup(db, { name: 'models', type: 'model', items: ['gpt-4o'], description: 'x' }, NOW);
  assert.equal(g.ok, true, g.error);
  assert.deepEqual(g.group.items, ['gpt-4o']);
  assert.equal((await createPrefillGroup(db, { name: 'models', type: 'tag' }, NOW)).ok, false);

  await createPrefillGroup(db, { name: 'tags', type: 'tag', items: ['a'] }, NOW);
  assert.equal((await listPrefillGroups(db, 'model')).length, 1);
  assert.equal((await listPrefillGroups(db, '')).length, 2);

  const u = await updatePrefillGroup(db, { id: g.group.id, items: ['gpt-4o', 'gpt-4o-mini'] }, NOW);
  assert.equal(u.ok, true, u.error);
  assert.deepEqual(u.group.items, ['gpt-4o', 'gpt-4o-mini']);
  assert.equal((await updatePrefillGroup(db, { id: 999, items: [] }, NOW)).ok, false);

  const d = await deletePrefillGroup(db, g.group.id, NOW);
  assert.equal(d.ok, true);
  assert.equal((await listPrefillGroups(db, '')).length, 1);
});

// ---------------- module: upstream sync ----------------

function fakeFetch(catalog) {
  return async (url) => {
    const payload = String(url).includes('vendors.json')
      ? { success: true, data: catalog.vendors }
      : { success: true, data: catalog.models };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
}

await test('sync: locale + fetch + preview + apply create/conflict/unchanged', async () => {
  const db = await freshDb();
  assert.equal(normalizeLocale(''), 'zh');
  assert.equal(normalizeLocale('EN'), 'en');
  assert.equal(normalizeLocale('fr'), null);

  const catalog = {
    models: [
      { model_name: 'up-1', vendor_name: 'VendorX', description: 'd1', icon: 'i', tags: 't', endpoints: ['chat'], name_rule: 0, status: 1 },
    ],
    vendors: [{ name: 'VendorX', description: 'vendor', icon: 'v', status: 1 }],
  };
  const fetchImpl = fakeFetch(catalog);
  const cat = await fetchCatalog({ locale: 'en', base: 'https://example.test', fetchImpl });
  assert.equal(cat.ok, true, cat.error);
  assert.ok(cat.version);
  assert.ok(cat.models.has('up-1'));

  const emptyLocals = new Map();
  const preview = buildSyncPreview({
    source: { version: cat.version }, upstreamModels: cat.models, upstreamVendors: cat.vendors,
    locals: emptyLocals, localVendors: [], missing: ['site-only'],
  });
  const up1 = preview.candidates.find((c) => c.model_name === 'up-1');
  assert.equal(up1.kind, 'create');
  assert.equal(up1.vendor_to_create, 'VendorX');
  assert.equal(preview.candidates.find((c) => c.model_name === 'site-only').kind, 'missing_upstream');

  const applied = await applyMetadataSync(db, {
    locale: 'en', base: 'https://example.test', fetchImpl,
    sourceVersion: cat.version,
    selections: [{ model_name: 'up-1', record_version: up1.record_version, create: true, fields: [] }],
    now: NOW,
  });
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(applied.result.created_models, ['up-1']);
  assert.deepEqual(applied.result.created_vendors, ['VendorX']);
  const created = (await allMetadata(db)).find((m) => m.model_name === 'up-1');
  assert.ok(created);
  const vendor = (await searchVendors(db, { keyword: 'VendorX', offset: 0, limit: -1 })).items[0];
  assert.ok(vendor);
  assert.equal(created.vendor_id, vendor.id);

  // Replaying the create selection is now a conflict (record version changed).
  const replay = await applyMetadataSync(db, {
    locale: 'en', base: 'https://example.test', fetchImpl,
    sourceVersion: cat.version,
    selections: [{ model_name: 'up-1', record_version: up1.record_version, create: true, fields: [] }],
    now: NOW,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.status, 409);

  // Re-preview now reports unchanged.
  const locals = new Map((await allMetadata(db)).map((m) => [m.model_name, m]));
  const vendors = (await searchVendors(db, { offset: 0, limit: -1 })).items;
  const preview2 = buildSyncPreview({
    source: { version: cat.version }, upstreamModels: cat.models, upstreamVendors: cat.vendors,
    locals, localVendors: vendors, missing: [],
  });
  assert.equal(preview2.candidates.find((c) => c.model_name === 'up-1').kind, 'unchanged');
});

// ---------------- route layer ----------------

function depsFor(viewer, db, fetchImpl) {
  return {
    currentUser: async () => viewer,
    requireAdmin: (u) => (u && u.role >= 10 ? null : fail('需要管理员权限', 403)),
    requireRoot: (u) => (u && u.role === 100 ? null : fail('需要超级管理员权限', 403)),
    allChannels: () => channelsOf(db),
    fetchImpl,
  };
}

async function callRoute(db, viewer, method, path, { body, qs = '', fetchImpl } = {}) {
  const url = new URL('http://local' + path + qs);
  const init = { method };
  if (body !== undefined) init.body = JSON.stringify(body);
  const req = new Request(url, init);
  const res = await handleModelAdmin(req, { DB: db }, path, url, depsFor(viewer, db, fetchImpl));
  if (!res) return null;
  return { status: res.status, json: await res.json() };
}

const ADMIN = { id: 1, role: 10 };
const ROOT = { id: 2, role: 100 };

await test('route: auth + claims', async () => {
  const db = await freshDb();
  const anon = await callRoute(db, null, 'GET', '/api/models/');
  assert.ok(anon); // claimed path still requires auth
  assert.equal(anon.json.success, false);
  const nonAdmin = await callRoute(db, { id: 3, role: 1 }, 'GET', '/api/models/');
  assert.equal(nonAdmin.status, 403);
  // unrelated path is not claimed
  const otherUrl = new URL('http://local/api/channel/');
  assert.equal(await handleModelAdmin(new Request(otherUrl), { DB: db }, '/api/channel/', otherUrl, depsFor(ADMIN, db)), null);
});

await test('route: models create/list/search/delete + root pricing', async () => {
  const db = await freshDb();
  addChannel(db, { name: 'c1', models: 'gpt-r,gpt-s,chan-only' });
  db._exec(`INSERT INTO options (key,value) VALUES ('ModelRatio','{"gpt-r":2,"gpt-s":3}')`);

  const created = await callRoute(db, ADMIN, 'POST', '/api/models', { body: { model_name: 'gpt-r' } });
  assert.equal(created.json.success, true, JSON.stringify(created.json));
  assert.ok(created.json.data.id > 0);

  const list = await callRoute(db, ADMIN, 'GET', '/api/models/');
  assert.equal(list.json.success, true);
  assert.ok(list.json.data.items.some((m) => m.model_name === 'gpt-r'));
  assert.ok(list.json.data.vendor_counts && typeof list.json.data.vendor_counts === 'object');

  const withChannels = await callRoute(db, ADMIN, 'GET', '/api/models/', { qs: '?include_channel_models=true' });
  const chanOnly = withChannels.json.data.items.find((m) => m.model_name === 'chan-only');
  assert.ok(chanOnly);
  assert.equal(chanOnly.has_metadata, false);

  const search = await callRoute(db, ADMIN, 'GET', '/api/models/search', { qs: '?keyword=gpt-r' });
  assert.deepEqual(search.json.data.items.map((m) => m.model_name), ['gpt-r']);

  const denied = await callRoute(db, ADMIN, 'DELETE', `/api/models/${created.json.data.id}`, { qs: '?remove_from_channels=true&remove_pricing=true' });
  assert.equal(denied.status, 403);

  const del = await callRoute(db, ROOT, 'DELETE', `/api/models/${created.json.data.id}`, { qs: '?remove_from_channels=true&remove_pricing=true' });
  assert.equal(del.json.success, true, JSON.stringify(del.json));
  assert.equal((await channelsOf(db))[0].models, 'gpt-s,chan-only');
  const ratio = JSON.parse((await db.prepare("SELECT value FROM options WHERE key='ModelRatio'").first()).value);
  assert.equal(ratio['gpt-r'], undefined);
  assert.equal(ratio['gpt-s'], 3);
});

await test('route: vendors + prefill + sync preview', async () => {
  const db = await freshDb();
  const v = await callRoute(db, ADMIN, 'POST', '/api/vendors', { body: { name: 'RouteVendor' } });
  assert.equal(v.json.success, true, JSON.stringify(v.json));
  const list = await callRoute(db, ADMIN, 'GET', '/api/vendors/');
  assert.ok(list.json.data.items.some((x) => x.name === 'RouteVendor'));

  const p = await callRoute(db, ADMIN, 'POST', '/api/prefill_group', { body: { name: 'g1', type: 'model', items: ['a'] } });
  assert.equal(p.json.success, true);
  const plist = await callRoute(db, ADMIN, 'GET', '/api/prefill_group', { qs: '?type=model' });
  assert.equal(plist.json.data.length, 1);
  const pdel = await callRoute(db, ADMIN, 'DELETE', `/api/prefill_group/${p.json.data.id}`);
  assert.equal(pdel.json.success, true);

  const catalog = { models: [{ model_name: 'up-r', vendor_name: 'RV', status: 1, name_rule: 0 }], vendors: [{ name: 'RV' }] };
  const preview = await callRoute(db, ADMIN, 'GET', '/api/models/sync_upstream/preview', { fetchImpl: fakeFetch(catalog) });
  assert.equal(preview.json.success, true, JSON.stringify(preview.json));
  assert.ok(Array.isArray(preview.json.data.candidates));
  assert.ok(preview.json.data.source.version);
});

// ---------------- GAP-036 remediation: /api/deployments/* (upstream io.net) ----------------

function fakeIoNet() {
  const calls = [];
  const deployments = [
    {
      id: 'dep-1', name: 'cluster-a', status: 'Running', completed_percent: 30,
      hardware_quantity: 2, brand_name: 'NVIDIA', hardware_name: 'H100',
      compute_minutes_served: 60, compute_minutes_remaining: 125,
      created_at: '2026-11-29T10:00:00Z',
    },
    {
      id: 'dep-2', name: 'cluster-b', status: 'completed', hardware_quantity: 1,
      brand_name: 'NVIDIA', hardware_name: 'L40S', created_at: '2026-11-28T10:00:00',
    },
  ];
  const detail = {
    id: 'dep-1', status: 'running', created_at: '2026-11-29T10:00:00',
    amount_paid: 12.5, completed_percent: 42.5, total_gpus: 4,
    gpus_per_container: 2, total_containers: 2, hardware_id: 7,
    hardware_name: 'H100', brand_name: 'NVIDIA', compute_minutes_served: 60,
    compute_minutes_remaining: 125, locations: [{ id: 4, iso2: 'jp' }],
    container_config: { image_url: 'example/app:1', traffic_port: 8080 },
  };
  const container = {
    container_id: 'ctr-1', device_id: 'dev-1', status: ' RUNNING ',
    hardware: 'H100', brand_name: 'NVIDIA', created_at: '2026-11-29T10:01:00Z',
    uptime_percent: 99, gpus_per_container: 2, public_url: 'https://ctr.example',
    container_events: [{ time: '2026-11-29T10:02:00Z', message: 'started' }],
  };
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const wrapped = (data) => json({ data });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({
      method: init.method, path: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()),
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const p = u.pathname;
    if (p.endsWith('/hardware/max-gpus-per-container')) {
      return wrapped({
        total: 0,
        hardware: [{ hardware_id: 7, hardware_name: 'H100', brand_name: 'NVIDIA', max_gpus_per_container: 8, available: 3 }],
      });
    }
    if (p.endsWith('/deployments')) {
      if (u.searchParams.get('status') === 'failed') return wrapped({ deployments: [], total: 0 });
      return wrapped({ deployments, total: deployments.length, statuses: ['running', 'completed'] });
    }
    if (p === '/enterprise/v1/io-cloud/caas/deploy') return json({ deployment_id: 'new-1', status: 'pending' });
    if (p.endsWith('/deployment/missing')) return json({ detail: 'deployment not found' }, 404);
    if (p.endsWith('/deployment/dep-1/extend')) return wrapped(detail);
    if (p.endsWith('/deployment/dep-1/containers')) return wrapped({ total: 1, workers: [container] });
    if (p.endsWith('/deployment/dep-1/container/ctr-1')) return json(container);
    if (p.endsWith('/deployment/dep-1/log/ctr-1')) return new Response('line one\nline two\n');
    if (p.endsWith('/deployment/dep-1')) {
      if (init.method === 'PATCH') return json({ status: 'updated', deployment_id: 'dep-1' });
      if (init.method === 'DELETE') return json({ status: 'termination requested', deployment_id: 'dep-1' });
      return wrapped(detail);
    }
    if (p.endsWith('/check_cluster_name_availability')) return json(u.searchParams.get('cluster_name') !== 'taken');
    if (p.endsWith('/clusters/dep-1/update-name')) return json({ status: 'ok', message: 'updated' });
    if (p.endsWith('/available-replicas')) return wrapped([{ id: 4, name: 'Tokyo', available_replicas: 2 }]);
    if (p.endsWith('/price')) return wrapped({
      total_cost_usdc: 24, ionet_fee: 2, currency_conversion_fee: 1,
      replica_count: 1, gpus_per_container: 2,
    });
    if (p === '/v1/io-cloud/caas/locations') {
      return wrapped({ locations: [{ id: 4, name: 'Tokyo', iso2: 'jp', available: 5 }], total: 0 });
    }
    return json({ detail: `unexpected ${init.method} ${p}` }, 404);
  };
  return { calls, fetchImpl };
}

function seedDeploymentOptions(db, { enabled = 'true', apiKey = 'test-key' } = {}) {
  db._exec(`INSERT OR REPLACE INTO options (key,value) VALUES ('model_deployment.ionet.enabled','${enabled}')`);
  db._exec(`INSERT OR REPLACE INTO options (key,value) VALUES ('model_deployment.ionet.api_key','${apiKey}')`);
}

await test('deployments: option keys are configurable via the upstream option API', () => {
  assert.equal(isKnownOptionKey('model_deployment.ionet.enabled'), true);
  assert.equal(isKnownOptionKey('model_deployment.ionet.api_key'), true);
  assert.equal(isPrivateOptionKey('model_deployment.ionet.api_key'), true);
  assert.deepEqual(validateOptionWrite('model_deployment.ionet.enabled', true),
    { ok: true, value: 'true' });
  assert.deepEqual(validateOptionWrite('model_deployment.ionet.api_key', 'key-1'),
    { ok: true, value: 'key-1' });
});

await test('deployments: settings, enable gate, auth and connection test', async () => {
  const db = await freshDb();
  const io = fakeIoNet();
  const settings = await callRoute(db, ADMIN, 'GET', '/api/deployments/settings', { fetchImpl: io.fetchImpl });
  assert.equal(settings.json.success, true, JSON.stringify(settings.json));
  assert.deepEqual(settings.json.data, { provider: 'io.net', enabled: false, configured: false, can_connect: false });

  const gated = await callRoute(db, ADMIN, 'GET', '/api/deployments/', { fetchImpl: io.fetchImpl });
  assert.equal(gated.json.success, false);
  assert.equal(gated.json.message, NOT_ENABLED_MESSAGE);
  assert.equal(io.calls.length, 0); // nothing reaches io.net while disabled

  seedDeploymentOptions(db, { enabled: 'false' });
  const half = await callRoute(db, ADMIN, 'GET', '/api/deployments/settings', { fetchImpl: io.fetchImpl });
  assert.equal(half.json.data.configured, true);
  assert.equal(half.json.data.can_connect, false);

  seedDeploymentOptions(db, { enabled: 'true' });
  const denied = await callRoute(db, { id: 9, role: 1 }, 'GET', '/api/deployments/', { fetchImpl: io.fetchImpl });
  assert.equal(denied.status, 403);

  const connected = await callRoute(db, ADMIN, 'POST', '/api/deployments/settings/test-connection', {
    body: { api_key: 'explicit-key' }, fetchImpl: io.fetchImpl,
  });
  assert.deepEqual(connected.json.data, { hardware_count: 1, total_available: 3 });
  assert.equal(io.calls.at(-1).headers['X-API-KEY'], 'explicit-key');

  const stored = await callRoute(db, ADMIN, 'POST', '/api/deployments/test-connection', {
    body: {}, fetchImpl: io.fetchImpl,
  });
  assert.equal(stored.json.success, true);
  assert.equal(io.calls.at(-1).headers['X-API-KEY'], 'test-key');

  const noKey = await freshDb();
  const missing = await callRoute(noKey, ADMIN, 'POST', '/api/deployments/test-connection', { fetchImpl: io.fetchImpl });
  assert.equal(missing.json.message, 'api_key is required');
});

await test('deployments: list/search/detail, status counts and upstream errors', async () => {
  const db = await freshDb();
  seedDeploymentOptions(db);
  const io = fakeIoNet();
  const list = await callRoute(db, ADMIN, 'GET', '/api/deployments/', {
    qs: '?status=&p=1&page_size=10', fetchImpl: io.fetchImpl,
  });
  assert.equal(list.json.success, true, JSON.stringify(list.json));
  assert.equal(list.json.data.total, 2);
  assert.equal(list.json.data.status_counts.running, 1);
  assert.equal(list.json.data.status_counts.completed, 1);
  assert.equal(list.json.data.status_counts.all, 2);
  assert.equal(list.json.data.items[0].hardware_info, 'NVIDIA H100 x2');
  assert.equal(list.json.data.items[0].time_remaining, '2 hour 5 minutes');
  assert.equal(list.json.data.items[0].provider, 'io.net');
  assert.equal(list.json.data.items[1].created_at, Math.floor(Date.parse('2026-11-28T10:00:00Z') / 1000));
  assert.equal(io.calls[0].query.sort_by, 'created_at');
  assert.equal(io.calls[0].query.sort_order, 'desc');
  assert.equal(io.calls[0].query.page, '1');

  const search = await callRoute(db, ADMIN, 'GET', '/api/deployments/search', {
    qs: '?keyword=cluster-b', fetchImpl: io.fetchImpl,
  });
  assert.equal(search.json.data.total, 1);
  assert.equal(search.json.data.items[0].id, 'dep-2');

  const detail = await callRoute(db, ADMIN, 'GET', '/api/deployments/dep-1', { fetchImpl: io.fetchImpl });
  assert.equal(detail.json.data.total_gpus, 4);
  assert.equal(detail.json.data.resource_config.gpu, '4');
  assert.equal(detail.json.data.created_at, Math.floor(Date.parse('2026-11-29T10:00:00Z') / 1000));

  const upstreamError = await callRoute(db, ADMIN, 'GET', '/api/deployments/missing', { fetchImpl: io.fetchImpl });
  assert.equal(upstreamError.json.success, false);
  assert.equal(upstreamError.json.message, 'deployment not found');
});

await test('deployments: hardware, locations, replicas, pricing and name check', async () => {
  const db = await freshDb();
  seedDeploymentOptions(db);
  const io = fakeIoNet();

  const hardware = await callRoute(db, ADMIN, 'GET', '/api/deployments/hardware-types', { fetchImpl: io.fetchImpl });
  assert.equal(hardware.json.data.hardware_types.length, 1);
  assert.equal(hardware.json.data.hardware_types[0].max_gpus, 8);
  assert.equal(hardware.json.data.hardware_types[0].available, true);
  assert.equal(hardware.json.data.total_available, 3);

  const locations = await callRoute(db, ADMIN, 'GET', '/api/deployments/locations', { fetchImpl: io.fetchImpl });
  assert.deepEqual(locations.json.data.locations[0], { id: 4, name: 'Tokyo', iso2: 'JP', available: 5 });
  assert.equal(locations.json.data.total, 5);

  const noHardware = await callRoute(db, ADMIN, 'GET', '/api/deployments/available-replicas', { fetchImpl: io.fetchImpl });
  assert.equal(noHardware.json.message, 'hardware_id parameter is required');
  const replicas = await callRoute(db, ADMIN, 'GET', '/api/deployments/available-replicas', {
    qs: '?hardware_id=7&gpu_count=2', fetchImpl: io.fetchImpl,
  });
  assert.equal(replicas.json.data.replicas[0].available_count, 2);
  assert.equal(io.calls.at(-1).query.hardware_qty, '2');

  const price = await callRoute(db, ADMIN, 'POST', '/api/deployments/price-estimation', {
    body: { location_ids: [4], hardware_id: 7, replica_count: 1, duration_type: 'day', duration_qty: 2, gpus_per_container: 2 },
    fetchImpl: io.fetchImpl,
  });
  assert.equal(price.json.data.estimated_cost, 24);
  assert.equal(price.json.data.currency, 'USDC');
  assert.equal(price.json.data.price_breakdown.compute_cost, 21);
  assert.equal(price.json.data.price_breakdown.hourly_rate, 0.5);
  assert.equal(io.calls.at(-1).query.duration_type, 'daily');

  const badPrice = await callRoute(db, ADMIN, 'POST', '/api/deployments/price-estimation', {
    body: { hardware_id: 7 }, fetchImpl: io.fetchImpl,
  });
  assert.equal(badPrice.json.message, 'location_ids is required');

  const taken = await callRoute(db, ADMIN, 'GET', '/api/deployments/check-name', {
    qs: '?name=taken', fetchImpl: io.fetchImpl,
  });
  assert.equal(taken.json.data.available, false);
  const free = await callRoute(db, ADMIN, 'GET', '/api/deployments/check-name', {
    qs: '?name=free', fetchImpl: io.fetchImpl,
  });
  assert.equal(free.json.data.available, true);
  const noName = await callRoute(db, ADMIN, 'GET', '/api/deployments/check-name', { fetchImpl: io.fetchImpl });
  assert.equal(noName.json.message, 'name parameter is required');
});

await test('deployments: create/update/rename/extend/delete/containers/logs', async () => {
  const db = await freshDb();
  seedDeploymentOptions(db);
  const io = fakeIoNet();

  const invalid = await callRoute(db, ADMIN, 'POST', '/api/deployments/', { body: {}, fetchImpl: io.fetchImpl });
  assert.equal(invalid.json.message, 'resource_private_name is required');
  const create = await callRoute(db, ADMIN, 'POST', '/api/deployments/', {
    body: {
      resource_private_name: 'res', duration_hours: 2, gpus_per_container: 2,
      hardware_id: 7, location_ids: [4], container_config: { replica_count: 1 },
      registry_config: { image_url: 'example/app:1' },
    },
    fetchImpl: io.fetchImpl,
  });
  assert.equal(create.json.data.deployment_id, 'new-1');
  assert.equal(create.json.data.message, 'Deployment created successfully');
  assert.equal(io.calls.at(-1).path, '/enterprise/v1/io-cloud/caas/deploy');

  const updated = await callRoute(db, ADMIN, 'PUT', '/api/deployments/dep-1', {
    body: { env_variables: { A: 'B' } }, fetchImpl: io.fetchImpl,
  });
  assert.equal(updated.json.data.status, 'updated');
  assert.equal(io.calls.at(-1).method, 'PATCH');

  const renameTaken = await callRoute(db, ADMIN, 'PUT', '/api/deployments/dep-1/name', {
    body: { name: 'taken' }, fetchImpl: io.fetchImpl,
  });
  assert.equal(renameTaken.json.success, false);
  const renamed = await callRoute(db, ADMIN, 'PUT', '/api/deployments/dep-1/name', {
    body: { name: 'fresh' }, fetchImpl: io.fetchImpl,
  });
  assert.equal(renamed.json.data.name, 'fresh');
  assert.equal(io.calls.at(-1).path, '/enterprise/v1/io-cloud/caas/clusters/dep-1/update-name');

  const extended = await callRoute(db, ADMIN, 'POST', '/api/deployments/dep-1/extend', {
    body: { duration_hours: 2 }, fetchImpl: io.fetchImpl,
  });
  assert.equal(extended.json.data.instance_count, 4);
  assert.equal(extended.json.data.time_remaining_minutes, 125);
  assert.equal(io.calls.at(-1).body.duration_hours, 2);

  const containers = await callRoute(db, ADMIN, 'GET', '/api/deployments/dep-1/containers', { fetchImpl: io.fetchImpl });
  assert.equal(containers.json.data.total, 1);
  assert.equal(containers.json.data.containers[0].status, 'running');
  assert.equal(containers.json.data.containers[0].events[0].message, 'started');
  const container = await callRoute(db, ADMIN, 'GET', '/api/deployments/dep-1/containers/ctr-1', { fetchImpl: io.fetchImpl });
  assert.equal(container.json.data.deployment_id, 'dep-1');
  assert.equal(container.json.data.container_id, 'ctr-1');

  const noContainer = await callRoute(db, ADMIN, 'GET', '/api/deployments/dep-1/logs', { fetchImpl: io.fetchImpl });
  assert.equal(noContainer.json.message, 'container_id parameter is required');
  const logs = await callRoute(db, ADMIN, 'GET', '/api/deployments/dep-1/logs', {
    qs: '?container_id=ctr-1&limit=5000&follow=true&start_time=2026-11-29T09:00:00Z',
    fetchImpl: io.fetchImpl,
  });
  assert.equal(logs.json.data, 'line one\nline two\n');
  assert.equal(io.calls.at(-1).query.limit, '1000');
  assert.equal(io.calls.at(-1).query.follow, 'true');
  assert.equal(io.calls.at(-1).path, '/v1/io-cloud/caas/deployment/dep-1/log/ctr-1');

  const deleted = await callRoute(db, ADMIN, 'DELETE', '/api/deployments/dep-1', { fetchImpl: io.fetchImpl });
  assert.equal(deleted.json.data.message, 'Deployment termination requested successfully');
  const wrongMethod = await callRoute(db, ADMIN, 'POST', '/api/deployments/hardware-types', {
    body: {}, fetchImpl: io.fetchImpl,
  });
  assert.equal(wrongMethod.status, 404);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;