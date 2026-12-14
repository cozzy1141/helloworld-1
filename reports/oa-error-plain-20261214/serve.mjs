// Static server for the built public/ tree, with index.html pointed at the
// freshly built wave3 entry bundle (same switch the release script performs).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.argv[2];
const ENTRY = process.argv[3];
const PORT = Number(process.argv[4] || 8899);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/" || rel === "") rel = "/index.html";
    const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
    if (rel === "/index.html") {
      const html = fs.readFileSync(file, "utf8").replace(
        /(<script type="module" crossorigin src=")\/assets\/[^"]+\.js(")/,
        `$1/assets/${ENTRY}$2`,
      );
      res.end(html);
      return;
    }
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, "127.0.0.1", () => console.log(`serving ${ROOT} entry=${ENTRY} on ${PORT}`));
