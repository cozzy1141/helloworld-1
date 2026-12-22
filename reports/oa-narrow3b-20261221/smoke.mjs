/**
 * OA-NARROW3B smoke: real headless page render at mobile widths.
 *
 * Asserts the narrow-layout invariants this lane touched:
 *  - no horizontal document overflow in the empty/drawer/settings states;
 *  - the transient toast never overlaps the model chip or the send-reason row;
 *  - the error toast sits below the chat header;
 *  - header icon buttons and the per-row overflow trigger are >= 44px on touch;
 *  - key flows stay reachable (drawer, new task, settings, model menu, search).
 *
 * Run (Playwright is a dev-only tool, not a repo dependency):
 *   NODE_PATH=<dir with playwright> PLAYWRIGHT_BROWSERS_PATH=<browsers> \
 *     node reports/oa-narrow3b-20261221/smoke.mjs
 */
// Playwright is a dev-only tool; resolve it from the caller's install.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const URL = process.env.OA_URL || 'http://127.0.0.1:8943/';
const VIEWPORTS = [{ width: 390, height: 844 }, { width: 320, height: 568 }];
let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` :: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const overlap = (a, b) => {
  if (!a || !b) return null;
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0.5 && h > 0.5 ? { w: +w.toFixed(1), h: +h.toFixed(1) } : null;
};

const browser = await chromium.launch({ headless: true });
try {
  for (const viewport of VIEWPORTS) {
    const tag = `${viewport.width}x${viewport.height}`;
    const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 1, locale: 'zh-CN' });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });
    const now = Date.now();
    await page.addInitScript(({ now }) => {
      const rows = [
        { id: 'sess-aaaa1111', opencodeSessionId: 'sess-aaaa1111', title: '未命名会话', updatedAt: now - 5000, jsonl: '' },
        { id: 'sess-bbbb2222', opencodeSessionId: 'sess-bbbb2222', title: '未命名会话', updatedAt: now - 20000, jsonl: '' },
        { id: 'sess-cccc3333', opencodeSessionId: 'sess-cccc3333', title: '未命名会话', updatedAt: now - 40000, jsonl: '' },
        { id: 'sess-dddd4444', opencodeSessionId: 'sess-dddd4444', title: '这是一个用于检查窄屏两行截断与省略行为的很长很长很长的会话标题', updatedAt: now - 3600000, jsonl: '' },
      ];
      localStorage.setItem('oa.wave3.sessions.v1', JSON.stringify(rows));
      localStorage.setItem('oa.wave3.active.v1', rows[0].id);
      localStorage.setItem('oa.wave3.right.v1', 'false');
      localStorage.setItem('oa.wave3.drawer.v1', 'false');
    }, { now });
    const boot = async () => {
      await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
      await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 45000 });
      await page.waitForTimeout(800);
    };
    const rect = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
    }, sel);
    const noHOverflow = async () => {
      const m = await page.evaluate(() => ({ vw: innerWidth, sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth }));
      check(m.sw === m.vw && m.bw === m.vw, `${tag} no horizontal overflow`, JSON.stringify(m));
    };

    await boot();
    await noHOverflow();

    // Error toast must clear the chat header (injected with the real classes/CSS).
    const header = await rect('.oa-chat-header');
    await page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'oa-error-toast';
      el.setAttribute('data-testid', 'error-toast');
      el.innerHTML = '<span class="oa-error-toast-text">smoke: 窄屏错误提示</span><button type="button" class="oa-error-toast-close">✕</button>';
      document.body.appendChild(el);
    });
    const errToast = await rect('.oa-error-toast');
    check(!overlap(header, errToast), `${tag} error toast clears header`, JSON.stringify({ header, errToast, overlap: overlap(header, errToast) }));
    await page.evaluate(() => document.querySelector('.oa-error-toast')?.remove());

    // Drawer + touch targets.
    await page.click('[data-testid="mobile-hamburger"]');
    await page.waitForTimeout(350);
    const drawerOpen = await page.evaluate(() => document.querySelector('.oa-app')?.getAttribute('data-drawer-open'));
    check(drawerOpen === 'true', `${tag} drawer opens`);
    const targets = await page.evaluate(() => [...document.querySelectorAll('.oa-icon-btn, .oa-recent-more')]
      .filter((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; })
      .map((el) => { const r = el.getBoundingClientRect(); return { cls: String(el.className), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; }));
    const tooSmall = targets.filter((t) => t.w < 44 || t.h < 44);
    check(tooSmall.length === 0, `${tag} icon/overflow touch targets >= 44px`, JSON.stringify(tooSmall));

    // Undo toast (real delete flow) must not cover the composer controls.
    await page.click('[data-testid="recent-more-0"]');
    await page.waitForTimeout(150);
    await page.click('[data-testid="recent-delete-0"]');
    await page.waitForTimeout(150);
    await page.click('[data-testid="recent-delete-confirm-0"]');
    await page.waitForTimeout(300);
    const toast = await rect('.oa-toast');
    const chip = await rect('.oa-model-btn');
    const reason = await rect('[data-testid="send-disabled-reason"]');
    check(toast !== null, `${tag} undo toast appears`);
    check(!overlap(toast, chip), `${tag} undo toast clears model chip`, JSON.stringify({ toast, chip, overlap: overlap(toast, chip) }));
    check(!overlap(toast, reason), `${tag} undo toast clears send reason`, JSON.stringify({ toast, reason, overlap: overlap(toast, reason) }));
    await page.click('.oa-toast-action').catch(() => {});
    await page.waitForTimeout(200);

    // New-task toast.
    await page.click('[data-testid="new-task"]');
    await page.waitForTimeout(250);
    const ntToast = await rect('.oa-toast');
    const ntChip = await rect('.oa-model-btn');
    const ntReason = await rect('[data-testid="send-disabled-reason"]');
    check(ntToast !== null, `${tag} new-task toast appears`);
    check(!overlap(ntToast, ntChip), `${tag} new-task toast clears model chip`, JSON.stringify({ ntToast, ntChip, overlap: overlap(ntToast, ntChip) }));
    check(!overlap(ntToast, ntReason), `${tag} new-task toast clears send reason`, JSON.stringify({ ntToast, ntReason, overlap: overlap(ntToast, ntReason) }));
    await page.waitForTimeout(2500);

    // Key flows reachable.
    await page.click('[data-testid="right-toggle"]');
    await page.waitForTimeout(300);
    check((await page.locator('.oa-right').count()) === 1 && await page.locator('.oa-right').isVisible(), `${tag} settings sheet reachable`);
    await page.click('[data-testid="right-close"]');
    await page.waitForTimeout(200);
    await page.click('[data-testid="model-selector"]');
    await page.waitForTimeout(300);
    check(await page.locator('[data-testid="model-menu"]').isVisible(), `${tag} model menu reachable`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    if (await page.locator('[data-testid="model-menu"]').isVisible().catch(() => false)) {
      await page.click('[data-testid="model-selector"]');
      await page.waitForTimeout(200);
    }
    await page.click('[data-testid="global-search-open"]');
    await page.waitForTimeout(300);
    check(await page.locator('.oa-gsearch-panel').isVisible(), `${tag} global search reachable`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await noHOverflow();
    check(pageErrors.length === 0, `${tag} no page/console errors`, JSON.stringify(pageErrors));
    await context.close();
  }
} finally {
  await browser.close();
}
console.log(failures === 0 ? 'SMOKE PASS' : `SMOKE FAIL (${failures})`);
process.exitCode = failures === 0 ? 0 : 1;
