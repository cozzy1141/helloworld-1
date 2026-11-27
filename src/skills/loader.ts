/**
 * Skill loader.
 *
 * A Skill is a versioned `skills/<name>/SKILL.md` with YAML-ish frontmatter and a
 * Markdown body of instructions. Skills are loaded from a repository directory
 * (Node fs adapter) or a VFS (browser), and exposed to the agent as tools with
 * their **own prompt**: the tool list the model sees only carries the short
 * frontmatter description, and the full SKILL.md body is disclosed only when the
 * tool is invoked. That is the progressive-disclosure contract: cheap metadata
 * up front, the heavy instructions on demand.
 *
 * Frontmatter is parsed with a tiny built-in parser (no YAML dependency) — only
 * the flat scalar/inline-array shape these files use.
 *
 * Loading is adapter-agnostic (`SkillSource`); this module imports nothing from
 * Node or React, so the same loader runs in the browser and in tests.
 *
 * Ownership: UI group (skills).
 */

import type { Tool as ContractTool } from "../contracts/tool.ts";

export interface SkillMeta {
  name: string;
  description: string;
  version: string;
  tags: string[];
  /** Directory the skill lives in, e.g. `skills/code-review`. */
  dir: string;
  /** Path to the SKILL.md file. */
  file: string;
}

export interface SkillFile {
  meta: SkillMeta;
  /** Raw SKILL.md text (frontmatter + body). */
  raw: string;
  /** Markdown body after the frontmatter. */
  body: string;
}

export interface SkillEntry {
  name: string;
  isDir: boolean;
}

/** Minimal source abstraction so the loader is environment-agnostic. */
export interface SkillSource {
  list(dir: string): Promise<SkillEntry[]>;
  read(path: string): Promise<string>;
}

export interface ParsedFrontmatter {
  data: Record<string, string | string[]>;
  body: string;
  hasFrontmatter: boolean;
}

/** Parse `---`-delimited frontmatter. Supports `key: value` and `key: [a, b]`. */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^\uFEFF/, "");
  const data: Record<string, string | string[]> = {};
  if (!normalized.startsWith("---")) {
    return { data, body: normalized, hasFrontmatter: false };
  }
  const lines = normalized.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    return { data, body: normalized, hasFrontmatter: false };
  }
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = value
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
        .filter((item) => item.length > 0);
    } else {
      data[key] = value.replace(/^['"]|['"]$/g, "");
    }
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "");
  return { data, body, hasFrontmatter: true };
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : value ? [value] : [];
}

export function parseSkillFile(text: string, file: string, dir: string): SkillFile {
  const parsed = parseFrontmatter(text);
  const fallbackName = dir.split("/").filter(Boolean).pop() ?? "skill";
  const meta: SkillMeta = {
    name: typeof parsed.data.name === "string" && parsed.data.name ? parsed.data.name : fallbackName,
    description: typeof parsed.data.description === "string" ? parsed.data.description : "",
    version: typeof parsed.data.version === "string" && parsed.data.version ? parsed.data.version : "0.0.0",
    tags: asArray(parsed.data.tags),
    dir,
    file,
  };
  return { meta, raw: text, body: parsed.body };
}

/** Build a source from an injected fs (Node `fs.promises` or a test double). */
export interface SkillFsLike {
  readdir(dir: string): Promise<Array<{ name: string; isDirectory?: boolean; isFile?: boolean }>>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
}

export function createFsSkillSource(fs: SkillFsLike): SkillSource {
  return {
    async list(dir) {
      const entries = await fs.readdir(dir);
      return entries.map((entry) => ({
        name: entry.name,
        isDir: entry.isDirectory ?? !(entry.isFile ?? false),
      }));
    },
    async read(path) {
      return fs.readFile(path, "utf8");
    },
  };
}

/** Build a source over a VFS-like object (`.list` returns stats with path/type). */
export interface VfsLike {
  list(dir: string): Promise<Array<{ path: string; type: string }>>;
  read(path: string): Promise<string>;
}

export function createVfsSkillSource(vfs: VfsLike): SkillSource {
  return {
    async list(dir) {
      const entries = await vfs.list(dir);
      return entries.map((entry) => ({
        name: entry.path.split("/").filter(Boolean).pop() ?? entry.path,
        isDir: entry.type === "directory",
      }));
    },
    async read(path) {
      return vfs.read(path);
    },
  };
}

/** Build a source from an in-memory `path -> contents` map (fixtures/tests). */
export function createMemorySkillSource(files: Record<string, string>): SkillSource {
  const dirs = new Set<string>();
  for (const path of Object.keys(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return {
    async list(dir) {
      const out: SkillEntry[] = [];
      const prefix = `${dir}/`;
      const seen = new Set<string>();
      for (const path of Object.keys(files)) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const name = rest.split("/")[0];
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, isDir: rest.includes("/") });
      }
      for (const d of dirs) {
        if (d.startsWith(prefix) && !d.slice(prefix.length).includes("/")) {
          if (!seen.has(d.slice(prefix.length))) {
            seen.add(d.slice(prefix.length));
            out.push({ name: d.slice(prefix.length), isDir: true });
          }
        }
      }
      return out;
    },
    async read(path) {
      const value = files[path];
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
  };
}

export interface SkillRegistryOptions {
  /** Directory that contains one sub-directory per skill. Default `skills`. */
  root?: string;
}

export class SkillRegistry {
  private readonly records = new Map<string, { meta: SkillMeta; raw: string }>();
  private readonly bodyCache = new Map<string, string>();
  private readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  /** Load every `SKILL.md` under `root`, reading only enough for metadata. */
  static async load(source: SkillSource, options: SkillRegistryOptions = {}): Promise<SkillRegistry> {
    const root = options.root ?? "skills";
    const registry = new SkillRegistry(root);
    let entries: SkillEntry[];
    try {
      entries = await source.list(root);
    } catch {
      return registry;
    }
    for (const entry of entries) {
      if (!entry.isDir) continue;
      const dir = `${root}/${entry.name}`;
      const file = `${dir}/SKILL.md`;
      let raw: string;
      try {
        raw = await source.read(file);
      } catch {
        continue;
      }
      const parsed = parseSkillFile(raw, file, dir);
      registry.records.set(parsed.meta.name, { meta: parsed.meta, raw });
    }
    return registry;
  }

  get rootDir(): string {
    return this.root;
  }

  list(): SkillMeta[] {
    return [...this.records.values()].map((record) => record.meta);
  }

  has(name: string): boolean {
    return this.records.has(name);
  }

  /** Full skill (body materialised lazily and cached). */
  get(name: string): SkillFile | undefined {
    const record = this.records.get(name);
    if (!record) return undefined;
    return { meta: record.meta, raw: record.raw, body: this.body(name) };
  }

  /** The Markdown body, computed on first use and cached. */
  body(name: string): string {
    const cached = this.bodyCache.get(name);
    if (cached !== undefined) return cached;
    const record = this.records.get(name);
    if (!record) return "";
    const body = parseFrontmatter(record.raw).body;
    this.bodyCache.set(name, body);
    return body;
  }

  /**
   * Expose every skill as a contract Tool. The tool description is the short
   * frontmatter summary; the body is returned only when the tool executes, i.e.
   * only when the model actually chooses the skill.
   */
  toAgentTools(): ContractTool[] {
    return this.list().map((meta) => ({
      name: `skill_${sanitizeToolName(meta.name)}`,
      label: `Skill: ${meta.name}`,
      description: `${meta.description || meta.name} (v${meta.version})`,
      paramsSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "要应用该 Skill 的具体任务/文件，可留空" },
        },
        required: [],
        additionalProperties: false,
      },
      execute: async (_toolCallId, params) => {
        const body = this.body(meta.name);
        const task = (params as { task?: unknown } | undefined)?.task;
        const header = `# Skill: ${meta.name} v${meta.version}\n`;
        const context = typeof task === "string" && task ? `\n用户任务：${task}\n` : "";
        return {
          content: [{ type: "text", text: `${header}${context}\n${body}` }],
          details: { skill: meta.name, version: meta.version, tags: meta.tags },
        };
      },
    }));
  }
}

export function sanitizeToolName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}