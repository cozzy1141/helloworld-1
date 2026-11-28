/**
 * Tool call → execution backend router (OA-Wave7 · tool execution layer).
 *
 * Consumes the frozen `tool.ts` / `execution-backend.ts` contracts. Routing is
 * intentionally explicit and total: unknown tool names and unknown languages
 * produce a structured `isError` decision instead of silently succeeding.
 *
 *   shell / bash / node / npm  → webcontainer (browser jsh)
 *   python / py                → pyodide (browser WASM)
 *   codemode / quickjs / restricted JS → codemode (QuickJS)
 *
 * This module contains no side effects and imports no runtime dependency.
 */

import type { ExecutionBackendKind } from "../contracts/execution-backend.ts";
import type { JsonValue, ToolCallBlock, ToolResult } from "../contracts/tool.ts";

export type RoutableKind = Exclude<ExecutionBackendKind, "noop">;

export interface RouteRequest {
  name: string;
  arguments?: Record<string, JsonValue>;
  language?: string;
}

export type RouteErrorCode = "ETOOL" | "ELANG" | "EARGS";

export interface RouteFailure {
  ok: false;
  code: RouteErrorCode;
  message: string;
}

export interface RouteSuccess {
  ok: true;
  kind: RoutableKind;
  language: string;
  /** Command (webcontainer) or source (pyodide / codemode). */
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  maxOutputBytes?: number;
  /** Drives the post-write lint/test gate in toolLoop. */
  mutatesFiles: boolean;
}

export type RouteDecision = RouteFailure | RouteSuccess;

const SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "sh",
  "node",
  "npm",
  "npx",
  "run_shell",
  "run_shell_command",
  "run_command",
  "run_node",
  "exec",
  "execute",
]);
const PYTHON_TOOLS = new Set(["python", "python3", "py", "run_python", "python_exec"]);
const CODEMODE_TOOLS = new Set([
  "codemode",
  "quickjs",
  "js",
  "javascript",
  "run_js",
  "eval_js",
]);

const SHELL_LANGS = new Set(["shell", "bash", "sh", "node", "nodejs", "cmd"]);
const PY_LANGS = new Set(["python", "python3", "py"]);
const CODE_LANGS = new Set(["codemode", "quickjs", "js", "javascript"]);

const WRITE_PATTERNS = [
  />\s*[^\s]/,
  />>\s*[^\s]/,
  /\btee\b/,
  /\b(?:mkdir|touch|mv|cp|rm|sed|install)\b/,
  /\b(?:open|write|writeFile|fs\.writeFileSync)\s*\(/,
  /\bwith\s+open\s*\(/,
];

function asString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asEnv(value: JsonValue | undefined): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") env[key] = item;
  }
  return Object.keys(env).length ? env : undefined;
}

function fail(code: RouteErrorCode, message: string): RouteFailure {
  return { ok: false, code, message };
}

/** Normalize the text-tool-call protocol into a routing request. */
export function toRouteRequest(call: ToolCallBlock | RouteRequest): RouteRequest {
  if ("arguments" in call && call.arguments && typeof call.arguments === "object") {
    const language = asString((call.arguments as Record<string, JsonValue>).language);
    return {
      name: call.name,
      arguments: call.arguments as Record<string, JsonValue>,
      ...(language ? { language } : {}),
    };
  }
  return { name: call.name, ...("language" in call && call.language ? { language: call.language } : {}) };
}

/**
 * Decide where a tool call must run. Never guesses on an unknown name or
 * language: those are hard errors with a stable code.
 */
export function routeToolCall(input: ToolCallBlock | RouteRequest): RouteDecision {
  const request = toRouteRequest(input);
  const name = request.name.toLowerCase();
  const args = request.arguments ?? {};
  const languageArg = request.language ?? asString(args.language);
  const language = languageArg?.toLowerCase();
  const restricted = args.restricted === true;

  let kind: RoutableKind;
  let resolvedLanguage: string;
  if (language !== undefined && language !== "") {
    if (SHELL_LANGS.has(language)) {
      kind = "webcontainer";
    } else if (PY_LANGS.has(language)) {
      kind = "pyodide";
    } else if (CODE_LANGS.has(language)) {
      kind = restricted || CODE_LANGS.has(name) || name === "run_js" || name === "eval_js"
        ? "codemode"
        : "webcontainer";
    } else {
      return fail("ELANG", `ELANG: unsupported language "${language}" (expected shell/bash/node/python/codemode)`);
    }
    resolvedLanguage = language;
  } else if (SHELL_TOOLS.has(name)) {
    kind = "webcontainer";
    resolvedLanguage = name === "node" || name === "run_node" ? "node" : "shell";
  } else if (PYTHON_TOOLS.has(name)) {
    kind = "pyodide";
    resolvedLanguage = "python";
  } else if (CODEMODE_TOOLS.has(name)) {
    kind = "codemode";
    resolvedLanguage = "codemode";
  } else {
    return fail("ETOOL", `ETOOL: unknown tool "${request.name}" (no execution backend is registered for it)`);
  }

  const command = asString(args.command) ?? asString(args.code) ?? asString(args.script) ?? asString(args.cmd);
  if (command === undefined) {
    return fail("EARGS", "EARGS: tool call requires a string 'command' or 'code' argument");
  }

  const decision: RouteSuccess = {
    ok: true,
    kind,
    language: resolvedLanguage,
    command,
    mutatesFiles: WRITE_PATTERNS.some((pattern) => pattern.test(command)),
  };
  const cwd = asString(args.cwd);
  const stdin = asString(args.stdin);
  const timeoutMs = asNumber(args.timeoutMs);
  const maxOutputBytes = asNumber(args.maxOutputBytes);
  const env = asEnv(args.env);
  if (cwd !== undefined) decision.cwd = cwd;
  if (stdin !== undefined) decision.stdin = stdin;
  if (timeoutMs !== undefined) decision.timeoutMs = timeoutMs;
  if (maxOutputBytes !== undefined) decision.maxOutputBytes = maxOutputBytes;
  if (env !== undefined) decision.env = env;
  return decision;
}

export function routeErrorResult(failure: RouteFailure, toolCallId = "unknown"): ToolResult {
  return {
    content: [{ type: "text", text: `${failure.code}: ${failure.message}` }],
    details: { code: failure.code, stage: "route", toolCallId },
    isError: true,
  };
}

/** Router object form, convenient for the App shell once it is wired later. */
export class ToolRouter {
  route(call: ToolCallBlock | RouteRequest): RouteDecision {
    return routeToolCall(call);
  }
}
