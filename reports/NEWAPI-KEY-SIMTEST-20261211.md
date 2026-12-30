# NEWAPI-KEY-SIMTEST-20261211 — Claude/Gemini channel simulation report

Lane: `NEWAPI-KEY-SIMTEST-20261211`
Branch: `investigate/newapi-key-simtest-20261211` (branch-only; no main merge)
Base commit: `a14b72b8240f296b53344160cb0fa336cf82c8a3`
Date: 2026-12-11

No real Anthropic/Google key was used. No production config, D1, Cloudflare
resource, or gpt-load key material was read or changed. All logs/temp files are
under `/tmp/lane-newapi-keytest/`; the mock servers and harness in
`tests/simtest/` are the only repo additions.

## 1. Gate 0 / host isolation evidence

| Check | Required | Observed | Result |
|---|---|---|---|
| Host | not `hcss-ecs-47d5` | `hostname = 3d208985b378` | PASS |
| `/work` | exists | exists | PASS |
| staged credentials | exists | `/work/gitcred-stage/.git-credentials` exists | PASS |
| disk before clone | available ≥ 2G | `overlay 108G 2.5G 106G 3% /work` | PASS (no `DISK-LOW`) |
| clone | filtered / no-checkout / single-branch / main | `git clone --filter=tree:0 --no-checkout --single-branch -b main … /work/newapi-keytest`, exit 0 | PASS |
| remote | `git ls-remote origin` succeeds | `HEAD` and `refs/heads/main` = `a14b72b8240f296b53344160cb0fa336cf82c8a3` | PASS |
| temp dir | only `/tmp/lane-newapi-keytest/` | created before any fetch | PASS |

A first `git checkout HEAD -- .` in the tree:0 clone timed out on lazy blob
fetches; the stale `.git/index.lock` was removed and the checkout retried with a
longer timeout (exit 0, clean status). No forbidden lazy-fetch workaround was
used; the prescribed clone command was kept intact.

## 2. Official docs fetched (source of truth)

- Anthropic Messages: https://platform.claude.com/docs/en/api/messages
  (local `md_messages.md`): `POST /v1/messages` (line 10), `max_tokens: number`
  minimum 0 (38–48), `messages[]` with `role`/`content` (50–58),
  `stream: boolean` -> SSE (1324–1328), response `content[]`, `stop_reason`,
  `usage.input_tokens/output_tokens` (4721–4744), event taxonomy
  (`message_start` 4283, `message_delta` 4291, `message_stop` 4362,
  `content_block_delta` 4404), curl with `Content-Type`, `anthropic-version`,
  `Authorization: Bearer` (4657–4671).
- Anthropic errors: https://platform.claude.com/docs/en/api/errors
  (`md_errors.md`): 400 `invalid_request_error` (13), 401
  `authentication_error` (15), 429 `rate_limit_error` + `retry-after` (37,
  4640), SDK maps statuses to typed errors (133–140).
- Anthropic overview: https://platform.claude.com/docs/en/api/overview
  (`md_overview.md`).
- Gemini generateContent: https://ai.google.dev/api/generate-content
  (`gemini_generate_content.txt`): `POST /v1beta/models/{model}:generateContent`
  and `POST /v1beta/models/{model}:streamGenerateContent`, `contents`,
  `generationConfig`, `candidates[].content.parts[]`, `finishReason`,
  `safetyRatings`, `usageMetadata.promptTokenCount / candidatesTokenCount /
  totalTokenCount`.
- Gemini REST / text generation / API keys:
  https://ai.google.dev/gemini-api/docs/rest-api,
  https://ai.google.dev/gemini-api/docs/text-generation (`alt=sse`,
  `x-goog-api-key` in REST example), https://ai.google.dev/gemini-api/docs/api-key
  (`x-goog-api-key: YOUR_API_KEY`).

## 3. Document vs source comparison table

Consistency legend: `MATCH` = source implements documented contract;
`DIVERGENCE` = source behavior conflicts with document.

| # | Contract item (official doc) | newapi source | Verdict | Simulation evidence |
|---|---|---|---|---|
| 1 | Channel type 14 = Claude/Anthropic | `src/channel_types.js:15-18` (`CHANNEL_TYPE_ANTHROPIC`), `src/channel_adapter.js:85-113` registers `anthropicAdapter` | MATCH | fixture type=14 reached mock `/v1/messages` |
| 2 | Channel type 24 = Gemini | `src/channel_types.js:17-18` (`CHANNEL_TYPE_GEMINI`), `src/channel_adapter.js:115-130` registers `geminiAdapter` | MATCH | fixture type=24 reached mock `/v1beta/models/gemini-2.5-pro:…` |
| 3 | `POST /v1/messages` | `src/channel_adapter.js:88-92` (`chatPath`, `endpoint`) | MATCH | mock log: `POST /v1/messages` ×6 |
| 4 | Auth `x-api-key` (doc also allows `Authorization: Bearer`) | `src/channel_adapter.js:94-101`: sends `x-api-key`; no Bearer to upstream for type 14 | MATCH (subset) | mock accepted documented `x-api-key`; no real key used |
| 5 | `anthropic-version` header | `src/index.js:7170`, `src/channel_adapter.js:97` default `2023-06-01` | MATCH | mock log `anthropic-version: 2023-06-01` |
| 6 | `content-type: application/json` | `src/channel_adapter.js:96` | MATCH | mock log shows it |
| 7 | Body `{model,max_tokens,messages,stream?}` | `src/anthropic.js:9-16`, `src/index.js:7171-7183` identity-forward of body with model override | MATCH | mock validated model, max_tokens, messages, stream |
| 8 | Model `claude-sonnet-4-20250514` | `src/catalog.js:68`; channel models fixture | MATCH | mock strict model check passed |
| 9 | `stream:true` -> SSE | `src/index.js:7169,7196-7213` | MATCH | CLAUDE-02: all 6 event types present |
| 10 | SSE order `message_start → content_block_start → content_block_delta* → content_block_stop → message_delta → message_stop` | `src/anthropic.js:12-15`; `src/index.js:7215` passthrough | MATCH | CLAUDE-02 event list; 8 `content_block_delta` frames |
| 11 | Message response `{id,type,role,content[],stop_reason,usage}` | `src/anthropic.js:10-11`; `src/index.js:7280` identity reply | MATCH | CLAUDE-01 body assertions |
| 12 | Usage `input_tokens`/`output_tokens` | `src/index.js:7304-7305`, `src/anthropic.js:18-19` | MATCH | CLAUDE-01 11/7; CLAUDE-02 `message_delta.output_tokens=7` |
| 13 | Error `{type:"error",error:{type,message}}` | `src/anthropic.js:16,26-35` (taxonomy); `src/index.js:7280` identity error body | MATCH (shape only) | CLAUDE-03/04/05 error body shapes correct |
| 14 | HTTP 400/401/429 preserved; `retry-after` on 429 | docs `md_errors.md:13,15,37`; `src/index.js:7307` always `json(reply, 200, headers)` | **DIVERGENCE** | CLAUDE-03/04/05 got HTTP 200, `retry-after=''` |
| 15 | Streaming upstream rejection must not look like success | docs `md_messages.md:4480`; `src/index.js:7235-7250` converts non-2xx JSON into `buildMessageStream` | **DIVERGENCE** | CLAUDE-06: HTTP 200 empty text SSE, no error envelope |
| 16 | `POST /v1beta/models/{model}:generateContent` | `src/gemini.js:704-720`, `src/channel_adapter.js:122-126` | MATCH | GEMINI-01/03/04/05/06 mock paths |
| 17 | `…:streamGenerateContent?alt=sse` | `src/channel_adapter.js:123-125`; `src/gemini.js:158-162` | MATCH | GEMINI-02 mock log path `…:streamGenerateContent?alt=sse` |
| 18 | `x-goog-api-key` auth | `src/index.js:8216-8224` sends both `x-goog-api-key` and `Bearer` | MATCH (superset) | mock log shows both; bad key rejected 401 |
| 19 | Body `contents`/`generationConfig` validated | `src/gemini.js:366-401` | MATCH | GEMINI-03 rejected locally before upstream (400) |
| 20 | Model `gemini-2.5-pro` | `src/catalog.js:70`; channel models fixture | MATCH | mock strict path model passed |
| 21 | Response `candidates[].content.parts[].text`, `finishReason`, `usageMetadata` | `src/gemini.js:495,529` parsing; `src/index.js:8387-8390` identity passthrough | MATCH | GEMINI-01/02 assertions |
| 22 | Error `{error:{code,message,status}}` passthrough with original status | `src/index.js:8194-8204` `upstreamErrorResponse` | MATCH | GEMINI-06 400, GEMINI-04 401, GEMINI-05 429 |
| 23 | `retry-after` preserved | `src/index.js:8206-8213` `passthroughHeaders` | MATCH | GEMINI-05 `retry-after: 1` |
| 24 | Google status names (`INVALID_ARGUMENT`, `UNAUTHENTICATED`, `RESOURCE_EXHAUSTED`) | `src/gemini.js:70-85` | MATCH | GEMINI-04/05/06 error `status` values |
| 25 | HTTP 200 + error envelope must not be billed | `src/index.js:8381-8386` | MATCH (code path read; not exercised by mocks) | 200-envelope case not in this lane |
| 26 | Offline echo must not mask upstream requests | `src/index.js:7297-7302` (Claude), `8393-8399` (Gemini) — deliberately avoided by setting `UPSTREAM_BASE_URL` + channel key | MATCH (bypassed) | every test case appears in mock JSONL |

## 4. Mock design (no echo, validation-first)

- `tests/simtest/mock_anthropic.mjs`: binds 127.0.0.1:8788; accepts only
  `POST /v1/messages`; checks auth, `anthropic-version`, `content-type`,
  `model == claude-sonnet-4-20250514`, non-empty `messages[]` with valid
  roles/content, `max_tokens >= 0`, boolean `stream`. Returns documented
  Message JSON or the six-event SSE sequence. Errors use Anthropic shape;
  `SIMTEST_FORCE_429` in the prompt yields 429 + `retry-after: 1`.
- `tests/simtest/mock_gemini.mjs`: binds 127.0.0.1:8789; accepts
  `/v1beta/models/gemini-2.5-pro:{generateContent,streamGenerateContent}`;
  checks `x-goog-api-key`, `content-type`, `contents[]`, `generationConfig`;
  stream requires `alt=sse`. Returns documented candidates/safetyRatings/
  usageMetadata JSON or `data:` SSE frames ending with `finishReason: STOP`.
  Errors use Google `{error:{code,message,status}}`; `SIMTEST_FORCE_400` /
  `SIMTEST_FORCE_429` prompt sentinels trigger documented error statuses.
- Both mocks redact key headers in JSONL logs. No real key is read anywhere.

## 5. Test results (real Worker relay, in-process fake D1)

Command: `node tests/simtest/run_simtest.mjs`
Raw evidence: `/tmp/lane-newapi-keytest/simtest-evidence.json`,
`/tmp/lane-newapi-keytest/mock_{anthropic,gemini}_requests.jsonl`,
`/tmp/lane-newapi-keytest/run_final2.log`.

| Case | Scenario | Expected | Observed | Result |
|---|---|---|---|---|
| CLAUDE-01 | non-stream happy | 200 Message + usage 11/7 | 200, exact shape and text | PASS |
| CLAUDE-02 | stream happy | 200 SSE, 6 event types, text reassembled | 200, 8 deltas, assembled text, `output_tokens:7` | PASS |
| CLAUDE-03 | missing `max_tokens` | 400 `invalid_request_error` | mock returned 400; client saw **200** error JSON | FAIL |
| CLAUDE-04 | bad upstream key | 401 `authentication_error` | mock returned 401; client saw **200** error JSON | FAIL |
| CLAUDE-05 | upstream rate limit | 429 `rate_limit_error` + `retry-after` | mock returned 429 + header; client saw **200**, no header | FAIL |
| CLAUDE-06 | stream + invalid body | 400 error envelope | mock returned 400; client saw **200** empty message SSE (error swallowed) | FAIL |
| GEMINI-01 | non-stream happy | 200 candidates + usageMetadata | 200, STOP, 9/12/21 tokens | PASS |
| GEMINI-02 | stream happy | 200 SSE with text + STOP + usage | 200, 10 frames, assembled text, STOP + usageMetadata | PASS |
| GEMINI-03 | missing `contents` | 400 `INVALID_ARGUMENT` | 400 from newapi's own validator, correct envelope | PASS |
| GEMINI-06 | upstream 400 passthrough | 400 Google envelope | mock 400 -> client 400, message preserved | PASS |
| GEMINI-04 | bad upstream key | 401 `UNAUTHENTICATED` | mock 401 -> client 401, message preserved | PASS |
| GEMINI-05 | upstream rate limit | 429 + `retry-after: 1` | mock 429 -> client 429 with header | PASS |

Totals: **8 PASS / 4 FAIL** (12 cases). The 4 failures are all on the
Anthropic error path and are real newapi inconsistencies, not mock artifacts.

## 6. Findings / root cause

1. **Anthropic upstream errors are flattened to HTTP 200** —
   `src/index.js:7307` returns `json(reply, 200, headers)` for both success
   and `!upstreamOk`. Official SDKs decide retry/auth/rate-limit behavior from
   HTTP status (`md_errors.md:133-140`), so a 400/401/429 from the provider
   becomes an opaque 200 error document. Evidence: CLAUDE-03/04/05.
2. **`retry-after` is dropped on the Anthropic path** — the shared `headers`
   bag contains only newapi metadata; unlike Gemini's `passthroughHeaders`
   (`src/index.js:8206-8213`), it is not copied from the upstream response.
   Evidence: CLAUDE-05 `retryAfter=''` while mock sent `retry-after: 1`.
3. **Streaming Anthropic errors are converted into an empty successful stream
   and billed** — `src/index.js:7235-7240` reads the non-2xx JSON body, calls
   `bill(...)` with fallback usage, then `7248-7250` emits
   `buildMessageStream({content: contentText(reply?.content)})`; the error
   envelope has no `content`, so the client receives a normal empty message
   with 200. Evidence: CLAUDE-06.
4. **Gemini path is faithful** on request construction, status preservation,
   error envelopes and `retry-after` (`src/index.js:8194-8224`).
5. **No echo occurred**: every case appears in the mock request logs with the
   expected body and redacted key headers; the local-echo branches at
   `src/index.js:7297-7302` / `8393-8399` were never taken.

Recommended follow-up (not applied in this lane): make the Anthropic relay
return the upstream status and selected upstream headers, and release/settle
rather than charge on streaming errors. No production fix was pushed.

## 7. Deliverables / reproduction

- `tests/simtest/mock_anthropic.mjs`
- `tests/simtest/mock_gemini.mjs`
- `tests/simtest/run_simtest.mjs`
- `reports/NEWAPI-KEY-SIMTEST-20261211.md` (this file)

```bash
cd /work/newapi-keytest
node tests/simtest/run_simtest.mjs   # exit 1 because of the 4 documented divergences
```

Constraints re-check: no real key, no credential read/record, no gpt-load key
extraction, no production/D1/Cloudflare change, no main merge, no full or
unshallow fetch, only branch `investigate/newapi-key-simtest-20261211` pushed.

NEWAPI-KEY-SIMTEST-20261211-DONE
