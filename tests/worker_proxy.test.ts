import test from "node:test";
import assert from "node:assert/strict";

import {
  AllowlistError,
  DEFAULT_CODE_ALLOWLIST,
  SsrfError,
  loadAllowlist,
  parseAllowlistConfig,
  validateProxyTarget,
} from "../worker/src/allowlist.ts";
import {
  ResponseTooLargeError,
  SessionRateLimiter,
  readBodyWithLimit,
} from "../worker/src/ratelimit.ts";
import { extractTargetUrl, handleCodeProxy } from "../worker/src/proxy.ts";

const WORKER = "http://worker.local";

test("default allowlist contains the five code hosts", () => {
  for (const host of [
    "registry.npmjs.org",
    "cdn.jsdelivr.net",
    "raw.githubusercontent.com",
    "api.github.com",
    "models.dev",
  ]) {
    assert.ok(DEFAULT_CODE_ALLOWLIST.includes(host), `missing ${host}`);
  }
});

test("SSRF guards reject private, loopback and metadata targets", () => {
  for (const target of [
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/x",
    "https://192.168.1.1/x",
    "https://172.16.0.1/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://[::1]/x",
    "https://[fc00::1]/x",
  ]) {
    assert.throws(
      () => validateProxyTarget(target, DEFAULT_CODE_ALLOWLIST),
      (error: unknown) => error instanceof SsrfError,
      target,
    );
  }
});

test("non-allowlisted hosts are rejected and the message names the allowlist", () => {
  assert.throws(
    () => validateProxyTarget("https://evil.example/x", DEFAULT_CODE_ALLOWLIST),
    (error: unknown) => {
      assert.ok(error instanceof AllowlistError);
      assert.ok(error.message.includes("registry.npmjs.org"));
      assert.ok(error.message.includes("cdn.jsdelivr.net"));
      return true;
    },
  );
  // http (non-TLS) is rejected outright.
  assert.throws(() => validateProxyTarget("http://registry.npmjs.org/x", DEFAULT_CODE_ALLOWLIST));
  assert.ok(validateProxyTarget("https://models.dev/api.json", DEFAULT_CODE_ALLOWLIST));
});

test("allowlist is data: env/KV overrides take effect without a rebuild", async () => {
  assert.deepEqual(parseAllowlistConfig("example.com, cdn.jsdelivr.net"), ["example.com", "cdn.jsdelivr.net"]);
  assert.equal(validateProxyTarget("https://example.com/x", ["example.com"]) instanceof URL, true);

  const kv = {
    async get(key: string) {
      return key === "CODE_ALLOWLIST" ? JSON.stringify(["kv.example"]) : null;
    },
  };
  const fromKv = await loadAllowlist({ kv, env: "env.example" });
  assert.deepEqual(fromKv.allowlist, ["kv.example"]);
  assert.equal(fromKv.origin, "kv");

  const fromEnv = await loadAllowlist({ env: "env.example" });
  assert.deepEqual(fromEnv.allowlist, ["env.example"]);
  assert.equal(fromEnv.origin, "env");
});

test("token bucket rate-limits per session deterministically", () => {
  let now = 0;
  const limiter = new SessionRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
  assert.equal(limiter.take("s", 1, now).allowed, true);
  assert.equal(limiter.take("s", 1, now).allowed, true);
  const denied = limiter.take("s", 1, now);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 1000);
  now += 1000;
  assert.equal(limiter.take("s", 1, now).allowed, true);
  // Other sessions have independent buckets.
  assert.equal(limiter.take("other", 1, now).allowed, true);
});

test("readBodyWithLimit throws once the cap is exceeded", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.close();
    },
  });
  await assert.rejects(() => readBodyWithLimit(body, 5), (e: unknown) => e instanceof ResponseTooLargeError);
});

function fakeFetch(response: Response | ((url: string) => Response)) {
  const calls: Array<{ url: string; init: any }> = [];
  const impl = (async (input: any, init: any) => {
    const url = String(input);
    calls.push({ url, init });
    return typeof response === "function" ? response(url) : response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("extractTargetUrl supports query and path forms", () => {
  assert.equal(
    extractTargetUrl(`${WORKER}/api/code?url=${encodeURIComponent("https://models.dev/api.json")}`),
    "https://models.dev/api.json",
  );
  assert.equal(
    extractTargetUrl(`${WORKER}/api/code/registry.npmjs.org/lodash?x=1`),
    "https://registry.npmjs.org/lodash?x=1",
  );
});

test("proxies an allowlisted host, strips credentials, and logs to D1", async () => {
  const { impl, calls } = fakeFetch(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  const inserted: Array<{ sql: string; values: unknown[] }> = [];
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          inserted.push({ sql, values });
          return { async run() {} };
        },
      };
    },
  };

  const request = new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://registry.npmjs.org/foo")}`, {
    headers: { authorization: "Bearer SECRET", cookie: "sid=1", accept: "application/json", "x-oa-session": "s1" },
  });
  const res = await handleCodeProxy(request, { DB }, { fetchImpl: impl });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-proxy"), "worker");
  assert.equal(await res.text(), '{"ok":true}');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://registry.npmjs.org/foo");
  const upstreamHeaders = calls[0].init.headers as Headers;
  assert.equal(upstreamHeaders.get("authorization"), null, "authorization must never reach code hosts");
  assert.equal(upstreamHeaders.get("cookie"), null);
  assert.equal(upstreamHeaders.get("accept"), "application/json");
  assert.equal(upstreamHeaders.get("accept-encoding"), "identity");

  await Promise.resolve();
  assert.equal(inserted.length, 1);
  assert.ok(inserted[0].sql.includes("INSERT INTO logs"));
  assert.ok(inserted[0].values.includes("code_proxy"));
});

test("non-allowlisted host returns 403 naming the allowlist", async () => {
  const { impl } = fakeFetch(new Response("nope"));
  const request = new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://evil.example/x")}`);
  const res = await handleCodeProxy(request, {}, { fetchImpl: impl });
  assert.equal(res.status, 403);
  const body = (await res.json()) as any;
  assert.equal(body.code, "CODE_HOST_NOT_ALLOWED");
  assert.ok(Array.isArray(body.allowlist) && body.allowlist.includes("registry.npmjs.org"));
});

test("SSRF target returns 403 SSRF_BLOCKED", async () => {
  const { impl } = fakeFetch(new Response("nope"));
  const request = new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://169.254.169.254/latest")}`);
  const res = await handleCodeProxy(request, {}, { fetchImpl: impl });
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as any).code, "SSRF_BLOCKED");
});

test("rate limit returns 429 with Retry-After", async () => {
  const { impl } = fakeFetch(new Response("ok"));
  const limiter = new SessionRateLimiter({ capacity: 1, refillPerSecond: 0 }, () => 0);
  const make = () =>
    new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://models.dev/api.json")}`, {
      headers: { "x-oa-session": "same" },
    });
  const first = await handleCodeProxy(make(), {}, { fetchImpl: impl, limiter });
  assert.equal(first.status, 200);
  const second = await handleCodeProxy(make(), {}, { fetchImpl: impl, limiter });
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
});

test("response size cap returns 413", async () => {
  const big = new Uint8Array(64).fill(65);
  const { impl } = fakeFetch(new Response(big, { status: 200, headers: { "content-length": "64" } }));
  const limiter = new SessionRateLimiter({ capacity: 10, refillPerSecond: 10, maxResponseBytes: 8 });
  const request = new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://models.dev/api.json")}`);
  const res = await handleCodeProxy(request, {}, { fetchImpl: impl, limiter });
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as any).code, "RESPONSE_TOO_LARGE");
});

test("redirects are re-validated and cannot escape the allowlist", async () => {
  const { impl, calls } = fakeFetch(
    new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
  );
  const request = new Request(`${WORKER}/api/code?url=${encodeURIComponent("https://registry.npmjs.org/x")}`);
  const res = await handleCodeProxy(request, {}, { fetchImpl: impl });
  assert.equal(res.status, 403);
  assert.equal(calls.length, 1, "must not follow the redirect to the disallowed host");
});

test("allowlist can be widened by env change (redeploy) with no client rebuild", async () => {
  const { impl } = fakeFetch(new Response("ok"));
  const target = encodeURIComponent("https://cdn.jsdelivr.net/npm/x");
  const narrow = await handleCodeProxy(
    new Request(`${WORKER}/api/code?url=${target}`),
    { CODE_ALLOWLIST: "registry.npmjs.org" },
    { fetchImpl: impl },
  );
  assert.equal(narrow.status, 403);
  const wide = await handleCodeProxy(
    new Request(`${WORKER}/api/code?url=${target}`),
    { CODE_ALLOWLIST: "registry.npmjs.org,cdn.jsdelivr.net" },
    { fetchImpl: impl },
  );
  assert.equal(wide.status, 200);
  assert.equal(wide.headers.get("x-oa-allowlist-origin"), "env");
});

test("_allowlist diagnostic exposes the active allowlist and origin", async () => {
  const res = await handleCodeProxy(
    new Request(`${WORKER}/api/code/_allowlist`),
    { CODE_ALLOWLIST: "example.com" },
    {},
  );
  const body = (await res.json()) as any;
  assert.deepEqual(body.allowlist, ["example.com"]);
  assert.equal(body.origin, "env");
});

test("OPTIONS preflight returns 204 with CORS", async () => {
  const res = await handleCodeProxy(new Request(`${WORKER}/api/code`, { method: "OPTIONS" }), {}, {});
  assert.equal(res.status, 204);
  assert.ok(res.headers.get("access-control-allow-methods")?.includes("GET"));
});