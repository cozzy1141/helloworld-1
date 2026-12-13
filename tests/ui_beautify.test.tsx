/**
 * P0 UI-beautify regression tests.
 *
 * Locks in the honest shell: no seeded conversation / fake history / dead
 * controls, a real browser-local session store, rendered code fences with copy
 * feedback, and an ask-mode gate that intercepts real generation tool calls.
 * Browser-only interactions are additionally listed in the iteration report.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-ignore jsdom has no bundled types in this repo (same as the existing DOM harness).
import { JSDOM } from "jsdom";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentEvent, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";

import { runGenerationTurn } from "../src/agent/turn.ts";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { SessionStore, formatRelativeTime, titleFromPrompt, type SessionStorageLike } from "../src/app/sessionStore.ts";
import { createExecutionBackends, type WebContainerLike, type WebContainerProcessLike } from "../src/execution/backends.ts";
import { catalogMeta, catalogSnapshot } from "../src/providers/settings.ts";
import { ApprovalController, approvalBeforeToolCall } from "../src/ui/Approval.tsx";

function installDom(): { win: any; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:8765/",
  });
  const win = dom.window as any;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of [
    "window", "document", "Node", "Event", "MouseEvent", "HTMLElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement", "navigator", "localStorage",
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

function memoryStorage(): SessionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

test("session store starts empty, persists real JSONL, and derives summaries", () => {
  const storage = memoryStorage();
  const store = new SessionStore(storage);
  assert.deepEqual(store.list(), [], "no invented recent tasks");
  const record = {
    id: "s1",
    opencodeSessionId: "s1",
    title: titleFromPrompt("写一段快排\n第二行"),
    updatedAt: 1_000,
    jsonl: '{"type":"header","id":"s1"}\n',
  };
  store.save(record);
  const reloaded = new SessionStore(storage);
  assert.deepEqual(reloaded.list(), [{ id: "s1", title: "写一段快排", updatedAt: 1_000 }]);
  assert.equal(reloaded.get("s1")?.jsonl, record.jsonl, "reload restores the real transcript");
  reloaded.save({ ...record, updatedAt: 2_000, title: "改了标题" });
  assert.deepEqual(new SessionStore(storage).list(), [{ id: "s1", title: "改了标题", updatedAt: 2_000 }]);
  assert.equal(titleFromPrompt("x".repeat(80)).length, 48);
  assert.equal(formatRelativeTime(Date.now() - 10_000), "刚刚");
});

test("fresh shell shows an honest empty state instead of seeded demo content", async () => {
  const services = await createWave3Services();
  try {
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    for (const fake of [
      "Wave 3 App 外壳已挂载",
      "首页已切换至新 bundle",
      "查看更多 (10)",
      "@ 添加上下文",
      "消息中心",
      "search-overlay",
      "斐波那契数",
    ]) {
      assert.ok(!html.includes(fake), `fake/dead surface still rendered: ${fake}`);
    }
    for (const honest of ["empty-state", "recent-empty", "未配置网关地址和 API key"]) {
      assert.ok(html.includes(honest), `honest surface missing: ${honest}`);
    }
    // OA-HIDE-DEBUG: 会话树默认收在开发者模式里，默认壳不该有它。
    assert.ok(!html.includes("session-tree-empty"), "session tree leaked into the default shell");
    assert.ok(!html.includes('data-testid="active-session-id"'), "session id leaked into the default header");
    // ...但开发者模式下它必须还在，否则等于删功能。
    const devHtml = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));
    assert.ok(devHtml.includes("session-tree-empty"), "dev mode must still expose the session tree");
    assert.ok(devHtml.includes('data-testid="active-session-id"'), "dev mode must still expose the session id");
  } finally {
    services.ticker.stop();
  }
});

test("assistant fenced blocks render as code cards with a copy button, not literal backticks", async () => {
  const services = await createWave3Services();
  try {
    services.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "先跑这个：\n```python\nprint(1 + 1)\n```\n然后告诉我结果。" }],
      timestamp: new Date().toISOString(),
    });
    const html = renderToStaticMarkup(createElement(Wave3App, { services }));
    assert.match(html, /data-testid="code-block"/);
    assert.match(html, /data-language="python"/);
    assert.match(html, /data-testid="code-copy"/);
    assert.ok(html.includes("print(1 + 1)"));
    const body = html.slice(html.indexOf('<div class="wb-assistant-body">'), html.indexOf('wb-composer-dock'));
    assert.ok(!body.includes("```"), "fence markers must not be shown as message text");
    assert.ok(!html.includes("复制失败"), "no premature copy failure feedback");
  } finally {
    services.ticker.stop();
  }
});

class EchoWebContainer implements WebContainerLike {
  readonly commands: string[] = [];
  async spawn(command: string, args: string[] = []): Promise<WebContainerProcessLike> {
    const full = [command, ...args].join(" ");
    this.commands.push(full);
    const output = new ReadableStream<{ stream?: string; data?: string }>({
      start(controller) {
        controller.enqueue({ stream: "stdout", data: `${full}\n` });
        controller.close();
      },
    });
    return { output, exit: Promise.resolve(0) };
  }
}

test("＋新建任务 creates a real session id, clears the conversation and adds a tree node", async () => {
  const dom = installDom();
  const react = await import("react");
  const client = await import("react-dom/client");
  const services = await createWave3Services();
  const root = client.createRoot(dom.win.document.getElementById("root"));
  try {
    // OA-HIDE-DEBUG: session ID 与树节点默认不渲染，显式开启开发者模式。
    await react.act(async () => { root.render(react.createElement(Wave3App, { services, devMode: true })); });
    const before = dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent ?? "";
    await react.act(async () => {
      dom.win.document.querySelector('[data-testid="new-task"]').dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true }));
    });
    const after = dom.win.document.querySelector('[data-testid="active-session-id"]')?.textContent ?? "";
    assert.notEqual(after, before, "new task must switch to a new session id");
    assert.ok(dom.win.document.querySelector('[data-testid="empty-state"]'), "new session must start empty");
    assert.ok(dom.win.document.querySelector('[data-testid="recent-task-0"]'), "new session must appear in recent tasks");
    const created = (Array.from(dom.win.document.querySelectorAll('[data-testid="tree-node"]')) as Element[])
      .some((node) => node.getAttribute("data-type") === "custom" && (node.textContent ?? "").includes("session.created"));
    assert.ok(created, "new session must create a real tree entry");
  } finally {
    await react.act(async () => { root.unmount(); });
    services.ticker.stop();
    dom.cleanup();
  }
});

test("ask mode blocks a real generated tool call before any approval decision", async () => {
  const wc = new EchoWebContainer();
  const backends = createExecutionBackends({ instances: { webcontainer: wc } });
  const services = await createWave3Services({ executionBackends: backends });
  const approvals = new ApprovalController({ mode: "ask" });
  let pendingSeen = false;
  const unsubscribe = approvals.subscribe(() => {
    if (approvals.snapshot().pending.length > 0 && !pendingSeen) {
      pendingSeen = true;
      // A human rejects it. Until this line the tool has no chance to execute.
      approvals.rejectAll();
    }
  });
  const faux = createFauxCore({
    models: [{ id: "ask-mode-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("execute", { language: "shell", command: "echo SHOULD_NOT_RUN" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("blocked"),
  ]);
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "ask-mode regression",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "run it" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: (_event: AgentEvent) => {},
      tools: services.generationTools,
      beforeToolCall: approvalBeforeToolCall(approvals),
    });
    assert.equal(pendingSeen, true, "the gate must surface a pending approval");
    assert.deepEqual(wc.commands, [], "unapproved tool must never reach the backend");
    const results = produced.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /Rejected by user/);
    assert.equal(approvals.snapshot().rejected, 1);
  } finally {
    unsubscribe();
    services.ticker.stop();
  }
});

test("vendored catalog does not advertise the audited unreleased model families", () => {
  const unreleased = /gpt-6(\.|$|[-/])|gpt-5\.6|gpt-(astra|sol|luna|terra)|gemini-4|claude-fable/i;
  const catalog = catalogSnapshot();
  let count = 0;
  for (const [providerId, provider] of Object.entries(catalog.providers)) {
    for (const [id, model] of Object.entries(provider.models)) {
      count++;
      assert.ok(
        !unreleased.test(`${providerId}/${id} ${model.name ?? ""}`),
        `unreleased model still selectable: ${providerId}/${id}`,
      );
    }
  }
  assert.equal(catalogMeta().modelCount, count, "snapshot metadata must match the filtered catalog");
});
