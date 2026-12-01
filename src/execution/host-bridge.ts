/**
 * Execution host bridge + structured host health (OA-P0-57A · issue #57 P0).
 *
 * A "host" here is the browser tab's JS runtime set (WebContainer / Pyodide /
 * QuickJS-codemode + OPFS VFS) and, optionally, a same-origin adapter injected
 * by the page. Workers remain proxy/gateway/D1-log only; there is deliberately
 * no server-side execution sandbox and no ACP agent body in this module.
 *
 * Detection-only by default: a missing runtime is reported as `unsupported`
 * with a reason code, never as a silent success. Real calls require an
 * explicitly injected adapter (mock adapters are fine for demos/tests).
 *
 * Pure TS module: no runtime imports, all clocks/environments injectable.
 */

/** Protocol identity used for version negotiation. major = 1. */
export const HOST_BRIDGE_CONTRACT_VERSION = "oa-host-bridge/1" as const;
const SUPPORTED_MAJOR = 1;

/** Closed capability set. Adding a capability is a contract version bump. */
export const HOST_CAPABILITIES = [
  "webcontainer.node",
  "pyodide.python",
  "codemode.js",
  "vfs.opfs",
  "worker.proxy",
  "native.process",
] as const;
export type HostCapability = (typeof HOST_CAPABILITIES)[number];

export type HostCapabilityStatus = "available" | "degraded" | "unsupported";
export type HostHealthStatus = "ready" | "busy" | "degraded" | "unsupported";

/** Closed reason-code enum shared by health snapshots and typed errors. */
export type HostBridgeReasonCode =
  | "NONE"
  | "PROBE_IN_FLIGHT"
  | "PROBE_NOT_RUN"
  | "CAPABILITY_UNSUPPORTED"
  | "ALL_CAPABILITIES_UNAVAILABLE"
  | "CAPABILITY_DEGRADED"
  | "HOST_PROBE_FAILED"
  | "HOST_VERSION_MISMATCH"
  | "HOST_ORIGIN_BLOCKED"
  | "HOST_BUSY"
  | "HOST_CALL_FAILED"
  | "HOST_CANCELLED"
  | "HOST_TIMEOUT"
  | "RUNTIME_NOT_AVAILABLE"
  | "SERVER_EXEC_OUT_OF_SCOPE";

export interface HostCapabilityHealth {
  status: HostCapabilityStatus;
  reasonCode: HostBridgeReasonCode | null;
}

/** Machine-readable health. Contains reason codes only: no tokens, URLs or raw errors. */
export interface HostHealth {
  status: HostHealthStatus;
  reasonCode: HostBridgeReasonCode | null;
  contractVersion: typeof HOST_BRIDGE_CONTRACT_VERSION;
  hostVersion: string | null;
  capabilities: Record<HostCapability, HostCapabilityHealth>;
  checkedAt: number;
  boundary: "browser";
}

export interface HostBridgeRequest {
  capability: HostCapability;
  /** Must equal the browser's location.origin; cross-origin calls are refused. */
  origin: string;
  operation: string;
  payload?: unknown;
  /**
   * Name of the provider credential to resolve before invoking the adapter.
   * This is a key, never the secret itself. When absent the call path is
   * byte-identical to the pre-wiring bridge (no resolver, no request rewrite).
   */
  credentialKey?: string;
  /** Injected plaintext, memory-only; never serialized into health or errors. */
  credential?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Resolver contract implemented by `host-credentials.ts` (env or vault). */
export interface HostCredentialResolver {
  readonly source: "env" | "vault";
  resolve(key: string): Promise<string>;
}

export interface HostBridgeResponse {
  ok: boolean;
  capability: HostCapability;
  result?: unknown;
  errorCode?: HostBridgeReasonCode;
}

export interface HostBridgeProbeResult {
  capabilities: Partial<Record<HostCapability, HostCapabilityStatus>>;
  reasonCode?: HostBridgeReasonCode;
}

/**
 * Injectable host adapter. `version` is negotiated before any invoke;
 * `probe()` may be async (handshake) but must settle or the bridge degrades.
 */
export interface HostBridgeAdapter {
  readonly version: string;
  probe(): Promise<HostBridgeProbeResult> | HostBridgeProbeResult;
  invoke(request: HostBridgeRequest): Promise<HostBridgeResponse> | HostBridgeResponse;
}

/** Browser-side detection surface. All fields are optional for Node backtests. */
export interface HostBridgeEnvironment {
  origin?: string;
  fetch?: unknown;
  storage?: unknown;
  globals?: Record<string, unknown>;
}

export class HostBridgeError extends Error {
  readonly code: HostBridgeReasonCode;
  readonly capability?: HostCapability;

  constructor(code: HostBridgeReasonCode, capability?: HostCapability) {
    super(`host bridge: ${code}${capability ? ` (${capability})` : ""}`);
    this.name = "HostBridgeError";
    this.code = code;
    this.capability = capability;
  }
}

function isHostCapability(value: string): value is HostCapability {
  return (HOST_CAPABILITIES as readonly string[]).includes(value);
}

function reasonForMissing(capability: HostCapability): HostBridgeReasonCode {
  return capability === "native.process" ? "SERVER_EXEC_OUT_OF_SCOPE" : "RUNTIME_NOT_AVAILABLE";
}

function cloneHealth(health: HostHealth): HostHealth {
  const capabilities = {} as Record<HostCapability, HostCapabilityHealth>;
  for (const capability of HOST_CAPABILITIES) {
    const entry = health.capabilities[capability];
    capabilities[capability] = { status: entry.status, reasonCode: entry.reasonCode };
  }
  return { ...health, capabilities };
}

function buildCapabilities(
  reported: HostBridgeProbeResult["capabilities"] | undefined,
  reasonCode: HostBridgeReasonCode | undefined,
): Record<HostCapability, HostCapabilityHealth> {
  const capabilities = {} as Record<HostCapability, HostCapabilityHealth>;
  for (const capability of HOST_CAPABILITIES) {
    const raw = reported?.[capability];
    if (raw === "available") {
      capabilities[capability] = { status: "available", reasonCode: null };
    } else if (raw === "degraded") {
      capabilities[capability] = {
        status: "degraded",
        reasonCode: reasonCode && reasonCode !== "NONE" ? reasonCode : "CAPABILITY_DEGRADED",
      };
    } else {
      const fallback = reasonCode && reasonCode !== "NONE" ? reasonCode : reasonForMissing(capability);
      capabilities[capability] = { status: "unsupported", reasonCode: fallback };
    }
  }
  // Hard boundary: no adapter may turn a server-side process into a capability.
  capabilities["native.process"] = { status: "unsupported", reasonCode: "SERVER_EXEC_OUT_OF_SCOPE" };
  return capabilities;
}

function majorOf(version: string): string | null {
  const match = /^oa-host-bridge\/(\d+)$/.exec(version);
  return match ? match[1] : null;
}

/** Read the browser injection points without importing browser-only packages. */
export function browserEnvironment(): HostBridgeEnvironment {
  const g = globalThis as unknown as Record<string, unknown>;
  const nav = g.navigator as { storage?: { getDirectory?: unknown } } | undefined;
  const loc = g.location as { origin?: string } | undefined;
  return {
    origin: loc?.origin,
    fetch: typeof g.fetch === "function" ? g.fetch : undefined,
    storage: nav?.storage?.getDirectory,
    globals: {
      __piWebContainerFactory: g.__piWebContainerFactory,
      __piPyodideFactory: g.__piPyodideFactory,
      __piQuickJsFactory: g.__piQuickJsFactory,
    },
  };
}

function hasInjectedRuntime(environment: HostBridgeEnvironment, key: string): boolean {
  const value = environment.globals?.[key];
  return typeof value === "function" || (value !== null && typeof value === "object");
}

/** Pure detection: no runtime is started and no command is executed. */
export function detectHostCapabilities(
  environment: HostBridgeEnvironment,
): Record<HostCapability, HostCapabilityHealth> {
  const result = {} as Record<HostCapability, HostCapabilityHealth>;
  const present: Partial<Record<HostCapability, boolean>> = {
    "webcontainer.node": hasInjectedRuntime(environment, "__piWebContainerFactory"),
    "pyodide.python": hasInjectedRuntime(environment, "__piPyodideFactory"),
    "codemode.js": hasInjectedRuntime(environment, "__piQuickJsFactory"),
    "vfs.opfs": typeof environment.storage === "function" || typeof environment.storage === "object",
    "worker.proxy": Boolean(environment.origin) && typeof environment.fetch === "function",
    "native.process": false,
  };
  for (const capability of HOST_CAPABILITIES) {
    result[capability] = present[capability]
      ? { status: "available", reasonCode: null }
      : { status: "unsupported", reasonCode: reasonForMissing(capability) };
  }
  return result;
}

/**
 * Detection-only adapter used when the page injects nothing. It can report
 * `ready` (runtime factories exist) but never claims an execution happened:
 * `invoke` refuses with HOST_CALL_FAILED until a real adapter is supplied.
 */
export function createDetectedAdapter(environment: HostBridgeEnvironment): HostBridgeAdapter {
  return {
    version: HOST_BRIDGE_CONTRACT_VERSION,
    probe: () => {
      const detected = detectHostCapabilities(environment);
      const capabilities = {} as Partial<Record<HostCapability, HostCapabilityStatus>>;
      for (const capability of HOST_CAPABILITIES) capabilities[capability] = detected[capability].status;
      return { capabilities };
    },
    invoke: (request) => ({
      ok: false,
      capability: request.capability,
      errorCode: "HOST_CALL_FAILED",
    }),
  };
}

export interface HostBridge {
  probe(): Promise<HostHealth>;
  health(): HostHealth;
  requireCapability(capability: HostCapability): HostCapabilityHealth;
  invoke(request: HostBridgeRequest): Promise<HostBridgeResponse>;
  subscribe(listener: (health: HostHealth) => void): () => void;
}

export interface HostBridgeOptions {
  adapter?: HostBridgeAdapter;
  environment?: HostBridgeEnvironment;
  clock?: () => number;
  /** Optional credential gate. Without it, credentialed calls fail closed. */
  credentialResolver?: HostCredentialResolver;
}

export function createHostBridge(options: HostBridgeOptions = {}): HostBridge {
  const environment = options.environment ?? browserEnvironment();
  const adapter = options.adapter ?? createDetectedAdapter(environment);
  const credentialResolver = options.credentialResolver;
  const now = options.clock ?? (() => Date.now());
  const listeners = new Set<(health: HostHealth) => void>();
  let probed = false;
  let probing: Promise<HostHealth> | null = null;
  let inFlight = 0;

  let health: HostHealth = {
    status: "busy",
    reasonCode: "PROBE_IN_FLIGHT",
    contractVersion: HOST_BRIDGE_CONTRACT_VERSION,
    hostVersion: adapter.version ?? null,
    capabilities: buildCapabilities(undefined, "PROBE_NOT_RUN"),
    checkedAt: now(),
    boundary: "browser",
  };

  function publish(next: HostHealth): void {
    health = next;
    for (const listener of [...listeners]) listener(cloneHealth(health));
  }

  function snapshot(): HostHealth {
    return cloneHealth(health);
  }

  function gate(capability: HostCapability): HostCapabilityHealth {
    if (!probed) throw new HostBridgeError("PROBE_NOT_RUN", capability);
    if (health.status === "unsupported" && health.reasonCode === "HOST_VERSION_MISMATCH") {
      throw new HostBridgeError("HOST_VERSION_MISMATCH", capability);
    }
    if (capability === "native.process") {
      throw new HostBridgeError("SERVER_EXEC_OUT_OF_SCOPE", capability);
    }
    const entry = health.capabilities[capability];
    if (!entry || entry.status === "unsupported") {
      throw new HostBridgeError(entry?.reasonCode ?? "CAPABILITY_UNSUPPORTED", capability);
    }
    if (entry.status === "degraded") throw new HostBridgeError("CAPABILITY_DEGRADED", capability);
    return entry;
  }

  function probe(): Promise<HostHealth> {
    if (probing) return probing;
    probing = (async () => {
      publish({
        ...health,
        status: "busy",
        reasonCode: "PROBE_IN_FLIGHT",
        checkedAt: now(),
      });
      let reported: HostBridgeProbeResult;
      try {
        reported = await adapter.probe();
      } catch {
        publish({
          status: "degraded",
          reasonCode: "HOST_PROBE_FAILED",
          contractVersion: HOST_BRIDGE_CONTRACT_VERSION,
          hostVersion: adapter.version ?? null,
          capabilities: buildCapabilities(undefined, "HOST_PROBE_FAILED"),
          checkedAt: now(),
          boundary: "browser",
        });
        probed = true;
        return snapshot();
      }

      const versionMatches = majorOf(String(adapter.version ?? "")) === String(SUPPORTED_MAJOR);
      const capabilities = buildCapabilities(
        versionMatches ? reported?.capabilities : undefined,
        versionMatches ? reported?.reasonCode : "HOST_VERSION_MISMATCH",
      );
      const available = HOST_CAPABILITIES.filter((capability) => capabilities[capability].status === "available");
      const degraded = HOST_CAPABILITIES.filter((capability) => capabilities[capability].status === "degraded");
      const status: HostHealthStatus = !versionMatches
        ? "unsupported"
        : degraded.length > 0
          ? "degraded"
          : available.length === 0
            ? "unsupported"
            : "ready";
      const reasonCode: HostBridgeReasonCode | null = !versionMatches
        ? "HOST_VERSION_MISMATCH"
        : degraded.length > 0
          ? "CAPABILITY_DEGRADED"
          : available.length === 0
            ? "ALL_CAPABILITIES_UNAVAILABLE"
            : null;

      publish({
        status,
        reasonCode,
        contractVersion: HOST_BRIDGE_CONTRACT_VERSION,
        hostVersion: adapter.version ?? null,
        capabilities,
        checkedAt: now(),
        boundary: "browser",
      });
      probed = true;
      return snapshot();
    })().finally(() => {
      probing = null;
    });
    return probing;
  }

  /** Resolve a credential without ever surfacing its value in an error/log. */
  async function credentialedRequest(request: HostBridgeRequest): Promise<HostBridgeRequest> {
    const key = request.credentialKey;
    if (key === undefined) return request;
    if (!credentialResolver) throw new HostBridgeError("HOST_CALL_FAILED", request.capability);
    let credential: string;
    try {
      credential = await credentialResolver.resolve(key);
      if (typeof credential !== "string" || credential.length === 0) {
        throw new Error("empty credential");
      }
    } catch {
      publish({
        ...health,
        status: "degraded",
        reasonCode: "HOST_CALL_FAILED",
        capabilities: {
          ...health.capabilities,
          [request.capability]: { status: "degraded", reasonCode: "HOST_CALL_FAILED" },
        },
        checkedAt: now(),
      });
      throw new HostBridgeError("HOST_CALL_FAILED", request.capability);
    }
    const { credentialKey: _unused, ...rest } = request;
    return { ...rest, credential };
  }

  async function invoke(request: HostBridgeRequest): Promise<HostBridgeResponse> {
    if (request.origin !== environment.origin) {
      throw new HostBridgeError("HOST_ORIGIN_BLOCKED", request.capability);
    }
    if (!isHostCapability(request.capability)) {
      throw new HostBridgeError("CAPABILITY_UNSUPPORTED");
    }
    gate(request.capability);
    const adapterRequest = await credentialedRequest(request);
    if (inFlight > 0) throw new HostBridgeError("HOST_BUSY", request.capability);

    const before = snapshot();
    inFlight++;
    publish({ ...health, status: "busy", reasonCode: "HOST_BUSY", checkedAt: now() });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        Promise.resolve(adapter.invoke(adapterRequest)),
        new Promise<never>((_resolve, reject) => {
          if (request.signal?.aborted) {
            reject(new HostBridgeError("HOST_CANCELLED", request.capability));
            return;
          }
          request.signal?.addEventListener(
            "abort",
            () => reject(new HostBridgeError("HOST_CANCELLED", request.capability)),
            { once: true },
          );
          if (request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs >= 0) {
            timer = setTimeout(
              () => reject(new HostBridgeError("HOST_TIMEOUT", request.capability)),
              request.timeoutMs,
            );
          }
        }),
      ]);
      if (!response || response.ok !== true) {
        throw new HostBridgeError(response?.errorCode ?? "HOST_CALL_FAILED", request.capability);
      }
      // A completed call restores the previous status; it never silently
      // upgrades a degraded bridge to ready.
      publish({ ...before, checkedAt: now() });
      return response;
    } catch (error) {
      const code = error instanceof HostBridgeError ? error.code : "HOST_CALL_FAILED";
      publish({
        ...health,
        status: "degraded",
        reasonCode: code,
        capabilities: {
          ...health.capabilities,
          [request.capability]: { status: "degraded", reasonCode: code },
        },
        checkedAt: now(),
      });
      throw error instanceof HostBridgeError ? error : new HostBridgeError(code, request.capability);
    } finally {
      inFlight--;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    probe,
    health: snapshot,
    requireCapability: (capability) => {
      const entry = gate(capability);
      return { status: entry.status, reasonCode: entry.reasonCode };
    },
    invoke,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
