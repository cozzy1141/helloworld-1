(() => {
  const notice = document.querySelector('[data-testid="settings-save-error"]');
  if (!notice) return JSON.stringify({ noticeExists: false, viewport: { w: innerWidth, h: innerHeight } });
  const p = notice.parentElement;
  const pcs = p ? getComputedStyle(p) : null;
  const ncs = getComputedStyle(notice);
  const rect = notice.getBoundingClientRect();
  const sib = [];
  let el = notice.nextElementSibling;
  while (el && sib.length < 4) {
    const r = el.getBoundingClientRect();
    sib.push({ tag: el.tagName, cls: el.className, testid: el.getAttribute("data-testid"), x: Math.round(r.x), w: Math.round(r.width) });
    el = el.nextElementSibling;
  }
  return JSON.stringify({
    viewport: { w: innerWidth, h: innerHeight },
    reason: "desktop-app-root is min-height:100vh",
    rootDisplay: pcs ? pcs.display : null,
    rootFlexDirection: pcs ? pcs.flexDirection : null,
    noticePosition: ncs.position,
    noticeFlex: ncs.flex,
    noticeWidth: Math.round(rect.width), noticeHeight: Math.round(rect.height),
    nextSiblings: sib,
    bodyScrollWidth: document.body.scrollWidth,
    horizontalOverflow: document.body.scrollWidth > innerWidth
  });
})()
