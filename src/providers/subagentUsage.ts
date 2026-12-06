/**
 * Subagent usage aggregation (audit item P1-2, Pi 1.8-N5 `pi.appendUsage()`).
 *
 * A delegated subagent runs in its own kernel with its own message set, so its
 * token/cost spend never reaches the parent conversation's messages. Upstream Pi
 * 1.8 added `pi.appendUsage()` so extensions can register that spend and have it
 * counted in the footer cost and session statistics. one-agent has no such API,
 * so this module is the equivalent: turn a finished subagent run into one
 * `subagent:<subagentId>:<seq>` ledger entry.
 *
 * Two seams, both dependency-free and DOM-free:
 *
 *   1. `sumPiUsageMessages(messages)` — aggregate the Pi `Usage` blocks the child
 *      kernel left on its messages (the only place subagent spend exists today).
 *   2. `createSubagentUsageSink(...)` — write one aggregated sample into the
 *      `UsageLedger`; plus `attachSubagentUsageRecorder(runtime, sink)` which
 *      wraps a `window.__piSub`-shaped runtime so every `run`/`runMany` result is
 *      inspected and, when it carries usage, recorded.
 *
 * Honesty rule: when a run carries no usage sample, nothing is recorded. A zero
 * entry would silently claim we metered a subagent we did not.
 */

import type { Usage } from "../contracts/usage.ts";
import {
  mapPiUsage,
  subagentUsageId,
  type CostSource,
  type PiUsageLike,
  type UsageLedger,
} from "./metering.ts";

/** Aggregated usage of one subagent run. */
export interface SubagentUsageSample {
  usage: PiUsageLike;
  /** How many child messages actually carried a usage block. */
  meteredMessages: number;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface PiCostObject {
  total?: number;
  totalCost?: number;
  totalFromProvider?: boolean;
}

function usageCost(usage: PiUsageLike): { cost?: number; billed: boolean } {
  const cost = usage.cost as number | PiCostObject | undefined;
  if (typeof cost === "number") return { cost: num(cost), billed: false };
  if (!cost || typeof cost !== "object") return { billed: false };
  const billedTotal = num(cost.total);
  if (cost.totalFromProvider === true && billedTotal !== undefined) return { cost: billedTotal, billed: true };
  const estimate = billedTotal ?? num(cost.totalCost);
  return { cost: estimate, billed: false };
}

/**
 * Sum the Pi `Usage` blocks of a child message list.
 *
 * Returns `undefined` when no message carries usage, so callers can tell
 * "not metered" from "metered zero". `cost.totalFromProvider === true` on any
 * sample keeps the aggregate billed (provider truth wins downstream).
 */
export function sumPiUsageMessages(messages: unknown): SubagentUsageSample | undefined {
  if (!Array.isArray(messages)) return undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let billed = false;
  let metered = 0;

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const usage = (message as { usage?: unknown }).usage;
    if (!usage || typeof usage !== "object") continue;
    metered += 1;
    const sample = usage as PiUsageLike;
    input += num(sample.input) ?? 0;
    output += num(sample.output) ?? 0;
    cacheRead += num(sample.cacheRead) ?? 0;
    cacheWrite += num(sample.cacheWrite) ?? 0;
    const sampleCost = usageCost(sample);
    cost += sampleCost.cost ?? 0;
    if (sampleCost.billed) billed = true;
  }

  if (metered === 0) return undefined;
  return {
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(billed ? { cost: { total: cost, totalFromProvider: true } } : { cost }),
    },
    meteredMessages: metered,
  };
}

/** One subagent run handed to the sink. */
export interface SubagentUsageRun {
  /** Subagent run id (the `__piSub` registry id, e.g. `sub-3`). */
  id: string;
  seq?: number;
  /** Parent turn that delegated the run, when known. */
  turnId?: string;
  provider?: string;
  model?: string;
  /** Already-aggregated usage, when the runtime reports it directly. */
  usage?: PiUsageLike | null;
  /** Child message list, when the runtime exposes it (preferred over `usage`). */
  messages?: unknown;
}

export interface SubagentUsageSinkOptions {
  ledger: UsageLedger;
  /** Catalog pricing hook from `catalog.ts` (`makePriceCost`). */
  priceCost?: (usage: Usage) => number | undefined;
  /** Fallback attribution when a run does not name its provider/model. */
  provider?: string;
  model?: string;
  /** Fallback parent turn id. */
  turnId?: string;
  /** Clock override (tests). */
  now?: () => number;
}

export interface SubagentUsageRecorded {
  usageId: string;
  usage: Usage;
  costSource: CostSource;
  meteredMessages: number;
}

/** Records subagent runs into the shared ledger; no-ops runs with no usage. */
export type SubagentUsageSink = (run: SubagentUsageRun) => SubagentUsageRecorded | undefined;

/** Extract a usage sample from a run: child messages first, reported usage second. */
export function extractSubagentUsage(run: SubagentUsageRun): SubagentUsageSample | undefined {
  const fromMessages = sumPiUsageMessages(run.messages);
  if (fromMessages) return fromMessages;
  if (run.usage && typeof run.usage === "object") return { usage: run.usage, meteredMessages: 1 };
  return undefined;
}

/**
 * Build the sink that folds subagent spend into the session ledger under
 * `subagent:<subagentId>:<seq>`.
 */
export function createSubagentUsageSink(options: SubagentUsageSinkOptions): SubagentUsageSink {
  const { ledger } = options;
  return (run) => {
    const sample = extractSubagentUsage(run);
    if (!sample) return undefined;
    const usageId = subagentUsageId(run.id, run.seq ?? 1);
    const mapped = mapPiUsage(sample.usage, {
      ...(options.priceCost ? { priceCost: options.priceCost } : {}),
    });
    ledger.recordSubagentPi({
      subagentId: run.id,
      ...(run.turnId ?? options.turnId ? { turnId: run.turnId ?? options.turnId } : {}),
      provider: run.provider ?? options.provider ?? "subagent",
      model: run.model ?? options.model ?? "unknown",
      ...(run.seq !== undefined ? { seq: run.seq } : {}),
      piUsage: sample.usage,
      ...(options.priceCost ? { priceCost: options.priceCost } : {}),
      ...(options.now ? { at: options.now() } : {}),
    });
    return {
      usageId,
      usage: mapped.usage,
      costSource: mapped.costSource,
      meteredMessages: sample.meteredMessages,
    };
  };
}

const ATTACHED = "__piSubUsageSinkAttached";

/**
 * Pull a usage run out of a runtime result.
 *
 * Shape tolerance is deliberate: the bundle's `window.__piSub.run` returns
 * `{ ok, id, status, result }` with `result.details.subagent` today, and the
 * usage carriers we accept are `details.subagent.{usage,messages}`,
 * `result.usage` and a raw `messages` list. A result without a run id is not
 * recorded: a ledger key must point at a real run.
 *
 * Residual fix (P1 postmerge D2): the legacy `__piSubRun` returns the tool
 * result directly — `{ content, details: { subagent: rec } }` — where `rec`
 * carries no id at all. When (and only when) such a result carries an actual
 * usage sample, the recorder synthesises a namespaced fallback id
 * (`legacy-sub-<seq>`, one counter per attach) so the spend lands under a
 * real key instead of vanishing; a usage-less result still records nothing.
 */
function usageFromRunResult(value: unknown, fallbackId: () => string): SubagentUsageRun | undefined {
  if (!value || typeof value !== "object") return undefined;
  const result = value as Record<string, unknown>;
  const resultBody = (result.result ?? {}) as Record<string, unknown>;
  const detail = (resultBody.details ?? result.details ?? {}) as Record<string, unknown>;
  const subagent = (detail.subagent ?? {}) as Record<string, unknown>;

  const usage = subagent.usage ?? result.usage ?? resultBody.usage;
  const messages = subagent.messages ?? detail.messages ?? resultBody.messages ?? result.messages;
  const hasUsageCarrier =
    (usage !== null && typeof usage === "object") || (Array.isArray(messages) && messages.length > 0);

  const id = [result.id, result.sessionId, subagent.id].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  ) ?? (hasUsageCarrier ? fallbackId() : undefined);
  if (!id) return undefined;

  const run: SubagentUsageRun = { id };
  const provider = subagent.provider ?? result.provider;
  const model = subagent.model ?? result.model;
  if (typeof provider === "string") run.provider = provider;
  if (typeof model === "string") run.model = model;
  if (usage && typeof usage === "object") run.usage = usage as PiUsageLike;
  if (Array.isArray(messages)) run.messages = messages;
  return run;
}

/**
 * Extract a sink-ready run from one tool/runtime result (exported for call
 * sites that see results outside `attachSubagentUsageRecorder`, e.g. the
 * wave3 generation loop's `tool_execution_end`). `fallbackId` is used only
 * when the result carries usage but no run id (legacy `__piSubRun` shape).
 */
export function subagentRunFromResult(value: unknown, fallbackId: string): SubagentUsageRun | undefined {
  return usageFromRunResult(value, () => fallbackId);
}

/**
 * Wrap a subagent runtime so each finished run is offered to `sink`.
 *
 * The wrapper is result-transparent: callers get the original value back, and a
 * run with no usage records nothing. Attaching twice is a no-op (idempotent), so
 * a hot-reloaded surface cannot double count.
 */
export function attachSubagentUsageRecorder<T extends object>(runtime: T, sink: SubagentUsageSink): T {
  if (!runtime || typeof runtime !== "object") return runtime;
  const target = runtime as Record<string, unknown>;
  if (target[ATTACHED]) return runtime;

  let fallbackSeq = 0;
  const record = (value: unknown): void => {
    const run = usageFromRunResult(value, () => `legacy-sub-${++fallbackSeq}`);
    if (!run) return;
    try {
      sink(run);
    } catch {
      // Metering must never break the delegation path.
    }
  };

  const wrap = (name: "run" | "runMany"): void => {
    const original = target[name];
    if (typeof original !== "function") return;
    target[name] = async (...args: unknown[]) => {
      const value = await (original as (...callArgs: unknown[]) => unknown).apply(runtime, args);
      if (name === "runMany") {
        if (Array.isArray(value)) for (const one of value) record(one);
      } else {
        record(value);
      }
      return value;
    };
  };

  wrap("run");
  wrap("runMany");
  Object.defineProperty(target, ATTACHED, { value: true, enumerable: false, configurable: false });
  return runtime;
}
