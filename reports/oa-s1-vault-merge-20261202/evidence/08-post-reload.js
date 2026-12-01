(() => {
  const key = document.querySelector('[data-testid="api-key"]');
  const dump = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); dump[k] = localStorage.getItem(k); }
  return JSON.stringify({
    apiKeyInputPresent: !!key,
    idlValueAfterReload: key ? key.value : null,
    keyHasValueAttr: key ? key.hasAttribute('value') : null,
    plaintextInLocalStorage: JSON.stringify(dump).includes('TESTKEY-S1MERGE'),
    plaintextInOuterHtml: document.documentElement.outerHTML.includes('TESTKEY-S1MERGE'),
    localStorageKeys: Object.keys(dump)
  }, null, 1);
})()
