/**
 * Vault / capability-snapshot storage panel — S3-B read-only face.
 *
 * Scope (deliberate): this panel only READS. It consumes the existing async
 * storage exports (`createIdbSnapshotStorage` / `loadSnapshotAsync` /
 * `AsyncSnapshotStorage`) from `src/execution/snapshot-storage-async.ts`
 * without touching their signatures or the pinned synchronous facade. It never
 * calls `setItem`/`removeItem`, never writes a snapshot, and never changes the
 * `OA_SECRET_SOURCE` credential default (`vault`; this panel never opts back
 * into the legacy `env` rollback path).
 *
 * What it shows: the storage backend (IndexedDB KV vs vault+async), the
 * encryption posture in envelope terms (AES-GCM envelope / ciphertext at rest
 * vs plaintext KV), the record list (id / captured-at / size / status) and one
 * record's metadata detail. Key material is never read, never rendered and
 * never persisted by this panel: the "密钥" row states the policy only.
 *
 * Every non-ready state is explicit text (loading / unavailable / locked /
 * empty / error). A failed read renders its error code instead of an empty
 * panel, so a broken storage surface can never look like "no snapshots".
 *
 * Ownership: UI group (Wave 3) + S3 read-only surface.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactElement } from "react";

import {
  SNAPSHOT_STORAGE_KEY,
  type CapabilitySnapshot,
} from "../execution/capability-snapshot.ts";
import {
  createIdbSnapshotStorage,
  loadSnapshotAsync,
  SnapshotStorageError,
  type AsyncSnapshotStorage,
} from "../execution/snapshot-storage-async.ts";
import {
  ENVELOPE_VERSION,
  HASH_ID,
  KDF_ID,
} from "../execution/secret-vault.ts";
import { scrubPersistedText } from "../execution/secret-redaction.ts";

export type SnapshotPanelPhase = "loading" | "unavailable" | "locked" | "empty" | "ready" | "error";

export type SnapshotBackend = "indexeddb" | "vault+async" | "unknown" | "none";

export interface SnapshotStorageInfo {
  backend: SnapshotBackend;
  /** Human label for the backend actually wired in (never a guess). */
  backendLabel: string;
  encryption: "none" | "aes-gcm-envelope" | "undeclared";
  /** Envelope terms only: no passphrase, no key, no ciphertext bytes. */
  encryptionLabel: string;
  envelopeVersion: string | null;
  kdfLabel: string | null;
  locked: boolean;
  lockLabel: string;
  /** Credential-lookup policy statement; the panel never holds a key. */
  keySourceLabel: string;
}

export type SnapshotRecordStatus = "ok" | "degraded" | "unsupported";

export interface SnapshotRecordMeta {
  /** Logical storage id (the snapshot key); no payload is retained. */
  id: string;
  capturedAt: number;
  capturedAtIso: string;
  /** UTF-8 bytes of the plaintext JSON; an envelope on disk is slightly larger. */
  sizeBytes: number;
  sizeLabel: string;
  status: SnapshotRecordStatus;
  statusLabel: string;
  schemaVersion: string;
  hostContractVersion: string;
  hostVersion: string | null;
  capabilities: number;
}

export interface SnapshotVaultPanelModel {
  phase: SnapshotPanelPhase;
  storage: SnapshotStorageInfo;
  records: SnapshotRecordMeta[];
  selected: SnapshotRecordMeta | null;
  error: { code: string; message: string } | null;
  /** One explicit sentence per state; ready states carry a short summary. */
  note: string;
}

export interface SnapshotPanelSource {
  /** Read-only adapter; `null`/`undefined` means "not wired in this host". */
  storage?: AsyncSnapshotStorage | null;
  /** Declared backend; otherwise inferred from the adapter's `kind`. */
  backend?: SnapshotBackend;
  /** Explicit lock flag; otherwise read live from the adapter's `locked`. */
  locked?: boolean;
  keySource?: string;
}

const READ_ONLY_KEY_POLICY =
  "密钥来源 OA_SECRET_SOURCE（默认 vault，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage。";

const ENCRYPTION_LABELS: Record<SnapshotStorageInfo["encryption"], string> = {
  none: "未加密：快照 JSON 明文写入 KV（无信封）",
  "aes-gcm-envelope": "AES-GCM 信封：仅密文信封落盘，明文只存在于内存",
  undeclared: "未声明：自定义适配器不报告加密状态（不作未加密假设）",
};

const BACKEND_LABELS: Record<SnapshotBackend, string> = {
  indexeddb: "IndexedDB KV（页面 / Worker）",
  "vault+async": "vault + async 适配器（加密信封）",
  unknown: "自定义适配器（未声明后端）",
  none: "未接入",
};

/** Read the adapter's live lock flag without assuming a concrete class. */
export function storageLocked(storage: AsyncSnapshotStorage | null | undefined): boolean {
  if (!storage) return false;
  const flag = (storage as { locked?: unknown }).locked;
  return typeof flag === "boolean" ? flag : false;
}

/** Inferred backend, from the adapter's declared `kind` only. */
export function storageBackend(storage: AsyncSnapshotStorage | null | undefined): SnapshotBackend {
  if (!storage) return "none";
  const kind = (storage as { kind?: unknown }).kind;
  if (kind === "indexeddb") return "indexeddb";
  if (kind === "vault+async") return "vault+async";
  return "unknown";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  return `${(kib / 1024).toFixed(2)} MiB`;
}

function summarize(snapshot: CapabilitySnapshot): {
  status: SnapshotRecordStatus;
  label: string;
  capabilities: number;
} {
  const entries = Object.values(snapshot.capabilities);
  let available = 0;
  let degraded = 0;
  let unsupported = 0;
  for (const entry of entries) {
    if (entry.status === "available") available += 1;
    else if (entry.status === "degraded") degraded += 1;
    else unsupported += 1;
  }
  const status: SnapshotRecordStatus =
    available === 0 && degraded === 0 ? "unsupported" : degraded > 0 ? "degraded" : "ok";
  return {
    status,
    label: `可用 ${available} · 降级 ${degraded} · 不支持 ${unsupported}`,
    capabilities: entries.length,
  };
}

function storageInfoFor(
  storage: AsyncSnapshotStorage | null | undefined,
  backend: SnapshotBackend,
  locked: boolean,
  keySource: string | undefined,
): SnapshotStorageInfo {
  const encrypted = backend === "vault+async";
  const encryption: SnapshotStorageInfo["encryption"] =
    encrypted ? "aes-gcm-envelope" : backend === "unknown" ? "undeclared" : "none";
  return {
    backend,
    backendLabel: BACKEND_LABELS[backend],
    encryption,
    encryptionLabel: ENCRYPTION_LABELS[encryption],
    envelopeVersion: encrypted ? ENVELOPE_VERSION : null,
    kdfLabel: encrypted ? `${KDF_ID} / ${HASH_ID}` : null,
    locked: encrypted ? locked : false,
    lockLabel: encrypted
      ? locked
        ? "锁定：不读取密文信封"
        : "已解锁：只读读取"
      : backend === "unknown"
        ? "未声明（自定义适配器不报告锁状态）"
        : "不适用（明文 KV，无解锁步骤）",
    keySourceLabel: keySource ?? READ_ONLY_KEY_POLICY,
  };
}

function redactMessage(message: string): string {
  const scrubbed = (() => {
    try {
      return scrubPersistedText(message);
    } catch {
      return message;
    }
  })();
  return scrubbed.length > 200 ? `${scrubbed.slice(0, 200)}…` : scrubbed;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof SnapshotStorageError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  if (error instanceof Error && error.name) return error.name;
  return "SNAPSHOT_PANEL_READ_FAILED";
}

/**
 * Read-only projection of the stored capability snapshot.
 *
 * Order matters: a locked vault is reported as locked WITHOUT any read (the
 * ciphertext envelope is never touched pre-unlock), a `null` record is the
 * explicit empty state, and every thrown failure keeps its code.
 */
export async function loadSnapshotVaultPanelModel(
  source: SnapshotPanelSource = {},
): Promise<SnapshotVaultPanelModel> {
  const storage = source.storage ?? null;
  const backend = source.backend ?? storageBackend(storage);
  const locked = backend === "vault+async" ? (source.locked ?? storageLocked(storage)) : false;
  const storageInfo = storageInfoFor(storage, backend, locked, source.keySource);

  if (!storage) {
    return {
      phase: "unavailable",
      storage: storageInfo,
      records: [],
      selected: null,
      error: null,
      note: "快照存储未接入本宿主：面板只读，未创建也未打开任何存储连接。",
    };
  }

  if (locked) {
    return {
      phase: "locked",
      storage: storageInfo,
      records: [],
      selected: null,
      error: null,
      note: "vault 未解锁：不读取密文信封。解锁入口由 vault 解锁 UI 提供，本面板不自建解锁流程。",
    };
  }

  try {
    const snapshot = await loadSnapshotAsync(storage);
    if (snapshot === null) {
      return {
        phase: "empty",
        storage: storageInfo,
        records: [],
        selected: null,
        error: null,
        note: `尚未保存过快照：键 ${SNAPSHOT_STORAGE_KEY} 无记录。`,
      };
    }
    const summary = summarize(snapshot);
    const sizeBytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    const record: SnapshotRecordMeta = {
      id: SNAPSHOT_STORAGE_KEY,
      capturedAt: snapshot.capturedAt,
      capturedAtIso: new Date(snapshot.capturedAt).toISOString(),
      sizeBytes,
      sizeLabel: formatBytes(sizeBytes),
      status: summary.status,
      statusLabel: summary.label,
      schemaVersion: snapshot.schemaVersion,
      hostContractVersion: snapshot.hostContractVersion,
      hostVersion: snapshot.hostVersion,
      capabilities: summary.capabilities,
    };
    return {
      phase: "ready",
      storage: storageInfo,
      records: [record],
      selected: record,
      error: null,
      note: `已存快照 1 条 · ${summary.label}`,
    };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "SNAPSHOT_LOCKED") {
      return {
        phase: "locked",
        storage: { ...storageInfo, locked: true, lockLabel: "锁定：不读取密文信封" },
        records: [],
        selected: null,
        error: null,
        note: "vault 未解锁：读取被拒（SNAPSHOT_LOCKED），不读取密文信封。",
      };
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      phase: "error",
      storage: storageInfo,
      records: [],
      selected: null,
      error: { code, message: redactMessage(rawMessage) },
      note: `读取快照失败（${code}）：面板不回退为空态，错误保持可见。`,
    };
  }
}

/** Loading placeholder used before the first read resolves (and during SSR). */
export function initialSnapshotPanelModel(source: SnapshotPanelSource = {}): SnapshotVaultPanelModel {
  const storage = source.storage ?? null;
  const backend = source.backend ?? storageBackend(storage);
  const locked = backend === "vault+async" ? (source.locked ?? storageLocked(storage)) : false;
  return {
    phase: "loading",
    storage: storageInfoFor(storage, backend, locked, source.keySource),
    records: [],
    selected: null,
    error: null,
    note: "正在只读读取快照元数据…",
  };
}

const CELL: CSSProperties = { padding: "2px 6px 2px 0", verticalAlign: "top", wordBreak: "break-word" };
const HEAD: CSSProperties = { ...CELL, textAlign: "left", fontWeight: 600, color: "var(--oa-text-muted,#5c5c5c)" };
const DT: CSSProperties = { color: "var(--oa-text-muted,#5c5c5c)", fontWeight: 400 };
const DL: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(64px, max-content) 1fr",
  gap: "2px 8px",
  margin: 0,
  fontSize: 12,
};
const DD: CSSProperties = { margin: 0, wordBreak: "break-word" };

function StateBlock({ model }: { model: SnapshotVaultPanelModel }): ReactElement {
  const phase = model.phase;
  const color =
    phase === "error" ? "var(--oa-error,#7c4a4a)" : phase === "locked" ? "var(--oa-warning,#73613a)" : phase === "loading" ? "var(--oa-text-muted,#5c5c5c)" : "var(--oa-text-secondary,#3d3d3d)";
  return (
    <div data-testid={`snapshot-panel-${phase}`} data-phase={phase} style={{ fontSize: 12, color }}>
      {model.note}
      {model.error ? (
        <div data-testid="snapshot-panel-error-detail" style={{ marginTop: 2 }}>
          错误码 <code data-testid="snapshot-panel-error-code">{model.error.code}</code>
          {model.error.message ? ` · ${model.error.message}` : null}
        </div>
      ) : null}
    </div>
  );
}

/** Pure view: renders exactly one model, no I/O, no timers. */
export function SnapshotVaultPanelView({ model }: { model: SnapshotVaultPanelModel }): ReactElement {
  const storage = model.storage;
  return (
    <div data-testid="snapshot-vault-panel" data-phase={model.phase} style={{ display: "grid", gap: 8 }}>
      <div style={{ fontWeight: 600 }}>快照与存储 · 只读</div>

      <dl data-testid="snapshot-storage-info" style={DL}>
        <dt style={DT}>存储后端</dt>
        <dd style={DD} data-testid="snapshot-backend">
          {storage.backendLabel}
        </dd>
        <dt style={DT}>加密状态</dt>
        <dd style={DD} data-testid="snapshot-encryption" data-encrypted={storage.encryption === "aes-gcm-envelope" ? "true" : "false"}>
          {storage.encryptionLabel}
        </dd>
        {storage.envelopeVersion ? (
          <>
            <dt style={DT}>信封版本</dt>
            <dd style={DD} data-testid="snapshot-envelope-version">
              {storage.envelopeVersion}
            </dd>
          </>
        ) : null}
        {storage.kdfLabel ? (
          <>
            <dt style={DT}>KDF</dt>
            <dd style={DD}>{storage.kdfLabel}</dd>
          </>
        ) : null}
        <dt style={DT}>解锁状态</dt>
        <dd style={DD} data-testid="snapshot-lock-state" data-locked={storage.locked ? "true" : "false"}>
          {storage.lockLabel}
        </dd>
        <dt style={DT}>密钥</dt>
        <dd style={DD} data-testid="snapshot-key-policy">
          {storage.keySourceLabel}
        </dd>
      </dl>

      <StateBlock model={model} />

      {model.records.length > 0 ? (
        <div data-testid="snapshot-list-wrap" style={{ overflowX: "auto", maxWidth: "100%" }}>
          <table
            data-testid="snapshot-list"
            style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: 12 }}
          >
            <thead>
              <tr>
                <th style={{ ...HEAD, width: "40%" }}>快照 ID</th>
                <th style={{ ...HEAD, width: "30%" }}>采集时间</th>
                <th style={{ ...HEAD, width: "14%" }}>大小</th>
                <th style={{ ...HEAD, width: "16%" }}>状态</th>
              </tr>
            </thead>
            <tbody>
              {model.records.map((record) => (
                <tr key={record.id} data-testid="snapshot-row" data-status={record.status}>
                  <td style={CELL}>{record.id}</td>
                  <td style={CELL}>{record.capturedAtIso}</td>
                  <td style={CELL}>{record.sizeLabel}</td>
                  <td style={CELL}>{record.statusLabel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {model.selected ? (
        <div data-testid="snapshot-detail">
          <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 2 }}>元数据详情（无明文载荷）</div>
          <dl style={DL}>
            <dt style={DT}>快照 ID</dt>
            <dd style={DD} data-testid="snapshot-detail-id">
              {model.selected.id}
            </dd>
            <dt style={DT}>采集时间</dt>
            <dd style={DD} data-testid="snapshot-detail-time">
              {model.selected.capturedAtIso}（{model.selected.capturedAt} ms）
            </dd>
            <dt style={DT}>大小</dt>
            <dd style={DD} data-testid="snapshot-detail-size">
              {model.selected.sizeBytes} 字节（{model.selected.sizeLabel} 明文 JSON；信封落盘略大）
            </dd>
            <dt style={DT}>状态</dt>
            <dd style={DD}>{model.selected.statusLabel}</dd>
            <dt style={DT}>schema</dt>
            <dd style={DD}>{model.selected.schemaVersion}</dd>
            <dt style={DT}>宿主契约</dt>
            <dd style={DD}>{model.selected.hostContractVersion}</dd>
            <dt style={DT}>宿主版本</dt>
            <dd style={DD}>{model.selected.hostVersion ?? "未知（未上报）"}</dd>
            <dt style={DT}>能力条目</dt>
            <dd style={DD}>{model.selected.capabilities} 项</dd>
          </dl>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Browser default: the page-side IndexedDB adapter, used READ-ONLY. Nothing is
 * opened or written until the panel actually reads; hosts without IndexedDB get
 * the explicit "unavailable" state instead of a fake empty one.
 */
export function defaultSnapshotPanelStorage(): AsyncSnapshotStorage | null {
  if (typeof indexedDB === "undefined") return null;
  try {
    return createIdbSnapshotStorage();
  } catch {
    return null;
  }
}

export interface SnapshotVaultPanelProps extends SnapshotPanelSource {
  /** SSR/test helper: render this model instead of performing a read. */
  initialModel?: SnapshotVaultPanelModel;
}

/** Stateful wrapper: one read on mount, manual refresh, no polling, no writes. */
export function SnapshotVaultPanel(props: SnapshotVaultPanelProps): ReactElement {
  const { storage, backend, locked, keySource, initialModel } = props;
  // `undefined` storage = browser default; explicit `null` = host opted out.
  const resolved = useMemo(() => (storage === undefined ? defaultSnapshotPanelStorage() : storage), [storage]);
  const source = useMemo<SnapshotPanelSource>(
    () => ({ storage: resolved, backend, locked, keySource }),
    [resolved, backend, locked, keySource],
  );
  const [model, setModel] = useState<SnapshotVaultPanelModel>(
    () => initialModel ?? initialSnapshotPanelModel(source),
  );
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void loadSnapshotVaultPanelModel(source).then((next) => {
      if (!cancelled) setModel(next);
    });
    return () => {
      cancelled = true;
    };
  }, [source, reload]);

  const onRefresh = useCallback(() => setReload((value) => value + 1), []);

  return (
    <div style={{ display: "grid", gap: 6 }}>
      <SnapshotVaultPanelView model={model} />
      <div className="wb-toolbar">
        <button type="button" className="wb-small-btn" data-testid="snapshot-panel-refresh" onClick={onRefresh}>
          重新读取
        </button>
      </div>
    </div>
  );
}
