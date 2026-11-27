import test from "node:test";
import assert from "node:assert/strict";

import {
  CODE_PROXY_ENDPOINT,
  CodeHostBlockedError,
  CodeNetworkClient,
  DEFAULT_CODE_ALLOWLIST,
  isCodeHostAllowed,
  sanitizeEnv,
  sanitizeHeaders,
} from "../src/execution/fetch.ts";

function capture() {
  const calls: Array<{ url: string; init: any }> = [];
  const impl = (async (input: any, init: any) => {
    calls.push({ url: String(input), init });
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("default allowlist mirrors the Worker code hosts", () => {
  assert.deepEqual([...DEFAULT_CODE_ALLOWLIST].sort(), [
    "api.github.com",
    "cdn.jsdelivr.net",
    "models.dev",
    "raw.githubusercontent.com",
    "registry.npmjs.org",
  ].sort());
  assert.equal(isCodeHostAllowed("registry.npmjs.org"), true);
  assert.equal(isCodeHostAllowed("evil.example"), false);
});

test("code fetches always go through the Worker proxy, never direct", async () => {
  const { impl, calls } = capture();
  const client = new CodeNetworkClient({
    origin: "http://worker.local",
    fetchImpl: impl,
    sessionId: "sess-9",
  });

  const res = await client.fetch("https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz", {
    headers: { authorization: "Bearer SECRET", cookie: "sid=1", accept: "application/json" },
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "http://worker.local/api/code/registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
  );
  assert.equal(calls[0].url.startsWith("https://registry.npmjs.org"), false, "must not hit the code host directly");

  const headers = calls[0].init.headers as Headers;
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("x-oa-session"), "sess-9");
  assert.equal(calls[0].init.credentials, "omit");
});

test("non-allowlisted host is blocked with an error naming the allowlist", async () => {
  const { impl } = capture();
  const client = new CodeNetworkClient({ origin: "http://worker.local", fetchImpl: impl });
  await assert.rejects(
    () => client.fetch("https://evil.example/steal"),
    (error: unknown) => {
      assert.ok(error instanceof CodeHostBlockedError);
      assert.equal(error.code, "CODE_HOST_NOT_ALLOWED");
      assert.ok(error.message.includes("registry.npmjs.org"));
      assert.ok(error.message.includes("cdn.jsdelivr.net"));
      return true;
    },
  );
});

test("npm/pip registry helpers point at the proxy", () => {
  const client = new CodeNetworkClient({ origin: "http://worker.local" });
  assert.equal(client.npmRegistryUrl(), `http://worker.local${CODE_PROXY_ENDPOINT}/registry.npmjs.org/`);
  assert.equal(client.pipIndexUrl(), `http://worker.local${CODE_PROXY_ENDPOINT}/pypi.org/simple`);
  // pip host is intentionally not in the default allowlist: enabling it is a data change.
  assert.equal(client.isAllowed("pypi.org"), false);
});

test("secrets are scrubbed from headers and code env", () => {
  const headers = sanitizeHeaders({
    authorization: "Bearer x",
    cookie: "a=b",
    "x-api-key": "k",
    "x-secret-token": "t",
    accept: "text/plain",
    "user-agent": "ua",
  });
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("x-api-key"), null);
  assert.equal(headers.get("x-secret-token"), null);
  assert.equal(headers.get("accept"), "text/plain");

  const env = sanitizeEnv({
    PATH: "/usr/bin",
    HOME: "/home/user",
    OPENAI_API_KEY: "sk-xxx",
    ANTHROPIC_TOKEN: "t",
    GITHUB_TOKEN: "ghp_xxx",
    DB_PASSWORD: "pw",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("model catalog refresh is funneled through the proxy too", async () => {
  const { impl, calls } = capture();
  const client = new CodeNetworkClient({ origin: "http://worker.local", fetchImpl: impl });
  await client.refreshModelCatalog();
  assert.equal(calls[0].url, "http://worker.local/api/code/models.dev/api.json");
});