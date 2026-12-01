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
export const HOST_BRIDGE_CONTRACT_VERSION = "oa-host-bridge/1";
const SUPPORTED_MAJOR = 1;
/** Closed capability set. Adding a capability is a contract version bump. */
export const HOST_CAPABILITIES = [
    "webcontainer.node",
    "pyodide.python",
    "codemode.js",
    "vfs.opfs",
    "worker.proxy",
    "native.process",
];
export class HostBridgeError extends Error {
    code;
    capability;
    constructor(code, capability) {
        super(`host bridge: ${code}${capability ? ` (${capability})` : ""}`);
        this.name = "HostBridgeError";
        this.code = code;
        this.capability = capability;
    }
}
function isHostCapability(value) {
    return HOST_CAPABILITIES.includes(value);
}
function reasonForMissing(capability) {
    return capability === "native.process" ? "SERVER_EXEC_OUT_OF_SCOPE" : "RUNTIME_NOT_AVAILABLE";
}
function cloneHealth(health) {
    const capabilities = {};
    for (const capability of HOST_CAPABILITIES) {
        const entry = health.capabilities[capability];
        capabilities[capability] = { status: entry.status, reasonCode: entry.reasonCode };
    }
    return { ...health, capabilities };
}
function buildCapabilities(reported, reasonCode) {
    const capabilities = {};
    for (const capability of HOST_CAPABILITIES) {
        const raw = reported?.[capability];
        if (raw === "available") {
            capabilities[capability] = { status: "available", reasonCode: null };
        }
        else if (raw === "degraded") {
            capabilities[capability] = {
                status: "degraded",
                reasonCode: reasonCode && reasonCode !== "NONE" ? reasonCode : "CAPABILITY_DEGRADED",
            };
        }
        else {
            const fallback = reasonCode && reasonCode !== "NONE" ? reasonCode : reasonForMissing(capability);
            capabilities[capability] = { status: "unsupported", reasonCode: fallback };
        }
    }
    // Hard boundary: no adapter may turn a server-side process into a capability.
    capabilities["native.process"] = { status: "unsupported", reasonCode: "SERVER_EXEC_OUT_OF_SCOPE" };
    return capabilities;
}
function majorOf(version) {
    const match = /^oa-host-bridge\/(\d+)$/.exec(version);
    return match ? match[1] : null;
}
/** Read the browser injection points without importing browser-only packages. */
export function browserEnvironment() {
    const g = globalThis;
    const nav = g.navigator;
    const loc = g.location;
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
function hasInjectedRuntime(environment, key) {
    const value = environment.globals?.[key];
    return typeof value === "function" || (value !== null && typeof value === "object");
}
/** Pure detection: no runtime is started and no command is executed. */
export function detectHostCapabilities(environment) {
    const result = {};
    const present = {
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
export function createDetectedAdapter(environment) {
    return {
        version: HOST_BRIDGE_CONTRACT_VERSION,
        probe: () => {
            const detected = detectHostCapabilities(environment);
            const capabilities = {};
            for (const capability of HOST_CAPABILITIES)
                capabilities[capability] = detected[capability].status;
            return { capabilities };
        },
        invoke: (request) => ({
            ok: false,
            capability: request.capability,
            errorCode: "HOST_CALL_FAILED",
        }),
    };
}
export function createHostBridge(options = {}) {
    const environment = options.environment ?? browserEnvironment();
    const adapter = options.adapter ?? createDetectedAdapter(environment);
    const now = options.clock ?? (() => Date.now());
    const listeners = new Set();
    let probed = false;
    let probing = null;
    let inFlight = 0;
    let health = {
        status: "busy",
        reasonCode: "PROBE_IN_FLIGHT",
        contractVersion: HOST_BRIDGE_CONTRACT_VERSION,
        hostVersion: adapter.version ?? null,
        capabilities: buildCapabilities(undefined, "PROBE_NOT_RUN"),
        checkedAt: now(),
        boundary: "browser",
    };
    function publish(next) {
        health = next;
        for (const listener of [...listeners])
            listener(cloneHealth(health));
    }
    function snapshot() {
        return cloneHealth(health);
    }
    function gate(capability) {
        if (!probed)
            throw new HostBridgeError("PROBE_NOT_RUN", capability);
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
        if (entry.status === "degraded")
            throw new HostBridgeError("CAPABILITY_DEGRADED", capability);
        return entry;
    }
    function probe() {
        if (probing)
            return probing;
        probing = (async () => {
            publish({
                ...health,
                status: "busy",
                reasonCode: "PROBE_IN_FLIGHT",
                checkedAt: now(),
            });
            let reported;
            try {
                reported = await adapter.probe();
            }
            catch {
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
            const capabilities = buildCapabilities(versionMatches ? reported?.capabilities : undefined, versionMatches ? reported?.reasonCode : "HOST_VERSION_MISMATCH");
            const available = HOST_CAPABILITIES.filter((capability) => capabilities[capability].status === "available");
            const degraded = HOST_CAPABILITIES.filter((capability) => capabilities[capability].status === "degraded");
            const status = !versionMatches
                ? "unsupported"
                : degraded.length > 0
                    ? "degraded"
                    : available.length === 0
                        ? "unsupported"
                        : "ready";
            const reasonCode = !versionMatches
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
    async function invoke(request) {
        if (request.origin !== environment.origin) {
            throw new HostBridgeError("HOST_ORIGIN_BLOCKED", request.capability);
        }
        if (!isHostCapability(request.capability)) {
            throw new HostBridgeError("CAPABILITY_UNSUPPORTED");
        }
        gate(request.capability);
        if (inFlight > 0)
            throw new HostBridgeError("HOST_BUSY", request.capability);
        const before = snapshot();
        inFlight++;
        publish({ ...health, status: "busy", reasonCode: "HOST_BUSY", checkedAt: now() });
        let timer;
        try {
            const response = await Promise.race([
                Promise.resolve(adapter.invoke({ ...request })),
                new Promise((_resolve, reject) => {
                    if (request.signal?.aborted) {
                        reject(new HostBridgeError("HOST_CANCELLED", request.capability));
                        return;
                    }
                    request.signal?.addEventListener("abort", () => reject(new HostBridgeError("HOST_CANCELLED", request.capability)), { once: true });
                    if (request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs >= 0) {
                        timer = setTimeout(() => reject(new HostBridgeError("HOST_TIMEOUT", request.capability)), request.timeoutMs);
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
        }
        catch (error) {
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
        }
        finally {
            inFlight--;
            if (timer !== undefined)
                clearTimeout(timer);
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
