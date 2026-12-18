/**
 * Global search: real retrieval over real local sessions.
 *
 * Covers the retrieval contract (hit / miss / blank query / case + whitespace
 * folding / snippet boundaries / ranking) and the overlay's honesty rules
 * (no demo rows, explicit empty state distinct from loading), plus the real
 * keyboard matrix (↑/↓/Enter/Esc) driven through jsdom.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement, useCallback, useState } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  SEARCH_SNIPPET_MAX,
  bodyFromJsonl,
  buildSearchDocuments,
  normalizeSearchText,
  searchDocuments,
  splitHighlight,
  tokenizeQuery,
  windowSnippet,
  type SearchDocument,
} from "../src/app/globalSearch.ts";
import { GlobalSearch, useGlobalSearchShortcut } from "../src/ui/GlobalSearch.tsx";

const messageLine = (role: string, text: string): string =>
  JSON.stringify({
    type: "message",
    id: `m-${role}-${text.length}`,
    parentId: null,
    timestamp: "2026-12-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  });

const session = (id: string, title: string, updatedAt: number, bodies: string[]) => ({
  id,
  opencodeSessionId: id,
  title,
  updatedAt,
  jsonl: ['{"type":"header","id":"' + id + '"}', ...bodies.map((body) => messageLine("user", body))].join("\n"),
});

const docs: SearchDocument[] = buildSearchDocuments([
  session("s-quicksort", "写一段快速排序", 1_000, ["请用 TypeScript 实现  QuickSort   并解释复杂度"]),
  session("s-budget", "预算与用量核对", 2_000, ["把 budget ledger 和 usage 表格核对一遍"]),
  session("s-empty", "空白会话", 500, []),
]);

test("normalize + tokenize fold case and collapse whitespace", () => {
  assert.equal(normalizeSearchText("  Quick   Sort \n 实现 "), "Quick Sort 实现");
  assert.deepEqual(tokenizeQuery("  QUICK   sort "), ["quick", "sort"]);
  assert.deepEqual(tokenizeQuery("   \n\t "), [], "blank query tokenizes to nothing");
});

test("bodyFromJsonl reads only real message text and skips malformed lines", () => {
  const jsonl = [
    '{"type":"header","id":"s1"}',
    "{ this is not json",
    messageLine("user", "第一条"),
    '{"type":"custom","customType":"session.created"}',
    messageLine("assistant", "第二条"),
  ].join("\n");
  assert.equal(bodyFromJsonl(jsonl), "第一条\n第二条");
  assert.equal(bodyFromJsonl(""), "", "empty snapshot has no body");
});

test("buildSearchDocuments uses stored titles + bodies, dedupes, and lets the live transcript win", () => {
  const built = buildSearchDocuments([session("s1", "标题一", 10, ["正文一"])], {
    sessionId: "s1",
    title: "标题一",
    updatedAt: 20,
    body: "实时正文",
  });
  assert.equal(built.length, 1, "live session is merged, not duplicated");
  assert.equal(built[0].body, "实时正文");
  assert.equal(buildSearchDocuments([]).length, 0, "no sessions => empty corpus, never demo rows");
});

test("search finds title hits and body hits, case/whitespace insensitively", () => {
  assert.deepEqual(searchDocuments("快速排序", docs).map((hit) => [hit.sessionId, hit.field]), [
    ["s-quicksort", "title"],
  ]);
  // The body mentions "QuickSort" in Latin script, so a case-folded query must
  // find it there (title is Chinese) — this is the case-insensitivity proof.
  const folded = searchDocuments("  QUICKSORT  ", docs);
  assert.deepEqual(folded.map((hit) => [hit.sessionId, hit.field]), [["s-quicksort", "body"]]);
  assert.match(splitHighlight(folded[0]).match, /QuickSort/, "original casing is preserved in the snippet");
  const bodyHit = searchDocuments("budget ledger", docs);
  assert.equal(bodyHit.length, 1);
  assert.equal(bodyHit[0].sessionId, "s-budget");
  assert.equal(bodyHit[0].field, "body");
  assert.match(bodyHit[0].snippet.toLowerCase(), /budget/);
});

test("blank query and misses return nothing (no fallback to demo rows)", () => {
  assert.deepEqual(searchDocuments("", docs), []);
  assert.deepEqual(searchDocuments("   \n\t", docs), []);
  assert.deepEqual(searchDocuments("不存在的关键词zzz", docs), []);
  assert.deepEqual(searchDocuments("quicksort", []), [], "empty corpus => no results");
});

test("multi-token queries are AND-ed and mixed case matches", () => {
  assert.equal(searchDocuments("quick sort", docs).length, 1);
  assert.equal(searchDocuments("quick budget", docs).length, 0, "tokens must all be present");
});

test("snippet window stays within the cap and always contains the match", () => {
  const long = `${"填".repeat(200)} needle ${"补".repeat(100)}`;
  const hit = searchDocuments("needle", [{ sessionId: "s", title: "t", updatedAt: 1, body: long }])[0];
  assert.ok(hit.snippet.length <= SEARCH_SNIPPET_MAX, `snippet length ${hit.snippet.length} <= ${SEARCH_SNIPPET_MAX}`);
  assert.ok(hit.matchStart >= 0, "match offset is reported");
  const parts = splitHighlight(hit);
  assert.equal(parts.match.toLowerCase(), "needle", "highlight equals the matched text");
  assert.equal(`${parts.before}${parts.match}${parts.after}`, hit.snippet, "highlight splits the snippet exactly");
  assert.equal(hit.snippet[0], "…", "clipped head is marked");

  // Boundary: a window that is exactly the cap needs no ellipsis arithmetic drift.
  const exact = windowSnippet("abcdefghij", 3, 2, 10);
  assert.equal(exact.snippet, "abcdefghij");
  assert.equal(exact.matchStart, 3);
  // Out-of-range offsets degrade to "no highlight", never a throw.
  assert.deepEqual(windowSnippet("abc", 99, 2, 10), { snippet: "abc", matchStart: -1 });
});

test("ranking prefers title hits, then newest, and honours the limit", () => {
  const corpus = buildSearchDocuments([
    session("old-body", "无关标题A", 1_000, ["alpha 出现在正文"]),
    session("new-body", "无关标题B", 9_000, ["alpha 也在正文"]),
    session("title", "alpha 标题", 10, []),
  ]);
  const hits = searchDocuments("alpha", corpus);
  assert.deepEqual(hits.map((hit) => hit.sessionId), ["title", "new-body", "old-body"]);
  assert.equal(searchDocuments("alpha", corpus, { limit: 1 }).length, 1);
});

test("overlay renders an honest prompt, never results, for an unopened or blank search", () => {
  const closed = renderToStaticMarkup(
    createElement(GlobalSearch, { open: false, documents: docs, onOpenSession: () => {}, onClose: () => {} }),
  );
  assert.equal(closed, "", "closed overlay renders nothing at all");

  const opened = renderToStaticMarkup(
    createElement(GlobalSearch, { open: true, documents: docs, onOpenSession: () => {}, onClose: () => {} }),
  );
  assert.match(opened, /placeholder="搜索会话标题与消息内容…"/, "the input carries the only hint");
  assert.doesNotMatch(opened, /输入关键词后搜索/, "no explainer paragraph under the input");
  assert.doesNotMatch(opened, /data-testid="global-search-hit"/, "no rows before a query is typed");
  assert.doesNotMatch(opened, /斐波那契数/, "demo rows must never come back");
});

/** Minimal jsdom + React client harness shared by the interaction tests. */
async function withDom(
  run: (ctx: {
    dom: import("jsdom").JSDOM;
    container: HTMLElement;
    act: (cb: () => void | Promise<void>) => Promise<void>;
    mount: (element: ReturnType<typeof createElement>) => Promise<void>;
    unmount: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globals.window = dom.window;
  globals.document = dom.window.document;
  // Node 22 exposes a getter-only `navigator`; React DOM only needs it readably.
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const React = await import("react");
  const act = (React as unknown as { act: (cb: () => void | Promise<void>) => Promise<void> }).act;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  try {
    await run({
      dom,
      container,
      act,
      mount: async (element) => {
        await act(async () => {
          root.render(element);
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
      },
    });
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // Already unmounted by the test body.
    }
    globals.document = saved.document;
    globals.window = saved.window;
    globals.IS_REACT_ACT_ENVIRONMENT = saved.act;
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    dom.window.close();
  }
}

test("keyboard: ↓/↑ move the selection, Enter opens a real session, Esc closes", async () => {
  // Two real sessions that both match "alpha"; newest first => s-a, then s-b.
  const kbDocs = buildSearchDocuments([
    session("s-a", "alpha 第一", 2_000, ["正文一"]),
    session("s-b", "alpha 第二", 1_000, ["正文二"]),
  ]);
  const opened: string[] = [];
  let closed = 0;

  await withDom(async ({ dom, container, act, mount }) => {
    await mount(
      createElement(GlobalSearch, {
        open: true,
        documents: kbDocs,
        debounceMs: 0,
        onOpenSession: (id: string) => opened.push(id),
        onClose: () => {
          closed += 1;
        },
      }),
    );

    const input = container.querySelector('[data-testid="global-search-input"]') as HTMLInputElement;
    assert.ok(input, "input is mounted");

    // Empty query => prompt, no rows, Enter is a no-op (never "open the first thing").
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.deepEqual(opened, [], "blank query opens nothing");
    assert.ok(container.querySelector('[data-testid="global-search-input"]'), "input state, not results");
    assert.equal(container.querySelector('[data-testid="global-search-prompt"]'), null, "no explainer paragraph");

    // Type via the native setter so React's onChange fires.
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, "alpha");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const rows = container.querySelectorAll('[data-testid="global-search-hit"]');
    assert.equal(rows.length, 2, "both real sessions are listed");
    assert.equal(container.querySelector('[data-testid="global-search-prompt"]'), null, "no explainer paragraph after results");
    assert.equal(
      container.querySelector('[data-testid="global-search-hit"]')?.getAttribute("data-session-id"),
      "s-a",
      "newest real session first",
    );

    // ↓ moves the selection down one row.
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const activeRow = Array.from(container.querySelectorAll('[data-testid="global-search-hit"]')).find(
      (row) => row.getAttribute("data-active") === "true",
    );
    assert.equal(activeRow?.getAttribute("data-session-id"), "s-b", "↓ selects the second row");

    // ↑ returns to the previous row (wrap-around included).
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    assert.equal(
      container.querySelector('[data-testid="global-search-hit"][data-active="true"]')?.getAttribute("data-session-id"),
      "s-a",
      "↑ returns to the first row",
    );

    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.deepEqual(opened, ["s-a"], "Enter opens the selected real session");
    assert.equal(closed, 1, "Enter closes the overlay");

    // Esc closes.
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(closed, 2, "Esc closes the overlay");
  });
});

test("no match renders an explicit empty state, and closing on Esc never fabricates rows", async () => {
  await withDom(async ({ dom, container, act, mount }) => {
    let closed = 0;
    await mount(
      createElement(GlobalSearch, {
        open: true,
        documents: docs,
        debounceMs: 0,
        onOpenSession: () => {
          throw new Error("a miss must not open anything");
        },
        onClose: () => {
          closed += 1;
        },
      }),
    );
    const input = container.querySelector('[data-testid="global-search-input"]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, "zzz-no-such-token");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    assert.ok(container.querySelector('[data-testid="global-search-empty"]'), "empty state is shown");
    assert.equal(container.querySelector('[data-testid="global-search-loading"]'), null, "not mistaken for loading");
    assert.equal(container.querySelectorAll('[data-testid="global-search-hit"]').length, 0, "no fallback rows");
    assert.equal(container.querySelector('[data-testid="global-search-count"]')?.textContent, "0 条");

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(closed, 1);
  });
});

test("Esc still closes after the shell re-renders during the same keydown dispatch", async () => {
  // Regression for the reported bug: the shell's own document-level Esc handler
  // clears menus/panels, re-rendering App while the Escape keydown is still
  // being dispatched. That used to remove GlobalSearch's listener (its effect
  // depended on the per-render onClose identity) before it could run, so Esc
  // silently did nothing whether focus was in the input or outside it.
  const React = await import("react");
  const { flushSync } = await import("react-dom");
  let closed = 0;

  await withDom(async ({ dom, container, act, mount }) => {
    function Host(): ReactElement {
      const [open, setOpen] = React.useState(false);
      const [, setPing] = React.useState(0);
      // Open after the shell listener exists, mirroring a user opening search
      // from a long-lived App (shell Esc handler already bound).
      React.useEffect(() => {
        setOpen(true);
      }, []);
      React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape") return;
          // Discrete events flush synchronously, like a real keydown in Chrome.
          flushSync(() => setPing((value) => value + 1));
        };
        dom.window.document.addEventListener("keydown", onKeyDown);
        return () => dom.window.document.removeEventListener("keydown", onKeyDown);
      }, []);
      return createElement(GlobalSearch, {
        open,
        documents: docs,
        debounceMs: 0,
        onOpenSession: () => {},
        // Intentionally a fresh identity on every render, exactly like the shell.
        onClose: () => {
          closed += 1;
          setOpen(false);
        },
      });
    }

    await mount(createElement(Host));
    const input = container.querySelector('[data-testid="global-search-input"]') as HTMLInputElement;
    assert.ok(input, "search opened after the shell mounted");

    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    assert.equal(closed, 1, "Escape closes even though the shell re-rendered mid-dispatch");
    assert.equal(container.querySelector('[data-testid="global-search-layer"]'), null, "overlay unmounted");
  });
});

test("Cmd/Ctrl+K binding fires on both modifiers and ignores a bare k", async () => {
  function Probe(): ReactElement {
    const [count, setCount] = useState(0);
    const open = useCallback(() => setCount((value) => value + 1), []);
    useGlobalSearchShortcut(open);
    return createElement("span", { "data-testid": "probe" }, String(count));
  }

  await withDom(async ({ dom, container, act, mount }) => {
    await mount(createElement(Probe));
    const probe = () => container.querySelector('[data-testid="probe"]')?.textContent;
    assert.equal(probe(), "0");

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });
    assert.equal(probe(), "1", "Ctrl+K opens");

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "K", metaKey: true, bubbles: true }));
    });
    assert.equal(probe(), "2", "Cmd+K opens (and is case-insensitive)");

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", bubbles: true }));
    });
    assert.equal(probe(), "2", "a bare k must not open anything");
  });
});
