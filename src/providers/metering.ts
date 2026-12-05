/**
 * Usage metering (blueprint Phase 6).
 *
 * Three ledgers, never merged:
 *   - turn ledger   : per user turn, one entry per provider attempt
 *                     (`turn:<turnId>:attempt:<n>`)
 *   - condenser ledger : compaction/summary calls, keyed by an OpenHands-style
 *                     `usage_id` (`condenser:<condenserId>:<seq>`) so summary
 *                     spend is reported separately from agent spend.
 *   - subagent ledger : delegated subagent runs (`subagent:<subagentId>:<seq>`).
 *                     A subagent runs in its own kernel with its own message
 *                     set, so its usage never appears in the parent's messages;
 *                     this ledger is the only path that folds that spend into
 *                     the session total (audit item P1-2, Pi 1.8-N5
 *                     `pi.appendUsage()` equivalent).
 *
 * Provider usage is mapped through the frozen contract's `totalFromProvider`.
 * When the provider reports a *billed* cost (`cost.totalFromProvider === true`
 * in Pi's Usage), that number overrides any catalog estimate. Otherwise the
 * caller supplies a `priceCost` derived from the vendored models.dev catalog.
 */

import {
  EMPTY_USAGE,
  addUsage,
  totalFromProvider,
  type Usage,
} from "../contracts/usage.ts";

/** Pi 1.6–1.8 Usage (subset we consume). */
export interface PiUsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?:
    | number
    | {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        total?: number;
        totalCost?: number;
        /** True only when `total` is the provider's billed number. */
        totalFromProvider?: boolean;
      };
}

export type CostSource = "provider" | "catalog" | "pi-estimate" | "none";

export interface PiUsageMapping {
  usage: Usage;
  costSource: CostSource;
}

export interface PiUsageMapOptions {
  /** Catalog pricing hook from `catalog.ts` (`makePriceCost`). */
  priceCost?: (usage: Usage) => number | undefined;
  /** Existing/base usage to merge into. */
  base?: Usage;
}

/**
 * Map Pi's Usage into the frozen contract Usage.
 *
 * - billed (`cost.totalFromProvider === true`): provider total wins, stamped
 *   `provider`.
 * - otherwise: catalog `priceCost` wins; failing that, Pi's own catalog
 *   estimate (`cost.total`) is retained as `pi-estimate`; else 0.
 */
export function mapPiUsage(pi: PiUsageLike | undefined, options: PiUsageMapOptions = {}): PiUsageMapping {
  if (!pi) return { usage: options.base ?? EMPTY_USAGE, costSource: "none" };

  const cost = pi.cost;
  const billedTotal =
    cost && typeof cost === "object" && cost.totalFromProvider === true && typeof cost.total === "number"
      ? cost.total
      : undefined;

  if (billedTotal !== undefined) {
    return {
      usage: totalFromProvider(
        { input: pi.input, output: pi.output, cacheRead: pi.cacheRead, cacheWrite: pi.cacheWrite, cost: billedTotal },
        { base: options.base, priceCost: options.priceCost },
      ),
      costSource: "provider",
    };
  }

  const mapped = totalFromProvider(
    { input: pi.input, output: pi.output, cacheRead: pi.cacheRead, cacheWrite: pi.cacheWrite },
    { base: options.base, priceCost: options.priceCost },
  );
  if (mapped.cost > 0) return { usage: mapped, costSource: options.priceCost ? "catalog" : "none" };

  const piEstimate =
    typeof cost === "number"
      ? cost
      : typeof cost?.total === "number"
        ? cost.total
        : typeof cost?.totalCost === "number"
          ? cost.totalCost
          : 0;
  if (piEstimate > 0) {
    return { usage: { ...mapped, cost: piEstimate }, costSource: "pi-estimate" };
  }
  return { usage: mapped, costSource: "none" };
}

export type UsageKind = "turn" | "condenser" | "subagent";

export interface LedgerEntry {
  /** Stable usage id; recording the same id twice replaces the entry. */
  usageId: string;
  kind: UsageKind;
  /** Turn this usage belongs to (also the turn id for `kind: "turn"`). */
  turnId: string;
  provider: string;
  model: string;
  /** 1-based attempt number within the turn (always 1 for `kind: "subagent"`). */
  attempt: number;
  /** Subagent run id; set only for `kind: "subagent"`. */
  subagentId?: string;
  usage: Usage;
  costSource: CostSource;
  /** Writable/order stamp; `record()` fills it in when the caller omits it. */
  at?: number;
}

export interface TurnMeter {
  turnId: string;
  attempts: LedgerEntry[];
  total: Usage;
  cost: number;
}

export interface CondenserMeter {
  usageId: string;
  turnId: string;
  usage: Usage;
  costSource: CostSource;
}

/** One delegated subagent run's spend. */
export interface SubagentMeter {
  usageId: string;
  /** Subagent run id (the `subagent:<id>:<seq>` key, minus the prefix). */
  subagentId: string;
  /** Parent turn that delegated the run; empty when unknown. */
  turnId: string;
  provider: string;
  model: string;
  usage: Usage;
  costSource: CostSource;
  at: number;
}

export interface LedgerSnapshot {
  turns: TurnMeter[];
  condensers: CondenserMeter[];
  subagents: SubagentMeter[];
  total: Usage;
  turnCount: number;
  condenserCount: number;
  subagentCount: number;
  /** Model currently selected in the app (`provider/modelId`), for per-model spend. */
  activeModel: string;
  /** Ledger spend attributed to `activeModel` only; no fabricated usage. */
  activeModelUsage: Usage;
}

export function turnUsageId(turnId: string): string {
  return `turn:${turnId}`;
}

export function attemptUsageId(turnId: string, attempt: number): string {
  return `turn:${turnId}:attempt:${attempt}`;
}

/** OpenHands-style separate usage id for a condenser call. */
export function condenserUsageId(condenserId: string, seq = 1): string {
  return `condenser:${condenserId}:${seq}`;
}

/**
 * Usage id for one delegated subagent run. `seq` distinguishes repeated runs of
 * the same subagent id; recording the same pair twice replaces (no double count).
 */
export function subagentUsageId(subagentId: string, seq = 1): string {
  return `subagent:${subagentId}:${seq}`;
}

function sum(entries: LedgerEntry[]): Usage {
  return entries.reduce<Usage>((acc, entry) => addUsage(acc, entry.usage), EMPTY_USAGE);
}

/**
 * Session-scoped usage ledger. Turn totals exclude condenser entries by
 * construction; `total()` is the union for the session header.
 */
export class UsageLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private activeModelRef: { provider: string; modelId: string } | undefined;

  /** Switch the model this usage store reports on; does not invent entries. */
  setActiveModel(provider: string, modelId: string): LedgerSnapshot {
    this.activeModelRef = { provider, modelId };
    return this.snapshot();
  }

  /** Real recorded spend for one provider/model pair (turns + condensers). */
  usageForModel(provider: string, modelId: string): Usage {
    return sum(
      [...this.entries.values()].filter(
        (entry) => entry.provider === provider && entry.model === modelId,
      ),
    );
  }

  record(entry: LedgerEntry): void {
    this.entries.set(entry.usageId, { ...entry, at: entry.at ?? Date.now() });
  }

  /** Record a Pi Usage in one call (wires straight into `onAttempt`). */
  recordPi(options: {
    usageId: string;
    kind: UsageKind;
    turnId: string;
    provider: string;
    model: string;
    attempt: number;
    piUsage: PiUsageLike | undefined;
    priceCost?: (usage: Usage) => number | undefined;
    base?: Usage;
    at?: number;
  }): PiUsageMapping {
    const mapped = mapPiUsage(options.piUsage, { priceCost: options.priceCost, base: options.base });
    this.record({
      usageId: options.usageId,
      kind: options.kind,
      turnId: options.turnId,
      provider: options.provider,
      model: options.model,
      attempt: options.attempt,
      usage: mapped.usage,
      costSource: mapped.costSource,
      at: options.at ?? Date.now(),
    });
    return mapped;
  }

  /**
   * Record one subagent run's usage (audit item P1-2).
   *
   * The caller owns usage extraction (see `subagentUsage.ts`): the subagent
   * kernel reports its own `Usage`, and this method only writes it into the
   * session ledger under `subagent:<subagentId>:<seq>`.
   */
  recordSubagentPi(options: {
    subagentId: string;
    turnId?: string;
    provider: string;
    model: string;
    seq?: number;
    piUsage: PiUsageLike | undefined;
    priceCost?: (usage: Usage) => number | undefined;
    base?: Usage;
    at?: number;
  }): PiUsageMapping & { usageId: string } {
    const usageId = subagentUsageId(options.subagentId, options.seq ?? 1);
    const mapped = this.recordPi({
      usageId,
      kind: "subagent",
      turnId: options.turnId ?? "",
      provider: options.provider,
      model: options.model,
      attempt: 1,
      piUsage: options.piUsage,
      ...(options.priceCost ? { priceCost: options.priceCost } : {}),
      ...(options.base ? { base: options.base } : {}),
      ...(options.at !== undefined ? { at: options.at } : {}),
    });
    // `recordPi` writes the entry; stamp the subagent id on it as well.
    const entry = this.entries.get(usageId);
    if (entry) entry.subagentId = options.subagentId;
    return { ...mapped, usageId };
  }

  turn(turnId: string): TurnMeter | undefined {
    const attempts = [...this.entries.values()]
      .filter((entry) => entry.kind === "turn" && entry.turnId === turnId)
      .sort((a, b) => a.attempt - b.attempt);
    if (attempts.length === 0) return undefined;
    const total = sum(attempts);
    return { turnId, attempts, total, cost: total.cost };
  }

  turns(): TurnMeter[] {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) if (entry.kind === "turn") ids.add(entry.turnId);
    return [...ids].map((id) => this.turn(id)).filter((t): t is TurnMeter => Boolean(t));
  }

  condensers(): CondenserMeter[] {
    return [...this.entries.values()]
      .filter((entry) => entry.kind === "condenser")
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      .map((entry) => ({
        usageId: entry.usageId,
        turnId: entry.turnId,
        usage: entry.usage,
        costSource: entry.costSource,
      }));
  }

  /** Delegated subagent runs, oldest first. */
  subagents(): SubagentMeter[] {
    return [...this.entries.values()]
      .filter((entry) => entry.kind === "subagent")
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      .map((entry) => ({
        usageId: entry.usageId,
        subagentId: entry.subagentId ?? "",
        turnId: entry.turnId,
        provider: entry.provider,
        model: entry.model,
        usage: entry.usage,
        costSource: entry.costSource,
        at: entry.at ?? 0,
      }));
  }

  /** Session-wide total (turns + condensers + subagents). */
  total(): Usage {
    return sum([...this.entries.values()]);
  }

  /** Turn spend only (what the per-turn panel shows). */
  turnTotal(): Usage {
    return sum([...this.entries.values()].filter((entry) => entry.kind === "turn"));
  }

  /** Condenser spend only, kept separate from agent spend. */
  condenserTotal(): Usage {
    return sum([...this.entries.values()].filter((entry) => entry.kind === "condenser"));
  }

  /** Delegated subagent spend only (included in `total()`, not in `turnTotal()`). */
  subagentTotal(): Usage {
    return sum([...this.entries.values()].filter((entry) => entry.kind === "subagent"));
  }

  snapshot(): LedgerSnapshot {
    const active = this.activeModelRef;
    return {
      turns: this.turns(),
      condensers: this.condensers(),
      subagents: this.subagents(),
      total: this.total(),
      turnCount: this.turns().length,
      condenserCount: this.condensers().length,
      subagentCount: this.subagents().length,
      activeModel: active ? `${active.provider}/${active.modelId}` : "",
      activeModelUsage: active ? this.usageForModel(active.provider, active.modelId) : EMPTY_USAGE,
    };
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Display rows for the metering panel: one row per attempt plus a turn total.
 * UI wiring is a separate owner; this is the deterministic data.
 */
export function describeTurnMeter(meter: TurnMeter): string[] {
  const rows = meter.attempts.map(
    (attempt) =>
      `#${attempt.attempt} ${attempt.provider}/${attempt.model} · in ${attempt.usage.input} · out ${attempt.usage.output} · $${attempt.usage.cost.toFixed(6)} (${attempt.costSource})`,
  );
  rows.push(`合计 in ${meter.total.input} · out ${meter.total.output} · $${meter.cost.toFixed(6)}`);
  return rows;
}
/**
 * Display rows for the metering panel's subagent section: one row per delegated
 * run plus a subtotal. Deterministic data only; UI wiring is a separate owner.
 */
export function describeSubagentMeters(meters: SubagentMeter[]): string[] {
  const rows = meters.map(
    (meter) =>
      `${meter.subagentId || "-"} ${meter.provider}/${meter.model} · in ${meter.usage.input} · out ${meter.usage.output} · $${meter.usage.cost.toFixed(6)} (${meter.costSource})`,
  );
  const total = meters.reduce<Usage>((acc, meter) => addUsage(acc, meter.usage), EMPTY_USAGE);
  rows.push(`子代理合计 in ${total.input} · out ${total.output} · $${total.cost.toFixed(6)}`);
  return rows;
}
