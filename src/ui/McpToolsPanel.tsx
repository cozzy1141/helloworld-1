/**
 * MCP tools panel.
 *
 * Read-only projection over the App shell's `McpToolRegistry`: lists the tools
 * that were actually exposed after the read-only gate, and shows the servers
 * that failed to list (so a dead Worker route is visible instead of silent).
 *
 * Ownership: UI group.
 */

import type { ReactElement } from "react";

import type { ExposedMcpTool } from "../app/mcp-registry.ts";

export interface McpToolsPanelProps {
  tools: ExposedMcpTool[];
  failures?: Array<{ server: string; message: string }>;
  title?: string;
}

export function McpToolsPanel(props: McpToolsPanelProps): ReactElement {
  const { tools, failures = [], title = "MCP tools (Streamable HTTP via Worker)" } = props;
  return (
    <section data-testid="mcp-tools" style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        <span data-testid="mcp-count" style={styles.muted}>
          {tools.length} tool{tools.length === 1 ? "" : "s"}
          {failures.length > 0 ? ` · ${failures.length} source error${failures.length === 1 ? "" : "s"}` : ""}
        </span>
      </header>
      {tools.length === 0 ? (
        <p data-testid="mcp-empty" style={styles.muted}>
          未注册 MCP 工具（运行时通过 Worker 代理接入 Streamable HTTP 服务器）。
        </p>
      ) : (
        <ul style={styles.list}>
          {tools.map((tool) => (
            <li key={tool.name} data-testid="mcp-tool" data-server={tool.server} style={styles.item}>
              <code style={styles.name}>{tool.name}</code>
              <span style={tool.readOnly ? styles.ro : styles.rw}>{tool.readOnly ? "read-only" : "write"}</span>
            </li>
          ))}
        </ul>
      )}
      {failures.length > 0 ? (
        <ul data-testid="mcp-failures" style={styles.failures}>
          {failures.map((failure, index) => (
            <li key={`${failure.server}-${index}`} style={styles.muted}>
              {failure.server}: {failure.message}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const styles = {
  root: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "#111827" } as const,
  header: { display: "flex", alignItems: "baseline", gap: 10, marginBottom: 4 } as const,
  title: { margin: 0, fontSize: 14 } as const,
  muted: { color: "#6b7280", fontSize: 12 } as const,
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" as const, gap: 2 } as const,
  item: { display: "flex", gap: 8, alignItems: "baseline" } as const,
  name: { fontFamily: "ui-monospace, monospace", fontSize: 12, color: "#374151" } as const,
  ro: { fontSize: 10, color: "#15803d", border: "1px solid #bbf7d0", borderRadius: 4, padding: "0 4px" } as const,
  rw: { fontSize: 10, color: "#92400e", border: "1px solid #fcd34d", borderRadius: 4, padding: "0 4px" } as const,
  failures: { margin: "6px 0 0", paddingLeft: 16 } as const,
};

export default McpToolsPanel;