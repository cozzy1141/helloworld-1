/**
 * I4 integration fixture: a REAL MCP server (official @modelcontextprotocol/sdk).
 *
 * This is a standalone test process, not an in-app stub. It is never imported by
 * the application bundle or listed in the app's runtime dependencies. The SDK is
 * a devDependency used only by this fixture / its harness.
 *
 * Listens on 127.0.0.1:18080/mcp by default and exposes 3 tools:
 *   get_server_time  (readOnlyHint: true)
 *   echo_text        (readOnlyHint: true)
 *   append_note      (destructiveHint: true, writes I4_MCP_SCRATCH)
 */
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const HOST = process.env.I4_MCP_HOST || "127.0.0.1";
const PORT = Number(process.env.I4_MCP_PORT || "18080");
const SCRATCH = process.env.I4_MCP_SCRATCH || "/tmp/i4-mcp-notes.log";
const SERVER_NAME = "i4-real-mcp-server";

function makeServer() {
  const mcp = new McpServer({ name: SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
  mcp.registerTool(
    "get_server_time",
    {
      description: "Return the server process's current ISO time (read-only).",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: `server-time:${new Date().toISOString()}` }] }),
  );
  mcp.registerTool(
    "echo_text",
    {
      description: "Echo the supplied text (read-only).",
      inputSchema: { text: z.string().min(1).optional() },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
  );
  mcp.registerTool(
    "append_note",
    {
      description: "Append one line to the scratch file (write / destructive).",
      inputSchema: { text: z.string().min(1).optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ text }) => {
      const line = `i4-note:${new Date().toISOString()}:${text || "i4-ui-confirmed"}`;
      appendFileSync(SCRATCH, `${line}\n`, "utf8");
      return { content: [{ type: "text", text: `appended:${line}` }] };
    },
  );
  return mcp;
}

/** One transport per MCP session: a DELETE from one client must not kill others. */
const transports = new Map();

async function handle(req, res) {
  const path = (req.url || "").split("?")[0];
  if (path !== "/mcp") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let parsedBody;
  if (chunks.length) {
    try {
      parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid JSON" }));
      return;
    }
  }
  const sessionId = req.headers["mcp-session-id"];
  let transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport && !sessionId && isInitializeRequest(parsedBody)) {
    const created = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => transports.set(sid, created),
    });
    created.onclose = () => {
      if (created.sessionId) transports.delete(created.sessionId);
    };
    created.onerror = (error) => console.error(`I4_MCP_ERROR ${error.message}`);
    await makeServer().connect(created);
    transport = created;
  }
  if (!transport) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Bad Request: no session / not an initialize request" }));
    return;
  }
  await transport.handleRequest(req, res, parsedBody);
}

const http = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(`I4_MCP_ERROR ${error?.stack ?? error}`);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(error?.message ?? error) }));
    }
  });
});

http.listen(PORT, HOST, () => {
  console.log(`I4_MCP_READY name=${SERVER_NAME} url=http://${HOST}:${PORT}/mcp scratch=${SCRATCH} pid=${process.pid}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    http.close(() => process.exit(0));
  });
}
