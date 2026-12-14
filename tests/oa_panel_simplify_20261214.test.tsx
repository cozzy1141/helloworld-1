/**
 * OA panel/simplify iteration (2026-12-14) — static contract.
 *
 * Locks the four decisions this iteration made, so a later pass cannot quietly
 * restore the old noisy default:
 *
 *   1. the right panel starts *collapsed* on every screen; only a stored user
 *      preference (the explicit toggle) opens it — setup state never does;
 *   2. the empty state is one line plus the one missing next step, not the old
 *      three-step cards (they duplicated the sidebar / panel / composer entries);
 *   3. import lives in the sidebar overflow (`⋯`) menu, never as a prime-UI
 *      button (and is reachable without developer mode);
 *   4. the long explainer paragraphs are gone (same text survives as tooltips).
 *
 * Browser-level evidence (desktop + ~540px, reload persistence) lives in the
 * iteration report; this file is the cheap static guard.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Wave3App, createWave3Services, EMPTY_STATE_EXAMPLE } from "../src/app/wave3-app.tsx";
import { SESSION_STORE_KEY } from "../src/app/sessionStore.ts";
import {
  RIGHT_PANEL_PREF_KEY,
  loadRightPanelPreference,
  resolveRightPanelOpen,
  saveRightPanelPreference,
} from "../src/app/ui-prefs.ts";

function memoryStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

test("the panel starts collapsed; only a stored preference opens it", () => {
  assert.equal(resolveRightPanelOpen(null), false, "no preference → closed (no setup-derived pop-open)");
  assert.equal(resolveRightPanelOpen("open"), true, "explicit open is remembered");
  assert.equal(resolveRightPanelOpen("closed"), false, "explicit close is remembered");
});

test("preference round-trips and ignores junk values", () => {
  const storage = memoryStorage();
  assert.equal(loadRightPanelPreference(storage), null, "no preference by default");

  saveRightPanelPreference(false, storage);
  assert.equal(storage.getItem(RIGHT_PANEL_PREF_KEY), "closed");
  assert.equal(loadRightPanelPreference(storage), "closed");

  saveRightPanelPreference(true, storage);
  assert.equal(loadRightPanelPreference(storage), "open");

  storage.setItem(RIGHT_PANEL_PREF_KEY, "sometimes");
  assert.equal(loadRightPanelPreference(storage), null, "corrupt value degrades to the closed default");
  assert.equal(resolveRightPanelOpen(loadRightPanelPreference(storage)), false);

  const broken = {
    getItem() {
      throw new Error("storage disabled");
    },
    setItem() {
      throw new Error("storage disabled");
    },
  };
  assert.equal(loadRightPanelPreference(broken), null, "throwing storage never breaks the shell");
  assert.doesNotThrow(() => saveRightPanelPreference(true, broken));
});

test("empty state is one line + the one thing actually missing", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.match(html, /data-testid="empty-state"/);
    for (const gone of ["onboarding-task", "onboarding-config", "onboarding-send", "1 新建任务", "3 发送消息", "还差一步"]) {
      assert.ok(!html.includes(gone), `duplicated onboarding card still rendered: ${gone}`);
    }
    const emptyBlock = html.slice(html.indexOf('data-testid="empty-state"'));
    const emptySection = emptyBlock.slice(0, emptyBlock.indexOf("</section>"));
    // Exactly one next step: the example when a turn can be sent, otherwise the
    // single entry that unblocks sending — never a step list, never two prompts.
    const ctas = ["empty-example", "empty-open-settings", "empty-open-vault"]
      .filter((id) => emptySection.includes(`data-testid="${id}"`));
    assert.equal(ctas.length, 1, `empty state must offer exactly one next step (got ${ctas.join(", ")})`);
    if (ctas[0] === "empty-example") assert.ok(emptySection.includes(EMPTY_STATE_EXAMPLE), "the example text is rendered");
    assert.ok(!emptySection.includes("新建任务"), "empty state must not repeat the sidebar's new-task entry");
    assert.ok(!emptySection.includes("发送消息"), "empty state must not repeat the composer's send entry");
    assert.ok(!emptySection.includes("<h2"), "no heading paragraph in the empty state");
  } finally {
    services.ticker.stop();
  }
});

test("the default shell renders with the right panel collapsed", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.match(html, /data-right-open="false"/, "right panel must not open on first render");
    assert.ok(html.includes('data-testid="right-toggle"'), "the toggle that opens it stays one click away");
  } finally {
    services.ticker.stop();
  }
});

test("import sits in the sidebar overflow menu, not in the prime UI", async () => {
  // A stored session gives the sidebar one real row to collapse actions for.
  const stored = new Map<string, string>([
    [
      SESSION_STORE_KEY,
      JSON.stringify([
        {
          id: "panel-simplify-1",
          opencodeSessionId: "panel-simplify-1",
          title: "面板简洁化：只留必要的入口",
          updatedAt: Date.now(),
          jsonl: '{"type":"header","id":"panel-simplify-1"}\n',
        },
      ]),
    ],
  ]);
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  });
  const services = await createWave3Services();
  try {
    // Default shell (no developer mode): the trigger is there, the menu starts
    // closed, and import is one item inside it — never a sidebar-level button.
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.match(html, /data-testid="sidebar-overflow"/);
    assert.match(html, /data-testid="sidebar-overflow-menu" data-open="false"/, "menu starts closed");
    assert.match(html, /data-testid="session-import"/);
    assert.ok(!html.includes('class="oa-session-import"'), "the old full-width import button is gone");
    // Debug-only export stays behind the developer switch.
    assert.ok(!html.includes('data-testid="session-export-current"'), "export stays in developer mode");
    const devHtml = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));
    assert.match(devHtml, /data-testid="session-export-current"/);
    // Row actions are collapsed behind a per-row trigger.
    assert.match(html, /data-testid="recent-task-0"/, "the stored session renders a row");
    assert.ok(!html.includes('class="oa-recent-export"'), "row export text button is gone");
    assert.ok(!html.includes('class="oa-recent-delete"'), "row delete glyph is gone");
    assert.match(html, /class="oa-recent-more"/, "row actions collapse into one trigger");
    assert.match(html, /data-open="false" role="menu"/, "the row menu starts closed");
    assert.match(devHtml, /data-testid="recent-export-0"/, "export is still reachable inside the menu");
    assert.match(html, /data-testid="recent-delete-0"/, "delete is still reachable inside the menu");
  } finally {
    services.ticker.stop();
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("long explainer paragraphs are replaced by tooltips", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.ok(!html.includes("填自己的网关地址和 API key；价格仅供参考，能否调用取决于你的网关。"), "gateway explainer still a paragraph");
    assert.ok(!html.includes("vault 口令只用于加密本机存储；API key 用于向网关鉴权，两者不是一回事。"), "key explainer still a paragraph");
    assert.match(html, /title="填自己的网关地址和 API key/, "gateway explainer survives as a tooltip");
    assert.match(html, /title="API key 只发给你的网关/, "key explainer survives as a tooltip");
  } finally {
    services.ticker.stop();
  }
});
