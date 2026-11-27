import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import {
  Approval,
  ApprovalController,
  approvalBeforeToolCall,
  matchPathPattern,
  wrapToolsWithApproval,
  inferApprovalTarget,
} from "../src/ui/Approval.tsx";
import type { Tool as ContractTool, ToolResult } from "../src/contracts/tool.ts";

function fakeTool(name: string, onRun: () => void, result?: ToolResult): ContractTool {
  return {
    name,
    label: name,
    description: name,
    paramsSchema: { type: "object" },
    async execute(): Promise<ToolResult> {
      onRun();
      return result ?? { content: [{ type: "text", text: "ok" }] };
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("matchPathPattern handles ** and * with path awareness", () => {
  assert.equal(matchPathPattern("**/docs/**", "repo/docs/readme.md"), true);
  assert.equal(matchPathPattern("src/**/*.ts", "src/a/b/c.ts"), true);
  assert.equal(matchPathPattern("src/*.ts", "src/a/b.ts"), false);
  assert.equal(matchPathPattern("npm test", "npm test"), true);
  assert.equal(matchPathPattern("npm *", "npm run build"), true);
});

test("ask mode keeps a request pending until resolved", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  const promise = controller.request({ kind: "write", target: "src/x.ts", toolName: "write_file" });
  assert.equal(controller.pendingRequests().length, 1);
  assert.equal(controller.snapshot().pending.length, 1);
  const id = controller.pendingRequests()[0].id;
  controller.resolve(id, "approve");
  assert.equal(await promise, true);
  assert.equal(controller.pendingRequests().length, 0);
  assert.equal(controller.history.length, 1);
  assert.equal(controller.history[0].decision, "approve");
});

test("auto mode allowlists matching targets without asking", async () => {
  const controller = new ApprovalController({ mode: "auto", autoApprove: ["**/docs/**"] });
  const allowed = await controller.request({ kind: "write", target: "repo/docs/a.md" });
  assert.equal(allowed, true);
  assert.equal(controller.pendingRequests().length, 0);

  const gated = controller.request({ kind: "write", target: "src/main.ts" });
  assert.equal(controller.pendingRequests().length, 1);
  controller.resolve(controller.pendingRequests()[0].id, "reject");
  assert.equal(await gated, false);
});

test("acceptance #2 — a shell tool does not run until approved", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  let ran = false;
  const [shell] = wrapToolsWithApproval([fakeTool("run_shell", () => { ran = true; })], controller);

  const pending = shell.execute("call-1", { command: "npm test" });
  await flush();
  assert.equal(ran, false, "must not run before approval");
  const request = controller.pendingRequests()[0];
  assert.equal(request.kind, "shell");
  assert.equal(request.target, "npm test");

  controller.resolve(request.id, "approve");
  const result = await pending;
  assert.equal(ran, true, "runs after approval");
  assert.equal(result.isError, undefined);
});

test("rejecting a tool yields an error result and never runs it", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  let ran = false;
  const [writer] = wrapToolsWithApproval([fakeTool("write_file", () => { ran = true; })], controller);
  const pending = writer.execute("call-2", { path: "src/a.ts" });
  await flush();
  controller.resolve(controller.pendingRequests()[0].id, "reject");
  const result = await pending;
  assert.equal(ran, false);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /拒绝/);
});

test("auto mode lets allowlisted writes through the wrapped tool immediately", async () => {
  const controller = new ApprovalController({ mode: "auto", autoApprove: ["docs/**"] });
  let ran = false;
  const [writer] = wrapToolsWithApproval([fakeTool("write_file", () => { ran = true; })], controller);
  const result = await writer.execute("call-3", { path: "docs/intro.md" });
  assert.equal(ran, true);
  assert.equal(result.isError, undefined);
  assert.equal(controller.pendingRequests().length, 0);
});

test("beforeToolCall hook blocks on reject and passes on approve", async () => {
  const controller = new ApprovalController({ mode: "ask" });
  const hook = approvalBeforeToolCall(controller);

  const blocked = hook({ toolCall: { name: "write_file" }, args: { path: "src/z.ts" } });
  await flush();
  controller.resolve(controller.pendingRequests()[0].id, "reject");
  const blockedResult = await blocked;
  assert.equal(blockedResult?.block, true);

  const allowed = hook({ toolCall: { name: "write_file" }, args: { path: "src/z.ts" } });
  await flush();
  controller.resolve(controller.pendingRequests()[0].id, "approve");
  assert.equal(await allowed, undefined);
});

test("inferApprovalTarget classifies shell vs write", () => {
  assert.equal(inferApprovalTarget("run_shell", { command: "ls" }).kind, "shell");
  assert.equal(inferApprovalTarget("write_file", { path: "a.ts" }).kind, "write");
});

test("Approval panel renders pending requests with approve/reject controls", () => {
  const controller = new ApprovalController({ mode: "ask" });
  void controller.request({ kind: "shell", target: "npm test", toolName: "run_shell" });
  const html = renderToStaticMarkup(<Approval controller={controller} />);
  assert.match(html, /data-testid="approval"/);
  assert.match(html, /data-testid="approval-item"/);
  assert.match(html, /npm test/);
  assert.match(html, /data-testid="approval-approve"/);
  assert.match(html, /data-testid="approval-reject"/);
});