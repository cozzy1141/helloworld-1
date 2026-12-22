/**
 * MCP server configuration + UI-facing contracts (Wave 7 / MCP UX).
 *
 * A browser cannot speak stdio MCP, so the config surface is Streamable HTTP
 * only. The browser still never dials the upstream URL: it only sends an opaque
 * server id to the Worker gateway (`/api/mcp/<id>`), which resolves the real
 * endpoint from its own allowlist (KV/var). That allowlist is deployment data,
 * not something a browser page may rewrite.
 *
 * Secrets: an optional auth header (name + value) is never written to
 * localStorage. Only the header *name* is persisted — as configuration
 * metadata — while the value lives in the session-scoped `SecretSink`
 * (`src/execution/secret-sink.ts`). The Worker drops browser-supplied
 * Authorization/Cookie headers and adds its own allowlisted upstream headers,
 * so the value is configuration for the operator and is deliberately not sent
 * from the page.
 *
 * MCP auth-header values stay out of the persisted config payload.
 *
 * Ownership: MCP UX (Wave 7) / write side (2026-12-01).
 */

import {
  defaultSecretSink,
  mcpAuthHeaderSecretKey,
  payloadCarriesSecret,
  type SecretSink,
} from "../execution/secret-sink.ts";
import {
  McpHttpError,
  McpProtocolError,
  McpRpcError,
  McpTimeoutError,
  type McpProtocolMode,
} from "./client.ts";

/**
 * Why an MCP config write did not reach storage. Stable machine codes so the
 * panel can render a specific, non-transient degradation notice instead of
 * pretending the write succeeded (A4 R-b / R-b2, decision pack §3.2 option B).
 */
export type McpWriteCode = "STORAGE_WRITE_FAILED" | "SECRET_BLOCKED";

export interface McpWriteState {
  code: McpWriteCode;
  /** User-facing wording; generic, never hints at the secret that was matched. */
  message: string;
  /** Epoch ms of the failure, for ordering/retry decisions. */
  at: number;
}

/** Shown when the browser refused the write (quota full / private mode). */
export const MCP_WRITE_FAILED_MESSAGE =
  "保存失败：浏览器本地存储不可写（配额已满或隐私模式）。本次修改仅在当前会话内存中生效，刷新后会丢失。";

/**
 * Shown when the projected payload still carried a secret. Deliberately generic:
 * it must not tell the operator that a value they typed was classified as a
 * secret (that would leak the classifier's verdict into the UI).
 */
export const MCP_SECRET_BLOCKED_MESSAGE =
  "保存失败：配置未通过本地存储安全检查，已取消写盘。本次修改仅在当前会话内存中生效，刷新后会丢失。";

/** Minimal Storage subset so SSR/tests can inject an in-memory implementation. */
export interface McpStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Boundary vocabulary: wire versions accepted from legacy input/persisted records. */
export type McpProtocolVersion = "2025-06-18" | "2026-07-28";

export const MCP_PROTOCOL_VERSIONS: readonly McpProtocolVersion[] = ["2025-06-18", "2026-07-28"];

/** Canonical internal modes (`"2025-06-18"` at the boundary means `"auto"`). */
export const MCP_PROTOCOL_MODES: readonly McpProtocolMode[] = ["auto", "2026-07-28"];

export interface McpAuthHeaderInput {
  /** Header name (e.g. `X-API-Key`). Never a browser request header in this UI. */
  name: string;
  /** Secret value. Session memory only; never persisted or rendered. */
  value: string;
}

export interface McpServerConfigInput {
  /** Display name. */
  name: string;
  /** Upstream Streamable HTTP endpoint (https), metadata for the operator. */
  url: string;
  /** Protocol selection (canonical mode); `auto` falls back to stateless MCP when initialize is rejected. Legacy `"2025-06-18"` input normalizes to `"auto"` here. */
  protocol?: McpProtocolMode;
  authHeader?: McpAuthHeaderInput;
}

export interface McpServerConfig extends McpServerConfigInput {
  /** Stable, sanitized id used in `/api/mcp/<id>`. */
  id: string;
}

export type McpFailureReason = "timeout" | "http" | "handshake" | "network" | "invalid";

/**
 * The only server shape allowed into localStorage: the auth-header value is
 * absent by construction, so a future refactor cannot re-introduce it.
 */
export interface PersistedMcpServerRecord {
  id: string;
  name: string;
  url: string;
  /** Canonical protocol mode. Legacy records may carry `"auto"` or `"2025-06-18"` (both hydrate as `"auto"`) or omit it. */
  protocol?: McpProtocolMode;
  /** Header name only; the value lives in the session `SecretSink`. */
  authHeader?: { name: string };
}

export interface McpServerStatus {
  state: "idle" | "testing" | "connected" | "failed";
  reason?: McpFailureReason;
  message?: string;
  at?: number;
}

export const MCP_CONFIG_STORAGE_KEY = "oa.mcp.servers.v1";

const noopStorage: McpStorageLike = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

/** localStorage when available; a no-op store during SSR / in Node tests. */
export function defaultMcpStorage(): McpStorageLike {
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch {
    // Access can throw in privacy modes; fall through to the no-op store.
  }
  return noopStorage;
}

export function mcpServerId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export interface McpConfigValidation {
  config?: McpServerConfigInput;
  error?: string;
}

/**
 * The single boundary normalization: version vocabulary (`"2025-06-18"`) and
 * mode vocabulary (`"auto"`) both mean the canonical `auto` mode; the
 * stateless version maps to itself. Anything else is rejected by callers.
 */
export function normalizeMcpProtocolMode(raw: unknown): McpProtocolMode | undefined {
  if (raw === "auto" || raw === "2025-06-18") return "auto";
  if (raw === "2026-07-28") return "2026-07-28";
  return undefined;
}

/** Header-name grammar, shared by the form validator and the hydration path. */
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

function validateUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "URL 非法：请填写完整的 Streamable HTTP 端点";
  }
  if (url.protocol !== "https:") return "仅支持 https 的 Streamable HTTP 端点（浏览器不支持 stdio）";
  if (url.username || url.password) return "URL 不得内嵌凭据，请改用鉴权头字段";
  return undefined;
}

/** Validate form input. Returns a stable error string for the status strip. */
export function validateMcpServerConfig(input: McpServerConfigInput): McpConfigValidation {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name) return { error: "请填写服务器名称" };
  if (name.length > 80) return { error: "服务器名称不得超过 80 字符" };
  const url = typeof input?.url === "string" ? input.url.trim() : "";
  const urlError = validateUrl(url);
  if (urlError) return { error: urlError };
  const protocol = normalizeMcpProtocolMode(input.protocol === undefined ? "auto" : input.protocol);
  if (!protocol) return { error: "MCP 协议版本不受支持（协议模式非法）" };
  const config: McpServerConfigInput = { name, url, protocol };
  if (input.authHeader) {
    const headerName = input.authHeader.name?.trim() ?? "";
    const headerValue = input.authHeader.value ?? "";
    if (!HEADER_NAME.test(headerName)) {
      return { error: "鉴权头名称只能包含字母、数字和连字符" };
    }
    if (!headerValue) return { error: "填写了鉴权头名称时必须同时填写值" };
    if (headerValue.length > 2048) return { error: "鉴权头值不得超过 2048 字符" };
    config.authHeader = { name: headerName, value: headerValue };
  }
  return { config };
}

/**
 * Hydrate one persisted record. Like `validateMcpServerConfig`, but a header
 * *name* without an available value is legal: after a reload the value is gone
 * from session memory and only the metadata remains (contract §4.3).
 */
function hydratePersistedRecord(
  record: Partial<McpServerConfig>,
): { config?: McpServerConfigInput; error?: string } {
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name || name.length > 80) return { error: "服务器名称非法" };
  const url = typeof record.url === "string" ? record.url.trim() : "";
  const urlError = validateUrl(url);
  if (urlError) return { error: urlError };
  const protocol = normalizeMcpProtocolMode(record.protocol === undefined ? "auto" : record.protocol);
  if (!protocol) return { error: "MCP 协议版本非法（协议模式非法）" };
  const header = record.authHeader;
  const headerName = header && typeof header.name === "string" ? header.name.trim() : "";
  if (!headerName) return { config: { name, url, protocol } };
  if (!HEADER_NAME.test(headerName)) return { error: "鉴权头名称非法" };
  const value = header && typeof header.value === "string" ? header.value : "";
  if (value.length > 2048) return { error: "鉴权头值过长" };
  return { config: { name, url, protocol, authHeader: { name: headerName, value } } };
}

/** Never call this with a secret in a log line — it is only for persistence/render. */
export function maskMcpSecret(value: string | undefined): string {
  return value ? "••••（仅在本次会话内存）" : "未配置";
}

export function classifyMcpError(error: unknown): { reason: McpFailureReason; message: string } {
  if (error instanceof McpTimeoutError) {
    return { reason: "timeout", message: "连接失败：请求超时，请稍后重试" };
  }
  if (error instanceof McpHttpError) {
    return {
      reason: "http",
      message: `连接失败：HTTP ${error.status}（${error.code}）${error.body.slice(0, 120)}`.trim(),
    };
  }
  if (error instanceof McpRpcError || error instanceof McpProtocolError) {
    return {
      reason: "handshake",
      message: `握手失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  if (/initialize|handshake|protocolVersion/i.test(raw)) {
    return { reason: "handshake", message: `握手失败：${raw}` };
  }
  return { reason: "network", message: `连接失败：网关不可达或响应异常（${raw.slice(0, 160)}）` };
}

/** A tiny id -> config store. Throws on invalid/duplicate input; never logs secrets. */
export class McpServerConfigStore {
  readonly key: string;
  private readonly storage: McpStorageLike;
  private readonly secrets: SecretSink;
  private configs: McpServerConfig[];
  private readonly listeners = new Set<() => void>();
  /** Last failed write; cleared by the next successful write (no stale alarm). */
  private lastFailedWrite?: McpWriteState;

  constructor(
    storage: McpStorageLike = defaultMcpStorage(),
    key = MCP_CONFIG_STORAGE_KEY,
    secrets: SecretSink = defaultSecretSink(),
  ) {
    this.storage = storage;
    this.key = key;
    this.secrets = secrets;
    this.configs = this.read();
  }

  /** The only server shape allowed into localStorage (no auth-header value). */
  private persistable(config: McpServerConfig): PersistedMcpServerRecord {
    return {
      id: config.id,
      name: config.name,
      url: config.url,
      protocol: normalizeMcpProtocolMode(config.protocol) ?? "auto",
      ...(config.authHeader ? { authHeader: { name: config.authHeader.name } } : {}),
    };
  }

  private read(): McpServerConfig[] {
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.key);
    } catch {
      return [];
    }
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: McpServerConfig[] = [];
    let legacyPlaintext = false;
    for (const item of parsed) {
      const record = item as Partial<McpServerConfig> | null;
      if (!record || typeof record !== "object") continue;
      const id = mcpServerId(typeof record.id === "string" ? record.id : "");
      if (!id || seen.has(id)) continue;
      const hydrated = hydratePersistedRecord(record);
      if (!hydrated.config) continue;
      const config = hydrated.config as McpServerConfigInput;
      // Write-side contract §6: a pre-contract record still carries the value.
      // Move it to the session sink and rewrite the record without it.
      if (config.authHeader) {
        const secretKey = mcpAuthHeaderSecretKey(id, config.authHeader.name);
        const legacyValue = config.authHeader.value;
        if (legacyValue) {
          // Keep a value already unlocked in this session; otherwise adopt the
          // legacy plaintext. Either way the stored record is rewritten below.
          if (!this.secrets.get(secretKey)) this.secrets.put(secretKey, legacyValue);
          legacyPlaintext = true;
        }
        config.authHeader = { name: config.authHeader.name, value: this.secrets.get(secretKey) ?? "" };
      }
      seen.add(id);
      out.push({ id, ...config });
    }
    if (legacyPlaintext) this.persist(out);
    return out;
  }

  /**
   * Last failed write, if any. `undefined` means "the last write landed" — the
   * clear-on-success rule is what keeps this from becoming a stale alarm. This
   * is the visibility channel R-b/R-b2 lacked (A4 decision pack §3.2 option B).
   */
  getWriteState(): McpWriteState | undefined {
    return this.lastFailedWrite;
  }

  /**
   * Re-attempt the write of the current in-memory configs. Only meaningful for
   * `STORAGE_WRITE_FAILED` (a `SECRET_BLOCKED` payload would fail again for the
   * same reason, so the UI does not offer retry for that code). Returns whether
   * the write landed this time.
   */
  retryWrite(): boolean {
    this.persist(this.configs);
    return this.lastFailedWrite === undefined;
  }

  private persist(configs: McpServerConfig[] = this.configs): void {
    const payload = JSON.stringify(configs.map((config) => this.persistable(config)));
    const carries = configs.some(
      (config) => config.authHeader && payloadCarriesSecret(payload, config.authHeader.value ?? ""),
    );
    if (carries) {
      // Defense in depth: never write a payload that still carries a secret.
      //
      // A4 R-b2: refusing is correct, but the refusal is now *visible* — the
      // store records SECRET_BLOCKED (generic wording, never a hint about the
      // matched value) so the panel can say "not saved" instead of rendering
      // the edit as saved while nothing reached storage. Not retryable.
      this.lastFailedWrite = { code: "SECRET_BLOCKED", message: MCP_SECRET_BLOCKED_MESSAGE, at: Date.now() };
      this.notify();
      return;
    }
    try {
      this.storage.setItem(this.key, payload);
      // Success clears the error: otherwise a fixed write would leave a
      // permanent fake alarm on screen.
      this.lastFailedWrite = undefined;
    } catch {
      // A full or blocked localStorage must not crash the panel — fail-open —
      // but it is no longer silent (A4 R-b): the store records a machine code
      // the UI renders as a persistent alert with a retry affordance.
      this.lastFailedWrite = { code: "STORAGE_WRITE_FAILED", message: MCP_WRITE_FAILED_MESSAGE, at: Date.now() };
    }
    this.notify();
  }

  list(): McpServerConfig[] {
    return this.configs.map((item) => ({ ...item, authHeader: item.authHeader ? { ...item.authHeader } : undefined }));
  }

  get(id: string): McpServerConfig | undefined {
    return this.list().find((item) => item.id === mcpServerId(id));
  }

  add(input: McpServerConfigInput): McpServerConfig {
    const validation = validateMcpServerConfig(input);
    if (!validation.config) throw new Error(validation.error ?? "MCP 服务器配置非法");
    const id = mcpServerId(input.name);
    if (!id) throw new Error("服务器名称必须包含可用的字母或数字");
    if (this.configs.some((item) => item.id === id)) throw new Error(`服务器 ${id} 已存在`);
    const config: McpServerConfig = { id, ...validation.config };
    // Write side: the value goes to session memory, the name to localStorage.
    if (config.authHeader) {
      this.secrets.put(mcpAuthHeaderSecretKey(id, config.authHeader.name), config.authHeader.value);
    }
    this.configs = [...this.configs, config];
    this.persist();
    return config;
  }

  /** The server id is immutable; name/url/auth header can be edited. */
  update(id: string, patch: Partial<McpServerConfigInput>): McpServerConfig {
    const key = mcpServerId(id);
    const index = this.configs.findIndex((item) => item.id === key);
    if (index < 0) throw new Error(`服务器 ${id} 不存在`);
    const current = this.configs[index];
    const merged: McpServerConfigInput = {
      name: patch.name ?? current.name,
      url: patch.url ?? current.url,
      protocol: patch.protocol ?? current.protocol,
      ...(patch.authHeader !== undefined
        ? { authHeader: patch.authHeader }
        : current.authHeader
          ? { authHeader: current.authHeader }
          : {}),
    };
    const validation = validateMcpServerConfig(merged);
    if (!validation.config) throw new Error(validation.error ?? "MCP 服务器配置非法");
    const next: McpServerConfig = { id: key, ...validation.config };
    // Write side: keep the sink in step with the (possibly renamed or removed)
    // auth header so no stale value outlives its configuration.
    if (current.authHeader) {
      const previousKey = mcpAuthHeaderSecretKey(key, current.authHeader.name);
      const nextKey = next.authHeader ? mcpAuthHeaderSecretKey(key, next.authHeader.name) : undefined;
      if (!nextKey || nextKey !== previousKey) this.secrets.remove(previousKey);
    }
    if (next.authHeader) {
      this.secrets.put(mcpAuthHeaderSecretKey(key, next.authHeader.name), next.authHeader.value);
    }
    const configs = this.configs.slice();
    configs[index] = next;
    this.configs = configs;
    this.persist();
    return next;
  }

  /** Deletion always needs an explicit second confirmation from the caller. */
  remove(id: string, options: { confirmed?: boolean } = {}): boolean {
    if (options.confirmed !== true) return false;
    const key = mcpServerId(id);
    const next = this.configs.filter((item) => item.id !== key);
    if (next.length === this.configs.length) return false;
    // Drop the session secret together with its configuration entry.
    for (const config of this.configs) {
      if (config.id !== key || !config.authHeader) continue;
      this.secrets.remove(mcpAuthHeaderSecretKey(key, config.authHeader.name));
    }
    this.configs = next;
    this.persist();
    return true;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** One tool as shown in the UI. `readOnly` mirrors the MCP annotation gate. */
export interface UiMcpTool {
  /** Namespaced agent-facing name (`mcp__<server>__<tool>`). */
  name: string;
  /** Raw server-side tool name used by `tools/call`. */
  tool: string;
  server: string;
  description: string;
  readOnly: boolean;
  /** Where the tool became visible: a live connection or an injected source. */
  source: "connected" | "shared";
}

export interface McpUiCallRequest {
  server: string;
  /** Raw server-side tool name. */
  tool: string;
  args?: Record<string, unknown>;
  /** Must be true for a write-capable tool, and only after the human confirms. */
  approved?: boolean;
}

export interface McpUiCallResult {
  ok: boolean;
  text: string;
  isError?: boolean;
  error?: string;
  truncated: boolean;
}

/** Narrow surface the two UI components need (implemented by McpToolRegistry). */
export interface McpUiRegistryApi {
  subscribe(listener: () => void): () => void;
  getSnapshot(): number;
  getConfigs(): McpServerConfig[];
  getStatus(server: string): McpServerStatus;
  addConfig(input: McpServerConfigInput): McpServerConfig;
  updateConfig(server: string, patch: Partial<McpServerConfigInput>): McpServerConfig;
  removeConfig(server: string, options?: { confirmed?: boolean }): boolean;
  /** Last failed config write (A4 R-b / R-b2). Optional so fakes stay valid. */
  getWriteState?(): McpWriteState | undefined;
  /** Retry a failed write of the current configs; true when it landed. */
  retryWriteConfig?(): boolean;
  testConnection(server: string): Promise<McpServerStatus>;
  /**
   * Handshake **and** reload the tool catalogue. The settings buttons use it so
   * a config restored from localStorage (no auto-connect on page load) becomes
   * usable again instead of showing "connected" with an empty catalogue.
   * Optional so existing UI fakes stay valid.
   */
  refreshServer?(server: string): Promise<UiMcpTool[]>;
  uiTools(): UiMcpTool[];
  callTool(request: McpUiCallRequest): Promise<McpUiCallResult>;
}
