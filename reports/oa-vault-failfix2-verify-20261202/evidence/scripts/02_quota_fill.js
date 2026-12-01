(() => {
  // Exhaust the *real* browser storage quota for this origin, tightening the
  // granularity in passes so that the leftover slack is a few bytes rather than
  // a few hundred KB. No monkey-patching of Storage.prototype anywhere.
  const passes = [256 * 1024, 32 * 1024, 4 * 1024, 1024, 256, 64];
  const stats = [];
  let total = 0;
  let threw = null;
  for (const size of passes) {
    const chunk = "x".repeat(size);
    let n = 0;
    try {
      for (; n < 4096; n++) {
        localStorage.setItem("vv-q" + size + "-" + n, chunk);
        total += size;
      }
    } catch (e) {
      if (!threw) threw = { name: e && e.name, code: e && e.code, message: String(e && e.message).slice(0, 160) };
    }
    stats.push({ chunkSize: size, written: n * size });
  }
  // Tight-saturation control: a settings-payload-sized write must now fail.
  let control = null;
  try { localStorage.setItem("vv-control", "c".repeat(512)); } catch (e) { control = { name: e && e.name, code: e && e.code }; }
  if (!control) localStorage.removeItem("vv-control");
  let used = 0;
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); used += k.length + (localStorage.getItem(k) || "").length; }
  return JSON.stringify({
    bytesFilled: total, passes: stats, firstError: threw,
    quotaIsReal: !!(threw && threw.name === "QuotaExceededError"),
    control512WriteFailed: !!control, control512Error: control,
    usedBytesApprox: used, keyCount: localStorage.length
  });
})()
