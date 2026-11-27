import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeSource, DEFAULT_CODE_HOSTS } from "../eslint-rules/no-direct-code-fetch.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

test("scanner flags direct fetch of a code host (literal and template)", () => {
  const literal = analyzeSource('const r = await fetch("https://registry.npmjs.org/lodash");');
  assert.equal(literal.length, 1);
  assert.equal(literal[0].host, "registry.npmjs.org");
  assert.equal(literal[0].line, 1);

  const templated = analyzeSource("const r = await window.fetch(`https://cdn.jsdelivr.net/npm/x`);");
  assert.equal(templated.length, 1);
  assert.equal(templated[0].host, "cdn.jsdelivr.net");
});

test("scanner ignores non-code hosts and the proxy client", () => {
  assert.equal(analyzeSource('fetch("https://api.example.com/data")').length, 0);
  assert.equal(analyzeSource("fetch(proxyUrl)").length, 0);
  assert.equal(analyzeSource('fetch("https://models.dev/api.json")').length, 1);
});

test("rule metadata names the allowlist in its message", () => {
  // eslint-rules module exports the hosts list the rule uses by default.
  assert.deepEqual([...DEFAULT_CODE_HOSTS].sort(), [
    "api.github.com",
    "cdn.jsdelivr.net",
    "models.dev",
    "raw.githubusercontent.com",
    "registry.npmjs.org",
  ].sort());
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("no src module directly fetches a code host", () => {
  const violations: Array<{ file: string; line: number; host: string }> = [];
  for (const file of walk(SRC)) {
    for (const v of analyzeSource(readFileSync(file, "utf8"))) {
      violations.push({ file, line: v.line, host: v.host });
    }
  }
  assert.deepEqual(violations, []);
});