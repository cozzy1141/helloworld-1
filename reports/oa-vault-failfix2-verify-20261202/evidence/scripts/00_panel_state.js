// Gate only: single token so the shell can compare it without JSON parsing.
(() => {
  const input = document.querySelector('[data-testid="api-key"]');
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
  };
  return vis(input) ? "OPEN" : "CLOSED";
})()
