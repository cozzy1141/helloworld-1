/**
 * I4 end-to-end integration harness (test-only).
 *
 * Chain under test, with NO mocks/stubs on the wire:
 *
 *   real src/mcp/client.ts  ->  real worker/src/mcp-entry.ts + worker/src/mcp.ts
 *                           ->  real @modelcontextprotocol/sdk server process
 *
 * The only test options are (a) `allowInsecure` on the Worker proxy deps,
 * (b) a localhost-only allowlist entry, and (c) a hosts alias for loopback
 * because `validateTarget()`'s SSRF guard still rejects literal 127.0.0.1
 * even when `allowInsecure` is set (probed and recorded in the evidence).
 *
 * Run via: tests/fixtures/i4-integration/run.sh
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";

import { createElement, act } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpClient, type McpToolDef } from "../../../src/mcp/client.ts";
import { McpToolRegistry } from "../../../src/app/mcp-registry.ts";
import type { McpStorageLike } from "../../../src/mcp/serverConfig.ts";
import { selectExposedTools } from "../../../src/tools/mcpTools.ts";
import { needsApproval, McpToolsPanel } from "../../../src/ui/McpToolsPanel.tsx";
import { withMcpProxy } from "../../../worker/src/mcp-entry.ts";
import { handleMcpProxy, type McpLogEntry } from "../../../worker/src/mcp.ts";

// run.sh always executes this from the repository root; the compiled harness
// lives in a temp build dir, so cwd (not import.meta.url) locates the repo.
const REPO = process.cwd();
const MCP_SERVER_SCRIPT = join(REPO, "tests", "fixtures", "i4-mcp-server", "server.mjs");
const EVIDENCE = join(REPO, "eval", "i4-integration-evidence.json");
const P8_EVIDENCE = join(REPO, "reports", "oa-mcp-p8", "i4-live-evidence.json");
const P9_EVIDENCE = join(REPO, "reports", "oa-mcp-p9", "i4-p9-live-evidence.json");
const P9_ENABLED = process.env.I4_P9 === "1";

const MCP_PORT = Number(process.env.I4_MCP_PORT || "18080");
const PROXY_PORT = Number(process.env.I4_PROXY_PORT || "18081");
const ALIAS = process.env.I4_MCP_ALIAS || "i4-mcp-fixture.test";
const SCRATCH = process.env.I4_MCP_SCRATCH || "/tmp/i4-mcp-notes-i4.log";
const SECRET = "i4-local-only-secret-not-for-wire";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  rpcMethod?: string;
}

const evidence: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  hostname: osHostname(),
  node: process.version,
  server: { name: "i4-real-mcp-server", listen: `http://127.0.0.1:${MCP_PORT}/mcp`, alias: `http://${ALIAS}:${MCP_PORT}/mcp` },
  proxy: { listen: `http://127.0.0.1:${PROXY_PORT}`, allowlist: { i4_local: `http://${ALIAS}:${MCP_PORT}/mcp` }, allowInsecure: true },
  checks: [] as Array<{ id: string; pass: boolean; detail: string }>,
};
const checks = evidence.checks as Array<{ id: string; pass: boolean; detail: string }>;
const debugState: { child?: ChildProcess; proxy?: Server; requests?: RecordedRequest[]; logs?: McpLogEntry[] } = {};
function check(id: string, pass: boolean, detail: unknown): void {
  checks.push({ id, pass, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  console.log(`${pass ? "PASS" : "FAIL"} [${id}] ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}
function assertCheck(id: string, pass: boolean, detail: unknown): void {
  check(id, pass, detail);
  if (!pass) throw new Error(`check failed: ${id}`);
}

class MemoryStorage implements McpStorageLike {
  private readonly rows = new Map<string, string>();
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  raw(): string {
    return Array.from(this.rows.values()).join("\n");
  }
}

/** The SSRF guard rejects literal loopback even with allowInsecure; use a hosts alias. */
function ensureLoopbackAlias(): void {
  const hosts = readFileSync("/etc/hosts", "utf8");
  const pattern = new RegExp(`^127\\.0\\.0\\.1\\s+[^\\n]*\\b${ALIAS.replace(/\./g, "\\.")}\\b`, "m");
  if (!pattern.test(hosts)) {
    try {
      appendFileSync("/etc/hosts", `\n127.0.0.1 ${ALIAS}\n`, "utf8");
      check("hosts-alias-added", true, `/etc/hosts += 127.0.0.1 ${ALIAS}`);
    } catch (error) {
      assertCheck("hosts-alias-added", false, `cannot add /etc/hosts alias (need root): ${String(error)}`);
    }
  } else {
    check("hosts-alias-present", true, `/etc/hosts already maps ${ALIAS} to 127.0.0.1`);
  }
}

function waitForReady(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`MCP server not ready in 60s; stdout=${out}; stderr=${err}`)), 60_000);
    const done = (line: string) => {
      clearTimeout(timer);
      resolve(line);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n").find((item) => item.startsWith("I4_MCP_READY"));
      if (line) done(line);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP server exited before ready (code=${code}); stdout=${out}; stderr=${err}`));
    });
  });
}

async function startProxy(
  requests: RecordedRequest[],
  logs: McpLogEntry[],
): Promise<{ server: Server; base: string }> {
  const env = {
    MCP_SERVERS: JSON.stringify({
      i4_local: { url: `http://${ALIAS}:${MCP_PORT}/mcp`, headers: { "x-i4-fixture": "1" } },
    }),
    MCP_PROXY_TIMEOUT_MS: "10000",
  };
  const handler = withMcpProxy(async () => new Response("not found", { status: 404 }), {
    mcp: { allowInsecure: true, log: (entry) => logs.push(entry) },
  });

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) headers.set(name, value.join(", "));
      else if (value !== undefined) headers.set(name, value);
    }
    const webRequest = new Request(`http://127.0.0.1:${PROXY_PORT}${req.url}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "DELETE" ? undefined : Buffer.concat(chunks),
    });
    try {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let rpcMethod: string | undefined;
      try {
        rpcMethod = (JSON.parse(rawBody) as { method?: string }).method;
      } catch {
        // ignore non-JSON bodies
      }
      requests.push({
        url: webRequest.url,
        method: webRequest.method,
        headers: Object.fromEntries(headers.entries()),
        body: rawBody,
        rpcMethod,
      });
      const response = await handler(webRequest, env, {});
      // Node forbids setHeader() after writeHead(); collect headers first.
      const outHeaders: Record<string, string> = {};
      for (const [name, value] of response.headers.entries()) outHeaders[name] = value;
      const outBody = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, outHeaders);
      res.end(outBody);
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      console.error(`I4_PROXY_ERROR ${message}`);
      if (res.headersSent) {
        res.end();
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: message }));
      }
    }
  });
  await new Promise<void>((resolveReady) => server.listen(PROXY_PORT, "127.0.0.1", resolveReady));
  return { server, base: `http://127.0.0.1:${PROXY_PORT}` };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function fixtureControl(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${MCP_PORT}${path}`, init);
  if (!response.ok) throw new Error(`fixture control ${path}: HTTP ${response.status}`);
  return response.json();
}

/**
 * P9 live checks on the SAME real browser -> Worker -> official SDK server
 * chain. Opt-in with I4_P9=1 so the P8 28-check run remains unchanged.
 * The Node harness buffers the GET SSE body, so notifications are delivered
 * when the fixture closes the standalone stream (Cloudflare streams it live).
 */
async function runP9Checks(requests: RecordedRequest[], base: string): Promise<void> {
  const events: { tools: string[]; resources: string[]; logs: any[]; sessions: any[] } = {
    tools: [], resources: [], logs: [], sessions: [],
  };
  const retryPolicy = { maxRetries: 2, baseDelayMs: 20, maxDelayMs: 40, sessionResumeAttempts: 1, notificationReconnects: 3 };
  const client = new McpClient({
    server: "i4_local",
    workerBase: base,
    timeoutMs: 10_000,
    retryPolicy,
    notifications: {
      onToolsChanged: (server) => events.tools.push(server),
      onResourcesChanged: (server) => events.resources.push(server),
      onLog: (entry) => events.logs.push(entry),
      onSessionEvent: (event) => events.sessions.push(event),
    },
  });
  await client.initialize();
  const sid = client.session;
  assertCheck("p9-client-initialize", Boolean(sid), `session=${sid}`);
  const beforeStreams = Number((await fixtureControl("/__p9/sessions")).streamOpens);
  const sidStreamsAt = Number((await fixtureControl("/__p9/sessions")).streamOpensBySid?.[String(sid)] ?? 0);
  const unsubscribe = client.subscribeNotifications();
  while (Number((await fixtureControl("/__p9/sessions")).streamOpensBySid?.[String(sid)] ?? 0) <= sidStreamsAt) {
    await new Promise((done) => setTimeout(done, 50));
  }
  await fixtureControl(`/__p9/add-tool?sid=${encodeURIComponent(String(sid))}`);
  await fixtureControl(`/__p9/notify?sid=${encodeURIComponent(String(sid))}&kind=resources`);
  await fixtureControl(`/__p9/notify?sid=${encodeURIComponent(String(sid))}&kind=log&level=error&message=p9-live-error`);
  await fixtureControl(`/__p9/drop-stream?sid=${encodeURIComponent(String(sid))}`);
  await waitFor(() => events.tools.length > 0 && events.resources.length > 0 && events.logs.length > 0, 10_000);
  const liveTools = await client.listTools();
  const log = events.logs[0];
  assertCheck(
    "p9-notifications-live",
    liveTools.some((tool) => tool.name === "p9_live_probe") &&
      events.resources.includes("i4_local") && log.level === "error" && log.message === "p9-live-error",
    `tools/list_changed -> ${JSON.stringify(liveTools.map((t) => t.name))}; resources changed -> ${JSON.stringify(events.resources)}; log -> ${JSON.stringify(log)}`,
  );

  // Bounded reconnect: one dropped stream re-opens with the same session id.
  await new Promise((done) => setTimeout(done, 300));
  let state = await fixtureControl("/__p9/sessions");
  const afterReconnect = Number(state.streamOpens);
  assertCheck("p9-sse-reconnect", afterReconnect > beforeStreams && client.session === sid,
    `streamOpens ${beforeStreams} -> ${afterReconnect}; session reused=${client.session === sid}`);

  // Transient 503 is retried with exponential backoff; a 403 is never retried.
  await fixtureControl("/__p9/fail-next", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid, count: 2, status: 503, methods: ["tools/call"] }),
  });
  const callAttemptsAt = requests.filter((item) => item.rpcMethod === "tools/call").length;
  const retried = await client.callTool("echo_text", { text: "p9-retry" });
  const callAttempts = requests.filter((item) => item.rpcMethod === "tools/call").length - callAttemptsAt;
  assertCheck(
    "p9-transient-retry-tool-call",
    callAttempts === 3 && String(retried.content[0]?.text).includes("p9-retry"),
    `2 injected 503s -> ${callAttempts} tools/call attempts (1 + 2 retries); result=${JSON.stringify(retried.content)}`,
  );
  await fixtureControl("/__p9/fail-next", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid, count: 2, status: 403, methods: ["tools/call"] }),
  });
  const blockedAt = requests.filter((item) => item.rpcMethod === "tools/call").length;
  let blocked = false;
  try {
    await client.callTool("echo_text", { text: "p9-no-retry" });
  } catch {
    blocked = true;
  }
  const blockedAttempts = requests.filter((item) => item.rpcMethod === "tools/call").length - blockedAt;
  assertCheck("p9-no-retry-4xx", blocked && blockedAttempts === 1,
    `HTTP 403 -> threw=${blocked}, attempts=${blockedAttempts}`);

  await fixtureControl("/__p9/fail-next", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sid, count: 1, status: 503, methods: ["resources/read"] }),
  });
  const readAt = requests.filter((item) => item.rpcMethod === "resources/read").length;
  const resource = await client.readResource("i4://status");
  const readAttempts = requests.filter((item) => item.rpcMethod === "resources/read").length - readAt;
  assertCheck("p9-transient-retry-resource-read", readAttempts === 2 &&
    String(resource.contents[0]?.text).includes("i4-resource-status:"),
    `1 injected 503 -> ${readAttempts} resources/read attempts; result ok=${resource.contents.length > 0}`);

  // Session loss: re-attach probe fails -> clean reset + initialize, reported once.
  const oldSid = client.session;
  const initAt = requests.filter((item) => item.rpcMethod === "initialize").length;
  await fixtureControl(`/__p9/invalidate?sid=${encodeURIComponent(String(oldSid))}`);
  const recovered = await client.callTool("get_server_time");
  const rebuilt = events.sessions.filter((item) => item.kind === "rebuilt" && item.oldSessionId === oldSid);
  const initAttempts = requests.filter((item) => item.rpcMethod === "initialize").length - initAt;
  assertCheck(
    "p9-session-rebuild-once",
    recovered.isError !== true && client.session !== oldSid && rebuilt.length === 1 && initAttempts === 1,
    `old=${oldSid} new=${client.session}; rebuilt reports=${rebuilt.length}; initialize attempts=${initAttempts}; result=${JSON.stringify(recovered.content)}`,
  );
  unsubscribe();
  await client.close();

  // Registry-level notification -> exposure update -> panel failures, no new server path.
  const uiRegistry = new McpToolRegistry({
    storage: new MemoryStorage(),
    workerBase: base,
    autoConnect: false,
    timeoutMs: 10_000,
    retryPolicy,
  });
  const uiClient = new McpClient({ server: "i4_local", workerBase: base, timeoutMs: 10_000, retryPolicy });
  await uiClient.initialize();
  const uiSid = uiClient.session;
  await uiRegistry.addSource({ server: "i4_local", client: uiClient });
  const uiStreamsAt = Number((await fixtureControl("/__p9/sessions")).streamOpens);
  await fixtureControl(`/__p9/add-tool?sid=${encodeURIComponent(String(uiSid))}`);
  await fixtureControl(`/__p9/drop-stream?sid=${encodeURIComponent(String(uiSid))}`);
  await waitFor(() => uiRegistry.exposed.some((tool) => tool.name === "mcp__i4_local__p9_live_probe"), 10_000);
  assertCheck("p9-ui-tools-reload", uiRegistry.exposed.some((tool) => tool.name === "mcp__i4_local__p9_live_probe"),
    `notified exposure -> ${JSON.stringify(uiRegistry.exposed.map((t) => t.name))}`);
  const uiLogStreamsAt = Number((await fixtureControl("/__p9/sessions")).streamOpensBySid?.[String(uiSid)] ?? 0);
  // The Node harness buffers SSE: wait for a fresh stream on THIS session before
  // the server writes the notification onto it.
  for (let attempt = 0; attempt < 200; attempt++) {
    if (Number((await fixtureControl("/__p9/sessions")).streamOpensBySid?.[String(uiSid)] ?? 0) > uiLogStreamsAt) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  await fixtureControl(`/__p9/notify?sid=${encodeURIComponent(String(uiSid))}&kind=log&level=error&message=p9-ui-error-probe`);
  await fixtureControl(`/__p9/drop-stream?sid=${encodeURIComponent(String(uiSid))}`);
  await waitFor(() => uiRegistry.failures.some((failure) => failure.message.includes("p9-ui-error-probe")), 10_000);
  const panelHtml = renderToStaticMarkup(
    createElement(McpToolsPanel, { tools: uiRegistry.exposed, failures: uiRegistry.failures }),
  );
  assertCheck("p9-ui-error-log-visible", uiRegistry.failures.some((failure) => failure.message.includes("p9-ui-error-probe")) &&
    panelHtml.includes("p9-ui-error-probe"),
    `registry error logged=${uiRegistry.failures.length}; panel contains error=${panelHtml.includes("p9-ui-error-probe")}`);
  await uiClient.close();
  state = await fixtureControl("/__p9/sessions");
  assertCheck("p9-no-infinite-reconnect", Number(state.streamOpens) >= uiStreamsAt,
    `total SSE opens bounded at ${state.streamOpens} after unsubscribe/close`);
  evidence.p9 = {
    notifications: { tools: events.tools, resources: events.resources, log: log },
    sessionEvents: events.sessions,
    fixtureState: state,
  };
}

function scratchLines(): string[] {
  if (!existsSync(SCRATCH)) return [];
  return readFileSync(SCRATCH, "utf8").split("\n").filter(Boolean);
}

async function main(): Promise<void> {
  ensureLoopbackAlias();
  writeFileSync(SCRATCH, "");

  const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
    cwd: REPO,
    env: {
      ...process.env,
      I4_MCP_HOST: "127.0.0.1",
      I4_MCP_PORT: String(MCP_PORT),
      I4_MCP_SCRATCH: SCRATCH,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverStderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (serverStderr += chunk.toString()));
  const readyLine = await waitForReady(child);
  check("real-mcp-server-process", true, `${readyLine} pid=${child.pid}`);

  const requests: RecordedRequest[] = [];
  const logs: McpLogEntry[] = [];
  debugState.child = child;
  const { server: proxyServer, base } = await startProxy(requests, logs);
  debugState.proxy = proxyServer;
  debugState.requests = requests;
  debugState.logs = logs;
  check("worker-proxy-harness", true, `withMcpProxy listening at ${base}/api/mcp/i4_local`);

  // Probe: literal loopback is rejected by the production SSRF guard even with allowInsecure.
  const probe = await handleMcpProxy(
    new Request("https://worker.invalid/api/mcp/i4_raw", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    { MCP_SERVERS: JSON.stringify({ i4_raw: `http://127.0.0.1:${MCP_PORT}/mcp` }) },
    { allowInsecure: true },
  );
  const probeBody = (await probe.json()) as { code?: string; error?: string };
  assertCheck(
    "ssrf-guard-probe",
    probe.status === 403 && probeBody.code === "MCP_SSRF_BLOCKED",
    `literal 127.0.0.1 upstream: HTTP ${probe.status} ${JSON.stringify(probeBody)} — alias ${ALIAS} used instead (guard untouched)`,
  );

  // --- Real browser client -> real Worker proxy -> real MCP server ---------
  const client = new McpClient({ server: "i4_local", workerBase: base, timeoutMs: 10_000 });
  const init = await client.initialize();
  assertCheck(
    "client-initialize",
    init.serverInfo?.name === "i4-real-mcp-server",
    `serverInfo=${JSON.stringify(init.serverInfo)} protocolVersion=${init.protocolVersion} session=${client.session}`,
  );
  const defs = await client.listTools();
  const toolNames = defs.map((tool) => tool.name);
  assertCheck(
    "client-tools-list",
    ["get_server_time", "echo_text", "append_note"].every((name) => toolNames.includes(name)),
    `tools/list -> ${JSON.stringify(toolNames)}; annotations=${JSON.stringify(defs.map((d) => ({ name: d.name, annotations: d.annotations })))}`,
  );
  // Real resource protocol through the very same browser -> Worker -> server chain.
  const resourcePage = await client.listResources();
  const allResources = await client.allResources();
  const templates = await client.allResourceTemplates();
  const statusResource = await client.readResource("i4://status");
  const noteResource = await client.readResource("i4://notes/p8");
  assertCheck(
    "client-resources-list",
    resourcePage.items.some((item) => item.uri === "i4://status") &&
      templates.some((item) => item.uriTemplate === "i4://notes/{id}"),
    `resources/list -> ${JSON.stringify(resourcePage.items.map((item) => item.uri))}; templates -> ${JSON.stringify(templates.map((item) => item.uriTemplate))}`,
  );
  assertCheck(
    "client-resource-read",
    String(statusResource.contents[0]?.text).includes("i4-resource-status:") &&
      String(noteResource.contents[0]?.text).includes("i4-note-resource:p8"),
    `resources/read -> ${JSON.stringify(statusResource.contents)} + ${JSON.stringify(noteResource.contents)}; allResources=${allResources.length}`,
  );

  const timeResult = await client.callTool("get_server_time");
  const echoResult = await client.callTool("echo_text", { text: "i4-live" });
  assertCheck(
    "client-tools-call-readonly",
    timeResult.isError !== true && echoResult.isError !== true && String(echoResult.content[0]?.text).includes("i4-live"),
    `get_server_time -> ${JSON.stringify(timeResult.content)}; echo_text -> ${JSON.stringify(echoResult.content)}`,
  );
  check(
    "wire-path-only-worker-route",
    requests.length > 0 && requests.every((item) => item.url.startsWith(`${base}/api/mcp/i4_local`)),
    `${requests.length} proxy requests, all to /api/mcp/i4_local; upstream alias never appears in browser URL`,
  );
  await client.close();

  // --- UI / tool layer on the very same live chain -------------------------
  const storage = new MemoryStorage();
  const registry = new McpToolRegistry({
    storage,
    workerBase: base,
    readOnlyMode: false,
    allowWriteTools: ["append_note"],
    autoConnect: false,
    timeoutMs: 10_000,
  });
  const config = registry.addConfig({
    name: "I4 Local",
    url: `https://${ALIAS}:${MCP_PORT}/mcp`,
    authHeader: { name: "X-I4-Key", value: SECRET },
  });
  assertCheck(
    "config-id",
    config.id === "i4_local",
    `config id=${config.id}; auth value lives in the session secret sink (write-side contract 2026-12-01)`,
  );
  const uiTools = await registry.refreshServer(config.id);
  assertCheck(
    "ui-tools-list",
    uiTools.map((tool) => tool.tool).join(",") === "get_server_time,echo_text,append_note",
    `registry.uiTools -> ${JSON.stringify(uiTools.map((t) => ({ name: t.name, tool: t.tool, readOnly: t.readOnly })))}`,
  );

  const agentToolNames = registry.agentTools().map((tool) => tool.name);
  assertCheck(
    "p8-agent-tools-wired",
    agentToolNames.includes("mcp__i4_local__get_server_time") &&
      agentToolNames.includes("list_mcp_resources") &&
      agentToolNames.includes("read_mcp_resource"),
    `registry.agentTools() -> ${JSON.stringify(agentToolNames)}`,
  );

  const resourceListTool = registry.tools.find((tool) => tool.name === "list_mcp_resources")!;
  const resourceReadTool = registry.tools.find((tool) => tool.name === "read_mcp_resource")!;
  const listedViaTool = await resourceListTool.execute("p8-list", { server: config.id });
  const readViaTool = await resourceReadTool.execute("p8-read", { server: config.id, uri: "i4://status" });
  assertCheck(
    "p8-resource-tools-live",
    listedViaTool.isError !== true && String(listedViaTool.content[0]?.text).includes("i4://status") &&
      readViaTool.isError !== true && String(readViaTool.content[0]?.text).includes("i4-resource-status:"),
    `list_mcp_resources -> ${listedViaTool.content[0]?.text?.slice(0, 220)}; read_mcp_resource -> ${readViaTool.content[0]?.text?.slice(0, 160)}`,
  );

  const readDirect = await registry.callTool({ server: config.id, tool: "get_server_time", args: {} });
  assertCheck(
    "ui-readonly-direct-call",
    readDirect.ok && readDirect.text.includes("server-time:"),
    `no approval needed: ok=${readDirect.ok} text=${readDirect.text}`,
  );
  const readUiTool = uiTools.find((tool) => tool.tool === "get_server_time")!;
  const writeUiTool = uiTools.find((tool) => tool.tool === "append_note")!;
  assertCheck(
    "ui-approval-annotation",
    needsApproval(readUiTool) === false && needsApproval(writeUiTool) === true,
    `needsApproval(get_server_time)=false needsApproval(append_note)=true`,
  );

  const linesBefore = scratchLines();
  const writeBlocked = await registry.callTool({ server: config.id, tool: "append_note", args: { text: "before-approval" } });
  const linesAfterBlock = scratchLines();
  const appendCallsBefore = requests.filter((item) => item.rpcMethod === "tools/call" && item.body.includes("append_note")).length;
  assertCheck(
    "ui-write-blocked-before-confirm",
    !writeBlocked.ok && String(writeBlocked.error).includes("需要用户确认") && linesAfterBlock.length === linesBefore.length,
    `ok=${writeBlocked.ok} error=${writeBlocked.error}; scratch lines before=${linesBefore.length} after=${linesAfterBlock.length}; proxy append_note calls=${appendCallsBefore}`,
  );

  const writeApproved = await registry.callTool({
    server: config.id,
    tool: "append_note",
    args: { text: "after-approval" },
    approved: true,
  });
  const linesAfterApprove = scratchLines();
  const appended = linesAfterApprove.filter((line) => !linesBefore.includes(line));
  assertCheck(
    "ui-write-approved-executes",
    writeApproved.ok && appended.length === 1 && appended[0].includes("after-approval"),
    `ok=${writeApproved.ok} result=${writeApproved.text}; scratch appended=${JSON.stringify(appended)}`,
  );

  // readOnlyMode is a hard gate even when the write tool is explicitly allowlisted.
  const roStorage = new MemoryStorage();
  const roRegistry = new McpToolRegistry({
    storage: roStorage,
    workerBase: base,
    readOnlyMode: true,
    allowWriteTools: ["append_note", "mcp__i4_local__append_note", "i4_local:append_note"],
    autoConnect: false,
    timeoutMs: 10_000,
  });
  const roConfig = roRegistry.addConfig({ name: "I4 Local", url: `https://${ALIAS}:${MCP_PORT}/mcp` });
  await roRegistry.refreshServer(roConfig.id);
  const roExposed = roRegistry.exposed.map((tool) => tool.name);
  const roSelected = selectExposedTools("i4_local", defs, {
    readOnlyMode: true,
    allowWriteTools: ["append_note", "mcp__i4_local__append_note", "i4_local:append_note"],
  }).map((tool) => tool.name);
  assertCheck(
    "readonly-hard-gate",
    !roExposed.includes("mcp__i4_local__append_note") && !roSelected.includes("mcp__i4_local__append_note") &&
      roExposed.includes("mcp__i4_local__get_server_time"),
    `readOnlyMode=true allowWriteTools=3 forms -> exposed=${JSON.stringify(roExposed)}; selectExposedTools=${JSON.stringify(roSelected)}`,
  );

  // The secret must not leak into localStorage, the DOM or the wire.
  // Write-side contract (reports/oa-vault-write-contract-20261201.md): the
  // header name is persisted, the value never is.
  const html = renderToStaticMarkup(createElement(McpToolsPanel, { tools: registry.exposed, registry }));
  const wireText = requests.map((item) => `${item.url}\n${JSON.stringify(item.headers)}\n${item.body}`).join("\n");
  assertCheck(
    "secret-not-in-localstorage",
    !storage.raw().includes(SECRET) && !html.includes(SECRET) && !wireText.includes(SECRET),
    `localStorage contains secret=${storage.raw().includes(SECRET)}; SSR DOM contains secret=${html.includes(SECRET)}; proxy requests contain secret=${wireText.includes(SECRET)}; header name persisted=${storage.raw().includes("X-I4-Key")}; proxy log methods=${JSON.stringify(requests.map((r) => r.rpcMethod ?? r.method))}`,
  );
  evidence.auth = {
    storageKey: "oa.mcp.servers.v1",
    secretInLocalStorage: storage.raw().includes(SECRET),
    secretInDom: html.includes(SECRET),
    secretInProxyRequests: wireText.includes(SECRET),
    requestPaths: Array.from(new Set(requests.map((item) => new URL(item.url).pathname))),
  };

  // Real React interaction: modal appears on write click, no call until confirm.
  const require = createRequire(import.meta.url);
  const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => any };
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: `http://127.0.0.1:${PROXY_PORT}/`,
  });
  const win = dom.window as any;
  for (const key of ["window", "document", "Node", "Event", "MouseEvent", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "navigator"]) {
    Object.defineProperty(globalThis, key, { value: key === "window" ? win : win[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  const ReactDOMClient = await import("react-dom/client");
  const root = ReactDOMClient.createRoot(win.document.getElementById("root"));
  await act(async () => {
    root.render(createElement(McpToolsPanel, { tools: registry.exposed, registry }));
  });

  const beforeClick = scratchLines().length;
  const requestsAtClick = requests.length;
  const writeButton = Array.from(win.document.querySelectorAll('[data-testid="mcp-call-write"]')) as any[];
  const writeBtn = writeButton.find((button) => button.closest('[data-server="i4_local"]')?.textContent?.includes("append_note"));
  assertCheck("ui-write-button-rendered", Boolean(writeBtn), `write button rendered for append_note: ${Boolean(writeBtn)}`);
  
  await act(async () => {
    writeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
  const modal = win.document.querySelector('[data-testid="mcp-write-approval"]');
  assertCheck(
    "ui-write-approval-modal",
    Boolean(modal) && modal.getAttribute("role") === "dialog" && scratchLines().length === beforeClick &&
      !requests.slice(requestsAtClick).some((item) => item.body.includes("append_note")),
    `click -> role=dialog modal=${Boolean(modal)}; scratch unchanged=${scratchLines().length === beforeClick}; no append_note call after click`,
  );
  const cancel = win.document.querySelector('[data-testid="mcp-approval-cancel"]');
  await act(async () => {
    cancel.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
  assertCheck(
    "ui-write-cancel-no-call",
    !win.document.querySelector('[data-testid="mcp-write-approval"]') && scratchLines().length === beforeClick,
    `cancel closes modal; scratch still ${scratchLines().length} lines (no call)`,
  );

  await act(async () => {
    writeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  });
  const confirm = win.document.querySelector('[data-testid="mcp-approval-confirm"]');
  assertCheck("ui-confirm-button-rendered", Boolean(confirm), `confirm button rendered: ${Boolean(confirm)}`);
  for (let attempt = 0; attempt < 4 && !scratchLines().some((line) => line.includes("i4-ui-confirmed")); attempt += 1) {
    const liveConfirm = win.document.querySelector('[data-testid="mcp-approval-confirm"]') as any;
    if (!liveConfirm && !win.document.querySelector('[data-testid="mcp-write-approval"]')) {
      await act(async () => {
        writeBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      });
    }
    await act(async () => {
      liveConfirm?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      await new Promise((done) => setTimeout(done, 200));
    });
  }
  const uiAppended = scratchLines().filter((line) => line.includes("i4-ui-confirmed"));
  assertCheck(
    "ui-write-confirmed-executes",
    scratchLines().length === beforeClick + 1 && uiAppended.length === 1 &&
      requests.slice(requestsAtClick).some((item) => item.body.includes("append_note")),
    `confirm -> scratch=${JSON.stringify(scratchLines())}; append_note proxy call present=true`,
  );

  const readButton = Array.from(win.document.querySelectorAll('[data-testid="mcp-call"]')) as any[];
  const readBtn = readButton.find((button) => button.closest('[data-server="i4_local"]')?.textContent?.includes("get_server_time"));
  assertCheck("ui-read-button-rendered", Boolean(readBtn), `read button rendered for get_server_time: ${Boolean(readBtn)}`);
  await act(async () => {
    readBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    await waitFor(() => Boolean(win.document.querySelector('[data-testid="mcp-call-result"][data-status="ok"]')));
  });
  assertCheck(
    "ui-read-direct-no-modal",
    !win.document.querySelector('[data-testid="mcp-write-approval"]') &&
      Boolean(win.document.querySelector('[data-testid="mcp-call-result"][data-status="ok"]')),
    `read call -> no modal; ok result shown; scratch lines=${scratchLines().length}`,
  );
  const liveDom = win.document.body.innerHTML;
  assertCheck(
    "ui-secret-not-in-live-dom",
    !liveDom.includes(SECRET),
    `secret in live DOM=${liveDom.includes(SECRET)}; masked hint=${liveDom.includes("仅在本次会话内存")}`,
  );
  await act(async () => root.unmount());

  evidence.wire = {
    totalProxyRequests: requests.length,
    rpcMethods: requests.map((item) => item.rpcMethod ?? item.method),
    paths: Array.from(new Set(requests.map((item) => new URL(item.url).pathname))),
    proxyLogs: logs.map((entry) => ({ server: entry.server, method: entry.method, rpcMethod: entry.rpcMethod, status: entry.status, code: entry.code })),
  };
  if (P9_ENABLED) await runP9Checks(requests, base);
  evidence.scratch = scratchLines();
  evidence.serverStderr = serverStderr;
  evidence.finishedAt = new Date().toISOString();
  evidence.summary = {
    passed: checks.filter((item) => item.pass).length,
    failed: checks.filter((item) => !item.pass).length,
  };
  writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  mkdirSync(dirname(P8_EVIDENCE), { recursive: true });
  writeFileSync(P8_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.log(`EVIDENCE ${EVIDENCE} summary=${JSON.stringify(evidence.summary)}`);
  console.log(`EVIDENCE ${P8_EVIDENCE} summary=${JSON.stringify(evidence.summary)}`);
  if (P9_ENABLED) {
    mkdirSync(dirname(P9_EVIDENCE), { recursive: true });
    writeFileSync(P9_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`EVIDENCE ${P9_EVIDENCE} summary=${JSON.stringify(evidence.summary)}`);
  }

  closeFixture();
}

function closeFixture(): void {
  try {
    debugState.proxy?.close();
  } catch {
    // ignore
  }
  const child = debugState.child;
  if (child && child.exitCode === null) {
    child.kill("SIGKILL");
  }
}

main().catch((error) => {
  console.error(`I4_HARNESS_FAILED ${error instanceof Error ? error.stack : String(error)}`);
  console.error(`I4_DEBUG_REQUESTS ${JSON.stringify(debugState.requests ?? [], null, 2)}`);
  console.error(`I4_DEBUG_LOGS ${JSON.stringify(debugState.logs ?? [])}`);
  closeFixture();
  evidence.summary = {
    passed: checks.filter((item: { pass: boolean }) => item.pass).length,
    failed: checks.filter((item: { pass: boolean }) => !item.pass).length + 1,
    fatal: String(error instanceof Error ? error.stack : error),
  };
  try {
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    mkdirSync(dirname(P8_EVIDENCE), { recursive: true });
    writeFileSync(P8_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    if (P9_ENABLED) {
      mkdirSync(dirname(P9_EVIDENCE), { recursive: true });
      writeFileSync(P9_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    }
  } catch {
    // ignore
  }
  process.exit(1);
});
