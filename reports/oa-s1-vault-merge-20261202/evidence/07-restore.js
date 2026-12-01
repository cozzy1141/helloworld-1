(() => {
  if (window.__origSetItem) { Storage.prototype.setItem = window.__origSetItem; }
  return JSON.stringify({ restored: true });
})()
