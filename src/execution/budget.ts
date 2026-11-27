/**
 * Per-task execution budget (Phase 4 · OA-Wave2-P4).
 *
 * The lint/test fix loop needs a hard ceiling on how much it may spend before
 * an external party decides to continue. Four independent dimensions are
 * tracked per task:
 *
 *   - toolCalls : every agent tool invocation (started calls are recorded)
 *   - wallClock : elapsed real time since `start()`
 *   - tokens    : LLM tokens reported by the provider for this task
 *   - testRuns  : lint/test test-suite executions (reserved before running)
 *
 * Two semantics matter:
 *   - `recordToolCall` / `recordTokens` record work that already happened; they
 *     never deny, they only flip `overrun` once the limit is strictly passed so
 *     the caller can abort an in-flight run.
 *   - `tryConsumeTestRun` reserves *before* a test executes and denies the run
 *     when the next test would exceed the limit, so we never start test N+1.
 *
 * `check()` answers "is there room for one more unit?" (used >= limit counts as
 * exhausted); the loop uses it between rounds. `overrun()` answers "did we
 * already blow past the cap?" and is used mid-run to abort promptly.
 *
 * `Infinity` (or any non-finite number) disables a dimension, which is how the
 * owner restores old unbounded behavior — budgets are configuration, not code.
 */

export type BudgetDimension = "toolCalls" | "wallClockMs" | "tokens" | "testRuns";

export interface BudgetLimits {
  /** Maximum agent tool calls allowed for the task. */
  maxToolCalls: number;
  /** Maximum wall-clock time (ms) from `start()`. */
  maxWallClockMs: number;
  /** Maximum LLM tokens (provider-reported) for the task. */
  maxTokens: number;
  /** Maximum test-suite executions (`run_tests` + gate) per task. */
  maxTestRunsPerTask: number;
}

export interface BudgetUsage {
  toolCalls: number;
  wallClockMs: number;
  tokens: number;
  testRuns: number;
}

export interface BudgetRemaining {
  toolCalls: number;
  wallClockMs: number;
  tokens: number;
  testRuns: number;
}

export interface BudgetSnapshot {
  limits: BudgetLimits;
  usage: BudgetUsage;
  remaining: BudgetRemaining;
  exhausted: boolean;
  exhaustedOn?: BudgetDimension;
  startedAt?: number;
}

export interface BudgetConsumeResult {
  ok: boolean;
  dimension: BudgetDimension;
  used: number;
  limit: number;
  exhaustedOn?: BudgetDimension;
}

export interface BudgetOptions {
  /** Injectable clock (ms). Defaults to `Date.now`. */
  now?: () => number;
}

/** Generous-but-finite defaults; tune per deployment. */
export const DEFAULT_BUDGET_LIMITS: Readonly<BudgetLimits> = Object.freeze({
  maxToolCalls: 200,
  maxWallClockMs: 30 * 60 * 1000,
  maxTokens: 2_000_000,
  maxTestRunsPerTask: 20,
});

/** All dimensions disabled — restores pre-budget behavior. */
export const UNLIMITED_BUDGET_LIMITS: Readonly<BudgetLimits> = Object.freeze({
  maxToolCalls: Number.POSITIVE_INFINITY,
  maxWallClockMs: Number.POSITIVE_INFINITY,
  maxTokens: Number.POSITIVE_INFINITY,
  maxTestRunsPerTask: Number.POSITIVE_INFINITY,
});

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  if (value < 0) return 0;
  return value;
}

function isExhaustedLimit(limit: number): boolean {
  return Number.isFinite(limit);
}

export class Budget {
  private readonly now: () => number;
  private limits: BudgetLimits;
  private usage = { toolCalls: 0, tokens: 0, testRuns: 0 };
  private startedAt?: number;

  constructor(limits: Partial<BudgetLimits> = {}, options: BudgetOptions = {}) {
    this.limits = {
      maxToolCalls: normalizeLimit(limits.maxToolCalls, DEFAULT_BUDGET_LIMITS.maxToolCalls),
      maxWallClockMs: normalizeLimit(limits.maxWallClockMs, DEFAULT_BUDGET_LIMITS.maxWallClockMs),
      maxTokens: normalizeLimit(limits.maxTokens, DEFAULT_BUDGET_LIMITS.maxTokens),
      maxTestRunsPerTask: normalizeLimit(
        limits.maxTestRunsPerTask,
        DEFAULT_BUDGET_LIMITS.maxTestRunsPerTask,
      ),
    };
    this.now = options.now ?? (() => Date.now());
  }

  /** Start the wall clock (idempotent; keeps the first start time). */
  start(at?: number): void {
    if (this.startedAt === undefined) this.startedAt = at ?? this.now();
  }

  /** Clear counters and the wall clock. */
  reset(): void {
    this.usage = { toolCalls: 0, tokens: 0, testRuns: 0 };
    this.startedAt = undefined;
  }

  elapsedMs(at?: number): number {
    if (this.startedAt === undefined) return 0;
    return Math.max(0, (at ?? this.now()) - this.startedAt);
  }

  get currentLimits(): BudgetLimits {
    return { ...this.limits };
  }

  /**
   * Raise one or more limits in place (used to "resume" after an exhausted
   * stop). Lowering a limit below current usage is allowed but leaves the
   * budget exhausted until usage drops, which cannot happen.
   */
  extend(partial: Partial<BudgetLimits>): BudgetLimits {
    if (partial.maxToolCalls !== undefined) {
      this.limits = { ...this.limits, maxToolCalls: normalizeLimit(partial.maxToolCalls, this.limits.maxToolCalls) };
    }
    if (partial.maxWallClockMs !== undefined) {
      this.limits = {
        ...this.limits,
        maxWallClockMs: normalizeLimit(partial.maxWallClockMs, this.limits.maxWallClockMs),
      };
    }
    if (partial.maxTokens !== undefined) {
      this.limits = { ...this.limits, maxTokens: normalizeLimit(partial.maxTokens, this.limits.maxTokens) };
    }
    if (partial.maxTestRunsPerTask !== undefined) {
      this.limits = {
        ...this.limits,
        maxTestRunsPerTask: normalizeLimit(partial.maxTestRunsPerTask, this.limits.maxTestRunsPerTask),
      };
    }
    return this.currentLimits;
  }

  /** Record a started tool call (never denied; drives `overrun`). */
  recordToolCall(count = 1): BudgetConsumeResult {
    this.usage.toolCalls += Math.max(0, count);
    return this.counterResult("toolCalls", this.usage.toolCalls, this.limits.maxToolCalls);
  }

  /** Record provider-reported tokens (never denied; drives `overrun`). */
  recordTokens(count: number): BudgetConsumeResult {
    this.usage.tokens += Math.max(0, count);
    return this.counterResult("tokens", this.usage.tokens, this.limits.maxTokens);
  }

  /**
   * Reserve a test-suite run *before* executing it. Denies (without incrementing)
   * when this run would push past the limit, so we never start the (N+1)th test.
   */
  tryConsumeTestRun(count = 1): BudgetConsumeResult {
    const used = this.usage.testRuns;
    const limit = this.limits.maxTestRunsPerTask;
    const add = Math.max(1, count);
    if (isExhaustedLimit(limit) && used + add > limit) {
      return { ok: false, dimension: "testRuns", used, limit, exhaustedOn: this.firstExhausted() ?? "testRuns" };
    }
    this.usage.testRuns = used + add;
    return this.counterResult("testRuns", this.usage.testRuns, limit);
  }

  /** True when a further test run may still be reserved. */
  canRunTest(): boolean {
    const limit = this.limits.maxTestRunsPerTask;
    if (!isExhaustedLimit(limit)) return true;
    return this.usage.testRuns + 1 <= limit;
  }

  /** Remaining units on one dimension (floored at 0; Infinity when disabled). */
  remainingFor(dimension: BudgetDimension, at?: number): number {
    switch (dimension) {
      case "toolCalls":
        return this.remaining(this.limits.maxToolCalls, this.usage.toolCalls);
      case "tokens":
        return this.remaining(this.limits.maxTokens, this.usage.tokens);
      case "testRuns":
        return this.remaining(this.limits.maxTestRunsPerTask, this.usage.testRuns);
      case "wallClockMs":
        return this.remaining(this.limits.maxWallClockMs, this.elapsedMs(at));
    }
  }

  /** First dimension with no room left, if any (used >= limit / elapsed >= cap). */
  firstExhausted(at?: number): BudgetDimension | undefined {
    if (this.atLimit(this.limits.maxTestRunsPerTask, this.usage.testRuns)) return "testRuns";
    if (this.atLimit(this.limits.maxToolCalls, this.usage.toolCalls)) return "toolCalls";
    if (this.atLimit(this.limits.maxTokens, this.usage.tokens)) return "tokens";
    if (this.atLimit(this.limits.maxWallClockMs, this.elapsedMs(at))) return "wallClockMs";
    return undefined;
  }

  /** "Is there room for one more unit?" across every dimension. */
  check(at?: number): { ok: boolean; exhaustedOn?: BudgetDimension } {
    const exhaustedOn = this.firstExhausted(at);
    return exhaustedOn ? { ok: false, exhaustedOn } : { ok: true };
  }

  /** "Did we strictly blow past a cap?" — used to abort an in-flight run. */
  overrun(at?: number): BudgetDimension | undefined {
    if (isExhaustedLimit(this.limits.maxToolCalls) && this.usage.toolCalls > this.limits.maxToolCalls) {
      return "toolCalls";
    }
    if (isExhaustedLimit(this.limits.maxTokens) && this.usage.tokens > this.limits.maxTokens) return "tokens";
    if (
      isExhaustedLimit(this.limits.maxTestRunsPerTask) &&
      this.usage.testRuns > this.limits.maxTestRunsPerTask
    ) {
      return "testRuns";
    }
    if (isExhaustedLimit(this.limits.maxWallClockMs) && this.elapsedMs(at) > this.limits.maxWallClockMs) {
      return "wallClockMs";
    }
    return undefined;
  }

  snapshot(at?: number): BudgetSnapshot {
    const wallClockMs = this.elapsedMs(at);
    const usage: BudgetUsage = {
      toolCalls: this.usage.toolCalls,
      wallClockMs,
      tokens: this.usage.tokens,
      testRuns: this.usage.testRuns,
    };
    const remaining: BudgetRemaining = {
      toolCalls: this.remaining(this.limits.maxToolCalls, usage.toolCalls),
      wallClockMs: this.remaining(this.limits.maxWallClockMs, wallClockMs),
      tokens: this.remaining(this.limits.maxTokens, usage.tokens),
      testRuns: this.remaining(this.limits.maxTestRunsPerTask, usage.testRuns),
    };
    const exhaustedOn = this.firstExhausted(at);
    return {
      limits: this.currentLimits,
      usage,
      remaining,
      exhausted: exhaustedOn !== undefined,
      ...(exhaustedOn ? { exhaustedOn } : {}),
      ...(this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
    };
  }

  private counterResult(dimension: BudgetDimension, used: number, limit: number): BudgetConsumeResult {
    const ok = !isExhaustedLimit(limit) || used <= limit;
    return { ok, dimension, used, limit, ...(ok ? {} : { exhaustedOn: dimension }) };
  }

  private remaining(limit: number, used: number): number {
    if (!isExhaustedLimit(limit)) return Number.POSITIVE_INFINITY;
    return Math.max(0, limit - used);
  }

  private atLimit(limit: number, used: number): boolean {
    return isExhaustedLimit(limit) && used >= limit;
  }
}

/** Thrown by the lint/test runner when a reserved test run would exceed budget. */
export class BudgetExhaustedError extends Error {
  readonly code = "EBUDGET";
  readonly dimension: BudgetDimension;
  constructor(dimension: BudgetDimension) {
    super(`budget exhausted (${dimension})`);
    this.name = "BudgetExhaustedError";
    this.dimension = dimension;
  }
}