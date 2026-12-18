/**
 * Lint/test fix loop (Phase 4 · OA-Wave2-P4).
 *
 * A thin wrapper *around* `WaveAgent.prompt()` that closes the edit → verify →
 * fix cycle without touching the agent core or the App shell:
 *
 *   prompt (agent edits / may call run_lint|run_tests)
 *     -> deterministic lint/test gate
 *     -> if red, feed the failures back as the next prompt and repeat
 *
 * The loop stops on exactly one of: green, budget exhausted, max rounds, or an
 * explicit bypass. It never spins unbounded: the per-task `Budget` and a hard
 * `maxRounds` ceiling both apply, and the budget is enforced *inside* the run
 * by subscribing to agent events (tool calls, token usage, wall clock) and
 * aborting the moment a cap is strictly overrun.
 *
 * Skipping the gate is a one-flag rollback (`bypassLintTestGate`): the agent
 * still runs once, but no lint/test is executed — restoring pre-loop behavior.
 *
 * The loop is reusable for a "resume": after a `budget exhausted, resume?` stop
 * the caller can raise limits on the shared `Budget` (`extend`) and call `run`
 * again. `budget.start()` is idempotent, so the wall clock keeps running.
 */

import type { WaveAgent, WaveAgentEvent } from "./agent.ts";
import { calculateContextTokens } from "../compaction/shouldCompact.ts";
import { BudgetExhaustedError, type Budget, type BudgetSnapshot } from "../execution/budget.ts";
import type { GateOutcome, LintTestRunner, LintTestScope } from "../tools/lintTest.ts";

export type LoopStatus = "green" | "budget-exhausted" | "max-rounds" | "bypassed";

export interface LoopStatusSnapshot {
  phase: "prompt" | "gate" | "done";
  round: number;
  status?: LoopStatus;
  budget: BudgetSnapshot;
  gate?: GateOutcome;
  message?: string;
}

export interface LintTestLoopOptions {
  agent: WaveAgent;
  runner: LintTestRunner;
  budget: Budget;
  /** Hard ceiling on prompt→gate rounds (default 6), independent of budget. */
  maxRounds?: number;
  /** Rollback switch: run the agent once and skip the lint/test gate. */
  bypassLintTestGate?: boolean;
  scope?: LintTestScope;
  /** UI hook for budget/gate visibility — no App shell is required. */
  onStatus?: (snapshot: LoopStatusSnapshot) => void;
}

export interface LoopResult {
  status: LoopStatus;
  rounds: number;
  budget: BudgetSnapshot;
  message: string;
  gate?: GateOutcome;
}

const BUDGET_EXHAUSTED_MESSAGE = "budget exhausted, resume?";

function usageTokens(message: unknown): number {
  if (!message || typeof message !== "object") return 0;
  const record = message as {
    role?: string;
    usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  };
  if (record.role !== "assistant" || !record.usage) return 0;
  // Same cache-inclusive aggregate as context accounting: max(totalTokens,
  // input + output + cacheRead + cacheWrite). Provider totals that omit cache
  // buckets must not under-record the budget by the cache-hit volume.
  return calculateContextTokens(record.usage);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars for prompt]`;
}

export class LintTestLoop {
  private readonly agent: WaveAgent;
  private readonly runner: LintTestRunner;
  private readonly budget: Budget;
  private readonly maxRounds: number;
  private readonly bypass: boolean;
  private readonly scope: LintTestScope;
  private readonly onStatus?: (snapshot: LoopStatusSnapshot) => void;

  constructor(options: LintTestLoopOptions) {
    this.agent = options.agent;
    this.runner = options.runner;
    this.budget = options.budget;
    this.maxRounds = Math.max(1, options.maxRounds ?? 6);
    this.bypass = options.bypassLintTestGate === true;
    this.scope = options.scope ?? {};
    this.onStatus = options.onStatus;
  }

  private emit(snapshot: LoopStatusSnapshot): void {
    this.onStatus?.(snapshot);
  }

  private observe(event: WaveAgentEvent): void {
    // Abort promptly if a cap is already strictly exceeded before this event.
    if (this.budget.overrun()) {
      this.agent.abort();
      return;
    }
    switch (event.type) {
      case "tool_execution_start":
        this.budget.recordToolCall(1);
        break;
      case "message_end": {
        const tokens = usageTokens((event as { message?: unknown }).message);
        if (tokens > 0) this.budget.recordTokens(tokens);
        break;
      }
      default:
        break;
    }
    if (this.budget.overrun()) this.agent.abort();
  }

  private finish(
    status: LoopStatus,
    rounds: number,
    message: string,
    gate?: GateOutcome,
  ): LoopResult {
    const snapshot = this.budget.snapshot();
    this.emit({ phase: "done", round: rounds, status, budget: snapshot, ...(gate ? { gate } : {}), message });
    return { status, rounds, budget: snapshot, message, ...(gate ? { gate } : {}) };
  }

  async run(task: string): Promise<LoopResult> {
    this.budget.start();
    const unsubscribe = this.agent.subscribe((event) => this.observe(event));
    try {
      if (this.bypass) {
        this.emit({ phase: "prompt", round: 1, budget: this.budget.snapshot() });
        await this.agent.prompt(task);
        return this.finish("bypassed", 1, "lint/test gate bypassed");
      }

      let round = 0;
      let gate: GateOutcome | undefined;

      while (true) {
        const before = this.budget.check();
        if (!before.ok) return this.finish("budget-exhausted", round, BUDGET_EXHAUSTED_MESSAGE, gate);

        round += 1;
        this.emit({ phase: "prompt", round, budget: this.budget.snapshot(), ...(gate ? { gate } : {}) });

        await this.agent.prompt(round === 1 ? task : this.buildFixPrompt(gate));

        const afterPrompt = this.budget.check();
        if (!afterPrompt.ok) return this.finish("budget-exhausted", round, BUDGET_EXHAUSTED_MESSAGE, gate);

        if (!this.runner.hasGate) return this.finish("green", round, "no lint/test gate configured", gate);

        this.emit({ phase: "gate", round, budget: this.budget.snapshot() });
        try {
          gate = await this.runner.runGate(this.scope);
        } catch (error) {
          if (error instanceof BudgetExhaustedError) {
            return this.finish("budget-exhausted", round, BUDGET_EXHAUSTED_MESSAGE, gate);
          }
          throw error;
        }

        if (gate.ok) return this.finish("green", round, "lint/test green", gate);

        // Budget exhaustion takes precedence over the round ceiling so a task
        // that spent its last test run reports "budget exhausted", not "max rounds".
        const afterGate = this.budget.check();
        if (!afterGate.ok) return this.finish("budget-exhausted", round, BUDGET_EXHAUSTED_MESSAGE, gate);
        if (round >= this.maxRounds) {
          return this.finish("max-rounds", round, `max rounds reached (${this.maxRounds})`, gate);
        }
      }
    } finally {
      unsubscribe();
    }
  }

  private buildFixPrompt(gate: GateOutcome | undefined): string {
    const parts = [
      "Lint/test gate failed after your last changes. Fix the code so both pass, then stop.",
      "Prefer a minimal, targeted fix; do not repeat test runs you have already seen pass.",
    ];
    if (gate?.lint && !gate.lint.ok) {
      parts.push(`lint (exit ${gate.lint.exitCode ?? "null"}):\n${clip(gate.lint.stderr || gate.lint.stdout, 4000)}`);
    }
    if (gate?.test && !gate.test.ok) {
      parts.push(`tests (exit ${gate.test.exitCode ?? "null"}):\n${clip(gate.test.stderr || gate.test.stdout, 4000)}`);
    }
    return parts.join("\n\n");
  }
}