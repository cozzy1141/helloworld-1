(async () => {
  const html = await (await fetch('/index.html', { cache: 'no-store' })).text();
  const entry = (html.match(/\/assets\/wave3-app-[A-Za-z0-9_-]+\.js/) || [null])[0];
  const res = await fetch(entry, { cache: 'no-store' });
  const body = await res.text();
  const old = await fetch('/assets/wave3-app-MkWnIZ9R.js', { cache: 'no-store' }).then(r => r.status).catch(() => 'ERR');
  const count = (s) => body.split(s).length - 1;
  return JSON.stringify({
    entryFromIndexHtml: entry,
    entryStatus: res.status,
    entryBytes: body.length,
    marker_settingsSaveError: count('settings-save-error'),
    marker_STORAGE_WRITE_FAILED: count('STORAGE_WRITE_FAILED'),
    marker_saveFailedCn: count('保存失败'),
    prunedOldEntryStatus: old,
    entryInIndexHtmlCount: (html.match(/\/assets\/wave3-app-[A-Za-z0-9_-]+\.js/g) || []).length
  }, null, 1);
})()
