// newapi · iteration G · unit tests for src/auth/passkey_domains.js
// Run: node tests/test_passkey_domains.mjs
import assert from 'node:assert/strict';
import {
  normalizeRPID, classifyDomain, parseOrigins, parseLegacyRPIDs, effectiveRPID, withDefaults,
  relyingPartyIDs, rpIdAvailable, applyDomainChange, handlePasskeyDomainsUpdate, RPID_INVALID,
} from '../src/auth/passkey_domains.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

function store(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async put(k, v) { data.set(k, String(v)); },
    async putAll(obj) { for (const [k, v] of Object.entries(obj)) data.set(k, String(v)); },
  };
}
const rows = (...pairs) => pairs.map(([rp_id, n]) => ({ rp_id, n }));

// ---------- classification ----------
await t('classifyDomain distinguishes suffixes, tenants and registrable names', () => {
  assert.equal(classifyDomain('com'), 'public-suffix');
  assert.equal(classifyDomain('co.uk'), 'public-suffix');
  assert.equal(classifyDomain('auth0.com'), 'under-public-suffix'); // a registrable name
  assert.equal(classifyDomain('example.com'), 'under-public-suffix');
  assert.equal(classifyDomain('newapi.example.co.uk'), 'under-public-suffix');
  assert.equal(classifyDomain('foo.github.io'), 'under-public-suffix');
  assert.equal(classifyDomain('github.io'), 'private-suffix');
  assert.equal(classifyDomain('shop.myshopify.com'), 'under-public-suffix'); // a tenant under a private suffix
  assert.equal(classifyDomain('intranet'), 'single-label');
  assert.equal(classifyDomain('nweapi.com'), 'under-public-suffix');
  assert.equal(classifyDomain('exmple.xxzz'), 'unknown-tld');
});

// ---------- rp id normalisation ----------
await t('normalizeRPID accepts registrable names and lower-cases them', () => {
  assert.deepEqual(normalizeRPID('  NewAPI.Example.COM '), { ok: true, value: 'newapi.example.com' });
  assert.deepEqual(normalizeRPID('example.co.uk'), { ok: true, value: 'example.co.uk' });
  assert.deepEqual(normalizeRPID('localhost'), { ok: true, value: 'localhost' });
});
await t('normalizeRPID rejects schemes, ports, paths, wildcards, IPs, sloppy labels and suffixes', () => {
  for (const bad of ['https://example.com', 'example.com:8443', 'example.com/x', '*.example.com', '*', '1.2.3.4',
    '[::1]', 'exa_mple.com', '-bad.com', 'bad-.com', 'a..b.com', 'com', 'co.uk', 'github.io', 'foo..com',
    `${'a'.repeat(64)}.com`, `${'x'.repeat(250)}.com`, 'example.com/']) {
    const r = normalizeRPID(bad);
    assert.equal(r.ok, false, `expected reject: ${bad}`);
    assert.equal(r.code, RPID_INVALID);
  }
});
await t('normalizeRPID allows a single-label host only behind an explicit HTTPS origin of that host', () => {
  assert.equal(normalizeRPID('intranet').ok, false);
  assert.equal(normalizeRPID('intranet', ['http://intranet']).ok, false); // http is not enough
  assert.equal(normalizeRPID('intranet', ['https://intranet/login']).ok, false); // path is not an origin
  assert.equal(normalizeRPID('intranet', ['https://intranet']).ok, true);
  assert.equal(normalizeRPID('intranet', ['https://other.example.com']).ok, false);
});
await t('normalizeRPID rejects unknown TLDs (typo guard) but accepts bare IDN A-labels', () => {
  assert.equal(normalizeRPID('neww-api.zzqq').ok, false);
  // A-label input is accepted as-is; U-label (non-ASCII) input is refused
  // rather than run through a Punycode conversion we do not ship.
  assert.equal(normalizeRPID('xn--bcher-kva.example.com').ok, true);
  assert.equal(normalizeRPID('bücher.example.com').ok, false);
});

// ---------- origins & legacy ----------
await t('parseOrigins canonicalises, dedupes and rejects non-origins', () => {
  const r = parseOrigins('https://NewAPI.example.com, https://newapi.example.com/,https://example.com:8443');
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, ['https://newapi.example.com', 'https://example.com:8443']);
  assert.equal(parseOrigins('http://example.com').ok, false);
  assert.equal(parseOrigins('https://user:pw@example.com').ok, false);
  assert.equal(parseOrigins('https://example.com/path').ok, false);
  assert.equal(parseOrigins('not a url').ok, false);
});
await t('parseLegacyRPIDs keeps historical case, validates each entry', () => {
  const r = parseLegacyRPIDs('WWW.example.com,example.com,example.com', []);
  assert.deepEqual(r.value, ['WWW.example.com', 'example.com']);
  assert.equal(parseLegacyRPIDs('bad rp id', []).ok, false);
});

// ---------- settings ----------
await t('effectiveRPID falls back to the first origin and strips a port', () => {
  assert.equal(effectiveRPID({ rpId: '', origins: 'https://example.com:8443,https://x.example.com' }), 'example.com');
  assert.equal(effectiveRPID({ rpId: 'example.com:9443' }), 'example.com');
  assert.equal(effectiveRPID({ rpId: 'login.example.com', origins: 'https://example.com' }), 'login.example.com');
});
await t('withDefaults derives rp id and origins from ServerAddress', () => {
  const s = withDefaults({ rpId: '', legacyRpIds: '', origins: '' }, 'https://newapi.example.com');
  assert.equal(s.rpId, 'newapi.example.com');
  assert.equal(s.origins, 'https://newapi.example.com');
});
await t('relyingPartyIDs = primary + validated legacy ids, de-duplicated', () => {
  const ids = relyingPartyIDs({ rpId: 'newapi.example.com', legacyRpIds: 'old.example.com,newapi.example.com', origins: '' });
  assert.deepEqual(ids, ['newapi.example.com', 'old.example.com']);
});
await t('rpIdAvailable trusts the request host only when nothing is configured', () => {
  assert.equal(rpIdAvailable({ rpId: '', legacyRpIds: '', origins: '' }, '', 'anything.example.com'), true);
  const s = { rpId: 'newapi.example.com', legacyRpIds: '', origins: '' };
  assert.equal(rpIdAvailable(s, '', 'newapi.example.com'), true);
  assert.equal(rpIdAvailable(s, '', 'evil.example.com'), false);
  assert.equal(rpIdAvailable({ rpId: '', legacyRpIds: '', origins: 'https://x.example.com' }, '', 'x.example.com'), true);
});

// ---------- change preview / confirmation ----------
const secret = 'test-secret';
await t('first configuration stores normalised values and requires no confirmation', async () => {
  const r = await applyDomainChange([], {}, '', { rp_id: 'NewAPI.example.com', legacy_rp_ids: '', origins: 'https://newapi.example.com' }, { secret });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.rpId, 'newapi.example.com');
  assert.equal(r.values.origins, 'https://newapi.example.com');
  assert.equal(r.change.confirmation_required, false);
  assert.equal(r.change.removed_rp_ids.length, 0);
});
await t('renaming keeps the previous RP ID in legacy_rp_ids (credentials stay usable)', async () => {
  const r = await applyDomainChange([], { rpId: 'old.example.com', legacyRpIds: '', origins: 'https://old.example.com' }, '',
    { rp_id: 'new.example.com', origins: 'https://new.example.com' }, { secret });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.change.legacy_rp_ids, 'old.example.com');
  assert.deepEqual(r.change.removed_rp_ids, []);
  assert.equal(r.change.confirmation_required, false);
});
await t('removing a domain previews affected and unknown credentials', async () => {
  const counts = rows(['new.example.com', 1], ['old.example.com', 2], ['', 3], ['other.example.com', 4]);
  const r = await applyDomainChange(counts, { rpId: 'new.example.com', legacyRpIds: 'old.example.com', origins: '' }, '',
    { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, preview: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.preview, true);
  assert.deepEqual(r.change.removed_rp_ids, ['old.example.com']);
  assert.equal(r.change.affected_credentials, 2);
  assert.equal(r.change.unknown_credentials, 3);
  assert.equal(r.change.confirmation_required, true);
  assert.match(r.change.removal_confirmation, /^[0-9a-f]{64}$/);
});
await t('a removal without the confirmation token is rejected with 409 and the preview', async () => {
  const counts = rows(['new.example.com', 1], ['old.example.com', 2]);
  const cur = { rpId: 'new.example.com', legacyRpIds: 'old.example.com', origins: '' };
  let r = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.equal(r.code, 'PASSKEY_RP_ID_REMOVAL_CONFIRMATION_REQUIRED');
  assert.equal(r.change.affected_credentials, 2);
  // Wrong token, and a token from a different secret, are both refused.
  for (const confirmation of ['deadbeef', r.change.removal_confirmation.slice(0, -1) + '0']) {
    r = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, confirmation });
    assert.equal(r.status, 409);
  }
  const r2 = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret: 'other', confirmation: r.change.removal_confirmation });
  assert.equal(r2.status, 409);
});
await t('the confirmation binds the exact before/after state (stale token refused)', async () => {
  const counts = rows(['new.example.com', 1], ['old.example.com', 1]);
  const cur = { rpId: 'new.example.com', legacyRpIds: 'old.example.com', origins: '' };
  const preview = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, preview: true });
  const token = preview.change.removal_confirmation;
  // The world changed meanwhile: a new credential appeared on the old domain.
  const r = await applyDomainChange(rows(['new.example.com', 1], ['old.example.com', 2]), cur, '',
    { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, confirmation: token });
  assert.equal(r.status, 409);
});
await t('the correct confirmation token applies the change, and no confirmation is needed for unlisted removals', async () => {
  const counts = rows(['new.example.com', 1], ['old.example.com', 2]);
  const cur = { rpId: 'new.example.com', legacyRpIds: 'old.example.com', origins: '' };
  const preview = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, preview: true });
  const ok = await applyDomainChange(counts, cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret, confirmation: preview.change.removal_confirmation });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.values.legacyRpIds, '');
  // Nothing bound to the removed domain => applied directly.
  const r = await applyDomainChange(rows(['new.example.com', 1]), cur, '', { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '' }, { secret });
  assert.equal(r.ok, true);
  assert.equal(r.change.affected_credentials, 0);
});
await t('invalid input is rejected before anything is counted', async () => {
  const counts = () => { throw new Error('must not count'); };
  const r = await applyDomainChange(counts, { rpId: 'a.example.com', legacyRpIds: '', origins: '' }, '',
    { rp_id: 'https://evil', legacy_rp_ids: '', origins: '' }, { secret });
  assert.equal(r.status, 400);
  assert.equal(r.code, RPID_INVALID);
});

// ---------- HTTP handler ----------
await t('HTTP handler validates parameters and previews without saving', async () => {
  const s = store({ 'passkey.rp_id': 'new.example.com', 'passkey.legacy_rp_ids': 'old.example.com' });
  let r = await handlePasskeyDomainsUpdate(s, { rp_id: 'x' }, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'INVALID_PARAMETERS');
  r = await handlePasskeyDomainsUpdate(s, { rp_id: 'new.example.com', legacy_rp_ids: '', origins: '', preview: true }, { counts: rows(['old.example.com', 1]), secret });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.confirmation_required, true);
  assert.equal(s.data.get('passkey.legacy_rp_ids'), 'old.example.com'); // preview saved nothing
});
await t('HTTP handler persists all three keys together after confirmation', async () => {
  const s = store({ 'passkey.rp_id': 'new.example.com', 'passkey.legacy_rp_ids': 'old.example.com', 'ServerAddress': 'https://new.example.com' });
  const body = { rp_id: 'new.example.com', legacy_rp_ids: 'old.example.com', origins: 'https://new.example.com/' };
  // Adding the origin explicitly removes the previously implicit https://old
  // origin; old.example.com is still trusted (legacy), so nothing is counted.
  let r = await handlePasskeyDomainsUpdate(s, body, { counts: rows(['old.example.com', 1]), secret });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.confirmation_required, false);
  assert.equal(s.data.get('passkey.origins'), 'https://new.example.com');
  // Non-transactional fallback (no putAll) also works.
  const s2 = { get: s.get, put: s.put };
  const r2 = await handlePasskeyDomainsUpdate(s2, { rp_id: '', legacy_rp_ids: '', origins: '' }, { counts: [], secret });
  assert.equal(r2.status, 200);
});

console.log(`\npasskey_domains: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
