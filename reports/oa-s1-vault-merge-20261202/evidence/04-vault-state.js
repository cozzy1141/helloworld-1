(() => {
  const key = document.querySelector('[data-testid="api-key"]');
  const root = document.documentElement.outerHTML;
  const dump = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); dump[k] = localStorage.getItem(k); }
  const secrets = ['TESTKEY-S1MERGE-NOT-A-REAL-KEY-0001', 'TESTKEY-S1MERGE-NOT-A-REAL-KEY-0002'];
  const hitInObj = (o) => JSON.stringify(o).includes(secrets[0]) || JSON.stringify(o).includes(secrets[1]);
  return JSON.stringify({
    keyInputPresent: !!key,
    keyHasValueAttr: key ? key.hasAttribute('value') : null,
    keyValueAttr: key ? key.getAttribute('value') : null,
    keyAttrs: key ? Array.from(key.attributes).map(a => a.name) : [],
    idlValueHoldsTypedKey: key ? key.value.startsWith('TESTKEY-S1MERGE') : null,
    outerHtmlHasPlaintext: secrets.some(s => root.includes(s)),
    localStorageHasPlaintext: hitInObj(dump),
    localStorageKeys: Object.keys(dump),
    settingsPayload: dump['oa-wave3-settings-v1'] ?? null
  }, null, 1);
})()
