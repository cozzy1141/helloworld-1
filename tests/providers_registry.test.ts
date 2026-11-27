import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ProviderRegistry, PROVIDER_FACTORIES, createProviderRegistry } from "../src/providers/registry.ts";

test("registers only subpath factories (never providers/all)", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/providers/registry.ts", import.meta.url)), "utf8");
  assert.equal(/(?:from|import)\s*\(?\s*["'][^"']*providers\/all/.test(source), false, "registry must not import providers/all");
  assert.ok(Object.keys(PROVIDER_FACTORIES).length >= 2);
  const reg = new ProviderRegistry({ enabled: ["anthropic", "openai"] });
  assert.deepEqual(reg.models.getProviders().map((p) => p.id).sort(), ["anthropic", "openai"]);
  assert.ok(reg.getModels("anthropic").length > 0);
  assert.ok(reg.getModels("openai").length > 0);
});

test("disabling a provider removes it from the live collection without rebuild", () => {
  const reg = createProviderRegistry({ enabled: ["anthropic", "openai", "google"] });
  assert.ok(reg.getModel("openai", "gpt-4.1"));

  assert.equal(reg.setEnabled("openai", false), true);
  assert.equal(reg.models.getProvider("openai"), undefined);
  assert.equal(reg.getModels("openai").length, 0);
  // Other providers are untouched by the removal.
  assert.ok(reg.getModels("anthropic").length > 0);

  assert.equal(reg.setEnabled("openai", true), true);
  assert.ok(reg.getModels("openai").length > 0);
});

test("setEnabledIds applies settings in one pass and ignores unknown ids", () => {
  const reg = createProviderRegistry({ enabled: ["anthropic"] });
  reg.setEnabledIds(["google", "not-a-provider"]);
  assert.deepEqual(reg.models.getProviders().map((p) => p.id), ["google"]);
  assert.equal(reg.setEnabled("not-a-provider", true), false);
});

test("status feeds the settings panel and notifies subscribers", () => {
  const reg = createProviderRegistry({ enabled: ["anthropic"] });
  const seen: string[][] = [];
  const off = reg.subscribe((status) => seen.push(status.filter((s) => s.enabled).map((s) => s.id)));
  reg.setEnabled("openai", true);
  off();
  reg.setEnabled("google", true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].sort(), ["anthropic", "openai"]);
  const openai = reg.status().find((s) => s.id === "openai");
  assert.equal(openai?.enabled, true);
  assert.ok((openai?.modelCount ?? 0) > 0);
});