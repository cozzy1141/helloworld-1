/**
 * OA-GAP-Q6 session actions — pure-logic acceptance:
 *  ① tree navigate moves the leaf and the transcript rebuilds by the new leaf
 *  ② fork keeps the original branch, bounds the new branch with a
 *     branch_summary, and the two branches cannot see each other's entries
 *  ③ exported JSONL replays losslessly via fromJsonl/parseSessionImport
 *     (entry count / leaf / title); bad JSONL fails structured and the
 *     current session object is not mutated
 *  ④ (UI container placement is covered in the .tsx sibling test)
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SessionManager } from "../src/session/manager.ts";
import {
  downloadSessionExport,
  forkSessionAt,
  navigateSessionTo,
  parseSessionImport,
  serializeSessionExport,
  sessionExportFilename,
} from "../src/session/sessionActions.ts";

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }], timestamp: "2026-12-06T00:00:00.000Z" };
}
function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: "2026-12-06T00:00:00.000Z" };
}

function scenario(header?: Record<string, unknown>) {
  const manager = SessionManager.inMemory({
    systemPrompt: "SYS",
    ...(header ? { header } : {}),
  });
  const e1 = manager.appendMessage(user("u1-第一问"));
  const e2 = manager.appendMessage(assistant("a1-第一答"));
  const e3 = manager.appendMessage(user("u2-第二问"));
  const e4 = manager.appendMessage(assistant("a2-第二答"));
  return { manager, e1, e2, e3, e4 };
}

function transcriptText(manager: SessionManager): string {
  return manager
    .transcript()
    .map((message) => (Array.isArray(message.content) ? message.content.map((b) => (b as { text?: string }).text ?? "").join("") : String(message.content ?? "")))
    .join("\n");
}

// ① navigate: leaf moves, transcript is the new leaf's prefix
test("Q6-1 navigateSessionTo moves leaf and transcript rebuilds by new leaf", () => {
  const { manager, e2, e4 } = scenario();
  const result = navigateSessionTo(manager, e2.id);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.fromLeafId, e4.id);
    assert.equal(result.toEntryId, e2.id);
  }
  assert.equal(manager.leafId, e2.id);
  const text = transcriptText(manager);
  assert.match(text, /u1-第一问/);
  assert.match(text, /a1-第一答/);
  assert.doesNotMatch(text, /第二问/);
  assert.doesNotMatch(text, /第二答/);
});

test("Q6-1b navigate to unknown entry is structured and does not move the leaf", () => {
  const { manager, e4 } = scenario();
  const result = navigateSessionTo(manager, "no-such-entry");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "UNKNOWN_ENTRY");
  assert.equal(manager.leafId, e4.id);
});

// ② fork: boundary summary, original branch retained, branches mutually invisible
test("Q6-2 forkSessionAt bounds new branch with branch_summary; branches isolated", () => {
  const { manager, e1, e2, e3, e4 } = scenario();
  const entriesBefore = manager.entries.length;
  const result = forkSessionAt(manager, e2.id);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entry.type, "branch_summary");
  assert.equal(result.entry.parentId, e2.id);
  assert.equal(result.entry.fromId, e4.id);
  assert.equal(manager.leafId, result.entry.id);
  // Original branch entries are retained in the flat JSONL.
  assert.equal(manager.entries.length, entriesBefore + 1);
  assert.ok(manager.entries.some((entry) => entry.id === e4.id));

  const e5 = manager.appendMessage(user("u3-新分支问"));
  assert.equal(e5.parentId, result.entry.id);
  // Branch isolation is at entry level: the new branch's path contains the
  // shared prefix + summary boundary + its own entry — never e3/e4. (The
  // summary *text* intentionally quotes the abandoned turns; that is what
  // a branch summary is for.)
  assert.deepEqual(
    manager.activeBranch().map((entry) => entry.id),
    [e1.id, e2.id, result.entry.id, e5.id],
  );
  const newBranchMessageTexts = manager
    .activeBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => (entry.type === "message" ? JSON.stringify(entry.message.content) : ""))
    .join("\n");
  assert.match(newBranchMessageTexts, /u3-新分支问/);
  assert.match(newBranchMessageTexts, /第一答/);
  assert.doesNotMatch(newBranchMessageTexts, /第二问/);
  assert.doesNotMatch(newBranchMessageTexts, /第二答/);
  assert.match(transcriptText(manager), /分支摘要/);

  // Back on the original branch: the new branch's later entry is invisible.
  const back = navigateSessionTo(manager, e4.id);
  assert.equal(back.ok, true);
  assert.deepEqual(
    manager.activeBranch().map((entry) => entry.id),
    [e1.id, e2.id, e3.id, e4.id],
  );
  const oldBranchText = transcriptText(manager);
  assert.match(oldBranchText, /第二答/);
  assert.doesNotMatch(oldBranchText, /新分支问/);
});

test("Q6-2b fork at the current leaf is a structured no-op error", () => {
  const { manager, e4 } = scenario();
  const entriesBefore = manager.entries.length;
  const result = forkSessionAt(manager, e4.id);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "NO_ABANDONED_BRANCH");
  assert.equal(manager.entries.length, entriesBefore);
  assert.equal(manager.leafId, e4.id);
});

// ③ export/import round-trip: entries / leaf / title lossless, incl. mid-tree leaf
test("Q6-3 export replays via fromJsonl and parseSessionImport with same leaf/title", () => {
  const { manager, e2 } = scenario({ opencodeSessionId: "sess-q6-1234" });
  navigateSessionTo(manager, e2.id); // leaf is NOT the last entry now
  const exported = serializeSessionExport(manager, { title: "测试会话标题" });

  const headerLine = JSON.parse(exported.split("\n")[0]) as Record<string, unknown>;
  assert.equal(headerLine.opencodeSessionId, "sess-q6-1234");
  assert.equal(headerLine.title, "测试会话标题");
  assert.equal(headerLine.leafId, e2.id);

  const viaFromJsonl = SessionManager.fromJsonl(exported, "SYS");
  assert.equal(viaFromJsonl.entries.length, manager.entries.length);
  assert.equal(viaFromJsonl.leafId, e2.id);
  assert.equal(viaFromJsonl.header?.opencodeSessionId, "sess-q6-1234");
  assert.equal(viaFromJsonl.header?.title, "测试会话标题");
  assert.equal(transcriptText(viaFromJsonl), transcriptText(manager));

  const parsed = parseSessionImport(exported, "SYS");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.entries, manager.entries.length);
  assert.equal(parsed.leafId, e2.id);
  assert.equal(parsed.title, "测试会话标题");
  assert.equal(parsed.sessionId, "sess-q6-1234");
  // Stored header must not retain the transport leafId (no stale re-emission).
  assert.equal(parsed.manager.header?.leafId, undefined);

  // After a further navigate, a fresh export carries the NEW leaf, not the old one.
  navigateSessionTo(parsed.manager, parsed.manager.entries[0].id);
  const reexported = serializeSessionExport(parsed.manager);
  const reHeader = JSON.parse(reexported.split("\n")[0]) as Record<string, unknown>;
  assert.equal(reHeader.leafId, parsed.manager.leafId);
  assert.equal(reHeader.leafId, parsed.manager.entries[0].id);
});

test("Q6-3b clone preserves a mid-tree leaf and is deep-independent", () => {
  const { manager, e2, e4 } = scenario({ opencodeSessionId: "clone-q6" });
  navigateSessionTo(manager, e2.id);
  const copy = manager.clone();
  assert.equal(copy.leafId, e2.id);
  assert.equal(copy.entries.length, manager.entries.length);
  assert.deepEqual(
    copy.entries.map((entry) => entry.id),
    manager.entries.map((entry) => entry.id),
  );
  copy.appendMessage(user("只在副本里出现"));
  assert.equal(manager.entries.length, 4);
  assert.equal(manager.leafId, e2.id);
  assert.ok(manager.entries.some((entry) => entry.id === e4.id));
});

test("Q6-3c legacy headerless toJsonl still replays with last-entry leaf", () => {
  const { manager, e4 } = scenario();
  const restored = SessionManager.fromJsonl(manager.toJsonl(), "SYS");
  assert.equal(restored.leafId, e4.id);
  assert.equal(restored.header, undefined);
});

// ③ bad imports: structured errors, current session untouched
function expectImportError(jsonl: string, code: string) {
  const { manager, e4 } = scenario();
  const leafBefore = manager.leafId;
  const entriesBefore = manager.entries.length;
  const result = parseSessionImport(jsonl, "SYS");
  assert.equal(result.ok, false, `expected failure ${code}`);
  if (result.ok) return;
  assert.equal(result.error.code, code);
  assert.ok(result.error.message.length > 0);
  // The pre-existing session object is untouched by a failed import.
  assert.equal(manager.leafId, leafBefore);
  assert.equal(manager.leafId, e4.id);
  assert.equal(manager.entries.length, entriesBefore);
  return result.error;
}

test("Q6-3d bad JSONL variants fail structured", () => {
  const { manager, e1 } = scenario();
  const good = serializeSessionExport(manager, { title: "x" });
  const lines = good.trim().split("\n");

  expectImportError("", "EMPTY");
  expectImportError(`${lines[0]}\n`, "EMPTY");
  expectImportError([lines[0], "{不是JSON", ...lines.slice(2)].join("\n"), "INVALID_JSON");
  expectImportError([lines[0], JSON.stringify({ type: "bogus_type", id: "z1", parentId: null }), ...lines.slice(1)].join("\n"), "UNKNOWN_ENTRY_TYPE");
  expectImportError([lines[0], JSON.stringify({ type: "message", parentId: null, message: { role: "user", content: [] } })].join("\n"), "MISSING_ENTRY_ID");
  expectImportError(
    [lines[0], lines[1], lines[1]].join("\n"),
    "DUPLICATE_ENTRY_ID",
  );
  const orphan = JSON.stringify({ type: "message", id: "orphan1", parentId: "不存在的父", timestamp: 0, message: { role: "user", content: [{ type: "text", text: "x" }] } });
  expectImportError([lines[0], orphan].join("\n"), "UNKNOWN_PARENT");
  const badLeafHeader = JSON.stringify({ opencodeSessionId: "s1", leafId: "没有这个条目" });
  expectImportError([badLeafHeader, lines[1]].join("\n"), "UNKNOWN_LEAF");
  const noMessage = JSON.stringify({ type: "message", id: "nm1", parentId: null, timestamp: 0 });
  expectImportError([lines[0], noMessage].join("\n"), "INVALID_LINE");
  const typelessSecond = JSON.stringify({ hello: "world" });
  expectImportError([lines[1], typelessSecond].join("\n"), "INVALID_LINE");
  // Sanity: the untouched good export still parses and starts at e1.
  const ok = parseSessionImport(good, "SYS");
  assert.equal(ok.ok, true);
  assert.ok(e1.id.length > 0);
});

test("Q6-3e Pi-style session header first line is accepted", () => {
  const { manager } = scenario();
  const entryLines = manager.entries.map((entry) => JSON.stringify(entry));
  const piHeader = JSON.stringify({ type: "session", id: "pi-session-9", timestamp: "2026-12-06T00:00:00.000Z", cwd: "/home/user/project" });
  const parsed = parseSessionImport([piHeader, ...entryLines].join("\n"), "SYS");
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.sessionId, "pi-session-9");
});

// filename + download environment guard
test("Q6-4 export filename sanitises titles and falls back to session id", () => {
  const { manager } = scenario({ opencodeSessionId: "abcdef123456" });
  assert.equal(sessionExportFilename(manager, "a/b:c 标题*测试?"), "a-b-c-标题-测试.jsonl");
  assert.equal(sessionExportFilename(manager), "one-agent-session-abcdef12.jsonl");
  const bare = SessionManager.inMemory();
  assert.equal(sessionExportFilename(bare), "one-agent-session-new.jsonl");
});

test("Q6-4b download in a document-less environment is structured unavailable", () => {
  const { manager } = scenario({ opencodeSessionId: "dl-q6" });
  const result = downloadSessionExport(manager, { title: "下载测试" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "DOWNLOAD_UNAVAILABLE");
    assert.equal(result.filename, "下载测试.jsonl");
  }
});
