/**
 * Terminal command → execution backend dispatch (OA-GAP-Q2).
 *
 * Pure function, no side effects: the Terminal panel receives one typed line
 * and must not send every line to a single backend. Before Q2 the live shell
 * only injected Pyodide, so shell/Node lines (`ls`, `node -v`) were executed
 * as Python source and failed with Python errors. This router sorts lines by
 * the executable / leading construct that is actually typed:
 *
 *   python/python3/py (incl. `-c`)          → pyodide   (browser WASM Python)
 *   node/npm/npx/yarn/pnpm, bash/sh, other  → webcontainer (browser jsh/Node)
 *   console. / Math. restricted JS          → codemode  (QuickJS sandbox)
 *   bare Python constructs (print/import/…) → pyodide
 *
 * Anything unrecognised falls through to WebContainer as a shell line — the
 * same place real shells send unknown words — rather than being guessed into
 * Python. When the routed backend is unavailable the caller surfaces a
 * structured message; this module never executes anything itself.
 */

import type { ExecutionBackendKind } from "../contracts/execution-backend.ts";
import { shellSplit } from "./backends.ts";

export interface TerminalRoute {
  kind: ExecutionBackendKind;
  language: string;
  /** What is handed to the routed backend (python `-c` payloads unwrapped). */
  command: string;
  /** Stable, machine-readable reason for the route (asserted in tests). */
  reason: string;
}

const PYTHON_HEADS = new Set(["python", "python3", "py"]);
const NODE_HEADS = new Set(["node", "nodejs", "npm", "npx", "yarn", "pnpm"]);
const PYTHON_CONSTRUCT =
  /^(?:print\s*\(|import\s+\S|from\s+\S+\s+import\b|def\s+[A-Za-z_]\w*\s*\(|class\s+[A-Za-z_]\w*|pip3?\b)/;

function headWord(tokens: string[] | null, trimmed: string): string {
  const first = tokens?.[0] ?? trimmed.split(/\s+/)[0] ?? "";
  // /usr/bin/node → node; ./script.sh keeps its name (not a routed head).
  return first.replace(/^\/(?:[^/]+\/)*/, "");
}

export function routeTerminalCommand(rawCommand: string): TerminalRoute {
  const command = rawCommand.trim();
  if (!command) {
    return { kind: "webcontainer", language: "shell", command, reason: "empty" };
  }

  let tokens: string[] | null = null;
  try {
    tokens = shellSplit(command);
  } catch {
    tokens = null;
  }
  const head = headWord(tokens, command);

  if (PYTHON_HEADS.has(head)) {
    const flagIndex = tokens?.indexOf("-c") ?? -1;
    if (tokens && flagIndex > 0 && flagIndex < tokens.length - 1) {
      return {
        kind: "pyodide",
        language: "python",
        command: tokens.slice(flagIndex + 1).join(" "),
        reason: "python -c payload",
      };
    }
    return {
      kind: "pyodide",
      language: "python",
      command: tokens && tokens.length > 1 ? tokens.slice(1).join(" ") : command,
      reason: "python executable",
    };
  }

  if (NODE_HEADS.has(head)) {
    return {
      kind: "webcontainer",
      language: head === "node" || head === "nodejs" ? "node" : "shell",
      command,
      reason: "node/npm-family executable",
    };
  }

  if (/^console\./.test(command) || /^Math\./.test(command)) {
    return { kind: "codemode", language: "codemode", command, reason: "restricted JS construct" };
  }

  if (PYTHON_CONSTRUCT.test(command)) {
    return { kind: "pyodide", language: "python", command, reason: "bare python construct" };
  }

  return { kind: "webcontainer", language: "shell", command, reason: "shell line" };
}
