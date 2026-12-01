(() => {
  const KEY = "TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001";
  const input = document.querySelector('[data-testid="api-key"]');
  const raw = (() => { try { return localStorage.getItem("oa-wave3-settings-v1"); } catch (e) { return "ERR:" + e.name; } })();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (e) {}
  return JSON.stringify({
    apiKeyInputValue: input ? input.value : null,
    apiKeyInputEmpty: input ? input.value === "" : null,
    apiKeyInputHasValueAttribute: input ? input.hasAttribute("value") : null,
    inputValueEqualsPlaintextKey: input ? input.value === KEY : null,
    storedRaw: raw,
    storedHasApiKeyField: parsed ? Object.prototype.hasOwnProperty.call(parsed, "apiKey") : null,
    storedContainsPlaintext: typeof raw === "string" ? raw.includes(KEY) : null,
    storedBaseUrl: parsed ? parsed.baseUrl : null
  });
})()
