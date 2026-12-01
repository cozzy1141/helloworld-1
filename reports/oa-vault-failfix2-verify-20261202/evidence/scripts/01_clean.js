(async () => {
  const dbs = (indexedDB.databases ? await indexedDB.databases() : []).map(d => d.name).filter(Boolean);
  localStorage.clear();
  sessionStorage.clear();
  const deleted = [];
  for (const name of dbs) {
    await new Promise((resolve) => {
      const q = indexedDB.deleteDatabase(name);
      q.onsuccess = q.onerror = q.onblocked = () => resolve();
      setTimeout(resolve, 2000);
    });
    deleted.push(name);
  }
  return JSON.stringify({ deletedDbs: deleted, localStorageLen: localStorage.length });
})()
