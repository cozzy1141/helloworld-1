/**
 * OA logs ingest: a client-supplied parentSpanId must survive normalization.
 *
 * The trace endpoint builds span trees from `parent_span_id`; dropping it at
 * ingest makes every ingested event look like a root span. This pins the
 * field end to end through `handleLogsApi` with a recording D1 mock.
 */

import test from "node:test";
import assert from "node:assert/strict";

// @ts-ignore the main Worker is plain JS without bundled types.
import { handleLogsApi } from "../src/log-api.js";

test("logs ingest preserves parentSpanId in the D1 insert", async () => {
  const bound: unknown[][] = [];
  const DB = {
    prepare(_sql: string) {
      return {
        bind(...values: unknown[]) {
          bound.push(values);
          return { async run() {} };
        },
      };
    },
    async batch(_stmts: unknown[]) {
      return [];
    },
  };
  const request = new Request("http://worker.local/api/logs/ingest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      events: [
        {
          level: "info",
          kind: "client",
          msg: "child span",
          traceId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
          spanId: "00000002",
          parentSpanId: "00000001",
        },
      ],
    }),
  });

  const res = await handleLogsApi(request, { DB, LOG_ENV: "test" }, {}, undefined);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; written: number };
  assert.equal(body.ok, true);
  assert.equal(body.written, 1);
  assert.equal(bound.length, 1);
  assert.ok(bound[0].includes("00000001"), "parent_span_id must be written");
  assert.ok(bound[0].includes("00000002"), "span_id must be written");
});
