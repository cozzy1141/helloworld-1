import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSnapshot } from "../scripts/vendor-models-dev.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/vendor-models-dev.mjs");

test("committed snapshot passes the vendoring --check guard", () => {
  const out = execFileSync(process.execPath, [SCRIPT, "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, /CHECK OK: models=\d+ providers=5/);
});

test("buildSnapshot drops zero-cost placeholders and stamps provenance", () => {
  const api = {
    anthropic: {
      name: "Anthropic",
      models: {
        paid: {
          id: "paid",
          name: "Paid",
          limit: { context: 200000, output: 64000 },
          tool_call: true,
          reasoning: true,
          modalities: { input: ["text", "image"] },
          cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        },
        free: {
          id: "free",
          name: "Free Placeholder",
          limit: { context: 1000, output: 100 },
          cost: { input: 0, output: 0 },
        },
        nocost: {
          id: "nocost",
          name: "No Cost",
          limit: { context: 8192, output: 1024 },
        },
      },
    },
  };

  const { snapshot, stats } = buildSnapshot(api, {
    providers: ["anthropic"],
    now: "2026-11-26T00:00:00Z",
  });

  assert.equal(stats.excludedZeroCost, 1);
  assert.equal(stats.modelCount, 2);
  assert.equal(snapshot.providers.anthropic.models.free, undefined);
  const paid = snapshot.providers.anthropic.models.paid;
  assert.deepEqual(paid.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  assert.equal(paid.costSource, "models.dev");
  assert.equal(paid.asOf, "2026-11-26");
  assert.equal(paid.vision, true);
  assert.equal(snapshot.providers.anthropic.models.nocost.cost, undefined);
});

test("buildSnapshot restricts to the requested providers unless --all", () => {
  const api = {
    anthropic: { name: "Anthropic", models: { a: { id: "a", name: "A", cost: { input: 1, output: 2 } } } },
    openai: { name: "OpenAI", models: { b: { id: "b", name: "B", cost: { input: 1, output: 2 } } } },
  };
  const curated = buildSnapshot(api, { providers: ["openai"], now: "2026-11-26T00:00:00Z" });
  assert.deepEqual(Object.keys(curated.snapshot.providers), ["openai"]);
  const all = buildSnapshot(api, { all: true, providers: [], now: "2026-11-26T00:00:00Z" });
  assert.deepEqual(Object.keys(all.snapshot.providers).sort(), ["anthropic", "openai"]);
});