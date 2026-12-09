/**
 * Pi-compatible MCP resource tools (Wave 2 P8 follow-up).
 *
 * Pi exposes resources through three model-facing tools (`list_mcp_resources`,
 * `list_mcp_resource_templates`, `read_mcp_resource`) instead of separate
 * namespaced tools per server — see docs/mcp.md. This module builds the same
 * three tools from connected browser MCP clients. Every call is dispatched
 * through the Worker proxy: no server URL is dialed from the page.
 *
 * The frozen `contracts/tool.ts` only has text result blocks, so images and
 * other binary resources are rendered as text with their MIME type, URI and
 * base64 payload; the complete structured contents stay in `details.payload`
 * for the host/UI. Long text keeps head + tail with a marker, mirroring Pi's
 * 20 KB middle truncation (Pi writes the full text to a temp file; a browser
 * has no such file, so the full text is kept in `details.fullText`).
 */

import type { JsonValue, ParamsSchema, Tool, ToolResult } from "../contracts/tool.ts";
import type {
  McpReadResourceResult,
  McpResource,
  McpResourceContents,
  McpResourcePage,
  McpResourceTemplate,
} from "../mcp/client.ts";

export const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
export const LIST_MCP_RESOURCE_TEMPLATES_TOOL = "list_mcp_resource_templates";
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

/** Resource methods used from a connected client (McpClient implements all of them). */
export interface McpResourceSource {
  server: string;
  listResources(cursor?: string, signal?: AbortSignal): Promise<McpResourcePage<McpResource>>;
  listResourceTemplates(cursor?: string, signal?: AbortSignal): Promise<McpResourcePage<McpResourceTemplate>>;
  readResource(uri: string, signal?: AbortSignal): Promise<McpReadResourceResult>;
  allResources?(signal?: AbortSignal): Promise<McpResource[]>;
  allResourceTemplates?(signal?: AbortSignal): Promise<McpResourceTemplate[]>;
}

export function isMcpResourceSource(value: unknown): value is McpResourceSource {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<McpResourceSource>;
  return (
    typeof candidate.server === "string" &&
    typeof candidate.listResources === "function" &&
    typeof candidate.listResourceTemplates === "function" &&
    typeof candidate.readResource === "function"
  );
}

const SERVER_PARAM = {
  type: "string",
  description: "MCP server name. Omit to list every server with resources.",
};
const CURSOR_PARAM = {
  type: "string",
  description: "Opaque cursor from a previous call with the same server; omit for the first page.",
};
const LIST_PARAMETERS: ParamsSchema = {
  type: "object",
  properties: { server: SERVER_PARAM, cursor: CURSOR_PARAM },
  additionalProperties: false,
};
const READ_PARAMETERS: ParamsSchema = {
  type: "object",
  properties: {
    server: { type: "string", description: "MCP server name exactly as returned by list_mcp_resources." },
    uri: { type: "string", description: "Resource URI to read. Must be one of the URIs returned by list_mcp_resources." },
  },
  required: ["server", "uri"],
  additionalProperties: false,
};

const MAX_MODEL_CHARS = 20_000;

/** Head + tail with an explicit marker; the untruncated text is returned separately. */
export function limitMcpResourceText(text: string): { text: string; fullText?: string } {
  if (text.length <= MAX_MODEL_CHARS) return { text };
  const omitted = text.length - MAX_MODEL_CHARS;
  const head = Math.ceil(MAX_MODEL_CHARS / 2);
  const tail = Math.floor(MAX_MODEL_CHARS / 2);
  return {
    text: `${text.slice(0, head)}\n…${omitted} chars truncated…\n${text.slice(-tail)}`,
    fullText: text,
  };
}

/** MCP App UI resources and icons are not model-readable content (same exclusion as Pi). */
export function isMcpAppResource(item: { uri?: unknown; uriTemplate?: unknown; mimeType?: unknown }): boolean {
  const uri = typeof item.uri === "string" ? item.uri : typeof item.uriTemplate === "string" ? item.uriTemplate : "";
  const mime = typeof item.mimeType === "string" ? item.mimeType : "";
  return uri.startsWith("ui://") || /;\s*profile\s*=\s*"?mcp-app"?/i.test(mime);
}

function stripMetadata<T extends Record<string, unknown>>(server: string, item: T): Record<string, JsonValue> & { server: string } {
  const { _meta: _ignoredMeta, icons: _ignoredIcons, ...rest } = item;
  return { server, ...(rest as Record<string, JsonValue>) };
}

function asString(value: unknown, key: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim() || undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textResult(payload: Record<string, JsonValue>, tool: string, server: string, fullText?: string): ToolResult {
  const json = JSON.stringify(payload);
  const limited = fullText === undefined ? { text: json } : limitMcpResourceText(json);
  return {
    content: [{ type: "text", text: limited.text }],
    details: {
      server,
      tool,
      payload,
      ...(limited.fullText !== undefined ? { fullText: limited.fullText } : {}),
    },
  };
}

function errorResult(message: string, tool: string, server = ""): ToolResult {
  return {
    content: [{ type: "text", text: message }],
    details: { server, tool },
    isError: true,
  };
}

async function pageList<T>(
  sources: readonly McpResourceSource[],
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  key: "resources" | "resourceTemplates",
  listPage: (source: McpResourceSource, cursor?: string) => Promise<McpResourcePage<T>>,
  listAll: (source: McpResourceSource) => Promise<T[]>,
): Promise<ToolResult> {
  const serverName = asString(params.server, "server");
  const cursor = asString(params.cursor, "cursor");
  const findServer = (name: string): McpResourceSource => {
    const found = sources.find((candidate) => candidate.server === name);
    if (!found) throw new Error(`MCP server "${name}" has no resources`);
    return found;
  };
  try {
    if (serverName) {
      const source = findServer(serverName);
      const page = await listPage(source, cursor);
      const payload: Record<string, JsonValue> = {
        server: source.server,
        [key]: page.items.filter((item) => !isMcpAppResource(item as Record<string, unknown>)).map((item) =>
          stripMetadata(source.server, item as Record<string, unknown>),
        ),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
      return textResult(payload, key === "resources" ? LIST_MCP_RESOURCES_TOOL : LIST_MCP_RESOURCE_TEMPLATES_TOOL, source.server);
    }
    if (cursor) throw new Error("cursor can only be used when a server is specified");
    const ordered = [...sources].sort((a, b) => a.server.localeCompare(b.server));
    const settled = await Promise.allSettled(ordered.map((source) => listAll(source)));
    const items: Array<Record<string, JsonValue>> = [];
    const errors: Array<Record<string, JsonValue>> = [];
    settled.forEach((result, index) => {
      const server = ordered[index].server;
      if (result.status === "fulfilled") {
        for (const item of result.value) {
          if (!isMcpAppResource(item as Record<string, unknown>)) items.push(stripMetadata(server, item as Record<string, unknown>));
        }
      } else {
        errors.push({ server, error: errorMessage(result.reason) });
      }
    });
    return textResult(
      { [key]: items, ...(errors.length ? { errors } : {}) },
      key === "resources" ? LIST_MCP_RESOURCES_TOOL : LIST_MCP_RESOURCE_TEMPLATES_TOOL,
      "",
    );
  } catch (error) {
    return errorResult(errorMessage(error), key === "resources" ? LIST_MCP_RESOURCES_TOOL : LIST_MCP_RESOURCE_TEMPLATES_TOOL);
  }
}

/** Render one content block as model text; keep the exact block in `details.payload`. */
function contentToText(content: McpResourceContents, multiple: boolean): string {
  const label = multiple ? `${content.uri}:\n` : "";
  if (typeof content.text === "string") return `${label}${content.text}`;
  if (typeof content.blob === "string") {
    const mime = content.mimeType ?? "application/octet-stream";
    const kind = mime.startsWith("image/") ? "image" : "binary";
    return `${label}[${kind} ${mime}] base64:${content.blob}`;
  }
  return `${label}(empty resource content)`;
}

function fullPages<T>(source: McpResourceSource, key: "resources" | "resourceTemplates"): Promise<T[]> {
  if (key === "resources" && source.allResources) return source.allResources() as Promise<T[]>;
  if (key === "resourceTemplates" && source.allResourceTemplates) return source.allResourceTemplates() as Promise<T[]>;
  return (async () => {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = key === "resources" ? await source.listResources(cursor) : await source.listResourceTemplates(cursor);
      items.push(...(result.items as T[]));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return items;
  })();
}

/**
 * Build the same three resource tools Pi registers. They are only created when
 * at least one connected server actually supports resources, so a tools-only
 * server does not advertise dead tools to the model.
 */
export function createMcpResourceTools(sources: readonly McpResourceSource[]): Tool[] {
  if (sources.length === 0) return [];
  const findServer = (name: string | undefined): McpResourceSource => {
    if (!name) throw new Error("server must be provided");
    const found = sources.find((candidate) => candidate.server === name);
    if (!found) throw new Error(`MCP server "${name}" has no resources`);
    return found;
  };
  return [
    {
      name: LIST_MCP_RESOURCES_TOOL,
      label: "MCP resources",
      description:
        "Lists resources provided by MCP servers (files, schemas, app-specific context). Prefer resources over web search when possible.",
      paramsSchema: LIST_PARAMETERS,
      async execute(toolCallId, params, signal) {
        return pageList(
          sources,
          params,
          signal,
          "resources",
          (source, cursor) => source.listResources(cursor, signal),
          (source) => fullPages<McpResource>(source, "resources"),
        );
      },
    },
    {
      name: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
      label: "MCP resource templates",
      description: "Lists URI templates for parameterized resources provided by MCP servers.",
      paramsSchema: LIST_PARAMETERS,
      async execute(toolCallId, params, signal) {
        return pageList(
          sources,
          params,
          signal,
          "resourceTemplates",
          (source, cursor) => source.listResourceTemplates(cursor, signal),
          (source) => fullPages<McpResourceTemplate>(source, "resourceTemplates"),
        );
      },
    },
    {
      name: READ_MCP_RESOURCE_TOOL,
      label: "Read MCP resource",
      description: "Read a specific resource from an MCP server given its server name and URI.",
      paramsSchema: READ_PARAMETERS,
      async execute(toolCallId, params, signal) {
        const serverName = asString(params.server, "server");
        const uri = asString(params.uri, "uri");
        let source: McpResourceSource;
        try {
          source = findServer(serverName);
          if (!uri) throw new Error("uri must be provided");
          const result = await source.readResource(uri, signal);
          const contents = result.contents.map((content) => {
            const { _meta: _ignoredMeta, ...rest } = content;
            return rest as Record<string, JsonValue>;
          });
          const blocks = result.contents.flatMap((content) => [
            ...(result.contents.length > 1 ? [{ type: "text", text: `${content.uri}:` }] : []),
            { type: "text", text: contentToText(content, result.contents.length > 1) },
          ]);
          const payload: Record<string, JsonValue> = { server: source.server, uri, contents };
          const rendered = blocks.map((block) => block.text).filter(Boolean).join("\n");
          const limited = limitMcpResourceText(rendered);
          return {
            content: [{ type: "text", text: limited.text }],
            details: {
              server: source.server,
              tool: READ_MCP_RESOURCE_TOOL,
              payload,
              ...(limited.fullText !== undefined ? { fullText: limited.fullText } : {}),
            },
          };
        } catch (error) {
          return errorResult(errorMessage(error), READ_MCP_RESOURCE_TOOL, serverName ?? "");
        }
      },
    },
  ];
}
