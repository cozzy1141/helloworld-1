// newapi · GAP-038 · Waffo Pancake operator endpoints.
//
// Upstream (QuantumNous/new-api@185e1e5) calls the Go SDK
// github.com/waffo-com/waffo-pancake-sdk-go, which signs POST requests to
// https://api.waffo.ai with RSASSA-PKCS1-v1_5-SHA256 over
//   METHOD \n PATH \n UNIX_TIMESTAMP \n BASE64(SHA256(BODY))
// and sends X-Merchant-Id / X-Timestamp / X-Signature.  The SDK is not a
// Workers dependency, but this build already has the exact signing primitive
// in billing/payment/pem.js (used by the Pancake webhook verifier), so only
// the four resource calls and the upstream controller semantics are ported.

import { importPrivateRsa, signSha256Rsa } from './payment/pem.js';

export const STORE_NAME = 'new-api-store';
export const PRODUCT_NAME = 'new-api-charge-product';
export const CATALOG_QUERY = `query {
  stores(limit: 100) {
    id
    name
    status
    prodEnabled
    onetimeProducts {
      id
      name
      status
    }
  }
}`;

function clean(v) { return String(v ?? '').trim(); }

export function resolveAdminCreds(options = {}, body = {}) {
  const m = clean(body.merchant_id ?? body.merchantId);
  const k = clean(body.private_key ?? body.privateKey);
  if (m || k) return { merchantId: m, privateKey: k };
  return {
    merchantId: clean(options.WaffoPancakeMerchantID),
    privateKey: clean(options.WaffoPancakePrivateKey),
  };
}

export function signedPost({ merchantId, privateKey, path, body, baseUrl = 'https://api.waffo.ai', fetchImpl = fetch }) {
  if (!merchantId || !privateKey) throw new Error('Waffo Pancake credentials are not configured');
  const bodyStr = JSON.stringify(body ?? {});
  const timestamp = Math.floor(Date.now() / 1000).toString();
  return (async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bodyStr));
    const bodyHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const canonical = `POST\n${path}\n${timestamp}\n${bodyHash}`;
    const privateKeyObject = await importPrivateRsa(privateKey);
    const signature = await signSha256Rsa(privateKeyObject, canonical);
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Merchant-Id': merchantId,
        'X-Timestamp': timestamp,
        'X-Signature': signature,
      },
      body: bodyStr,
    });
    let env = {};
    try { env = await response.json(); } catch { throw new Error(`Non-JSON response from ${path}`); }
    if (!response.ok || (Array.isArray(env.errors) && env.errors.length)) {
      const detail = env.errors?.[0]?.message || `HTTP ${response.status}`;
      throw new Error(detail);
    }
    return env.data ?? {};
  })();
}

export async function listCatalog({ options, query = {}, fetchImpl, baseUrl } = {}) {
  const { merchantId, privateKey } = resolveAdminCreds(options, query);
  if (!merchantId || !privateKey) throw new Error('Waffo Pancake credentials are not configured');
  const data = await signedPost({
    merchantId, privateKey, path: '/v1/graphql', baseUrl, fetchImpl,
    body: { query: CATALOG_QUERY },
  });
  const stores = Array.isArray(data?.stores) ? data.stores : [];
  // Upstream drops non-active products so operators cannot bind unusable ones.
  return {
    stores: stores.map((store) => ({
      id: clean(store.id),
      name: clean(store.name),
      status: clean(store.status),
      prodEnabled: !!store.prodEnabled,
      onetimeProducts: (Array.isArray(store.onetimeProducts) ? store.onetimeProducts : [])
        .filter((p) => clean(p.status).toLowerCase() === 'active')
        .map((p) => ({ id: clean(p.id), name: clean(p.name), status: clean(p.status) })),
    })),
  };
}

export async function createPair({ options, body = {}, fetchImpl, baseUrl } = {}) {
  const { merchantId, privateKey } = resolveAdminCreds(options, body);
  if (!merchantId || !privateKey) throw new Error('Waffo Pancake credentials are not configured');
  const common = { merchantId, privateKey, baseUrl, fetchImpl };

  const storeRes = await signedPost({
    ...common, path: '/v1/actions/store/create-store', body: { name: STORE_NAME },
  });
  const storeId = clean(storeRes.store?.id);
  if (!storeId) throw new Error('create Waffo Pancake store: empty store id');

  const result = { store_id: storeId, store_name: STORE_NAME };
  try {
    const price = { amount: '1.00', taxCategory: 'saas' };
    const productBody = {
      storeId,
      name: PRODUCT_NAME,
      prices: { USD: price },
      ...(clean(body.return_url) ? { successUrl: clean(body.return_url) } : {}),
    };
    const prodRes = await signedPost({
      ...common, path: '/v1/actions/onetime-product/create-product', body: productBody,
    });
    const productId = clean(prodRes.product?.id);
    if (!productId) throw new Error('empty product id');
    await signedPost({
      ...common, path: '/v1/actions/onetime-product/publish-product', body: { id: productId },
    });
    return { ...result, product_id: productId, product_name: PRODUCT_NAME };
  } catch (e) {
    // Orphan stores are reported so the UI can retry without losing context.
    return { ...result, orphan_store: true, error: e.message };
  }
}

// Upstream SaveWaffoPancakeConfig: one DB transaction, blank private key means
// "keep current".  The operator's typed values are never persisted by the
// transient pair/catalog calls.
export async function saveConfig(DB, options, body = {}) {
  const merchantId = clean(body.merchant_id ?? body.merchantId);
  const storeId = clean(body.store_id ?? body.storeId);
  const productId = clean(body.product_id ?? body.productId);
  if (!merchantId || !storeId || !productId) {
    throw new Error('merchant id, store id, and product id are required to save');
  }
  const writes = [
    ['WaffoPancakeMerchantID', merchantId],
    ['WaffoPancakeReturnURL', clean(body.return_url ?? body.returnUrl)],
    ['WaffoPancakeStoreID', storeId],
    ['WaffoPancakeProductID', productId],
  ];
  const privateKey = clean(body.private_key ?? body.privateKey);
  if (privateKey) writes.push(['WaffoPancakePrivateKey', privateKey]);
  const statements = writes.map(([key, value]) =>
    DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, value));
  if (typeof DB.batch === 'function') await DB.batch(statements);
  else for (const stmt of statements) await stmt.run();
  return { product_id: productId, store_id: storeId };
}

export async function createSubscriptionProduct({ options, body = {}, fetchImpl, baseUrl } = {}) {
  const name = clean(body.name);
  const amount = clean(body.amount);
  if (!name) throw new Error('Plan name cannot be empty');
  if (!amount) throw new Error('Plan price cannot be empty');
  const merchantId = clean(options.WaffoPancakeMerchantID);
  const privateKey = clean(options.WaffoPancakePrivateKey);
  const storeId = clean(options.WaffoPancakeStoreID);
  if (!merchantId || !privateKey || !storeId) {
    throw new Error('Waffo Pancake is not fully configured');
  }
  const productBody = {
    storeId, name,
    prices: { USD: { amount, taxCategory: 'saas' } },
    ...(clean(options.WaffoPancakeReturnURL) ? { successUrl: clean(options.WaffoPancakeReturnURL) } : {}),
  };
  const created = await signedPost({
    merchantId, privateKey, baseUrl, fetchImpl,
    path: '/v1/actions/onetime-product/create-product', body: productBody,
  });
  const productId = clean(created.product?.id);
  if (!productId) throw new Error('empty product id');
  await signedPost({
    merchantId, privateKey, baseUrl, fetchImpl,
    path: '/v1/actions/onetime-product/publish-product', body: { id: productId },
  });
  return { product_id: productId, product_name: name, store_id: storeId };
}

export async function subscriptionProductOptions({ options, fetchImpl, baseUrl } = {}) {
  const merchantId = clean(options.WaffoPancakeMerchantID);
  const privateKey = clean(options.WaffoPancakePrivateKey);
  const storeId = clean(options.WaffoPancakeStoreID);
  if (!merchantId || !privateKey || !storeId) {
    throw new Error('Waffo Pancake is not fully configured');
  }
  const catalog = await listCatalog({ options, fetchImpl, baseUrl });
  const store = catalog.stores.find((s) => s.id === storeId);
  return { store_id: storeId, products: store?.onetimeProducts || [] };
}
