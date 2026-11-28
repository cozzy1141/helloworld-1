import test from "node:test";
import assert from "node:assert/strict";

import { createProxyFetch, OPENCODE_SESSION_HEADER } from "../src/providers/gateway-stream.ts";
import { createWave3Services } from "../src/app/wave3-app.tsx";
import { SessionManager } from "../src/session/manager.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function capture(envelopes: Array<Record<string, any>>): typeof globalThis.fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    envelopes.push(JSON.parse(String(init?.body)) as Record<string, any>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
}

test("proxy fetch sends the same x-opencode-session UUID on every request of one stream", async () => {
  const envelopes: Array<Record<string, any>> = [];
  const id = globalThis.crypto.randomUUID();
  const proxyFetch = createProxyFetch("/api/proxy", capture(envelopes), id);

  await proxyFetch("https://gateway.example/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test" },
    body: JSON.stringify({ model: "deepseek-flash" }),
  });
  await proxyFetch("https://gateway.example/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test" },
    body: JSON.stringify({ model: "deepseek-flash", retry: true }),
  });

  assert.equal(envelopes.length, 2);
  for (const envelope of envelopes) {
    assert.equal(envelope.headers[OPENCODE_SESSION_HEADER], id);
    assert.match(envelope.headers[OPENCODE_SESSION_HEADER], UUID);
    assert.equal(envelope.headers.authorization, "Bearer test");
  }
});

test("proxy fetch without a session id stays harmless for non-OpenCode upstreams", async () => {
  const envelopes: Array<Record<string, any>> = [];
  await createProxyFetch("/api/proxy", capture(envelopes))("https://other.example/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].headers[OPENCODE_SESSION_HEADER], undefined);
});

test("a new session gets a new UUID, written to the session JSONL header", async () => {
  const a = await createWave3Services();
  const b = await createWave3Services();
  a.ticker.stop();
  b.ticker.stop();

  assert.match(a.opencodeSessionId, UUID);
  assert.notEqual(a.opencodeSessionId, b.opencodeSessionId);
  assert.equal(a.manager.header?.opencodeSessionId, a.opencodeSessionId);

  // SessionManager.toJsonl() emits the session header as its first line; the
  // id travels with the session record instead of being regenerated per turn.
  const headerLine = a.manager.toJsonl().split("\n")[0];
  assert.equal(JSON.parse(headerLine).opencodeSessionId, a.opencodeSessionId);
  assert.equal(
    JSON.parse(b.manager.toJsonl().split("\n")[0]).opencodeSessionId,
    b.opencodeSessionId,
  );

  // The JSONL reader recognises typed headers (Pi session convention).
  const jsonl = `${JSON.stringify({ type: "session", opencodeSessionId: a.opencodeSessionId })}\n${a.manager.toJsonl().split("\n").slice(1).join("\n")}`;
  assert.equal(SessionManager.fromJsonl(jsonl, a.systemPrompt).header?.opencodeSessionId, a.opencodeSessionId);
});
