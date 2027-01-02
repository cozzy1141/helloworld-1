// Minimal capture extension: reads cookies (incl. HttpOnly, via chrome.cookies)
// for the two provider domains and copies JSON to the clipboard. It makes no
// network request; the user pastes into bridge dash themselves.
document.getElementById('copy').addEventListener('click', async () => {
  const all = [];
  for (const domain of ['muse.ai', 'meta.com']) {
    all.push(...await chrome.cookies.getAll({domain}));
  }
  const payload = all.map(c => ({name: c.name, value: c.value, domain: c.domain,
    path: c.path, expirationDate: c.expirationDate}));
  await navigator.clipboard.writeText(JSON.stringify(payload));
  document.getElementById('msg').textContent =
    '已复制 ' + payload.length + ' 个 cookie，回 bridge dash 登录账号页粘贴。';
});
