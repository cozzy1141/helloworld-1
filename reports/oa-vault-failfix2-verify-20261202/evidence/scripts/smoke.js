(async () => {
  return JSON.stringify({ ok: true, ls: localStorage.length, dbs: (indexedDB.databases ? (await indexedDB.databases()).map(d => d.name) : ["n/a"]), hasRoot: !!document.querySelector('[data-testid="wave3-app"]'), hasToggle: !!document.querySelector('[data-testid="right-toggle"]') });
})()
