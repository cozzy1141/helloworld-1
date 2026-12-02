/**
 * Composable MCP-proxy entry for the Worker.
 *
 * `src/index.js` is a built amalgam; Wave 3 does not edit it. This helper is the
 * source-level seam for the P8 `routeMcpProxy` gap: wrap the existing fetch
 * handler with `withMcpProxy` to route `/api/mcp/*` into `handleMcpProxy` while
 * everything else falls through unchanged. Switching the deployed entry to use
 * it is a separate, approval-gated step.
 *
 * Ownership: Worker group (P8 follow-up).
 */

import { MCP_ROUTE, handleMcpProxy, type McpProxyDeps, type McpProxyEnv } from "./mcp.ts";

export type WorkerFetch = (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;

export interface McpEntryOptions {
  mcp?: McpProxyDeps;
}

/** True for the proxy route itself and its sub-paths (`/api/mcp/_servers`, …). */
export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_ROUTE || pathname.startsWith(`${MCP_ROUTE}/`);
}

/**
 * Route MCP traffic to `handleMcpProxy`; delegate all other requests to `base`.
 * The proxy never consults cookies/authorization from the browser — only the
 * Worker-side allowlist in `MCP_SERVERS`.
 */
export function withMcpProxy(base: WorkerFetch, options: McpEntryOptions = {}): WorkerFetch {
  return (request, env, ctx) => {
    if (!isMcpPath(new URL(request.url).pathname)) return base(request, env, ctx);
    // `ctx.waitUntil` is threaded into the logging deps (audit 1834 F4): a rejected
    // D1 write is only observable while the runtime keeps the isolate alive, so
    // without that slot the failure warning could be dropped silently.
    const waitUntil = (ctx as { waitUntil?: (task: Promise<unknown>) => void } | undefined)?.waitUntil;
    const deps: McpProxyDeps = {
      ...(options.mcp ?? {}),
      ...(waitUntil ? { waitUntil: (task: Promise<unknown>) => waitUntil.call(ctx, task) } : {}),
    };
    return handleMcpProxy(request, (env ?? {}) as McpProxyEnv, deps);
  };
}