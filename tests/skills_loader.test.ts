import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  SkillRegistry,
  createFsSkillSource,
  createMemorySkillSource,
  parseFrontmatter,
  parseSkillFile,
  sanitizeToolName,
  type SkillFsLike,
} from "../src/skills/loader.ts";
import { WaveAgent } from "../src/agent/agent.ts";

const REPO_ROOT = process.env.OA_REPO_ROOT ?? process.cwd();

const MEMORY_FILES: Record<string, string> = {
  "skills/greeter/SKILL.md": [
    "---",
    "name: greeter",
    "version: 0.1.0",
    "description: 打招呼",
    "tags: [demo, hello]",
    "---",
    "# Greeter",
    "Say hello politely.",
  ].join("\n"),
  "skills/note/SKILL.md": [
    "---",
    "name: note",
    "version: 2.0.0",
    "description: 记录笔记",
    "---",
    "Write a short note.",
  ].join("\n"),
  "skills/README.md": "not a skill dir",
};

test("parseFrontmatter reads scalars and inline arrays", () => {
  const parsed = parseFrontmatter("---\nname: x\nversion: 1.2.3\ntags: [a, b]\n---\nbody line");
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.data.name, "x");
  assert.equal(parsed.data.version, "1.2.3");
  assert.deepEqual(parsed.data.tags, ["a", "b"]);
  assert.equal(parsed.body, "body line");
});

test("parseFrontmatter tolerates files without frontmatter", () => {
  const parsed = parseFrontmatter("# just markdown");
  assert.equal(parsed.hasFrontmatter, false);
  assert.equal(parsed.body, "# just markdown");
});

test("parseSkillFile defaults name to the directory and version to 0.0.0", () => {
  const skill = parseSkillFile("---\ndescription: d\n---\nbody", "skills/foo/SKILL.md", "skills/foo");
  assert.equal(skill.meta.name, "foo");
  assert.equal(skill.meta.version, "0.0.0");
  assert.equal(skill.body, "body");
});

test("SkillRegistry.load reads metadata from an in-memory source", async () => {
  const registry = await SkillRegistry.load(createMemorySkillSource(MEMORY_FILES));
  const names = registry.list().map((meta) => meta.name).sort();
  assert.deepEqual(names, ["greeter", "note"]);
  const note = registry.get("note");
  assert.equal(note?.meta.version, "2.0.0");
  assert.equal(note?.body, "Write a short note.");
});

test("skills placed under skills/ appear as agent tools (real repo dir)", async () => {
  const nodeFs: SkillFsLike = {
    readdir: (dir) => readdir(dir, { withFileTypes: true }).then((entries) =>
      entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() })),
    ),
    readFile: (path, encoding) => readFile(path, encoding) as Promise<string>,
  };
  const registry = await SkillRegistry.load(createFsSkillSource(nodeFs), { root: join(REPO_ROOT, "skills") });
  const names = registry.list().map((meta) => meta.name).sort();
  assert.deepEqual(names, ["code-review", "write-tests"]);

  const tools = registry.toAgentTools();
  const toolNames = tools.map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, ["skill_code_review", "skill_write_tests"]);
  assert.equal(sanitizeToolName("code-review"), "code_review");

  // Tool descriptions are the short frontmatter summaries, not the body.
  const review = tools.find((tool) => tool.name === "skill_code_review")!;
  assert.ok(review.description.length < 200);
  assert.doesNotMatch(review.description, /BLOCKER/);

  // The body is disclosed only when the skill tool is executed.
  const result = await review.execute("call-1", { task: "review src/x.ts" });
  assert.match(result.content[0].text, /BLOCKER/);
  assert.match(result.content[0].text, /review src\/x\.ts/);
});

test("skills are accepted into a WaveAgent tool list", async () => {
  const registry = await SkillRegistry.load(createMemorySkillSource(MEMORY_FILES));
  const tools = registry.toAgentTools();
  const agent = new WaveAgent({
    model: { provider: "test", id: "m", contextWindow: 128000, maxTokens: 8192 } as never,
    streamFn: (() => {
      throw new Error("streamFn is not invoked in this test");
    }) as never,
    tools,
  });
  const names = agent.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["skill_greeter", "skill_note"]);
});

/**
 * Scripted-model fixture: a deterministic stand-in for an LLM that consults the
 * available tools. With the write-tests skill in the tool list it adopts the
 * test-first, red→green procedure; without it, it just implements and runs.
 */
function scriptedPlan(toolNames: string[]): string[] {
  if (toolNames.includes("skill_write_tests")) {
    return ["consult write-tests skill", "write failing test (red)", "implement", "run test (green)"];
  }
  return ["implement", "run test"];
}

test("behavior changes with vs without the write-tests skill", async () => {
  const emptyRegistry = await SkillRegistry.load(createMemorySkillSource({}));
  const withoutTools = emptyRegistry.toAgentTools().map((tool) => tool.name);
  const withoutPlan = scriptedPlan(withoutTools);

  const nodeFs: SkillFsLike = {
    readdir: (dir) => readdir(dir, { withFileTypes: true }).then((entries) =>
      entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() })),
    ),
    readFile: (path, encoding) => readFile(path, encoding) as Promise<string>,
  };
  const registry = await SkillRegistry.load(createFsSkillSource(nodeFs), { root: join(REPO_ROOT, "skills") });
  const withTools = registry.toAgentTools().map((tool) => tool.name);
  const withPlan = scriptedPlan(withTools);

  assert.deepEqual(withoutPlan, ["implement", "run test"]);
  assert.equal(withPlan.length, 4);
  assert.match(withPlan[0], /consult write-tests skill/);
  assert.notDeepEqual(withPlan, withoutPlan);
});