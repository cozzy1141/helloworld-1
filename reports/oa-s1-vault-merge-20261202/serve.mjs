// Local preview static server for the S1 merge smoke (NOT part of the app).
// Serves public/ and stubs the two Worker endpoints the shell calls at boot so
// the network panel has zero non-2xx responses. Stubs are local-only.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const ROOT = process.argv[2] ?? "public";
const PORT = Number(process.argv[3] ?? 8831);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname.startsWith("/api/")) {
    if (url.pathname === "/api/mcp/_servers") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ servers: [], origin: "static-preview" }));
    }
    res.writeHead(204);
    return res.end();
  }
  let p = normalize(join(ROOT, decodeURIComponent(url.pathname)));
  if (url.pathname.endsWith("/")) p = join(p, "index.html");
  try {
    const s = await stat(p);
    if (s.isDirectory()) p = join(p, "index.html");
    const body = await readFile(p);
    res.writeHead(200, { "content-type": MIME[extname(p)] ?? "application/octet-stream", "content-length": body.length });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`serve ${ROOT} on http://127.0.0.1:${PORT}`));
