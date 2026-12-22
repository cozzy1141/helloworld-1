/**
 * MCP server configuration UI (Wave 7 / MCP UX).
 *
 * Streamable HTTP only: a browser tab cannot spawn a stdio child process. The
 * page stores name/URL/auth-header metadata in localStorage and only ever
 * talks to the Worker route `/api/mcp/<server-id>` — the upstream URL is never
 * dialed by the browser (no CORS workaround, no direct fetch).
 *
 * The optional auth header value is a session secret: only the header NAME is
 * persisted to localStorage, the value lives in the session-scoped secret sink
 * (`src/execution/secret-sink.ts`), is rendered as a mask, and is never added to
 * a browser request. The Worker gateway adds its own allowlisted upstream
 * headers; the values stay in the session sink and never reach the config
 * payload.
 *
 * Ownership: MCP UX (Wave 7).
 */

import { useCallback, useState, useSyncExternalStore } from "react";
import type { FormEvent, ReactElement } from "react";

import {
  maskMcpSecret,
  MCP_PROTOCOL_MODES,
  normalizeMcpProtocolMode,
  type McpServerConfigInput,
  type McpUiRegistryApi,
} from "../mcp/serverConfig.ts";
import type { McpProtocolMode } from "../mcp/client.ts";

export interface McpServerConfigProps {
  registry: McpUiRegistryApi;
}

const MASK = maskMcpSecret("saved");

export function McpServerConfig(props: McpServerConfigProps): ReactElement {
  const { registry } = props;
  const subscribe = useCallback((listener: () => void) => registry.subscribe(listener), [registry]);
  const snapshot = useCallback(() => registry.getSnapshot(), [registry]);
  // Forces a re-render whenever configs/statuses/tool catalogue change.
  useSyncExternalStore(subscribe, snapshot, snapshot);

  const configs = registry.getConfigs();
  /** A4 R-b/R-b2: the store's last failed write, re-read on every render. */
  const writeState = registry.getWriteState?.();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [protocol, setProtocol] = useState<McpProtocolMode>("auto");
  const [headerName, setHeaderName] = useState("");
  const [headerValue, setHeaderValue] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  /** Reconnect a restored config: handshake + tool catalogue, not handshake only. */
  function reconnect(id: string): Promise<unknown> {
    const run = registry.refreshServer ? registry.refreshServer(id) : registry.testConnection(id);
    return run.catch(() => undefined);
  }

  function resetForm(): void {
    setName("");
    setUrl("");
    setProtocol("auto");
    setHeaderName("");
    setHeaderValue("");
    setEditingId(null);
    setFormError(null);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    let input: McpServerConfigInput;
    try {
      const existing = editingId ? registry.getConfigs().find((item) => item.id === editingId) : undefined;
      const authHeader =
        headerName.trim() || headerValue || existing?.authHeader
          ? {
              name: headerName.trim() || existing?.authHeader?.name || "",
              // A blank edit field keeps the previously stored secret.
              value: headerValue || existing?.authHeader?.value || "",
            }
          : undefined;
      input = { name, url, protocol, ...(authHeader ? { authHeader } : {}) };
      if (editingId) registry.updateConfig(editingId, input);
      else registry.addConfig(input);
      resetForm();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <section data-testid="mcp-server-config" style={styles.root}>
      <h4 style={styles.heading}>MCP 服务器配置</h4>
      <p data-testid="mcp-transport-note" style={styles.note}>
        仅 Streamable HTTP
      </p>

      {configs.length === 0 ? (
        <p data-testid="mcp-config-empty" style={styles.note}>尚未配置服务器。</p>
      ) : (
        <ul data-testid="mcp-config-list" style={styles.list}>
          {configs.map((config) => {
            const status = registry.getStatus(config.id);
            return (
              <li key={config.id} data-testid="mcp-config-item" data-server={config.id} style={styles.item}>
                <div style={styles.row}>
                  <strong style={styles.name}>{config.name}</strong>
                  <code style={styles.code}>{config.id}</code>
                  <span
                    data-testid="mcp-server-status"
                    data-state={status.state}
                    data-reason={status.reason ?? ""}
                    style={status.state === "connected" ? styles.connected : status.state === "failed" ? styles.failed : styles.idle}
                  >
                    {status.state === "connected"
                      ? "已连接"
                      : status.state === "failed"
                        ? `失败：${status.message ?? ""}`
                        : status.state === "testing"
                          ? "测试中…"
                          : "未测试"}
                  </span>
                </div>
                <div style={styles.note}>URL：{config.url}</div>
                <div style={styles.note}>MCP 协议：{normalizeMcpProtocolMode(config.protocol) ?? "auto"}</div>
                <div style={styles.note}>
                  鉴权头：{config.authHeader?.name ?? "无"} · {config.authHeader ? MASK : "未配置"}
                </div>
                <div style={styles.row}>
                  <button
                    type="button"
                    data-testid="mcp-server-test"
                    disabled={busyId === config.id}
                    style={styles.button}
                    onClick={() => {
                      setBusyId(config.id);
                      void reconnect(config.id).finally(() => setBusyId(null));
                    }}
                  >
                    {busyId === config.id ? "握手中…" : "连接测试"}
                  </button>
                  {status.state === "failed" ? (
                    <button
                      type="button"
                      data-testid="mcp-server-retry"
                      disabled={busyId === config.id}
                      style={styles.button}
                      onClick={() => {
                        setBusyId(config.id);
                        // OBS-2: an independent retry control for a failed
                        // server. A successful retry clears the failure banner
                        // (registry.testConnection → clearFailures) promptly.
                        // It also reloads the catalogue: a handshake-only retry
                        // left the panel "connected" with zero tools.
                        void reconnect(config.id).finally(() => setBusyId(null));
                      }}
                    >
                      {busyId === config.id ? "重试中…" : "重试"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    data-testid="mcp-server-edit"
                    style={styles.button}
                    onClick={() => {
                      setEditingId(config.id);
                      setName(config.name);
                      setUrl(config.url);
                      setProtocol(normalizeMcpProtocolMode(config.protocol) ?? "auto");
                      setHeaderName(config.authHeader?.name ?? "");
                      setHeaderValue("");
                      setFormError(null);
                      setDeleteId(null);
                    }}
                  >
                    编辑
                  </button>
                  {deleteId === config.id ? (
                    <>
                      <button
                        type="button"
                        data-testid="mcp-server-delete-confirm"
                        style={styles.danger}
                        onClick={() => {
                          registry.removeConfig(config.id, { confirmed: true });
                          setDeleteId(null);
                          if (editingId === config.id) resetForm();
                        }}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        data-testid="mcp-server-delete-cancel"
                        style={styles.button}
                        onClick={() => setDeleteId(null)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      data-testid="mcp-server-delete"
                      style={styles.button}
                      onClick={() => setDeleteId(config.id)}
                    >
                      删除
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <form data-testid="mcp-config-form" onSubmit={submit} style={styles.form}>
        <label style={styles.label}>
          名称
          <input
            data-testid="mcp-config-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 demo"
            style={styles.input}
          />
        </label>
        <label style={styles.label}>
          Streamable HTTP URL
          <input
            data-testid="mcp-config-url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://mcp.example.com/mcp"
            style={styles.input}
          />
        </label>
        <label style={styles.label}>
          MCP 协议
          <select
            data-testid="mcp-config-protocol"
            value={protocol}
            onChange={(event) => setProtocol(event.target.value as McpProtocolMode)}
            style={styles.input}
          >
            {MCP_PROTOCOL_MODES.map((mode) => <option key={mode} value={mode}>{mode === "auto" ? "auto（2025-06-18，initialize 被拒时回落无状态）" : "2026-07-28（无状态）"}</option>)}
          </select>
        </label>
        <label style={styles.label}>
          鉴权头名称（可选）
          <input
            data-testid="mcp-config-auth-name"
            value={headerName}
            onChange={(event) => setHeaderName(event.target.value)}
            placeholder="X-API-Key"
            style={styles.input}
          />
        </label>
        <label style={styles.label}>
          鉴权头值
          <input
            data-testid="mcp-config-auth-value"
            type="password"
            autoComplete="off"
            value={headerValue}
            onChange={(event) => setHeaderValue(event.target.value)}
            placeholder={editingId ? "留空则保留原值" : "仅保存在本机"}
            style={styles.input}
          />
        </label>
        <div style={styles.row}>
          <button type="submit" data-testid="mcp-config-save" style={styles.button}>
            {editingId ? "保存修改" : "添加服务器"}
          </button>
          {editingId ? (
            <button type="button" data-testid="mcp-config-cancel" style={styles.button} onClick={resetForm}>
              取消编辑
            </button>
          ) : null}
        </div>
        {formError ? (
          <p data-testid="mcp-config-error" style={styles.failed}>
            {formError}
          </p>
        ) : null}
        {/* A4 R-b/R-b2 (decision pack §3.2 option B): a write that did not land
            is surfaced where the save button is, so "saved" and "dropped" never
            look identical. STORAGE_WRITE_FAILED is retryable; SECRET_BLOCKED is
            not (the same payload would be refused again), so no retry button is
            rendered for it. */}
        {writeState ? (
          <div
            data-testid="mcp-config-write-error"
            data-code={writeState.code}
            role="alert"
            aria-live="assertive"
            style={styles.writeError}
          >
            <span>{writeState.message}</span>
            {writeState.code === "STORAGE_WRITE_FAILED" && registry.retryWriteConfig ? (
              <button
                type="button"
                data-testid="mcp-config-write-retry"
                style={styles.button}
                onClick={() => {
                  registry.retryWriteConfig?.();
                }}
              >
                重试保存
              </button>
            ) : null}
          </div>
        ) : null}
      </form>
    </section>
  );
}

const styles = {
  root: { borderTop: "1px solid var(--oa-border,#d9d9d9)", marginTop: 12, paddingTop: 8 } as const,
  heading: { margin: "0 0 4px", fontSize: 13 } as const,
  note: { color: "var(--oa-text-muted,#5c5c5c)", fontSize: 11, margin: "2px 0" } as const,
  list: { listStyle: "none", margin: "6px 0", padding: 0, display: "flex", flexDirection: "column" as const, gap: 6 } as const,
  item: { border: "1px solid var(--oa-border,#d9d9d9)", borderRadius: 6, padding: 6 } as const,
  row: { display: "flex", flexWrap: "wrap" as const, gap: 6, alignItems: "center" } as const,
  name: { fontSize: 12 } as const,
  code: { fontFamily: "ui-monospace, monospace", fontSize: 11, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  connected: { fontSize: 11, color: "var(--oa-success,#476b4f)" } as const,
  failed: { fontSize: 11, color: "var(--oa-error,#7c4a4a)" } as const,
  writeError: {
    display: "flex",
    flexWrap: "wrap" as const,
    gap: 6,
    alignItems: "center",
    marginTop: 6,
    padding: "6px 8px",
    background: "var(--oa-error-bg,#f2ebeb)",
    border: "1px solid var(--oa-error-border,#cdb0b0)",
    borderRadius: 6,
    color: "var(--oa-error,#7c4a4a)",
    fontSize: 11,
  } as const,
  idle: { fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)" } as const,
  button: { font: "inherit", fontSize: 11, padding: "2px 6px", cursor: "pointer" } as const,
  danger: { font: "inherit", fontSize: 11, padding: "2px 6px", cursor: "pointer", color: "var(--oa-error,#7c4a4a)" } as const,
  form: { display: "grid", gap: 4, marginTop: 6 } as const,
  label: { display: "grid", gap: 2, fontSize: 11, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  input: { font: "inherit", fontSize: 12, padding: "3px 5px", maxWidth: 360 } as const,
};

export default McpServerConfig;
