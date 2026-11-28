/**
 * Wave 6 model transport: OpenAI-compatible provider requests tunnelled
 * through the same-origin Worker `/api/proxy`.
 *
 * The browser never talks to models.dev at runtime, and no API key is placed in
 * source or URLs: pi-ai puts it in the Authorization header, which the Worker
 * proxy forwards verbatim. The proxy envelope shape (`{url, headers, body}`)
 * matches Worker `handleProxy` exactly — body MUST be a JSON object, because
 * the Worker serialises it again.
 *
 * Ownership: provider transport (Wave 6).
 */

import type { FetchFunction, Model, Provider, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AppSettings } from "./settings.ts";

export const PROXY_ENDPOINT = "/api/proxy";

/**
 * Upstream OpenCode Go routers reject requests without a stable per-session id.
 * The id is created once per session (see `createWave3Services`) and stored in
 * the session JSONL header, so every proxied request of that session reuses it.
 */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

async function bodyObject(body: BodyInit | null | undefined): Promise<Record<string, unknown> | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") {
    if (!body) return undefined;
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return { raw: body };
    }
  }
  const text = await new Response(body).text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text };
  }
}

/** A `fetch` replacement that rewrites an upstream request into POST /api/proxy. */
export function createProxyFetch(
  endpoint: string = PROXY_ENDPOINT,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  opencodeSessionId?: string,
): FetchFunction {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const headers: Record<string, string> = {};
    const merged = new Headers(init?.headers);
    // Set once per proxy fetch instance: pi-ai may issue several upstream
    // requests (retries/tool turns); they must all carry the same session id.
    if (opencodeSessionId) merged.set(OPENCODE_SESSION_HEADER, opencodeSessionId);
    merged.forEach((value, key) => {
      headers[key] = value;
    });
    const payload = {
      url,
      headers,
      body: await bodyObject(init?.body),
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: init?.signal,
    });
  }) as FetchFunction;
}

/**
 * Build the agent loop's stream function from a provider factory + settings.
 *
 * Only `provider.streamSimple` is used; the model object is copied so the
 * factory's hardcoded base URL and hardcoded price are both replaced by the
 * user's gateway and the committed catalog price.
 */
export function createGatewayStreamFn(
  provider: Provider,
  settings: AppSettings,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  endpoint: string = PROXY_ENDPOINT,
  opencodeSessionId?: string,
): StreamFn {
  const proxyFetch = createProxyFetch(endpoint, fetchImpl, opencodeSessionId);
  return (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const gatewayModel = {
      ...model,
      baseUrl: settings.baseUrl.replace(/\/$/, ""),
      // Prices come from the vendored models.dev snapshot via the usage
      // ledger, not from pi-ai's built-in table. pi-1.6.1's calculateCost()
      // dereferences model.cost.tiers on message_end, so a neutral zero-rate
      // cost object is required (undefined throws and discards a good turn).
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as unknown as Model<any>;
    return provider.streamSimple(gatewayModel, context, {
      ...(options ?? {}),
      apiKey: settings.apiKey,
      fetch: proxyFetch,
    });
  };
}
