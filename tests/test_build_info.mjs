// newapi · deploy-time commit marker (/api/status.commit).
//   node tests/test_build_info.mjs
//
// Unit coverage for src/build_info.js plus black-box checks through the real
// Worker router with an in-process D1, so the `/api/status` field cannot drift
// from the helper.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import {
  buildCommit, normalizeCommit, COMMIT_ENV, UNKNOWN_COMMIT,
} from '../src/build_info.js';

const ctx = { waitUntil() {}, passThroughOnException() {} };
let passed = 0;
let failed = 0;

async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

async function getStatus(env) {
  const res = await worker.fetch(new Request('http://gw.test/api/status', {
    headers: { 'cf-connecting-ip': '203.0.113.10' },
  }), env, ctx);
  const body = await res.json();
  return { res, body };
}

function statusEnv(extra = {}) {
  // The Worker lazily provisions several schemas with Promise.all(D1.batch).
  // node:sqlite has one connection, so serialise batches to avoid a nested
  // transaction, exactly like the GAP-028/GAP-029 suites do.
  const DB = createFakeD1();
  const batch = DB.batch.bind(DB);
  let queue = Promise.resolve();
  DB.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  return {
    DB,
    JWT_SECRET: 'dev-only-insecure-secret-change-me',
    APP_NAME: 'NewAPI',
    ...extra,
  };
}

await t('injected commit is returned verbatim (trimmed)', async () => {
  assert.equal(COMMIT_ENV, 'NEWAPI_COMMIT_SHA');
  assert.equal(buildCommit({ NEWAPI_COMMIT_SHA: 'abc123' }), 'abc123');
  assert.equal(buildCommit({ NEWAPI_COMMIT_SHA: '  8680c83  ' }), '8680c83');
});

await t('unset / empty / whitespace commit falls back to unknown', async () => {
  assert.equal(UNKNOWN_COMMIT, 'unknown');
  assert.equal(buildCommit({}), 'unknown');
  assert.equal(buildCommit({ NEWAPI_COMMIT_SHA: '' }), 'unknown');
  assert.equal(buildCommit({ NEWAPI_COMMIT_SHA: '   ' }), 'unknown');
  assert.equal(buildCommit(undefined), 'unknown');
  assert.equal(normalizeCommit(null), 'unknown');
});

await t('commit is bounded to 64 characters', async () => {
  const long = 'a'.repeat(100);
  assert.equal(buildCommit({ NEWAPI_COMMIT_SHA: long }).length, 64);
});

await t('GET /api/status exposes injected commit', async () => {
  const { res, body } = await getStatus(statusEnv({ NEWAPI_COMMIT_SHA: 'deadbeefcafe' }));
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.data.status, 'ok');
  assert.equal(body.data.commit, 'deadbeefcafe');
  // Existing fields must stay intact.
  assert.equal(body.data.version, '1.41.0-cloudflare');
  assert.equal(body.data.engine, 'cloudflare-workers');
});

await t('GET /api/status falls back to unknown when the var is unset', async () => {
  const { res, body } = await getStatus(statusEnv());
  assert.equal(res.status, 200);
  assert.equal(body.data.commit, 'unknown');
});

if (failed) {
  console.error(`\n${failed} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} passed`);
