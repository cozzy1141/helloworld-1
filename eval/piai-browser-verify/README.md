# pi-ai browser verification harness

Lane: `investigate/one-agent-piai-browser-20261214`
Marker: `OA-PIAI-BROWSER-20261214-DONE`

Minimal, self-contained proof that `@earendil-works/pi-ai@1.8.0` imports,
initializes and completes a call chain in a real browser bundle. No UI changes,
no deploy, no real credentials.

## What it proves

| Step | What runs |
| --- | --- |
| `init:entrypoints` | static import of `@earendil-works/pi-ai`, `/models`, `/compat`; `clampThinkingLevel`/`getSupportedThinkingLevels` |
| `init:uuidv7-webcrypto` | `uuidv7()` through `crypto.getRandomValues` (no `node:crypto`) |
| `call:faux-provider-stream` | `createModels()` + `fauxProvider()` streaming, thinking/text events |
| `call:compat-openai-completions-local-endpoint` | `compat.streamSimple()` + `compat.completeSimple()` against a local fake OpenAI-compatible SSE endpoint, placeholder key |

## Run

```bash
npm ci
./node_modules/.bin/vite build --config eval/piai-browser-verify/vite.config.mjs

# Real browser (authoritative): Chromium via Playwright
node eval/piai-browser-verify/run-browser.mjs /tmp/lane-oa-piai/dist-piai /tmp/lane-oa-piai/evidence-browser.json

# Equivalent DOM fallback: jsdom + the same built bundle
node eval/piai-browser-verify/run-jsdom.mjs /tmp/lane-oa-piai/dist-piai /tmp/lane-oa-piai/evidence-jsdom.json

# Bundle size + Node-only dependency inventory
node eval/piai-browser-verify/measure.mjs /tmp/lane-oa-piai/measure.json
```

Playwright is intentionally *not* a repo dependency. Point the runner at a
scratch install:

```bash
mkdir -p /tmp/lane-oa-piai/pw && cd /tmp/lane-oa-piai/pw
npm i playwright@1
PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-piai/pw-browsers npx playwright install chromium
# runner defaults: PIAI_PLAYWRIGHT=/tmp/lane-oa-piai/pw/node_modules/playwright/index.mjs
#                  PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-piai/pw-browsers
```

## Caliber notes

- **Chromium run** is a real browser: page served over HTTP, browser target
  bundle, no Node globals injected. `env.processDefined === false` is asserted
  in the evidence, so any accidental Node-only path would fail there.
- **jsdom run** is an equivalent-DOM fallback: Node's `globalThis.process`
  exists, so it is *weaker* evidence; it is only used as a second opinion when
  no browser binary is available. Keep Node's own `performance` (overriding it
  with jsdom's wrapper recurses — a harness artifact, not pi-ai).
- The mock endpoint is a local `http.createServer` emitting OpenAI-style SSE
  chunks; the key is `placeholder-not-a-real-key`.
- `measure.mjs` attributes minified bytes per npm package from the esbuild
  metafile; the vite numbers in the report come from the actual Vite build
  (entry chunk vs. lazily imported provider SDK chunks).

## Files

- `entry.ts` — browser-safe verification entry, publishes `window.__PIAI_EVIDENCE__`
- `mock-server.mjs` — fake OpenAI-compatible SSE endpoint (CORS enabled)
- `run-browser.mjs` — Playwright/Chromium runner
- `run-jsdom.mjs` — jsdom runner
- `measure.mjs` — bundle size + Node-only dependency inventory
- `vite.config.mjs` — isolated browser build (output outside the repo)
