/**
 * MCP server configuration + UI-facing contracts (Wave 7 / MCP UX).
 *
 * A browser cannot speak stdio MCP, so the config surface is Streamable HTTP
 * only. The browser still never dials the upstream URL: it only sends an opaque
 * server id to the Worker gateway (`/api/mcp/<id>`), which resolves the real
 * endpoint from its own allowlist (KV/var). That allowlist is deployment data,
 * not something a browser page may rewrite.
 *
 * Secrets: an optional auth header (name + value) is persisted ONLY in the
 * browser's localStorage, never in source, tests, reports or network requests.
 * The Worker drops browser-supplied Authorization/Cookie headers and adds its
 * own allowlisted upstream headers, so the local value is configuration metadata
 * for the operator — it is deliberately not sent from the page.
 *
 * Ownership: MCP UX (Wave 7).
 */

import {
  McpHttpError,
  McpProtocolError,
  McpRpcError,
  McpTimeoutError,
} from "./client.ts";

/** Minimal Storage subset so SSR/tests can inject an in-memory implementation. */
export interface McpStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface McpAuthHeaderInput {
  /** Header name (e.g. `X-API-Key`). Never a browser request header in this UI. */
  name: string;
  /** Secret value. Persisted to localStorage only; never rendered or sent. */
  value: string;
}

export interface McpServerConfigInput {
  /** Display name. */
  name: string;
  /** Upstream Streamable HTTP endpoint (https), metadata for the operator. */
  url: string;
  authHeader?: McpAuthHeaderInput;
}

export interface McpServerConfig extends McpServerConfigInput {
  /** Stable, sanitized id used in `/api/mcp/<id>`. */
  id: string;
}

export type McpFailureReason = "timeout" | "http" | "handshake" | "network" | "invalid";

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
  const config: McpServerConfigInput = { name, url };
  if (input.authHeader) {
    const headerName = input.authHeader.name?.trim() ?? "";
    const headerValue = input.authHeader.value ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(headerName)) {
      return { error: "鉴权头名称只能包含字母、数字和连字符" };
    }
    if (!headerValue) return { error: "填写了鉴权头名称时必须同时填写值" };
    if (headerValue.length > 2048) return { error: "鉴权头值不得超过 2048 字符" };
    config.authHeader = { name: headerName, value: headerValue };
  }
  return { config };
}

/** Never call this with a secret in a log line — it is only for persistence/render. */
export function maskMcpSecret(value: string | undefined): string {
  return value ? "••••（已保存在本机 localStorage）" : "未配置";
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
  private configs: McpServerConfig[];
  private readonly listeners = new Set<() => void>();

  constructor(storage: McpStorageLike = defaultMcpStorage(), key = MCP_CONFIG_STORAGE_KEY) {
    this.storage = storage;
    this.key = key;
    this.configs = this.read();
  }

  private read(): McpServerConfig[] {
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set<string>();
      const out: McpServerConfig[] = [];
      for (const item of parsed) {
        const record = item as Partial<McpServerConfig> | null;
        if (!record || typeof record !== "object") continue;
        const id = mcpServerId(typeof record.id === "string" ? record.id : "");
        if (!id || seen.has(id)) continue;
        const validation = validateMcpServerConfig({
          name: String(record.name ?? ""),
          url: String(record.url ?? ""),
          ...(record.authHeader && typeof record.authHeader.name === "string" && typeof record.authHeader.value === "string"
            ? { authHeader: { name: record.authHeader.name, value: record.authHeader.value } }
            : {}),
        });
        if (!validation.config) continue;
        seen.add(id);
        out.push({ id, ...validation.config });
      }
      return out;
    } catch {
      return [];
    }
  }

  private persist(): void {
    try {
      this.storage.setItem(this.key, JSON.stringify(this.configs));
    } catch {
      // A full or blocked localStorage must not crash the panel.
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
      ...(patch.authHeader !== undefined
        ? { authHeader: patch.authHeader }
        : current.authHeader
          ? { authHeader: current.authHeader }
          : {}),
    };
    const validation = validateMcpServerConfig(merged);
    if (!validation.config) throw new Error(validation.error ?? "MCP 服务器配置非法");
    const next: McpServerConfig = { id: key, ...validation.config };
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
  testConnection(server: string): Promise<McpServerStatus>;
  uiTools(): UiMcpTool[];
  callTool(request: McpUiCallRequest): Promise<McpUiCallResult>;
}
