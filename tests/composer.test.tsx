import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { Composer, loadComposerQueue, saveComposerQueue } from "../src/ui/Composer.tsx";
import { AgentQueues } from "../src/agent/queues.ts";

function textMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
}

test("Composer renders queued chips, steering toggle, and abort while running", () => {
  const queues = new AgentQueues<AgentMessage>();
  queues.steer(textMessage("change direction"));
  queues.followUp(textMessage("then write tests"));

  const html = renderToStaticMarkup(
    <Composer
      queues={queues}
      isRunning
      storageKey={false}
      onSend={() => {}}
      onAbort={() => {}}
    />,
  );

  assert.match(html, /data-testid="composer-queue"/);
  assert.match(html, /change direction/);
  assert.match(html, /then write tests/);
  assert.match(html, /Steer now/);
  assert.match(html, /Follow-up after finish/);
  assert.match(html, /data-testid="composer-abort"/);
  assert.match(html, /1 steering · 1 follow-up/);
});

test("Composer renders a plain send composer when idle", () => {
  const queues = new AgentQueues<AgentMessage>();
  const html = renderToStaticMarkup(
    <Composer queues={queues} isRunning={false} storageKey={false} onSend={() => {}} />,
  );
  assert.equal(html.includes("composer-abort"), false);
  assert.match(html, />Send</);
});

test("IndexedDB persistence degrades to a no-op without indexedDB", async () => {
  assert.deepEqual(await loadComposerQueue("test"), []);
  await saveComposerQueue([], "test");
  assert.deepEqual(await loadComposerQueue("test"), []);
});