(() => {
  const KEY_RE = /QuotaExceeded|写入失败|保存失败|StorageError|无法保存/;
  const root = document.querySelector('[data-testid="wave3-app"]');
  const notice = document.querySelector('[data-testid="settings-save-error"]');
  const anyAlert = Array.from(document.querySelectorAll('[role="alert"]'));
  const rootAlert = root ? Array.from(root.querySelectorAll('[role="alert"]')) : [];
  const bodyText = (document.body.innerText || "").replace(/\s+/g, " ");
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0;
  };
  const baseInput = document.querySelector('[data-testid="gateway-base"]');
  return JSON.stringify({
    noticeExists: !!notice,
    noticeVisible: vis(notice),
    noticeText: notice ? (notice.innerText || notice.textContent || "").slice(0, 200) : null,
    noticeRole: notice ? notice.getAttribute("role") : null,
    noticeAriaLive: notice ? notice.getAttribute("aria-live") : null,
    noticeDataCode: notice ? notice.getAttribute("data-code") : null,
    noticeInsideRoot: !!(root && notice && root.contains(notice)),
    alertCount: anyAlert.length,
    rootAlertCount: rootAlert.length,
    rootAlertTexts: rootAlert.map((n) => (n.innerText || "").slice(0, 120)),
    pageTextMatchesVisibilityRe: KEY_RE.test(bodyText),
    pageTextSnippet: (bodyText.match(KEY_RE) ? bodyText.slice(Math.max(0, bodyText.search(KEY_RE) - 60), bodyText.search(KEY_RE) + 120) : null),
    appAlive: !!root,
    baseInputPresent: !!baseInput,
    baseInputValue: baseInput ? baseInput.value : null,
    messageInputPresent: !!document.querySelector('[data-testid="composer-input"], textarea, input[aria-label="Message"]'),
    // Did the settings write actually reach storage? This is what makes the
    // absence/presence of the notice meaningful.
    storedSettingsRaw: (() => { try { return localStorage.getItem("oa-wave3-settings-v1"); } catch (e) { return "ERR:" + e.name; } })(),
    settingsPersisted: (() => {
      try {
        const raw = localStorage.getItem("oa-wave3-settings-v1");
        if (!raw) return false; // no key at all == the write did not land
        if (!baseInput) return null;
        const parsed = JSON.parse(raw);
        return parsed.baseUrl === baseInput.value;
      } catch (e) { return null; }
    })(),
    inMemoryValueApplied: !!(baseInput && baseInput.value === "http://127.0.0.1:9/v1-verify-" + "v".repeat(2000))
  });
})()
