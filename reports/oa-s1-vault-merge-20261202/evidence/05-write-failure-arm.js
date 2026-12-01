(() => {
  // force a genuine storage write failure at the DOM API boundary
  window.__origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function () { const e = new DOMException('quota', 'QuotaExceededError'); e.code = 22; throw e; };
  return JSON.stringify({ armed: true });
})()
