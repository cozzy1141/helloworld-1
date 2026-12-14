/**
 * OA-HIDE-DEBUG（分支 fix/one-agent-hide-debug-20261214）回归锁。
 *
 * 锁的是三件事，缺一即为回退：
 *  1. `dev-mode.ts` 的持久化语义：默认关闭、显式开启可读回、脏值/不可用存储
 *     一律降级为关闭（不抛错）。
 *  2. 真实的 Wave3App + jsdom 点击路径：默认界面没有 session ID / 会话树 /
 *     详情 / 高级调试；点设置里的开关把它们找回来，且状态写进 localStorage。
 *  3. 「重新加载」沿同一 localStorage 恢复：开着就还是开着（状态持久化）。
 *
 * 不是浏览器 E2E —— 真机验证（桌面 + 540px 窄屏）的证据在迭代报告里。
 */

import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing DOM harness).
import { JSDOM } from "jsdom";

import { DEV_MODE_KEY, loadDevMode, saveDevMode, type DevModeStorage } from "../src/app/dev-mode.ts";

function memoryStorage(initial: Record<string, string> = {}): DevModeStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

const hostileStorage: DevModeStorage = {
  getItem: () => { throw new Error("SecurityError: storage disabled"); },
  setItem: () => { throw new Error("QuotaExceededError"); },
};

test("dev mode: off by default, round-trips, and degrades to off on hostile storage", () => {
  const empty = memoryStorage();
  assert.equal(loadDevMode(empty), false, "no stored value → 关闭");
  assert.equal(loadDevMode(undefined), false, "no storage at all → 关闭");

  assert.equal(saveDevMode(true, empty), true);
  assert.equal(empty.map.get(DEV_MODE_KEY), "on");
  assert.equal(loadDevMode(empty), true, "开启后可读回");
  assert.equal(saveDevMode(false, empty), true);
  assert.equal(empty.map.get(DEV_MODE_KEY), "off");
  assert.equal(loadDevMode(empty), false, "关闭后可读回");

  for (const dirty of ["", "0", "yes", "ON!", "{}", "null"]) {
    assert.equal(loadDevMode(memoryStorage({ [DEV_MODE_KEY]: dirty })), false, `dirty value ${JSON.stringify(dirty)} → 关闭`);
  }
  for (const truthy of ["on", "true", "1"]) {
    assert.equal(loadDevMode(memoryStorage({ [DEV_MODE_KEY]: truthy })), true, `${truthy} → 开启`);
  }

  assert.equal(loadDevMode(hostileStorage), false, "unreadable storage → 关闭（不抛错）");
  assert.equal(saveDevMode(true, hostileStorage), false, "unwritable storage → 报告未落盘");
  assert.equal(saveDevMode(true, undefined), false, "no storage → 报告未落盘");
});

interface Dom {
  win: any;
  cleanup: () => void;
}

function installDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement",
    "HTMLDetailsElement", "navigator", "localStorage",
  ]) {
    saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: win[key] });
  }
  return {
    win,
    cleanup: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function devSurfaces(win: any) {
  const q = (id: string) => win.document.querySelector(`[data-testid="${id}"]`);
  return {
    sessionId: q("active-session-id"),
    tree: q("session-tree"),
    sidebarTree: q("sidebar-advanced"),
    advanced: q("advanced-panel"),
    importButton: q("session-import"),
    devSection: q("dev-mode-section"),
    devToggle: q("dev-mode-toggle"),
    devState: q("dev-mode-state")?.getAttribute("data-on") ?? null,
    root: win.document.querySelector('[data-testid="wave3-app"]')?.getAttribute("data-dev-mode") ?? null,
  };
}

const tick = (ms = 0) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

test("dev mode: default shell hides internals; the settings switch brings them back and persists", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = (await import("react-dom/client")) as any;
  const { Wave3App, createWave3Services } = await import("../src/app/wave3-app.tsx");

  const mount = async () => {
    const services = await createWave3Services();
    const root = client.createRoot(dom.win.document.getElementById("root"));
    await react.act(async () => {
      root.render(react.createElement(Wave3App, { services }));
      await tick(60);
    });
    return {
      services,
      unmount: async () => {
        await react.act(async () => { root.unmount(); });
        services.ticker.stop();
      },
    };
  };

  const first = await mount();
  try {
    /* 1. 默认：内部面全不在，开关必须在 */
    let s = devSurfaces(dom.win);
    assert.equal(s.root, "false", "默认 data-dev-mode=false");
    assert.equal(s.sessionId, null, "默认 header 不得有 session ID");
    assert.equal(s.tree, null, "默认不得有 session tree");
    assert.equal(s.sidebarTree, null, "默认侧栏不得有「更多」入口");
    assert.equal(s.advanced, null, "默认不得有「高级 / 调试」");
    // 导入不是调试面：它收在侧栏 ⋯ 菜单里（默认可达），但不能是主界面按钮。
    assert.ok(s.importButton, "导入必须在默认界面的 ⋯ 菜单内可达");
    assert.ok(s.importButton.closest('[data-testid="sidebar-overflow-menu"]'), "导入必须在溢出菜单里");
    assert.equal(dom.win.document.querySelector('[data-testid="sidebar-overflow-menu"]').getAttribute("data-open"), "false", "菜单默认收起");
    assert.ok(s.devSection, "开发者模式开关必须在设置里可见");
    assert.equal(s.devState, "false");
    assert.equal(s.devToggle.checked, false, "开关默认关闭");
    assert.equal(dom.win.localStorage.getItem(DEV_MODE_KEY), null, "未操作前不写脏数据");

    /* 2. 打开开关：内部面回来，状态落盘 */
    await react.act(async () => {
      s.devToggle.click();
      await tick(40);
    });
    s = devSurfaces(dom.win);
    assert.equal(s.root, "true");
    assert.ok(s.sessionId, "开启后 header 应出现 session ID");
    assert.match(s.sessionId.textContent, /^会话 /);
    assert.ok(s.tree, "开启后应出现 session tree");
    assert.ok(s.sidebarTree, "开启后侧栏应有「更多 · 开发者」");
    assert.ok(s.advanced, "开启后应出现「高级 / 调试」");
    assert.ok(s.importButton, "开启后应出现 JSONL 导入");
    assert.equal(s.devState, "true");
    assert.equal(dom.win.localStorage.getItem(DEV_MODE_KEY), "on", "状态必须持久化");
    assert.ok(dom.win.document.querySelector('[data-testid="toast"]'), "切换给出可见反馈");
  } finally {
    await first.unmount();
  }

  /* 3. 重新加载（同 localStorage）：仍开启 */
  const second = await mount();
  try {
    const s = devSurfaces(dom.win);
    assert.equal(s.root, "true", "重载后沿用已存状态");
    assert.ok(s.sessionId, "重载后 session ID 仍在");
    assert.equal(s.devToggle.checked, true);
  } finally {
    await second.unmount();
  }

  /* 4. 再关掉并重载：回到干净的默认界面 */
  const third = await mount();
  try {
    await react.act(async () => {
      devSurfaces(dom.win).devToggle.click();
      await tick(40);
    });
    assert.equal(dom.win.localStorage.getItem(DEV_MODE_KEY), "off");
  } finally {
    await third.unmount();
  }
  const fourth = await mount();
  try {
    const s = devSurfaces(dom.win);
    assert.equal(s.root, "false", "关闭后重载仍是关闭");
    assert.equal(s.sessionId, null);
    assert.equal(s.tree, null);
  } finally {
    await fourth.unmount();
  }

  dom.cleanup();
});
