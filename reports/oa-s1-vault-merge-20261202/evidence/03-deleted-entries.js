(() => {
  const text = document.body.innerText;
  const terms = ['邀请', '专家中心', '技能', '连接器', '资料库', '斐波那契', 'PLAN.md'];
  const hits = {};
  for (const t of terms) hits[t] = text.includes(t);
  return JSON.stringify({
    deletedEntryTextHits: hits,
    anyHit: Object.values(hits).some(Boolean),
    searchOverlayInDom: !!document.querySelector('[data-testid="search-overlay"]'),
    textSample: text.slice(0, 400)
  }, null, 1);
})()
