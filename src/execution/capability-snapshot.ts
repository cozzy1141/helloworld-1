/**
 * Catalog capability snapshot (OA-P1-14C, first slice).
 *
 * Capability ids, contract version and reason codes come from the single
 * source of truth, the pure OA-P0-57A host bridge contract
 * (`src/execution/host-bridge.ts`). This module never invents new names. It is
 * detection/diff/persistence only: no writes, no rollback, no secrets, no
 * server.
 *
 * Pure TS module: imports only the dependency-free host-bridge contract;
 * clock and storage are injectable.
 */

import {
  HOST_BRIDGE_CONTRACT_VERSION,
  HOST_BRIDGE_REASON_CODES,
  HOST_CAPABILITIES,
  type HostBridgeReasonCode,
  type HostCapability,
} from "./host-bridge.ts";

/** Snapshot format version. A capability-set change requires a bump. */
export const SNAPSHOT_SCHEMA_VERSION = "oa-capability-snapshot/1" as const;
/** Canonical localStorage key for the most recent snapshot. */
export const SNAPSHOT_STORAGE_KEY = "oa.capability-snapshot.14c.v1" as const;

// Re-exported for existing snapshot consumers; both are owned by host-bridge.
export { HOST_BRIDGE_CONTRACT_VERSION, HOST_CAPABILITIES };
export type { HostCapability };

/** Where the capability is captured; worker is proxy-only, never execution. */
export type SnapshotSource = "host" | "browser" | "worker";
export type CapabilityStatus = "available" | "degraded" | "unsupported";

/** Closed reason-code enum, owned by the host-bridge contract. */
export type SnapshotReasonCode = HostBridgeReasonCode;

const STATUSES: readonly CapabilityStatus[] = ["available", "degraded", "unsupported"];

/** Ownership of each capability, per the host-bridge contract. */
export const CAPABILITY_SOURCES: Readonly<Record<HostCapability, SnapshotSource>> = {
  "webcontainer.node": "host",
  "pyodide.python": "host",
  "codemode.js": "host",
  "vfs.opfs": "browser",
  "worker.proxy": "worker",
  "native.process": "host",
};

export interface CapabilitySnapshotEntry {
  capability: HostCapability;
  version: string | null;
  supported: boolean;
  status: CapabilityStatus;
  reasonCode: SnapshotReasonCode | null;
  source: SnapshotSource;
}

export interface CapabilitySnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  hostContractVersion: typeof HOST_BRIDGE_CONTRACT_VERSION;
  hostVersion: string | null;
  capturedAt: number;
  boundary: "browser";
  capabilities: Record<HostCapability, CapabilitySnapshotEntry>;
}

/** Structurally compatible with OA-P0-57A's HostHealth.capabilities entries. */
export interface CapabilityHealthInput {
  status: CapabilityStatus;
  reasonCode?: SnapshotReasonCode | null;
  version?: string | null;
}

/** Structurally compatible with OA-P0-57A's HostHealth (a subset suffices). */
export interface CapabilityHealthSource {
  hostVersion?: string | null;
  capabilities?: Partial<Record<HostCapability, CapabilityHealthInput>>;
}

export interface TakeSnapshotOptions {
  /** Result of bridge.probe()/bridge.health(); omit to report everything missing. */
  health?: CapabilityHealthSource;
  /** Injected clock for deterministic backtests. */
  clock?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStatus(value: unknown): value is CapabilityStatus {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

function isReasonCode(value: unknown): value is SnapshotReasonCode {
  return typeof value === "string" && (HOST_BRIDGE_REASON_CODES as readonly string[]).includes(value);
}

function reasonForMissing(capability: HostCapability): SnapshotReasonCode {
  return capability === "native.process" ? "SERVER_EXEC_OUT_OF_SCOPE" : "RUNTIME_NOT_AVAILABLE";
}

/**
 * Capture one snapshot. Missing/invalid inputs are explicit `unsupported`
 * entries, never silent successes; native.process is always refused.
 */
export function takeCapabilitySnapshot(options: TakeSnapshotOptions = {}): CapabilitySnapshot {
  const now = options.clock ?? (() => Date.now());
  const health = options.health;
  const hostVersion =
    health && typeof health.hostVersion === "string" ? health.hostVersion : null;
  const capabilities = {} as Record<HostCapability, CapabilitySnapshotEntry>;

  for (const capability of HOST_CAPABILITIES) {
    if (capability === "native.process") {
      capabilities[capability] = {
        capability,
        version: null,
        supported: false,
        status: "unsupported",
        reasonCode: "SERVER_EXEC_OUT_OF_SCOPE",
        source: CAPABILITY_SOURCES[capability],
      };
      continue;
    }

    const raw = health?.capabilities?.[capability];
    const status: CapabilityStatus = isRecord(raw) && isStatus(raw.status) ? raw.status : "unsupported";
    const supported = status !== "unsupported";
    const declaredReason = isRecord(raw) && raw.reasonCode !== undefined ? raw.reasonCode : null;
    let reasonCode: SnapshotReasonCode | null;
    if (!supported) {
      reasonCode = isReasonCode(declaredReason) ? declaredReason : reasonForMissing(capability);
    } else if (status === "degraded") {
      reasonCode = isReasonCode(declaredReason) ? declaredReason : "CAPABILITY_DEGRADED";
    } else {
      reasonCode = null;
    }

    const declaredVersion = isRecord(raw) && typeof raw.version === "string" ? raw.version : null;
    capabilities[capability] = {
      capability,
      version: supported ? (declaredVersion ?? hostVersion) : null,
      supported,
      status,
      reasonCode,
      source: CAPABILITY_SOURCES[capability],
    };
  }

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    hostContractVersion: HOST_BRIDGE_CONTRACT_VERSION,
    hostVersion,
    capturedAt: now(),
    boundary: "browser",
    capabilities,
  };
}

export type CapabilityChangeKind = "added" | "removed" | "version_changed";

export interface CapabilityChange {
  kind: CapabilityChangeKind;
  capability: HostCapability;
  before: string | null;
  after: string | null;
}

/** Pure two-snapshot diff: added / removed / version_changed, in capability order. */
export function diffSnapshots(
  before: CapabilitySnapshot,
  after: CapabilitySnapshot,
): CapabilityChange[] {
  const changes: CapabilityChange[] = [];
  for (const capability of HOST_CAPABILITIES) {
    const oldEntry = before.capabilities[capability];
    const newEntry = after.capabilities[capability];
    const oldVersion = oldEntry.supported ? oldEntry.version : null;
    const newVersion = newEntry.supported ? newEntry.version : null;

    if (!oldEntry.supported && newEntry.supported) {
      changes.push({ kind: "added", capability, before: null, after: newVersion });
    } else if (oldEntry.supported && !newEntry.supported) {
      changes.push({ kind: "removed", capability, before: oldVersion, after: null });
    } else if (oldEntry.supported && newEntry.supported && oldVersion !== newVersion) {
      changes.push({ kind: "version_changed", capability, before: oldVersion, after: newVersion });
    }
  }
  return changes;
}

/** Minimal front-end storage surface (localStorage, or an IndexedDB adapter). */
export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultSnapshotStorage(): SnapshotStorage {
  const candidate = (globalThis as { localStorage?: SnapshotStorage }).localStorage;
  if (
    !candidate ||
    typeof candidate.getItem !== "function" ||
    typeof candidate.setItem !== "function"
  ) {
    throw new Error(
      "capability snapshot: localStorage unavailable; inject a SnapshotStorage (IndexedDB adapter in Worker)",
    );
  }
  return candidate;
}

function isValidEntry(value: unknown, capability: HostCapability): value is CapabilitySnapshotEntry {
  if (!isRecord(value)) return false;
  if (value.capability !== capability) return false;
  if (value.source !== CAPABILITY_SOURCES[capability]) return false;
  if (typeof value.supported !== "boolean") return false;
  if (!isStatus(value.status)) return false;
  if (value.supported !== (value.status !== "unsupported")) return false;
  if (value.reasonCode !== null && !isReasonCode(value.reasonCode)) return false;
  if (value.version !== null && typeof value.version !== "string") return false;
  // Entries produced by takeCapabilitySnapshot obey these status invariants;
  // a persisted snapshot that does not is stale or tampered, so fail closed.
  if (value.status === "available" && value.reasonCode !== null) return false;
  if (value.status !== "available" && value.reasonCode === null) return false;
  if (value.status === "unsupported" && value.version !== null) return false;
  return true;
}

/** Fail-closed validation: unknown/missing fields mean "no usable snapshot". */
export function isCapabilitySnapshot(value: unknown): value is CapabilitySnapshot {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return false;
  if (value.hostContractVersion !== HOST_BRIDGE_CONTRACT_VERSION) return false;
  if (value.hostVersion !== null && typeof value.hostVersion !== "string") return false;
  if (typeof value.capturedAt !== "number" || !Number.isFinite(value.capturedAt)) return false;
  if (value.boundary !== "browser") return false;
  if (!isRecord(value.capabilities)) return false;

  const keys = Object.keys(value.capabilities);
  if (keys.length !== HOST_CAPABILITIES.length) return false;
  for (const capability of HOST_CAPABILITIES) {
    if (!isValidEntry(value.capabilities[capability], capability)) return false;
  }
  const nativeProcess = value.capabilities["native.process"];
  return isRecord(nativeProcess) && nativeProcess.status === "unsupported";
}

/** Persist the latest snapshot to front-end storage only. */
export function saveSnapshot(
  snapshot: CapabilitySnapshot,
  storage: SnapshotStorage = defaultSnapshotStorage(),
): void {
  if (!isCapabilitySnapshot(snapshot)) {
    throw new Error("capability snapshot: refusing to persist an invalid snapshot");
  }
  storage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
}

/** Read the persisted snapshot; malformed or missing data yields null. */
export function loadSnapshot(storage: SnapshotStorage = defaultSnapshotStorage()): CapabilitySnapshot | null {
  const raw = storage.getItem(SNAPSHOT_STORAGE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isCapabilitySnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
