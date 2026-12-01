(async () => {
  const scripts = Array.from(document.querySelectorAll("script[src]")).map((s) => s.getAttribute("src"));
  const entry = scripts.find((s) => /\/assets\/wave3-app-[A-Za-z0-9_-]+\.js$/.test(s)) || null;
  let bundleHasFix = null, bundleLen = null;
  if (entry) {
    try {
      const text = await (await fetch(entry, { cache: "no-store" })).text();
      bundleLen = text.length;
      bundleHasFix = {
        settingsSaveErrorTestId: text.includes("settings-save-error"),
        saveFailedMessage: text.includes("保存失败"),
        storageWriteFailedCode: text.includes("STORAGE_WRITE_FAILED")
      };
    } catch (e) { bundleHasFix = "FETCH_ERR:" + e.name; }
  }
  return JSON.stringify({ href: location.href, scripts, entryBundle: entry, bundleLen, bundleHasFix });
})()
