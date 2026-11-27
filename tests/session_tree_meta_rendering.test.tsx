/**
 * Wave 4 entry-rendering backtest.
 *
 * The four Pi metadata entry kinds that used to fall back to "?" now have
 * dedicated markers, copy, and accents. Rendering is checked through the real
 * SessionTree (SSR) so the assertions match what the browser shows.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { SessionEntry } from "../src/compaction/entries.ts";
import { SessionManager } from "../src/session/manager.ts";
import { SessionTree, treeNodeLabel } from "../src/ui/SessionTree.tsx";

function managerWithMeta(): SessionManager {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "hello", timestamp: "2026-11-27T00:00:00Z" });
  const entries: SessionEntry[] = [
    {
      type: "thinking_level_change",
      id: "e-thinking",
      parentId: null,
      timestamp: "2026-11-27T00:00:01Z",
      thinkingLevel: "high",
    },
    { type: "label", id: "e-label", parentId: null, timestamp: "2026-11-27T00:00:02Z", label: "release-candidate" },
    {
      type: "custom",
      id: "e-custom",
      parentId: null,
      timestamp: "2026-11-27T00:00:03Z",
      customType: "demo.ext",
      data: { enabled: true },
    },
    {
      type: "system_checkpoint",
      id: "e-checkpoint",
      parentId: null,
      timestamp: "2026-11-27T00:00:04Z",
      message: { role: "system", content: "system prompt snapshot" },
      meta: { checkpoint: true },
    },
  ];
  for (const entry of entries) manager.append(entry);
  return manager;
}

test("the four metadata entry kinds render dedicated markers and copy", () => {
  const html = renderToStaticMarkup(createElement(SessionTree, { manager: managerWithMeta() }));

  for (const type of ["thinking_level_change", "label", "custom", "system_checkpoint"]) {
    assert.ok(html.includes(`data-type="${type}"`), `missing node for ${type}`);
  }
  for (const marker of ["◐", "#", "◈", "⚑"]) assert.ok(html.includes(marker), `missing marker ${marker}`);
  assert.ok(!html.includes(">?</span>"), "no node should fall back to '?'");

  assert.match(html, /思考级别 high/);
  assert.match(html, /标签 release-candidate/);
  assert.match(html, /扩展状态 demo\.ext/);
  assert.match(html, /系统配置检查点 · system prompt snapshot/);
});

test("treeNodeLabel carries the same semantics for each kind", () => {
  const manager = managerWithMeta();
  const labels = new Map(manager.entries.map((entry) => [entry.type, treeNodeLabel(entry)]));

  assert.equal(labels.get("thinking_level_change"), "◐ thinking_level_change: 思考级别 high");
  assert.equal(labels.get("label"), "# label: 标签 release-candidate");
  assert.equal(labels.get("custom"), "◈ custom: 扩展状态 demo.ext · {\"enabled\":true}");
  assert.equal(labels.get("system_checkpoint"), "⚑ system_checkpoint: 系统配置检查点 · system prompt snapshot");
});

test("label entries without a label render the clear action", () => {
  const label: SessionEntry = { type: "label", id: "e-clear", parentId: null, timestamp: 0, label: "" };
  assert.equal(treeNodeLabel(label), "# label: 标签 （清除）");
});