(() => {
  const notice = document.querySelector('[data-testid="settings-save-error"]');
  if (!notice) return JSON.stringify({ noticeExists: false });
  const r = notice.getBoundingClientRect();
  const cs = getComputedStyle(notice);
  const cx = Math.round(r.left + r.width / 2);
  const cy = Math.round(r.top + r.height / 2);
  const hit = document.elementFromPoint(cx, cy);
  const root = document.querySelector('[data-testid="wave3-app"]');
  const aside = notice.closest("aside");
  return JSON.stringify({
    noticeExists: true,
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    inViewport: r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1,
    display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
    color: cs.color, background: cs.backgroundColor,
    fontWeight: cs.fontWeight,
    topmostAtCenter: hit ? (notice.contains(hit) || hit === notice) : null,
    hitTag: hit ? hit.tagName : null,
    insideAside: !!aside,
    insideAppRoot: !!(root && root.contains(notice)),
    text: (notice.innerText || "").slice(0, 120)
  });
})()
