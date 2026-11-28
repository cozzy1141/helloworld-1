// Local static server for the I3 harness. WebContainer needs cross-origin
// isolation; these are the same COOP/COEP values used by the repo's own worker.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, "..", "..");
const port = Number(process.env.I3_PORT ?? 36824);

const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const files = {
  "/": [join(root, "index.html"), "text/html; charset=utf-8"],
  "/quickjs.wasm": [join(repo, "node_modules/quickjs-wasi/quickjs.wasm"), "application/wasm"],
};

http
  .createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const entry = files[path] ?? (/^\/i3-[A-Za-z0-9._-]+\.js$/.test(path)
      ? [join("/tmp/i3-dist", path.slice(1)), "text/javascript; charset=utf-8"]
      : undefined);
    if (!entry) {
      res.writeHead(404, headers);
      res.end("not found");
      return;
    }
    try {
      const body = await readFile(entry[0]);
      res.writeHead(200, { ...headers, "Content-Type": entry[1], "Content-Length": body.byteLength });
      res.end(body);
    } catch (error) {
      res.writeHead(500, headers);
      res.end(String(error));
    }
  })
  .listen(port, "127.0.0.1", () => console.log(`I3 harness listening on http://127.0.0.1:${port}`));
