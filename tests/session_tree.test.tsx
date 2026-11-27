import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { SessionTree, treeNodeLabel } from "../src/ui/SessionTree.tsx";
import { SessionManager } from "../src/session/manager.ts";

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function forkedManager(): SessionManager {
  const manager = SessionManager.inMemory({ systemPrompt: "SYS" });
  manager.appendMessage(user("u1"));
  const e2 = manager.appendMessage(assistant("a1"));
  manager.appendMessage(user("u2"));
  manager.appendMessage(assistant("a2"));
  manager.navigateTree(e2.id);
  manager.fork({ summary: "分支摘要：u2 / a2 被放弃" });
  manager.appendMessage(user("u3-branch"));
  return manager;
}

test("treeNodeLabel marks entry types and previews text", () => {
  const manager = SessionManager.inMemory();
  const entry = manager.appendMessage(user("hello world"));
  assert.match(treeNodeLabel(entry), /· user: hello world/);
});

test("acceptance #3 — the tree renders the branch and its summary", () => {
  const manager = forkedManager();
  const html = renderToStaticMarkup(<SessionTree manager={manager} />);
  assert.match(html, /data-testid="session-tree"/);
  assert.match(html, /data-type="branch_summary"/);
  assert.match(html, /data-testid="tree-summary"/);
  assert.match(html, /分支摘要/);
  // The reverted entry now has two children (old continuation + new branch).
  assert.match(html, /data-branch-count="2"/);
  assert.match(html, /data-testid="tree-branch"/);
  // The current leaf is on the new branch.
  assert.match(html, /data-leaf="true"/);
  assert.match(html, /1 branch point/);
});

test("empty session renders an explicit empty state", () => {
  const html = renderToStaticMarkup(<SessionTree manager={SessionManager.inMemory()} />);
  assert.match(html, /data-testid="session-tree-empty"/);
});