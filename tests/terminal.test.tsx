import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import {
  Terminal,
  TerminalBuffer,
  formatTerminalLines,
  runCommandWithApproval,
  runStreamingToBuffer,
  type TerminalChunk,
} from "../src/ui/Terminal.tsx";
import { ApprovalController } from "../src/ui/Approval.tsx";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("TerminalBuffer accumulates lines and notifies subscribers", () => {
  const buffer = new TerminalBuffer();
  const sizes: number[] = [];
  const unsubscribe = buffer.subscribe(() => sizes.push(buffer.snapshot().length));
  buffer.append("stdout", "line one\nline two");
  buffer.pushLine("system", "note");
  assert.equal(buffer.snapshot().length, 3);
  assert.deepEqual(sizes, [2, 3]);
  assert.equal(buffer.text(), "line one\nline two\nnote");
  unsubscribe();
  buffer.clear();
  assert.equal(buffer.snapshot().length, 0);
});

test("acceptance #4 — terminal shows live test output as it streams", async () => {
  const buffer = new TerminalBuffer();
  const observed: string[][] = [];
  buffer.subscribe(() => observed.push(buffer.snapshot().map((line) => line.text)));

  async function* source(): AsyncGenerator<TerminalChunk> {
    yield { stream: "stdout", chunk: "running tests…" };
    yield { stream: "stdout", chunk: "ok 1 - sumRange" };
    yield { stream: "stderr", chunk: "not ok 2 - takeFirst" };
    yield { stream: "system", chunk: "exit 1" };
  }

  await runStreamingToBuffer(source(), buffer);
  const final = buffer.snapshot();
  assert.equal(final.length, 4);
  assert.equal(final[0].text, "running tests…");
  assert.equal(final[2].stream, "stderr");
  // We saw intermediate growth, not a single final batch.
  assert.ok(observed.length >= 4);
  assert.ok(observed.some((snapshot) => snapshot.length === 1));
  assert.deepEqual(observed[observed.length - 1], final.map((line) => line.text));
});

test("read-only history formats without the command prefix", () => {
  const buffer = new TerminalBuffer();
  buffer.pushLine("command", "$ ls");
  buffer.append("stdout", "a.txt b.txt");
  assert.equal(formatTerminalLines(buffer.snapshot()), "$ ls\na.txt b.txt");
});

test("approval #2 — a typed command is not run until approved", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  let ran: string | null = null;
  const run = (command: string) => {
    ran = command;
  };

  const pending = runCommandWithApproval(controller, "node --test", run);
  await flush();
  assert.equal(ran, null);
  assert.equal(controller.pendingRequests()[0].kind, "command");
  controller.resolve(controller.pendingRequests()[0].id, "approve");
  assert.equal(await pending, true);
  assert.equal(ran, "node --test");
});

test("rejected command is skipped", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  let ran = false;
  const pending = runCommandWithApproval(controller, "rm -rf /", () => {
    ran = true;
  });
  await flush();
  controller.resolve(controller.pendingRequests()[0].id, "reject");
  assert.equal(await pending, false);
  assert.equal(ran, false);
});

test("Terminal renders history and an approval-gated input", () => {
  const buffer = new TerminalBuffer();
  buffer.pushLine("command", "$ npm test");
  buffer.append("stdout", "ok 1 - a\nok 2 - b");
  const html = renderToStaticMarkup(<Terminal buffer={buffer} approval={new ApprovalController()} />);
  assert.match(html, /data-testid="terminal"/);
  assert.match(html, /data-testid="terminal-history"/);
  const lineCount = (html.match(/data-testid="terminal-line"/g) ?? []).length;
  assert.equal(lineCount, 3);
  assert.match(html, /data-testid="terminal-input"/);
  assert.match(html, /data-testid="terminal-run"/);
  assert.match(html, /ok 1 - a/);
});