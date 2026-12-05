/**
 * MCP tools panel (Wave 7 / MCP UX).
 *
 * Lists tools from connected servers (name, description, owning server), with a
 * name/description search box. Read-only tools can be called directly; a
 * write-capable tool never leaves the panel until a human confirms the modal —
 * the default read-only hard gate for agent-facing tools is untouched.
 *
 * The server configuration surface is mounted here. The Wave 3 shell injects
 * its own registry — the same instance it subscribes to for `exposed`/`failures`
 * — so the settings UI and the failure ("retry") banner share one source of
 * truth; `registry` stays optional and falls back to a lazy shared registry for
 * older callers and isolated tests.
 *
 * Ownership: UI group (Wave 3) + MCP UX (Wave 7).
 */

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import { getSharedMcpRegistry, type ExposedMcpTool } from "../app/mcp-registry.ts";
import type { McpUiRegistryApi, UiMcpTool } from "../mcp/serverConfig.ts";
import { McpServerConfig } from "./McpServerConfig.tsx";

export interface McpToolsPanelProps {
  tools: ExposedMcpTool[];
  failures?: Array<{ server: string; message: string }>;
  title?: string;
  /** Injected registry (tests); defaults to the shared UI registry. */
  registry?: McpUiRegistryApi;
  /** SSR/test helper: initial search query. */
  initialQuery?: string;
}

type CallState = {
  status: "loading" | "ok" | "error";
  text?: string;
  error?: string;
  truncated?: boolean;
  expanded?: boolean;
};

const PREVIEW_CHARS = 240;

export function toolKey(tool: Pick<UiMcpTool, "server" | "tool">): string {
  return `${tool.server}\u0000${tool.tool}`;
}

/** The approval gate is purely annotation-driven; unknown tools count as writes. */
export function needsApproval(tool: Pick<UiMcpTool, "readOnly">): boolean {
  return !tool.readOnly;
}

/** Case-insensitive match over the namespaced name, raw tool name, description and server. */
export function filterMcpUiTools(tools: readonly UiMcpTool[], query: string): UiMcpTool[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return tools.slice();
  return tools.filter((tool) =>
    [tool.name, tool.tool, tool.description, tool.server].some((field) => field.toLowerCase().includes(needle)),
  );
}

function fromExposed(tool: ExposedMcpTool): UiMcpTool {
  const raw = tool.tool ?? tool.name.split("__").slice(2).join("__");
  return {
    name: tool.name,
    tool: raw,
    server: tool.server,
    description: tool.description ?? "",
    readOnly: tool.readOnly,
    source: "shared",
  };
}

function mergeTools(exposed: readonly ExposedMcpTool[], live: readonly UiMcpTool[]): UiMcpTool[] {
  const byKey = new Map<string, UiMcpTool>();
  for (const tool of exposed) byKey.set(toolKey(fromExposed(tool)), fromExposed(tool));
  for (const tool of live) byKey.set(toolKey(tool), tool);
  return Array.from(byKey.values());
}

export function McpToolsPanel(props: McpToolsPanelProps): ReactElement {
  const {
    tools,
    failures = [],
    title = "MCP tools (Streamable HTTP via Worker)",
    registry: injectedRegistry,
    initialQuery = "",
  } = props;
  const registry = injectedRegistry ?? getSharedMcpRegistry();
  const subscribe = useCallback((listener: () => void) => registry.subscribe(listener), [registry]);
  const snapshot = useCallback(() => registry.getSnapshot(), [registry]);
  useSyncExternalStore(subscribe, snapshot, snapshot);

  const [query, setQuery] = useState(initialQuery);
  const [calls, setCalls] = useState<Record<string, CallState>>({});
  const [pending, setPending] = useState<UiMcpTool | null>(null);
  const [argsText, setArgsText] = useState<Record<string, string>>({});

  const catalog = useMemo(() => mergeTools(tools, registry.uiTools()), [tools, registry, registry.getSnapshot()]);
  const visible = useMemo(() => filterMcpUiTools(catalog, query), [catalog, query]);

  async function dispatch(tool: UiMcpTool, approved: boolean): Promise<void> {
    const key = toolKey(tool);
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(argsText[key] || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("参数必须是 JSON 对象");
      args = parsed as Record<string, unknown>;
    } catch (error) {
      setCalls((previous) => ({
        ...previous,
        [key]: { status: "error", error: `参数解析失败：${error instanceof Error ? error.message : String(error)}` },
      }));
      return;
    }
    setCalls((previous) => ({ ...previous, [key]: { status: "loading" } }));
    const result = await registry.callTool({ server: tool.server, tool: tool.tool, args, approved });
    setCalls((previous) => ({
      ...previous,
      [key]: {
        status: result.ok ? "ok" : "error",
        text: result.text,
        error: result.error,
        truncated: result.truncated,
        expanded: false,
      },
    }));
  }

  return (
    <section data-testid="mcp-tools" style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        <span data-testid="mcp-count" style={styles.muted}>
          {catalog.length} tool{catalog.length === 1 ? "" : "s"}
          {failures.length > 0 ? ` · ${failures.length} source error${failures.length === 1 ? "" : "s"}` : ""}
        </span>
      </header>

      <label style={styles.searchLabel}>
        搜索工具（名称 / 描述）
        <input
          data-testid="mcp-tool-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="read_file / 描述关键字"
          style={styles.input}
        />
      </label>

      {catalog.length === 0 ? (
        <p data-testid="mcp-empty" style={styles.muted}>
          未注册 MCP 工具（运行时通过 Worker 代理接入 Streamable HTTP 服务器；默认只读硬护栏已启用）。
        </p>
      ) : visible.length === 0 ? (
        <p data-testid="mcp-search-empty" style={styles.muted}>没有匹配的工具。</p>
      ) : (
        <ul style={styles.list}>
          {visible.map((tool) => {
            const key = toolKey(tool);
            const call = calls[key];
            const preview = call?.text?.slice(0, PREVIEW_CHARS) ?? "";
            return (
              <li key={key} data-testid="mcp-tool" data-server={tool.server} style={styles.item}>
                <div style={styles.row}>
                  <code data-testid="mcp-tool-name" style={styles.name}>{tool.name}</code>
                  <span style={tool.readOnly ? styles.ro : styles.rw}>{tool.readOnly ? "read-only" : "write"}</span>
                  <span data-testid="mcp-tool-server" style={styles.muted}>{tool.server}</span>
                </div>
                {tool.description ? (
                  <div data-testid="mcp-tool-description" style={styles.description}>{tool.description}</div>
                ) : null}
                <input
                  data-testid="mcp-tool-args"
                  aria-label={`${tool.name} 参数 JSON`}
                  value={argsText[key] ?? "{}"}
                  onChange={(event) => setArgsText((previous) => ({ ...previous, [key]: event.target.value }))}
                  style={styles.input}
                />
                <button
                  type="button"
                  data-testid={tool.readOnly ? "mcp-call" : "mcp-call-write"}
                  disabled={call?.status === "loading"}
                  style={styles.button}
                  onClick={() => {
                    if (needsApproval(tool)) setPending(tool);
                    else void dispatch(tool, false);
                  }}
                >
                  {tool.readOnly ? "调用" : "调用（需确认）"}
                </button>
                {call?.status === "loading" ? (
                  <span data-testid="mcp-call-loading" style={styles.muted}>调用中…</span>
                ) : null}
                {call?.status === "error" ? (
                  <div data-testid="mcp-call-result" data-status="error" style={styles.error}>
                    调用失败：{call.error ?? call.text}
                  </div>
                ) : null}
                {call?.status === "ok" ? (
                  <div data-testid="mcp-call-result" data-status="ok" style={styles.result}>
                    <code style={styles.resultText}>{call.expanded ? call.text : preview}</code>
                    {call.truncated ? (
                      <button
                        type="button"
                        data-testid="mcp-result-expand"
                        style={styles.button}
                        onClick={() =>
                          setCalls((previous) => ({
                            ...previous,
                            [key]: { ...previous[key], expanded: !previous[key]?.expanded },
                          }))
                        }
                      >
                        {call.expanded ? "收起完整结果" : "展开完整结果"}
                      </button>
                    ) : null}
                    {call.expanded ? (
                      <pre data-testid="mcp-full-result" style={styles.fullResult}>{call.text}</pre>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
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

      {pending ? (
        <div data-testid="mcp-write-approval" role="dialog" aria-modal="true" style={styles.modal}>
          <strong>写操作审批</strong>
          <div style={styles.description}>工具：{pending.name}</div>
          <div style={styles.description}>所属服务器：{pending.server}</div>
          <pre data-testid="mcp-approval-args" style={styles.fullResult}>{argsText[toolKey(pending)] || "{}"}</pre>
          <div style={styles.row}>
            <button
              type="button"
              data-testid="mcp-approval-confirm"
              style={styles.button}
              onClick={() => {
                const tool = pending;
                setPending(null);
                void dispatch(tool, true);
              }}
            >
              确认调用
            </button>
            <button type="button" data-testid="mcp-approval-cancel" style={styles.button} onClick={() => setPending(null)}>
              取消（不发出调用）
            </button>
          </div>
        </div>
      ) : null}

      <McpServerConfig registry={registry} />
    </section>
  );
}

const styles = {
  root: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)" } as const,
  header: { display: "flex", alignItems: "baseline", gap: 10, marginBottom: 4 } as const,
  title: { margin: 0, fontSize: 14 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)", fontSize: 12 } as const,
  searchLabel: { display: "grid", gap: 2, fontSize: 11, color: "var(--oa-text-secondary,#3d3d3d)", marginBottom: 6 } as const,
  input: { font: "inherit", fontSize: 12, padding: "3px 5px", maxWidth: 360 } as const,
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" as const, gap: 6 } as const,
  item: { display: "grid", gap: 3, borderBottom: "1px solid var(--oa-border,#d9d9d9)", paddingBottom: 6 } as const,
  row: { display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" as const } as const,
  description: { fontSize: 11, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  name: { fontFamily: "ui-monospace, monospace", fontSize: 12, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  ro: { fontSize: 10, color: "var(--oa-success,#476b4f)", border: "1px solid var(--oa-success-border,#b7c2ba)", borderRadius: 4, padding: "0 4px" } as const,
  rw: { fontSize: 10, color: "var(--oa-warning,#73613a)", border: "1px solid var(--oa-warning-border,#c9bda0)", borderRadius: 4, padding: "0 4px" } as const,
  button: { font: "inherit", fontSize: 11, padding: "2px 6px", cursor: "pointer" } as const,
  result: { display: "grid", gap: 4, fontSize: 11 } as const,
  resultText: { fontFamily: "ui-monospace, monospace", fontSize: 11, whiteSpace: "pre-wrap" as const, wordBreak: "break-all" as const } as const,
  fullResult: { fontFamily: "ui-monospace, monospace", fontSize: 11, whiteSpace: "pre-wrap" as const, margin: 0, maxHeight: 220, overflow: "auto" as const } as const,
  error: { fontSize: 11, color: "var(--oa-error,#7c4a4a)" } as const,
  modal: { position: "static" as const, border: "1px solid var(--oa-warning-border,#c9bda0)", background: "var(--oa-warning-bg,#f1efe8)", borderRadius: 6, padding: 8, marginTop: 8, display: "grid", gap: 4 } as const,
  failures: { margin: "6px 0 0", paddingLeft: 16 } as const,
};

export default McpToolsPanel;
