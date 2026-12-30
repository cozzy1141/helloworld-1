import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
  listCatalog, createPair, saveConfig, createSubscriptionProduct,
  subscriptionProductOptions, signedPost, resolveAdminCreds, CATALOG_QUERY,
} from '../src/billing/waffo_pancake_admin.js';

const MERCHANT = 'merchant-1';
const { privateKey: PRIVATE_KEY_PEM, publicKey: PUBLIC_KEY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function fakeFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}
const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const options = {
  WaffoPancakeMerchantID: MERCHANT,
  WaffoPancakePrivateKey: PRIVATE_KEY_PEM,
  WaffoPancakeStoreID: 'STO_1',
  WaffoPancakeReturnURL: 'https://example.com/ok',
};

function fakeDb() {
  const rows = new Map(Object.entries(options));
  const pending = [];
  return {
    rows,
    prepare(sql) {
      const stmt = { sql, key: null, value: null, bind(k, v) { stmt.key = k; stmt.value = v; return stmt; } };
      pending.push(stmt);
      return stmt;
    },
    async batch(stmts) { for (const s of stmts) rows.set(s.key, s.value); return []; },
  };
}

test('resolve creds prefers typed body values and falls back to persisted', () => {
  assert.deepEqual(resolveAdminCreds(options, { merchant_id: 'typed', private_key: 'typed-key' }),
    { merchantId: 'typed', privateKey: 'typed-key' });
  assert.deepEqual(resolveAdminCreds(options, {}),
    { merchantId: MERCHANT, privateKey: PRIVATE_KEY_PEM.trim() });
});

test('catalog filters inactive products and sends the upstream GraphQL query', async () => {
  const f = fakeFetch(() => jsonResponse({ data: { stores: [{
    id: 'STO_1', name: 'Store', status: 'active', prodEnabled: true,
    onetimeProducts: [
      { id: 'PROD_A', name: 'A', status: 'active' },
      { id: 'PROD_B', name: 'B', status: 'inactive' },
    ],
  }] } }));
  const result = await listCatalog({ options, fetchImpl: f, query: { merchant_id: MERCHANT, private_key: PRIVATE_KEY_PEM } });
  assert.deepEqual(result.stores[0].onetimeProducts, [{ id: 'PROD_A', name: 'A', status: 'active' }]);
  assert.equal(f.calls[0].url, 'https://api.waffo.ai/v1/graphql');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { query: CATALOG_QUERY });
});

test('missing credentials produce the upstream error before any network request', async () => {
  const f = fakeFetch(() => jsonResponse({}));
  await assert.rejects(() => listCatalog({ options: {}, fetchImpl: f }),
    /Waffo Pancake credentials are not configured/);
  assert.equal(f.calls.length, 0);
});

test('pair returns store_name/product_name and reports orphan stores', async () => {
  let storeCreated = false;
  const f = fakeFetch((url) => {
    if (url.includes('create-store')) { storeCreated = true; return jsonResponse({ data: { store: { id: 'STO_NEW' } } }); }
    if (storeCreated) return jsonResponse({ errors: [{ message: 'boom' }] });
    throw new Error('unexpected');
  });
  const result = await createPair({ options, fetchImpl: f, body: { merchant_id: MERCHANT, private_key: PRIVATE_KEY_PEM } });
  assert.equal(result.store_id, 'STO_NEW');
  assert.equal(result.store_name, 'new-api-store');
  assert.equal(result.orphan_store, true);
  assert.match(result.error, /boom/);
});

test('saveConfig writes five options atomically and keeps a blank private key', async () => {
  const db = fakeDb();
  const result = await saveConfig(db, options, {
    merchant_id: 'm2', private_key: '   ', store_id: 'STO_2', product_id: 'PROD_2', return_url: 'https://r',
  });
  assert.deepEqual(result, { product_id: 'PROD_2', store_id: 'STO_2' });
  assert.equal(db.rows.get('WaffoPancakeMerchantID'), 'm2');
  assert.equal(db.rows.get('WaffoPancakePrivateKey'), PRIVATE_KEY_PEM);
  assert.equal(db.rows.get('WaffoPancakeStoreID'), 'STO_2');
  assert.equal(db.rows.get('WaffoPancakeProductID'), 'PROD_2');
  assert.equal(db.rows.get('WaffoPancakeReturnURL'), 'https://r');
});

test('subscription product uses one-time product create + publish', async () => {
  const f = fakeFetch((url) => {
    if (url.includes('create-product')) return jsonResponse({ data: { product: { id: 'PROD_SUB' } } });
    if (url.includes('publish-product')) return jsonResponse({ data: { product: { id: 'PROD_SUB' } } });
    throw new Error(url);
  });
  const result = await createSubscriptionProduct({ options, fetchImpl: f, body: { name: 'Plan', amount: '12.50' } });
  assert.deepEqual(result, { product_id: 'PROD_SUB', product_name: 'Plan', store_id: 'STO_1' });
  assert.deepEqual(f.calls.map((c) => c.url.split('/').pop()), ['create-product', 'publish-product']);
});

test('subscription product options filters by the saved store', async () => {
  const f = fakeFetch((url, init) => {
    assert.equal(url, 'https://api.waffo.ai/v1/graphql');
    assert.equal(JSON.parse(init.body).query, CATALOG_QUERY);
    return jsonResponse({ data: { stores: [
      { id: 'OTHER', name: 'other', onetimeProducts: [{ id: 'X', status: 'active' }] },
      { id: 'STO_1', name: 'ours', onetimeProducts: [{ id: 'PROD_OK', name: 'OK', status: 'active' }] },
    ] } });
  });
  const result = await subscriptionProductOptions({ options, fetchImpl: f });
  assert.equal(result.store_id, 'STO_1');
  assert.deepEqual(result.products, [{ id: 'PROD_OK', name: 'OK', status: 'active' }]);
});

test('signedPost sends the exact upstream canonical signature headers', async () => {
  const calls = [];
  const f = fakeFetch((url, init) => {
    calls.push({ url, init });
    return jsonResponse({ data: { ok: true } });
  });
  await signedPost({ merchantId: MERCHANT, privateKey: PRIVATE_KEY_PEM, path: '/v1/graphql', body: { query: '{stores{id}}' }, fetchImpl: f });
  const init = calls[0].init;
  assert.equal(init.headers['X-Merchant-Id'], MERCHANT);
  assert.match(init.headers['X-Timestamp'], /^\d{10}$/);
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(init.body).digest('base64');
  const canonical = `POST\n/v1/graphql\n${init.headers['X-Timestamp']}\n${digest}`;
  const verify = createVerify('sha256').update(canonical);
  assert.equal(verify.verify(PUBLIC_KEY_PEM, init.headers['X-Signature'], 'base64'), true);
});
