(() => {
  const KEY = "TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001";
  const input = document.querySelector('[data-testid="api-key"]');
  const ariaInput = document.querySelector('input[aria-label="API key"]');
  const target = input || ariaInput;
  const html = document.documentElement.outerHTML;
  const rootHTML = (document.querySelector('[data-testid="wave3-app"]') || document.documentElement).outerHTML;
  const attrs = target ? Array.from(target.attributes).map((a) => a.name) : [];
  return JSON.stringify({
    inputFound: !!target,
    sameNodeForTestidAndAria: !!(input && ariaInput && input === ariaInput),
    hasValueAttribute: target ? target.hasAttribute("value") : null,
    valueAttribute: target ? target.getAttribute("value") : null,
    attributeNames: attrs,
    domValuePropertyLength: target ? (target.value || "").length : null,
    domValuePropertyIsPlaintext: target ? target.value === KEY : null,
    outerHTMLContainsPlaintext: html.includes(KEY),
    appRootHTMLContainsPlaintext: rootHTML.includes(KEY),
    outerHTMLLength: html.length,
    localStorageRaw: (() => { try { return localStorage.getItem("oa-wave3-settings-v1"); } catch (e) { return "ERR:" + e.name; } })()
  });
})()
