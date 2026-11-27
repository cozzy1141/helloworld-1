import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPACTION_SUMMARY_PROMPT,
  TOOL_RESULT_MAX_CHARS,
  compactMessages,
  findMessageCut,
  formatFileOperations,
  mergeSplitSummaries,
  serializeConversation,
} from "../src/compaction/summarize.ts";
import {
  createCompactionEntry,
  findCutPoint,
  rebuildTranscript,
  type CompactionEntry,
  type MessageEntry,
  type SessionEntry,
  type TranscriptMessage,
} from "../src/compaction/entries.ts";

function user(text: string): TranscriptMessage {
  return { role: "user", content: text, timestamp: 0 };
}

function assistant(text: string): TranscriptMessage {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: 0 };
}

function toolCall(id: string): TranscriptMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "read", arguments: { path: "a.txt" } }],
    timestamp: 0,
  };
}

function toolResult(id: string, text: string): TranscriptMessage {
  return { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], timestamp: 0 };
}

function entry(id: string, parentId: string | null, message: TranscriptMessage): MessageEntry {
  return { id, parentId, timestamp: 0, type: "message", message };
}

test("cut walk never starts the kept window with a tool result", () => {
  const messages = [
    user("read the file"),
    toolCall("c1"),
    toolResult("c1", "X".repeat(4000)),
    assistant("after the tool result"),
    user("next"),
    assistant("answer"),
  ];

  // The naive boundary lands on the assistant after the tool result; the old
  // walk stepped back onto the toolResult itself. Assert the span stays whole.
  const cut = findMessageCut(messages, 30);
  assert.notEqual(cut.keep[0]?.role, "toolResult");
  for (let i = 0; i < cut.keep.length; i++) {
    if (cut.keep[i].role !== "toolResult") continue;
    const hasIssuingCall = cut.keep
      .slice(0, i)
      .some(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "toolCall"),
      );
    assert.equal(hasIssuingCall, true, "kept tool result must keep its tool call");
  }
});

test("session-entry cut points exclude tool results", () => {
  const entries: SessionEntry[] = [
    entry("u1", null, user("read it")),
    entry("a1", "u1", toolCall("c1")),
    entry("r1", "a1", toolResult("c1", "Y".repeat(4000))),
    entry("a2", "r1", assistant("done")),
    entry("u2", "a2", user("next")),
    entry("a3", "u2", assistant("answer")),
  ];
  const cut = findCutPoint(entries, 0, entries.length, 30);
  assert.notEqual(entries[cut.firstKeptEntryIndex]?.type === "message" ? (entries[cut.firstKeptEntryIndex] as MessageEntry).message.role : undefined, "toolResult");
});

test("split user-message span produces two summaries merged", async () => {
  const messages = [
    user("first task"),
    assistant("first done"),
    user("LONG TASK: keep the API stable and never break contracts"),
    toolCall("c1"),
    toolResult("c1", "Z".repeat(3000)),
    assistant("implemented"),
    user("now add tests"),
    assistant("tests added"),
  ];
  const prompts: string[] = [];
  const generate = async (request: { promptText: string }) => {
    prompts.push(request.promptText);
    return {
      text: prompts.length === 1 ? "HISTORY_SUMMARY" : "PREFIX_SUMMARY",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
    };
  };

  const result = await compactMessages(messages, {
    settings: {
      enabled: true,
      reserveTokens: 100,
      keepRecentTokens: 30,
      mask: { enabled: false, keepRecentToolResults: 0, minBytes: 99999, previewChars: 80 },
      summarize: { enabled: true },
    },
    generate,
    maxOutputTokens: 512,
  });

  assert.equal(result.isSplitTurn, true);
  assert.equal(prompts.length, 2);
  assert.match(result.summary, /HISTORY_SUMMARY/);
  assert.match(result.summary, /PREFIX_SUMMARY/);
  assert.match(result.summary, /\*\*Turn Context \(split turn\):\*\*/);
  assert.ok(
    result.summary.startsWith(mergeSplitSummaries("HISTORY_SUMMARY", "PREFIX_SUMMARY")),
    "split summaries must be merged before file lists are appended",
  );
});

test("summary prompt carries Pi sections including Critical Context", () => {
  for (const section of [
    "## Goal",
    "## Constraints & Preferences",
    "## Progress",
    "### Done",
    "### In Progress",
    "### Blocked",
    "## Key Decisions",
    "## Next Steps",
    "## Critical Context",
  ]) {
    assert.ok(COMPACTION_SUMMARY_PROMPT.includes(section), `missing ${section}`);
  }
});

test("serialization truncates tool results and omits thinking", () => {
  const long = "q".repeat(TOOL_RESULT_MAX_CHARS + 500);
  const text = serializeConversation([
    user("hello"),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "SECRET_THOUGHT" },
        { type: "text", text: "visible answer" },
      ],
      timestamp: 0,
    },
    toolResult("c1", long),
  ]);
  assert.match(text, /\[User\]: hello/);
  assert.match(text, /visible answer/);
  assert.equal(text.includes("SECRET_THOUGHT"), false);
  assert.equal(text.includes("q".repeat(TOOL_RESULT_MAX_CHARS + 1)), false);
  assert.match(text, /\[Tool result\]/);
});

test("file operations render read/modified tags", () => {
  const rendered = formatFileOperations(["a.ts", "b.ts"], ["c.ts"]);
  assert.match(rendered, /<read-files>\na\.ts\nb\.ts\n<\/read-files>/);
  assert.match(rendered, /<modified-files>\nc\.ts\n<\/modified-files>/);
});

test("rebuild projects system + summary + kept tail only", () => {
  const entries: SessionEntry[] = [
    entry("u1", null, user("FACT_ONLY_IN_SUMMARY=blue-orchid")),
    entry("a1", "u1", assistant("noted")),
    entry("u2", "a1", user("tail question")),
    entry("a2", "u2", assistant("tail answer")),
  ];
  const compaction: CompactionEntry = createCompactionEntry({
    id: "cmp1",
    parentId: "a2",
    summary: "Goal: remember FACT_ONLY_IN_SUMMARY=blue-orchid",
    firstKeptEntryId: "u2",
    tokensBefore: 999,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    details: { readFiles: [], modifiedFiles: [] },
  });
  const rebuilt = rebuildTranscript({
    systemPrompt: "SYSTEM",
    entries: [...entries, compaction],
    compaction,
  });
  assert.equal(rebuilt.messages[0].role, "system");
  assert.equal(rebuilt.messages[1].role, "user");
  assert.match(String(rebuilt.messages[1].content), /blue-orchid/);
  assert.equal(rebuilt.messages.some((message) => String(message.content).includes("FACT_ONLY_IN_SUMMARY=blue-orchid") && message !== rebuilt.messages[1]), false);
  assert.deepEqual(
    rebuilt.messages.slice(2).map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(rebuilt.firstKeptEntryId, "u2");
});