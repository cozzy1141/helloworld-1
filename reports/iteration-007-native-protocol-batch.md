# Iteration 007 — non-OpenAI-compatible vendors' native protocol batch

Ref: `reports/upstream-gap-queue.md` GAP-007; upstream `QuantumNous/new-api`
`185e1e51a0110b09098f466cebbdf4633cea2855` (files mirrored under
`/tmp/gap007-upstream` for source reading). Branch: `migration/colab-20261126`.

## 1. Vendor inventory (produced before implementation)

Local status is `src/channel_types.js` + `src/channels/native_adapters.js` +
`src/channel_registry_gap005.js` at the session start:

| Vendor (type) | Local status before GAP-007 | Upstream wire | This batch |
|---|---|---|---|
| Azure (3), Ollama (4), Bedrock (33), Cohere (34), Vertex (41) | **already native** (GAP-005/GAP-006) | vendor-native | untouched |
| Baidu ERNIE (15) | excluded from OpenAI relay, **no native adapter** → channel unusable | Wenxin Workshop + OAuth token | **implemented** |
| Dify (37) | excluded, **no native adapter** | `/v1/chat-messages` + SSE events | **implemented** |
| Cloudflare (39) | excluded, **no native adapter** | `/client/v4/accounts/…/ai/run/{model}` | **implemented** |
| Ali (17) | OpenAI-compatible passthrough; chat works, native embedding/rerank/web_search paths missing | native search/rerank helpers | deferred (different request kinds, needs task-plugin work) |
| Xunfei (18), Tencent (23), BaiduV2 (46), Coze (49) | excluded, no adapter | Spark / Tencent / v2 Wenxin / Coze workflows | deferred to next 2–3-vendor batch |
| MokaAI (44), Xinference (47) | OpenAI-compatible passthrough | OpenAI-shaped with extra options | deferred (not a protocol gap) |
| Replicate (56), Kling (50), Jimeng (51), Vidu (52), DoubaoVideo (54), Sora (55) | task/video plugin paths (GAP-001/003), not chat relay | async prediction/task APIs | deferred (task relay, not channel chat wire) |

The queue asks for 2–3 vendors per session, so this batch takes the three
type-excluded chat vendors with the clearest, self-contained native protocol:
**15 / 37 / 39**.

## 2. Upstream comparison and reuse decisions

Source read at the pinned ref (adaptors, DTOs and relay files for the three
vendors; `constant/channel.go` for type IDs).

* **Adopted — Baidu token exchange and action mapping.** Upstream
  `baidu-adaptor.go` splits `client_id|client_secret`, exchanges it at
  `/oauth/2.0/token` with `grant_type=client_credentials`, and maps model names
  to `completions_pro` / `completions` / `eb-instant` / `ernie_speed`. Adopted
  verbatim, plus GAP-006's TTL-minus-60 cache rule (memory + optional KV),
  injected `fetch`, and `max_output_tokens = max(2, max_tokens)` from the
  upstream DTO mapper. Rejected: upstream's global `sync.Map` token holder and
  hardcoded `http.Client` (not Cloudflare-safe, no injection, no TTL).
* **Adopted — Baidu error envelope.** `error_code` / `error_msg` on HTTP 200
  are treated as errors, and the code is kept in `errorText` so retry-policy
  keyword matching still sees the native message.
* **Adopted — Dify prompt concatenation and bot types.** Upstream
  `dify-adaptor.go` prefixes `SYSTEM: \n` / `ASSISTANT: \n` / `USER: \n`, sends
  `response_mode=streaming|blocking`, and routes on `BotType` to
  `/v1/chat-messages`, `/v1/workflows/run`, `/v1/completion-messages`. Adopted.
  Rejected: upstream's file upload helper (needs a second multipart request
  from the relay; a stateless adapter refuses data URLs instead of dropping
  them) and the default-on debug reasoning events (gated off upstream too).
* **Adopted — Dify `<think>` normalization** from `dify-relay-dify.go` and
  `message_end.metadata.usage` for final usage.
* **Adopted — Cloudflare account-scoped run URL** and `{messages, max_tokens,
  temperature, stream}` body from `cloudflare-adaptor.go` / dto; account id
  comes from the channel setting (`other` / `setting` / `settings`), which is
  the local GAP-025 equivalent of upstream `ApiVersion`. Rejected: upstream's
  `doRequest` helper that builds its own HTTP client and retries; the Worker
  keeps all network I/O at the caller.
* **Adopted — native error semantics** for all three: Baidu code+message,
  Dify `{code,message,status}`, Cloudflare `{success:false,errors:[{code,
  message}]}`; provider code is echoed into the OpenAI error body.
* **Rejected wholesale** upstream Go relay handlers as runtime code: they own
  DB/billing/goroutines and cannot run on Workers. Only wire-format decisions
  were ported into pure JS functions.

## 3. Changes

New files (no existing vendor adapter touched):

* `src/channels/baidu.js` — OAuth token cache, Wenxin chat/embeddings mapping,
  `result`/`usage` reply, soft/hard errors, SSE `result/is_end` reader.
* `src/channels/dify.js` — chat/workflow/completion endpoint selection, role
  concatenation + files, `answer` reply, SSE `message`/`agent_message` reader
  with `message_end` usage.
* `src/channels/cloudflare.js` — account-scoped run URL, Workers AI body,
  `result.response` reply, `errors[]` mapping, SSE `response` reader.
* `src/channels/gap007_registry.js` — type→adapter registry and fetch-ready
  request / response / stream helpers (new module; does not import or alter
  the parallel GAP-005 registry file).
* `tests/test_channel_baidu.mjs`, `tests/test_channel_dify.mjs`,
  `tests/test_channel_cloudflare.mjs` — one mocked-upstream test file per
  vendor, each covering request mapping, response mapping, error passthrough
  and stream parsing (6 tests each, 18 total).

Minimal edits to existing tracked files:

* `src/channels/native_adapters.js` — three MODULES entries, three façade
  adapters and three NATIVE_ADAPTERS entries; `NATIVE_CHANNEL_TYPES` now
  `[3, 4, 15, 33, 34, 37, 39, 41]`. The Vertex/GAP-006 block is untouched.
* `tests/test_native_channel_adapters.mjs` — the exact-list assertion follows
  the new registry (the only failing test in that file remains the pre-existing
  Bedrock "independent oracle" case documented in iteration 005/006).
* `package.json` — three new tests appended to `test:unit`.

Deliberately NOT touched: `src/channel_registry_gap005.js` and
`src/channel_setting.js` (untracked work owned by the parallel GAP-005
session), `src/channels/vertex_gap006.js`, `src/channels/vertex.js`, video
task plugins, and `main`.

## 4. Unit verification

```
node tests/test_channel_dify.mjs        → 6 passed, 0 failed
node tests/test_channel_baidu.mjs       → 6 passed, 0 failed
node tests/test_channel_cloudflare.mjs  → 6 passed, 0 failed
node tests/test_native_channel_adapters.mjs → 18 passed, 1 failed (known Bedrock oracle baseline)
node tests/test_gap005_registry.mjs     → 15 passed, 0 failed
node tests/test_channel_common.mjs      → 17 passed, 0 failed
node tests/test_channel_cohere.mjs      → 7 passed, 0 failed
node tests/test_channel_vertex.mjs      → 30 passed, 0 failed
```

No real upstream request is made: every test injects `mockUpstream()` and
asserts the exact URL, headers and body that would be sent.

## 5. Code checkpoint / push verification

* Checkpoint commit (code + three test files + inventory report) pushed **before**
  the backtest. A parallel GAP-001 commit landed during the push window; the
  local commit was rebased with `git pull --rebase --autostash` (no force push),
  leaving the final GAP-007 commit `375201f91d47ee01ec2ce56c7f16ff9a9e2d0003`
  on top of `c9128fb44059f9b825f2ef83a474e7ea93368eee`.
* `git ls-remote origin refs/heads/migration/colab-20261126` returned
  `375201f91d47ee01ec2ce56c7f16ff9a9e2d0003`, equal to local `HEAD`.
* No credentials, tokens or secrets were printed or committed. The isolated
  worktree's `.dev.vars` was local-only and gitignored.

## 6. Isolated backtest

To exclude parallel worktree pollution, the backtest ran from a detached
worktree of the **pushed checkpoint only** (`/tmp/gap007-wt`), with:

* fresh `--persist-to /tmp/gap007-wrf-state`, `wrangler d1 execute … --file
  schema.sql` then a fresh `scripts/seed.py::build_sql(reset=True)` seed;
* local gitignored `.dev.vars` with fake `GITHUB_CLIENT_SECRET`,
  `GITHUB_OAUTH_MOCK=1`, `EMAIL_VERIFY_ENABLED=true`, `EMAIL_MOCK=1`,
  `JWT_SECRET=dev-only-insecure-secret-change-me`;
* isolated `wrangler dev --local --port 8927 --ip 127.0.0.1` (never 8787;
  ports 8841/8881 used by other sessions were left alone);
* `BASE=http://127.0.0.1:8927 npm run test:unit` → exit 0, all suites green,
  including the three new GAP-007 test files;
* after re-seeding, `python3 tests/backtest.py --mode local --no-reseed
  --base http://127.0.0.1:8927` → **993/1003 passed**, 10 failed, 0 skipped.

The ten failures match the synchronous baseline exactly: 9 × `pxr`
(previous_response_id / unpriced-model cases) and 1 × `gemini-stream`
(fragmented functionCall args). No new failure was introduced by the three
new channel types. The isolated workerd process, temp worktree, D1 state and
local `.dev.vars` were removed after the run; the shared 8787 instance was not
touched.

GAP-007-DONE
