(() => {
  const n = document.querySelector('[data-testid="settings-save-error"]');
  const key = document.querySelector('[data-testid="api-key"]');
  let vis = null, rect = null, topmost = null;
  if (n) {
    const cs = getComputedStyle(n); const r = n.getBoundingClientRect();
    rect = { w: r.width, h: r.height, x: r.x, y: r.y };
    vis = { display: cs.display, visibility: cs.visibility, opacity: cs.opacity, inViewport: r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 };
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    topmost = !!(el && (el === n || n.contains(el)));
  }
  return JSON.stringify({
    noticeExists: !!n,
    noticeCode: n?.dataset?.code ?? null,
    role: n?.getAttribute('role') ?? null,
    ariaLive: n?.getAttribute('aria-live') ?? null,
    noticeText: n?.textContent?.trim() ?? null,
    visibility: vis,
    rect,
    topmostAtCenter: topmost,
    insideAppRoot: n ? !!n.closest('[data-testid="wave3-app"]') : null,
    memoryStateKept: key ? key.value.startsWith('TESTKEY-S1MERGE') : null,
    appAlive: !!document.querySelector('[data-testid="wave3-app"]')
  }, null, 1);
})()
