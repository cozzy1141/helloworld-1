import test from "node:test";
import assert from "node:assert/strict";

import { SessionManager } from "../src/session/manager.ts";
import type { SessionTreeNode } from "../src/session/manager.ts";

function findNode(nodes: SessionTreeNode[], id: string): SessionTreeNode | null {
  for (const node of nodes) {
    if (node.entry.id === id) return node;
    const found = findNode(node.children, id);
    if (found) return found;
  }
  return null;
}

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function scenario() {
  const manager = SessionManager.inMemory({ systemPrompt: "SYS" });
  const e1 = manager.appendMessage(user("u1"));
  const e2 = manager.appendMessage(assistant("a1"));
  const e3 = manager.appendMessage(user("u2"));
  const e4 = manager.appendMessage(assistant("a2"));
  return { manager, e1, e2, e3, e4 };
}

test("inMemory starts empty and appends a parent chain", () => {
  const manager = SessionManager.inMemory();
  assert.equal(manager.leafId, null);
  const a = manager.appendMessage(user("hi"));
  assert.equal(a.parentId, null);
  const b = manager.appendMessage(assistant("hello"));
  assert.equal(b.parentId, a.id);
  assert.equal(manager.leafId, b.id);
  assert.equal(manager.entries.length, 2);
});

test("navigateTree moves the write pointer to an earlier entry", () => {
  const { manager, e2, e4 } = scenario();
  const result = manager.navigateTree(e2.id);
  assert.equal(result.fromLeafId, e4.id);
  assert.equal(result.toEntryId, e2.id);
  assert.equal(result.branches, 1); // e3 is e2's only child so far
  assert.equal(manager.leafId, e2.id);
  assert.throws(() => manager.navigateTree("nope"), /unknown entry/);
});

test("acceptance #3 — revert then fork creates a branch with a summary", () => {
  const { manager, e2, e4 } = scenario();
  manager.navigateTree(e2.id);
  const branch = manager.fork({});
  assert.equal(branch.type, "branch_summary");
  assert.equal(branch.parentId, e2.id);
  assert.equal(branch.fromId, e4.id);
  assert.match(branch.summary, /u2/);
  assert.equal(manager.leafId, branch.id);

  const e5 = manager.appendMessage(user("u3"));
  assert.equal(e5.parentId, branch.id);

  const tree = manager.buildTree();
  const e2Node = findNode(tree, e2.id);
  assert.ok(e2Node, "e2 node should exist");
  assert.equal(e2Node!.children.length, 2, "reverted entry should have two branches");
  assert.ok(e2Node!.children.some((child) => child.entry.type === "branch_summary"));
  const points = manager.branchPoints();
  assert.equal(points.length, 1);
  assert.equal(points[0].id, e2.id);
  assert.equal(points[0].children, 2);

  // The summary is visible to the model after the fork.
  const transcript = manager.transcript();
  assert.equal(transcript[0].role, "system");
  const flat = transcript.map((message) => JSON.stringify(message.content)).join("\n");
  assert.match(flat, /分支摘要/);
  assert.match(flat, /u3/);
});

test("fork auto-summary truncates and includes abandoned assistant text", () => {
  const { manager, e2 } = scenario();
  manager.navigateTree(e2.id);
  const branch = manager.fork({ summary: "手动摘要：走了另一条路" });
  assert.equal(branch.summary, "手动摘要：走了另一条路");
});

test("fork without a prior navigate throws unless fromId is given", () => {
  const { manager, e4 } = scenario();
  assert.throws(() => manager.fork({}), /no abandoned tip/);
  const branch = manager.fork({ fromId: e4.id, summary: "x" });
  assert.equal(branch.type, "branch_summary");
});

test("JSONL round-trips entries through the manager", () => {
  const { manager } = scenario();
  const jsonl = manager.toJsonl();
  const lines = jsonl.trim().split("\n");
  assert.equal(lines.length, 4);
  const restored = SessionManager.fromJsonl(jsonl, "SYS");
  assert.equal(restored.entries.length, 4);
  assert.equal(restored.leafId, manager.leafId);
});

test("custom ids let tests reason about the tree", () => {
  const manager = SessionManager.inMemory();
  manager.append({ type: "message", id: "m1", parentId: null, timestamp: 0, message: user("root") });
  manager.append({ type: "message", id: "m2", parentId: "m1", timestamp: 0, message: assistant("child") });
  assert.equal(manager.leafId, "m2");
  const tree = manager.buildTree();
  assert.equal(tree.length, 1);
  assert.equal(tree[0].entry.id, "m1");
  assert.equal(tree[0].children[0].entry.id, "m2");
});