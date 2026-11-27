/**
 * Lint/test agent tools (Phase 4 · OA-Wave2-P4).
 *
 *   run_lint  -> run the project linter, scoped to files or a pattern
 *   run_tests -> run the test suite, scoped to files or a pattern
 *
 * Both go through the frozen `ExecutionBackend` contract (`run(cmd, opts)`),
 * which already returns tail-truncated stdout/stderr + exit code. This layer
 * adds a second, context-facing cap with an explicit elision marker, so a
 * 10MB test log becomes a small observation instead of blowing the context.
 *
 * Phase-1 masking hand-off: the elision marker records the elided byte count
 * and an FNV digest (same `digestText` used by `compaction/mask.ts`). The cap
 * (16 KiB) sits above the mask `minBytes` (2048), so once an old lint/test
 * observation leaves the recent window, `maskMessages()` collapses it like any
 * other tool result — the loop does not need a bespoke mask path.
 *
 * Test-suite executions are metered: `run_tests` (and the loop gate) reserve a
 * run from `Budget.tryConsumeTestRun()` *before* executing, so we never start
 * the (N+1)th suite when the task's budget is spent.
 */

import type {
  ExecutionBackend,
  RunResult,
} from "../contracts/execution-backend.ts";
import type { JsonValue, Tool, ToolResult } from "../contracts/tool.ts";
import { digestText, utf8Bytes } from "../compaction/mask.ts";
import { BudgetExhaustedError, type Budget } from "../execution/budget.ts";

export const DEFAULT_OUTPUT_CAP_BYTES = 16 * 1024;
/** Prefix shared with tests that assert elision happened. */
export const ELISION_MARKER = "…[elided";

export interface CappedText {
  text: string;
  originalBytes: number;
  returnedBytes: number;
  elidedBytes: number;
  elided: boolean;
  /** FNV digest of the original text; present only when elided. */
  digest?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Keep the head and tail of `text` (logs put the failure near the end, the
 * command near the start) and splice an elision marker between them. The
 * returned UTF-8 size is guaranteed to be <= `capBytes` whenever a marker of
 * that size fits.
 */
export function capOutput(text: string, capBytes: number = DEFAULT_OUTPUT_CAP_BYTES): CappedText {
  const cap = Math.max(0, Math.floor(capBytes));
  const originalBytes = utf8Bytes(text);
  if (originalBytes <= cap) {
    return { text, originalBytes, returnedBytes: originalBytes, elidedBytes: 0, elided: false };
  }

  const bytes = encoder.encode(text);
  const digest = digestText(text);
  let keep = Math.max(0, cap - 128);

  for (let attempt = 0; attempt < 4; attempt++) {
    const headLen = Math.floor(keep * 0.6);
    const tailLen = keep - headLen;
    const head = decoder.decode(bytes.subarray(0, Math.min(headLen, bytes.length)));
    const tail = tailLen > 0 ? decoder.decode(bytes.subarray(Math.max(headLen, bytes.length - tailLen))) : "";
    const elidedBytes = originalBytes - (headLen + tailLen);
    const marker = `\n${ELISION_MARKER} ${elidedBytes} bytes of ${originalBytes}; digest=${digest}]…\n`;
    const composite = `${head}${marker}${tail}`;
    const returnedBytes = utf8Bytes(composite);
    if (returnedBytes <= cap || keep === 0) {
      return { text: composite, originalBytes, returnedBytes, elidedBytes, elided: true, digest };
    }
    keep = Math.max(0, keep - (returnedBytes - cap) - 16);
  }

  // Fallback: marker only.
  const marker = `\n${ELISION_MARKER} ${originalBytes} bytes; digest=${digest}]…\n`;
  return {
    text: marker,
    originalBytes,
    returnedBytes: utf8Bytes(marker),
    elidedBytes: originalBytes,
    elided: true,
    digest,
  };
}

export interface LintTestScope {
  /** Explicit files/dirs to scope the command to. */
  files?: string[];
  /** A single argv-style pattern (test name filter, glob, path, ...). */
  pattern?: string;
}

export interface LintTestBytes {
  stdout: number;
  stderr: number;
  elidedStdout: number;
  elidedStderr: number;
}

export interface LintTestRunSummary {
  kind: "lint" | "test";
  command: string;
  exitCode: number | null;
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Backend truncation OR our elision happened. */
  truncated: boolean;
  /** Our context cap fired. */
  elided: boolean;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  bytes: LintTestBytes;
  digest: { stdout?: string; stderr?: string };
  scope: LintTestScope;
}

export interface GateOutcome {
  ok: boolean;
  lint?: LintTestRunSummary;
  test?: LintTestRunSummary;
}

export interface LintTestRunnerOptions {
  backend: ExecutionBackend;
  /** Command that runs the linter, e.g. `npx eslint` or `npm run lint`. */
  lintCmd?: string;
  /** Command that runs the test suite, e.g. `npx vitest run` or `npm test`. */
  testCmd?: string;
  budget?: Budget;
  cwd?: string;
  timeoutMs?: number;
  /** Single-stream output cap in bytes (default 16 KiB). */
  outputCapBytes?: number;
  /**
   * `maxOutputBytes` passed to the backend. Defaults to the cap; set higher when
   * the backend's truncation is not the limiting factor and you want our elision
   * (with digest) to be the one the transcript sees.
   */
  backendMaxOutputBytes?: number;
}

function quoteArg(argument: string): string {
  if (/^[A-Za-z0-9_@./:=+-]+$/.test(argument)) return argument;
  return `'${argument.replace(/'/g, `'\\''`)}'`;
}

function scopeArgs(scope: LintTestScope): string {
  if (scope.files && scope.files.length > 0) return scope.files.map(quoteArg).join(" ");
  if (scope.pattern) return quoteArg(scope.pattern);
  return "";
}

export function buildScopedCommand(base: string, scope: LintTestScope): string {
  const args = scopeArgs(scope);
  return args ? `${base} ${args}` : base;
}

export class LintTestRunner {
  readonly backend: ExecutionBackend;
  readonly lintCmd?: string;
  readonly testCmd?: string;
  readonly budget?: Budget;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly outputCapBytes: number;
  readonly backendMaxOutputBytes: number;

  constructor(options: LintTestRunnerOptions) {
    this.backend = options.backend;
    this.lintCmd = options.lintCmd;
    this.testCmd = options.testCmd;
    this.budget = options.budget;
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs;
    this.outputCapBytes = options.outputCapBytes ?? DEFAULT_OUTPUT_CAP_BYTES;
    this.backendMaxOutputBytes = options.backendMaxOutputBytes ?? this.outputCapBytes;
  }

  get hasGate(): boolean {
    return Boolean(this.lintCmd || this.testCmd);
  }

  async runLint(scope: LintTestScope = {}): Promise<LintTestRunSummary> {
    if (!this.lintCmd) throw new Error("lint command not configured");
    return this.execute("lint", this.lintCmd, scope);
  }

  async runTests(scope: LintTestScope = {}): Promise<LintTestRunSummary> {
    if (!this.testCmd) throw new Error("test command not configured");
    if (this.budget) {
      const reservation = this.budget.tryConsumeTestRun();
      if (!reservation.ok) throw new BudgetExhaustedError("testRuns");
    }
    return this.execute("test", this.testCmd, scope);
  }

  /**
   * Run lint then tests (whichever are configured). Tests are metered; when the
   * budget denies a test run this throws `BudgetExhaustedError` for the loop to
   * turn into a "budget exhausted, resume?" stop.
   */
  async runGate(scope: LintTestScope = {}): Promise<GateOutcome> {
    const lint = this.lintCmd ? await this.runLint(scope) : undefined;
    const test = this.testCmd ? await this.runTests(scope) : undefined;
    const ok = (!lint || lint.ok) && (!test || test.ok);
    return { ok, ...(lint ? { lint } : {}), ...(test ? { test } : {}) };
  }

  private async execute(
    kind: "lint" | "test",
    base: string,
    scope: LintTestScope,
  ): Promise<LintTestRunSummary> {
    const command = buildScopedCommand(base, scope);
    const result: RunResult = await this.backend.run(command, {
      ...(this.cwd ? { cwd: this.cwd } : {}),
      ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
      maxOutputBytes: this.backendMaxOutputBytes,
    });

    const stdout = capOutput(result.stdout, this.outputCapBytes);
    const stderr = capOutput(result.stderr, this.outputCapBytes);
    const ok = result.exitCode === 0 && !result.timedOut && !result.cancelled;

    return {
      kind,
      command,
      exitCode: result.exitCode,
      ok,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: result.truncated.stdout || result.truncated.stderr || stdout.elided || stderr.elided,
      elided: stdout.elided || stderr.elided,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      durationMs: result.durationMs,
      bytes: {
        stdout: stdout.originalBytes,
        stderr: stderr.originalBytes,
        elidedStdout: stdout.elidedBytes,
        elidedStderr: stderr.elidedBytes,
      },
      digest: {
        ...(stdout.digest ? { stdout: stdout.digest } : {}),
        ...(stderr.digest ? { stderr: stderr.digest } : {}),
      },
      scope: { ...(scope.files ? { files: [...scope.files] } : {}), ...(scope.pattern ? { pattern: scope.pattern } : {}) },
    };
  }
}

/** Build the two contract tools bound to a runner. */
export function createLintTestTools(runner: LintTestRunner): Tool[] {
  const scopeSchema = {
    type: "object" as const,
    properties: {
      files: {
        type: "array",
        items: { type: "string" },
        description: "Limit the command to these files or directories.",
      },
      pattern: {
        type: "string",
        description: "A single argv pattern (test-name filter, glob, or path).",
      },
    },
    additionalProperties: false,
  };

  const runLint: Tool = {
    name: "run_lint",
    label: "运行 lint",
    description:
      "Run the project linter through the browser execution backend and return " +
      "truncated output. Scope it with files or pattern. Large output is elided " +
      "with a marker so it will not overflow the context.",
    paramsSchema: scopeSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const scope = parseScope(params);
        const summary = await runner.runLint(scope);
        return summaryResult(summary);
      });
    },
  };

  const runTests: Tool = {
    name: "run_tests",
    label: "运行测试",
    description:
      "Run the test suite through the browser execution backend and return " +
      "truncated output. Scope it with files or pattern. Each call consumes one " +
      "test-run from the task budget; when it is spent this returns EBUDGET.",
    paramsSchema: scopeSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const scope = parseScope(params);
        const summary = await runner.runTests(scope);
        return summaryResult(summary);
      });
    },
  };

  return [runLint, runTests];
}

function parseScope(params: Record<string, JsonValue>): LintTestScope {
  const scope: LintTestScope = {};
  const files = params.files;
  if (files !== undefined && files !== null) {
    if (!Array.isArray(files) || files.some((item) => typeof item !== "string")) {
      throw new Error("files must be an array of strings");
    }
    scope.files = files as string[];
  }
  const pattern = params.pattern;
  if (pattern !== undefined && pattern !== null) {
    if (typeof pattern !== "string") throw new Error("pattern must be a string");
    scope.pattern = pattern;
  }
  return scope;
}

function formatSummary(summary: LintTestRunSummary): string {
  const label = summary.kind === "lint" ? "lint" : "tests";
  const status = summary.ok ? "PASS" : "FAIL";
  const flags = [
    `exit=${summary.exitCode === null ? "null" : summary.exitCode}`,
    `${summary.durationMs}ms`,
    summary.timedOut ? "timed out" : "",
    summary.cancelled ? "cancelled" : "",
    summary.elided ? `elided ${summary.bytes.elidedStdout + summary.bytes.elidedStderr}B` : "",
  ].filter(Boolean);
  const parts = [`${label} ${status} · ${flags.join(" · ")} · cmd: ${summary.command}`];
  if (summary.stdout) parts.push(`--- stdout ---\n${summary.stdout}`);
  if (summary.stderr) parts.push(`--- stderr ---\n${summary.stderr}`);
  return parts.join("\n");
}

function summaryDetails(summary: LintTestRunSummary): Record<string, JsonValue> {
  return {
    kind: summary.kind,
    command: summary.command,
    exitCode: summary.exitCode,
    ok: summary.ok,
    truncated: summary.truncated,
    elided: summary.elided,
    timedOut: summary.timedOut,
    cancelled: summary.cancelled,
    durationMs: summary.durationMs,
    stdoutBytes: summary.bytes.stdout,
    stderrBytes: summary.bytes.stderr,
    elidedStdoutBytes: summary.bytes.elidedStdout,
    elidedStderrBytes: summary.bytes.elidedStderr,
    ...(summary.digest.stdout ? { stdoutDigest: summary.digest.stdout } : {}),
    ...(summary.digest.stderr ? { stderrDigest: summary.digest.stderr } : {}),
    ...(summary.scope.files ? { files: [...summary.scope.files] } : {}),
    ...(summary.scope.pattern ? { pattern: summary.scope.pattern } : {}),
  };
}

function summaryResult(summary: LintTestRunSummary): ToolResult {
  return {
    content: [{ type: "text", text: formatSummary(summary) }],
    details: summaryDetails(summary),
    ...(summary.ok ? {} : { isError: true }),
  };
}

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BudgetExhaustedError) {
      return {
        content: [{ type: "text", text: `${error.code}: ${error.message}` }],
        details: { code: error.code, dimension: error.dimension },
        isError: true,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: `EIO: ${message}` }],
      details: { code: "EIO" },
      isError: true,
    };
  }
}