(async () => {
  const KEY = "TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001";
  const out = { localStorage: {}, sessionStorage: {}, indexedDB: {}, hits: [] };
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    out.localStorage[k] = localStorage.getItem(k);
  }
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    out.sessionStorage[k] = sessionStorage.getItem(k);
  }
  const names = (indexedDB.databases ? await indexedDB.databases() : []).map((d) => d.name).filter(Boolean);
  for (const name of names) {
    const db = await new Promise((resolve) => {
      const r = indexedDB.open(name);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 3000);
    });
    if (!db) { out.indexedDB[name] = "OPEN_FAILED"; continue; }
    const storeNames = Array.from(db.objectStoreNames);
    const rec = { version: db.version, stores: {} };
    for (const s of storeNames) {
      try {
        const tx = db.transaction(s, "readonly");
        const st = tx.objectStore(s);
        const vals = await new Promise((resolve) => {
          const rq = st.getAll();
          rq.onsuccess = () => resolve(rq.result);
          rq.onerror = () => resolve("ERR");
          setTimeout(() => resolve("TIMEOUT"), 3000);
        });
        rec.stores[s] = vals;
      } catch (e) {
        rec.stores[s] = "ERR:" + e.name;
      }
    }
    db.close();
    out.indexedDB[name] = rec;
  }
  const flat = JSON.stringify(out);
  if (flat.includes(KEY)) {
    const idx = flat.indexOf(KEY);
    out.hits.push(flat.slice(Math.max(0, idx - 100), idx + 100));
  }
  out.plaintextKeyPresent = flat.includes(KEY);
  return JSON.stringify(out);
})()
