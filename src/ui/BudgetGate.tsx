/**
 * Budget + gate status strip.
 *
 * Pure projection over a `BudgetSnapshot` (src/execution/budget.ts) plus the
 * approval controller's counts: shows each budget dimension's used/limit and
 * marks the dimension that exhausted the run. Kept stateless so the P0 shell can
 * render it from any state source (and SSR tests can pass a fixed snapshot).
 *
 * Ownership: UI group.
 */

import type { ReactElement } from "react";

import type { BudgetDimension, BudgetSnapshot } from "../execution/budget.ts";

export interface BudgetGateProps {
  budget: BudgetSnapshot;
  /** Counts from ApprovalController.snapshot() when available. */
  approval?: { pending: number; approved: number; rejected: number };
  title?: string;
}

function formatLimit(value: number): string {
  return Number.isFinite(value) ? String(value) : "∞";
}

function pct(used: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

const DIMENSION_LABEL: Record<BudgetDimension, string> = {
  toolCalls: "tools",
  wallClockMs: "wall clock",
  tokens: "tokens",
  testRuns: "test runs",
};

export function BudgetGate(props: BudgetGateProps): ReactElement {
  const { budget, approval, title = "Budget & gate" } = props;
  const rows: Array<{ key: string; label: string; used: number; limit: number; display: string }> = [
    {
      key: "toolCalls",
      label: "tools",
      used: budget.usage.toolCalls,
      limit: budget.limits.maxToolCalls,
      display: `${budget.usage.toolCalls}/${formatLimit(budget.limits.maxToolCalls)}`,
    },
    {
      key: "tokens",
      label: "tokens",
      used: budget.usage.tokens,
      limit: budget.limits.maxTokens,
      display: `${budget.usage.tokens}/${formatLimit(budget.limits.maxTokens)}`,
    },
    {
      key: "testRuns",
      label: "test runs",
      used: budget.usage.testRuns,
      limit: budget.limits.maxTestRunsPerTask,
      display: `${budget.usage.testRuns}/${formatLimit(budget.limits.maxTestRunsPerTask)}`,
    },
    {
      key: "wallClockMs",
      label: "wall clock",
      used: budget.usage.wallClockMs,
      limit: budget.limits.maxWallClockMs,
      display: `${Math.round(budget.usage.wallClockMs / 1000)}s/${formatLimit(Math.round(budget.limits.maxWallClockMs / 1000))}s`,
    },
  ];

  return (
    <section data-testid="budget-gate" data-exhausted={budget.exhausted} style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        {budget.exhausted ? (
          <span data-testid="budget-exhausted" style={styles.exhausted}>
            exhausted · {budget.exhaustedOn ? DIMENSION_LABEL[budget.exhaustedOn] : "unknown"}
          </span>
        ) : (
          <span data-testid="budget-ok" style={styles.ok}>
            within budget
          </span>
        )}
        {approval ? (
          <span data-testid="gate-counts" style={styles.muted}>
            gate: {approval.pending} pending · {approval.approved} ok · {approval.rejected} rejected
          </span>
        ) : null}
      </header>
      <ul style={styles.rows}>
        {rows.map((row) => {
          const hot = budget.exhausted && row.key === budget.exhaustedOn;
          return (
            <li key={row.key} data-testid="budget-row" data-dimension={row.key} style={styles.row}>
              <span style={styles.label}>{row.label}</span>
              <span style={styles.barTrack}>
                <span
                  style={{ ...styles.barFill, width: `${pct(row.used, row.limit)}%`, background: hot ? "var(--oa-error,#7c4a4a)" : "var(--oa-accent,#4f6f6a)" }}
                />
              </span>
              <span data-testid="budget-value" style={hot ? styles.valueHot : styles.value}>
                {row.display}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const styles = {
  root: { font: "12px/1.4 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)", border: "1px solid var(--oa-border,#d9d9d9)", borderRadius: 8, padding: "6px 10px", background: "var(--oa-surface-2,#ececec)" } as const,
  header: { display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" as const, marginBottom: 4 } as const,
  title: { margin: 0, fontSize: 13 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)" } as const,
  ok: { fontSize: 11, color: "var(--oa-success,#476b4f)", border: "1px solid var(--oa-success-border,#b7c2ba)", borderRadius: 4, padding: "0 4px" } as const,
  exhausted: { fontSize: 11, color: "var(--oa-error,#7c4a4a)", border: "1px solid var(--oa-error-border,#cdb0b0)", borderRadius: 4, padding: "0 4px" } as const,
  rows: { listStyle: "none", margin: 0, padding: 0, display: "grid", gridTemplateColumns: "repeat(2, minmax(220px, 1fr))", gap: "2px 18px" } as const,
  row: { display: "flex", alignItems: "center", gap: 6 } as const,
  label: { width: 64, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  barTrack: { flex: 1, height: 6, borderRadius: 3, background: "var(--oa-border,#d9d9d9)", overflow: "hidden" } as const,
  barFill: { display: "block", height: 6 } as const,
  value: { fontVariantNumeric: "tabular-nums" as const, color: "var(--oa-text-secondary,#3d3d3d)", minWidth: 84, textAlign: "right" as const } as const,
  valueHot: { fontVariantNumeric: "tabular-nums" as const, color: "var(--oa-error,#7c4a4a)", fontWeight: 700, minWidth: 84, textAlign: "right" as const } as const,
};

export default BudgetGate;