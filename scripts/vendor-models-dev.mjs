#!/usr/bin/env node
/**
 * Vendor https://models.dev/api.json into a compact, committed snapshot.
 *
 * Outputs (under src/providers by default):
 *   - models.dev.json : normalized, trimmed catalog for the providers we ship
 *   - _meta.json      : source URL, fetch date, model count guard, sha256
 *
 * Pricing rules:
 *   - We never invent prices. A model without usable upstream pricing is stored
 *     without a `cost` block.
 *   - Entries whose upstream cost is 0 for both input and output are coding-plan
 *     / free placeholders; they are excluded and counted in `_meta.json`.
 *   - Every stored price carries `costSource: "models.dev"` and `asOf`.
 *
 * Usage:
 *   node scripts/vendor-models-dev.mjs                 # fetch + write curated set
 *   node scripts/vendor-models-dev.mjs --all           # every provider
 *   node scripts/vendor-models-dev.mjs --providers anthropic,openai
 *   node scripts/vendor-models-dev.mjs --input /tmp/models-dev.json
 *   node scripts/vendor-models-dev.mjs --check         # validate committed files, no write
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_URL = "https://models.dev/api.json";
export const SCHEMA_VERSION = 1;
export const DEFAULT_PROVIDERS = ["anthropic", "openai", "google", "openrouter", "deepseek"];
/** Mirrors src/providers/catalog.ts MODEL_COUNT_GUARD. */
export const DEFAULT_GUARD = { min: 100, max: 4000 };

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = join(HERE, "..", "src", "providers");

function parseArgs(argv) {
  const args = {
    input: undefined,
    outDir: DEFAULT_OUT_DIR,
    providers: DEFAULT_PROVIDERS,
    all: false,
    now: new Date().toISOString(),
    min: DEFAULT_GUARD.min,
    max: DEFAULT_GUARD.max,
    force: false,
    check: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "--input":
        args.input = next();
        break;
      case "--out-dir":
        args.outDir = resolve(next());
        break;
      case "--providers":
        args.providers = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--all":
        args.all = true;
        break;
      case "--now":
        args.now = next();
        break;
      case "--min-models":
        args.min = Number(next());
        break;
      case "--max-models":
        args.max = Number(next());
        break;
      case "--force":
        args.force = true;
        break;
      case "--check":
        args.check = true;
        break;
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
      default:
        if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
    }
  }
  return args;
}

function printHelp() {
  console.log(
    [
      "vendor-models-dev.mjs — 生成 src/providers/models.dev.json + _meta.json",
      "",
      "  --input <path>       本地 api.json（默认联网拉取）",
      "  --out-dir <dir>      输出目录（默认 src/providers）",
      "  --providers a,b,c    仅保留这些 provider（默认 " + DEFAULT_PROVIDERS.join(",") + "）",
      "  --all                保留全部 provider",
      "  --now <iso>          覆盖 fetchedAt（测试用）",
      "  --min-models N       模型数量下界（默认 " + DEFAULT_GUARD.min + "）",
      "  --max-models N       模型数量上界（默认 " + DEFAULT_GUARD.max + "）",
      "  --force              忽略相对上次的骤降保护",
      "  --check              只校验已提交快照，不写文件",
    ].join("\n"),
  );
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function fetchApi(input) {
  if (input) return readJson(resolve(input));
  const res = await fetch(SOURCE_URL, { headers: { "user-agent": "one-agent-vendor-models-dev/1" } });
  if (!res.ok) throw new Error(`拉取 ${SOURCE_URL} 失败: HTTP ${res.status}`);
  return res.json();
}

/**
 * models.dev aggregates preview/alias rows for models that were never
 * released (GPT-6 Astra/Sol/Luna, Gemini 4 Argon/Carbon/…, Claude Fable 5,
 * GPT-5.6 …). They are useful to the upstream dataset but misleading in a
 * composer: selecting them produces a 404 from any real gateway. Filter them
 * at vendor time so nightly snapshot refreshes cannot reintroduce them.
 */
const UNRELEASED_MODEL = /gpt-6(\.|$|[-/])|gpt-5\.6|gpt-(astra|sol|luna|terra)|gemini-4|claude-fable/i;

export function isUnreleasedModel(providerId, modelId, name = "") {
  return UNRELEASED_MODEL.test(`${providerId}/${modelId} ${name}`);
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeModel(id, raw) {
  const limit = raw.limit ?? {};
  const input = Array.isArray(raw.modalities?.input) ? raw.modalities.input : [];
  const cost = raw.cost;
  // Coding-plan / free placeholder: upstream says both directions are free.
  if (cost && num(cost.input) === 0 && num(cost.output) === 0) {
    return { excluded: true };
  }
  const hasCost =
    cost &&
    (num(cost.input) > 0 ||
      num(cost.output) > 0 ||
      num(cost.cache_read) > 0 ||
      num(cost.cache_write) > 0);
  return {
    excluded: false,
    model: {
      id: String(raw.id ?? id),
      name: String(raw.name ?? id),
      contextWindow: num(limit.context),
      maxTokens: num(limit.output),
      toolCall: raw.tool_call === true,
      reasoning: raw.reasoning === true,
      vision: input.includes("image"),
      ...(hasCost
        ? {
            cost: {
              input: num(cost.input),
              output: num(cost.output),
              cacheRead: num(cost.cache_read),
              cacheWrite: num(cost.cache_write),
            },
            costSource: "models.dev",
            asOf: "",
          }
        : { costSource: "models.dev", asOf: "" }),
    },
  };
}

export function buildSnapshot(api, options) {
  const wanted = options.all ? null : new Set(options.providers);
  const fetchDate = String(options.now).slice(0, 10);
  const providers = {};
  let excludedZeroCost = 0;
  let excludedUnreleased = 0;
  let scanned = 0;

  for (const [pid, provider] of Object.entries(api)) {
    if (wanted && !wanted.has(pid)) continue;
    if (!provider || typeof provider !== "object" || !provider.models) continue;
    const models = {};
    for (const [mid, raw] of Object.entries(provider.models)) {
      scanned++;
      if (isUnreleasedModel(pid, mid, raw.name)) {
        excludedUnreleased++;
        continue;
      }
      const normalized = normalizeModel(mid, raw);
      if (normalized.excluded) {
        excludedZeroCost++;
        continue;
      }
      normalized.model.asOf = fetchDate;
      models[mid] = normalized.model;
    }
    if (Object.keys(models).length === 0) continue;
    providers[pid] = {
      id: pid,
      name: String(provider.name ?? pid),
      models,
    };
  }

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    source: SOURCE_URL,
    fetchedAt: new Date(options.now).toISOString(),
    providers,
  };
  const modelCount = Object.values(providers).reduce((n, p) => n + Object.keys(p.models).length, 0);
  return {
    snapshot,
    stats: {
      modelCount,
      providerCount: Object.keys(providers).length,
      excludedZeroCost,
      excludedUnreleased,
      scanned,
      fetchDate,
    },
  };
}

function serialize(value) {
  return JSON.stringify(value) + "\n";
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function run(options) {
  if (options.check) {
    const ok = await check(options);
    process.exit(ok ? 0 : 1);
  }

  const api = await fetchApi(options.input);
  const { snapshot, stats } = buildSnapshot(api, options);

  if (!options.all) {
    const missing = options.providers.filter((pid) => !snapshot.providers[pid]);
    if (missing.length > 0) throw new Error(`缺少 provider: ${missing.join(",")}`);
  }

  if (stats.modelCount < options.min || stats.modelCount > options.max) {
    throw new Error(
      `模型数量守卫失败: ${stats.modelCount} 不在 [${options.min}, ${options.max}]（scanned=${stats.scanned}）`,
    );
  }

  await mkdir(options.outDir, { recursive: true });
  const snapshotPath = join(options.outDir, "models.dev.json");
  const metaPath = join(options.outDir, "_meta.json");

  if (existsSync(metaPath) && !options.force) {
    const previous = await readJson(metaPath);
    if (previous.modelCount > 0 && stats.modelCount < previous.modelCount * 0.5) {
      throw new Error(
        `模型数量骤降保护: 上次 ${previous.modelCount} → 本次 ${stats.modelCount}；确认无误请加 --force`,
      );
    }
  }

  const snapshotText = serialize(snapshot);
  const meta = {
    schemaVersion: SCHEMA_VERSION,
    sourceUrl: SOURCE_URL,
    fetchedAt: snapshot.fetchedAt,
    fetchDate: stats.fetchDate,
    providerCount: stats.providerCount,
    modelCount: stats.modelCount,
    excludedZeroCost: stats.excludedZeroCost,
    excludedUnreleased: stats.excludedUnreleased,
    guard: { min: options.min, max: options.max },
    sha256: sha256(snapshotText),
  };

  await writeFile(snapshotPath, snapshotText, "utf8");
  await writeFile(metaPath, serialize(meta), "utf8");

  console.log(
    `vendored models=${stats.modelCount} providers=${stats.providerCount} excludedZeroCost=${stats.excludedZeroCost} → ${snapshotPath}`,
  );
}

async function check(options) {
  const snapshotPath = join(options.outDir, "models.dev.json");
  const metaPath = join(options.outDir, "_meta.json");
  const snapshotText = await readFile(snapshotPath, "utf8");
  const snapshot = JSON.parse(snapshotText);
  const meta = await readJson(metaPath);
  const errors = [];

  const count = Object.values(snapshot.providers ?? {}).reduce(
    (n, p) => n + Object.keys(p.models ?? {}).length,
    0,
  );
  if (count !== meta.modelCount) errors.push(`模型数不一致: snapshot=${count} meta=${meta.modelCount}`);
  if (count < meta.guard.min || count > meta.guard.max) {
    errors.push(`模型数量越界: ${count} 不在 [${meta.guard.min}, ${meta.guard.max}]`);
  }
  if (sha256(snapshotText) !== meta.sha256) errors.push("sha256 不一致（快照被手改？）");

  // Zero-cost placeholders and preview-only future models must not survive.
  let zeroCost = 0;
  let unreleased = 0;
  for (const [pid, provider] of Object.entries(snapshot.providers ?? {})) {
    for (const [mid, m] of Object.entries(provider.models ?? {})) {
      if (m.cost && m.cost.input === 0 && m.cost.output === 0) zeroCost++;
      if (isUnreleasedModel(pid, mid, m.name)) unreleased++;
    }
  }
  if (zeroCost > 0) errors.push(`仍有 ${zeroCost} 个 0 价占位条目`);
  if (unreleased > 0) errors.push(`仍有 ${unreleased} 个未发布/预览型号条目`);

  for (const pid of NEW_PROVIDERS) {
    if (!snapshot.providers?.[pid]) errors.push(`缺少 provider: ${pid}`);
  }

  if (errors.length > 0) {
    console.error("CHECK FAILED:\n- " + errors.join("\n- "));
    return false;
  }
  console.log(`CHECK OK: models=${count} providers=${Object.keys(snapshot.providers).length} sha256=${meta.sha256}`);
  return true;
}

const NEW_PROVIDERS = DEFAULT_PROVIDERS;

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await run(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`vendor-models-dev: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}