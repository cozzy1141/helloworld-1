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
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const HOST = process.env.I4_MCP_HOST || "127.0.0.1";
const PORT = Number(process.env.I4_MCP_PORT || "18080");
const SCRATCH = process.env.I4_MCP_SCRATCH || "/tmp/i4-mcp-notes.log";
const SERVER_NAME = "i4-real-mcp-server";

function makeServer() {
  const mcp = new McpServer(
    { name: SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {}, resources: {}, logging: {} } },
  );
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
  // Real MCP resources (P8): one fixed URI and one parameterized template.
  mcp.registerResource(
    "i4_status",
    "i4://status",
    { title: "I4 status", description: "Live fixture status, read via resources/read", mimeType: "text/plain" },
    async (uri) => ({
      contents: [{ uri: uri.toString(), mimeType: "text/plain", text: `i4-resource-status:${new Date().toISOString()}` }],
    }),
  );
  mcp.registerResource(
    "i4_note",
    new ResourceTemplate("i4://notes/{id}", { list: undefined }),
    { title: "I4 note by id", description: "Parameterized note resource", mimeType: "text/plain" },
    async (uri, variables) => ({
      contents: [{ uri: uri.toString(), mimeType: "text/plain", text: `i4-note-resource:${String(variables.id)}` }],
    }),
  );
  return mcp;
}

/** One transport per MCP session: a DELETE from one client must not kill others. */
const transports = new Map();
/** P9 test-only control state (fixture process only; no application code). */
const sessions = new Map();
let streamOpens = 0;
const streamOpensBySid = new Map();
let logSends = 0;
const sent = { tools: 0, resources: 0, log: 0 };

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

async function handleControl(req, res, url) {
  const query = url.searchParams;
  const sid = query.get("sid") || "";
  const entry = sessions.get(sid);
  if (url.pathname === "/__p9/sessions") {
    json(res, 200, {
      sessions: Array.from(sessions.keys()),
      streamOpens,
      streamOpensBySid: Object.fromEntries(streamOpensBySid),
      logSends,
      sent,
      dynamic: Array.from(sessions.values()).map((value) => value.dynamicTool?.enabled ?? false),
    });
    return true;
  }
  if (url.pathname === "/__p9/fail-next") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const target = sessions.get(String(body.sid || sid));
    if (!target) {
      json(res, 404, { error: "unknown session" });
      return true;
    }
    target.fail = {
      remaining: Math.max(1, Number(body.count || 1)),
      status: Number(body.status || 503),
      methods: Array.isArray(body.methods) ? body.methods : ["tools/call", "resources/read"],
    };
    json(res, 200, { injected: target.fail });
    return true;
  }
  if (!entry) {
    json(res, 404, { error: "unknown session" });
    return true;
  }
  if (url.pathname === "/__p9/add-tool") {
    if (!entry.dynamicTool) {
      entry.dynamicTool = entry.mcp.registerTool(
        "p9_live_probe",
        {
          description: "P9 live-reload probe tool (test fixture).",
          inputSchema: {},
          annotations: { readOnlyHint: true, idempotentHint: true },
        },
        async () => ({ content: [{ type: "text", text: "p9-live-probe-ok" }] }),
      );
    } else {
      entry.dynamicTool.update({ enabled: true });
    }
    entry.mcp.sendToolListChanged();
    sent.tools += 1;
    json(res, 200, { sent: "notifications/tools/list_changed", tool: "p9_live_probe" });
    return true;
  }
  if (url.pathname === "/__p9/notify") {
    const kind = query.get("kind") || "log";
    if (kind === "resources") {
      entry.mcp.sendResourceListChanged();
      sent.resources += 1;
    } else if (kind === "log") {
      logSends += 1;
      sent.log += 1;
      console.log(`I4_P9_LOG sid=${sid} level=${query.get("level") || "error"}`);
      await entry.mcp.sendLoggingMessage(
        {
          level: query.get("level") || "error",
          logger: "p9-fixture",
          data: query.get("message") || "p9 live log",
        },
        sid,
      );
    } else {
      json(res, 400, { error: "unknown notification kind" });
      return true;
    }
    json(res, 200, { sent: `notifications/${kind}` });
    return true;
  }
  if (url.pathname === "/__p9/invalidate") {
    transports.delete(sid);
    sessions.delete(sid);
    json(res, 200, { invalidated: sid });
    return true;
  }
  if (url.pathname === "/__p9/drop-stream") {
    entry.transport.closeStandaloneSSEStream();
    json(res, 200, { dropped: sid });
    return true;
  }
  return false;
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const path = url.pathname;
  if (path.startsWith("/__p9/")) {
    if (await handleControl(req, res, url)) return;
  }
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
    const mcp = makeServer();
    const created = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        transports.set(sid, created);
        sessions.set(sid, { mcp, transport: created });
      },
    });
    created.onclose = () => {
      if (created.sessionId) {
        transports.delete(created.sessionId);
        sessions.delete(created.sessionId);
      }
    };
    created.onerror = (error) => console.error(`I4_MCP_ERROR ${error.message}`);
    await mcp.connect(created);
    transport = created;
  }
  if (!transport) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Bad Request: no session / not an initialize request" }));
    return;
  }
  const sessionState = sessions.get(sessionId);
  if (sessionState?.fail && sessionState.fail.remaining > 0 && sessionState.fail.methods.includes(parsedBody?.method)) {
    sessionState.fail.remaining -= 1;
    const injected = { ...sessionState.fail };
    res.writeHead(injected.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `P9 injected transient failure ${injected.status}` }));
    console.log(`I4_P9_FAULT sid=${sessionId} method=${parsedBody?.method} status=${injected.status} remaining=${injected.remaining}`);
    return;
  }
  if (req.method === "GET") {
    streamOpens += 1;
    if (sessionId) streamOpensBySid.set(sessionId, (streamOpensBySid.get(sessionId) ?? 0) + 1);
    console.log(`I4_P9_STREAM sid=${sessionId} total=${streamOpens}`);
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
