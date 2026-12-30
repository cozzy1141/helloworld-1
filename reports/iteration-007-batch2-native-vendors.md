# iteration 007 · batch 2 — native protocols for non-OpenAI-compatible vendors

Ref: `reports/upstream-gap-queue.md` GAP-007 (lines 93–98). Upstream comparison
pin: `QuantumNous/new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855`
(cloned to `/tmp/gap007-upstream`). Branch: `migration/colab-20261126`.
No other active GAP-007 session/branch/worktree was found before starting.

## 1. Scope and vendor inventory

The queue's remaining native vendors were classified by wire shape from the
pinned upstream source (not by guesswork):

| Type | Vendor | Upstream source | Wire | Decision |
| --- | --- | --- | --- | --- |
| 23 | Tencent Hunyuan | `relay/channel/tencent/{adaptor,dto,dispatch,relay-tencent}.go` | TC3-HMAC-SHA256 signed POST, capitalised DTO, `Response` envelope | **implemented** |
| 46 | Baidu Qianfan v2 | `relay/channel/baidu_v2/adaptor.go` | `/v2/*`, `token|appid` header pair, `-search` → `web_search` | **implemented** |
| 49 | Coze | `relay/channel/coze/{adaptor,dto,relay-coze}.go` | create → poll → message list, `code/msg`, event/data SSE | **implemented** |
| 17 | Ali | `relay/channel/ali/{adaptor,embedding,rerank}.go` | OpenAI-compatible chat; only embedding/rerank helpers are native | deferred — chat is already passthrough; no native chat mapping to add |
| 24 | Xunfei | `relay/channel/xunfei/adaptor.go` | `GetRequestURL()` returns no URL; `relay-xunfei.go` owns a WebSocket-style flow | deferred — not a self-contained HTTP adapter |
| 44 | MokaAI | constant table only | OpenAI-compatible at `/v1` | deferred — no native delta |
| 52–53 | Jimeng/Kling/Vidu/Doubao/Sora | task/video plugins | async task submission/polling, non-chat protocol | deferred — task-plugin flow, out of scope for a chat adapter batch |

Types 15/37/39 (Baidu ERNIE, Dify, Cloudflare) were already landed by the
first GAP-007 batch and are kept intact. No GAP-006 Vertex file and no GAP-005
registry structure was changed; only additional entries were appended to the
existing native registry.

## 2. Reusable solutions search and adoption decisions

* **Pinned upstream Go code** (primary source): adopted the exact request DTO
  field names, endpoint shapes, signature algorithm, error codes and SSE event
  semantics for all three vendors. Re-implemented as pure JS functions with
  injected `fetch`, because the Go relay cannot run in a Worker.
* **`eventsource-parser`** (npm, 4.1.3): not adopted. `src/channels/common.js`
  already supplies `lineSplitter()`/`pumpFramed()`; Coze's paired `event:`/`data:`
  lines are handled by a small local splitter (`cozeEventSplitter()`), avoiding
  a new dependency in the Worker bundle.
* **`@coze/api`** (npm, 1.3.9) and **`tencentcloud-sdk-nodejs`** (npm, 4.1.353):
  not adopted. Both are Node SDKs with their own HTTP clients, no injected
  `fetch`, and large bundles; they cannot be used behind this project's channel
  registry without re-implementing the same mapping anyway.
* **Local `bedrock.js` SigV4 helpers**: pattern reused only conceptually — the
  TC3 signer uses the same WebCrypto `importKey`/`sign` approach, kept local to
  `tencent.js` so Bedrock's GAP-006 code is untouched.

## 3. Implementation

New modules (no network calls at import time; all I/O injected):

* `src/channels/tencent.js` — `appId|secretId|secretKey` key parsing; TC3
  signature (`content-type;host;x-tc-action`, UTC date scope, `hunyuan`
  service); `{Model, Messages, Stream, TopP, Temperature}` body; `Response`
  envelope → OpenAI reply; `Response.Error.Code` preserved in `errorText`;
  SSE delta/finish/usage rewriting. A single-part key follows upstream's
  `dispatch.go` and uses TokenHub's OpenAI-compatible `/v1/chat/completions`.
* `src/channels/baidu_v2.js` — `/v2/chat/completions`, `/v2/embeddings`,
  `/v2/rerank`; `Authorization: Bearer <token>` plus optional `appid` header;
  `-search` models become the bare model plus Qianfan's `web_search` object
  (explicit caller value wins). `error.code` / `error_code` envelopes keep
  their native code even on HTTP 200.
* `src/channels/coze.js` — `/v3/chat` with `bot_id`, `user_id`, user-only
  `additional_messages`; `code/msg` handling; bounded create → retrieve →
  message-list completion with injectable `sleep`/`maxPolls`; event/data SSE
  (`conversation.message.delta`, `conversation.chat.completed`, `error`)
  rewritten to OpenAI chunks.

Minimal wiring only: `src/channels/gap007_registry.js` widens
`GAP007_CHANNEL_TYPES` to `[15,23,37,39,46,49]` and adds
`completeRegisteredInteraction()` for multi-step protocols;
`src/channels/native_adapters.js` gets three facade entries plus module
imports; `tests/test_native_channel_adapters.mjs` gets the updated expected
type list; `package.json` adds the three test files to `test:unit`.

## 4. Mocked adapter tests

New files: `tests/test_channel_tencent.mjs` (6 tests),
`tests/test_channel_baidu_v2.mjs` (5), `tests/test_channel_coze.mjs` (5).
Each covers **request mapping**, **response mapping**, **native error
semantics** (HTTP failure plus in-body/soft error) and **stream parsing** with
split/chunked frames. All 16 pass individually, in `test:unit`, and in the
isolated backtest worktree. Batch-1 GAP-007 suites (`dify`, `baidu`,
`cloudflare`) and `test_channel_adapter.mjs` remain green.

## 5. Code checkpoint / push verification

* Checkpoint commit `f8d2560f7c73b80bdcc463f0b8942e5844a4c458`
  (`feat(gap007): add Tencent TC3, Qianfan v2 and Coze native adapters`) was
  committed and pushed **before any backtest**.
* `git ls-remote origin refs/heads/migration/colab-20261126` returned exactly
  `f8d2560…`, matching local `HEAD`; the push was a normal fast-forward
  (`2f782c4..f8d2560`), no history rewrite.
* Before later pushes the branch was fetched and rebased with
  `git pull --rebase --autostash`; local and remote then matched at
  `e34e3ee59095cd725a28572b0368011d3bc93029`. No force push was used to
  rewrite committed history.
* Only the files named above were staged; the dirty `public/…` deletions and
  untracked files belonging to parallel sessions were left untouched. No
  credentials, tokens or secrets were printed or committed.

## 6. Isolated backtest

The backtest ran from detached worktrees of pushed commits only, never from
the shared 8787 instance:

* fresh D1 persist directories; `wrangler d1 execute … --file schema.sql`
  followed by a fresh `scripts/seed.py::build_sql(reset=True)` seed;
* local gitignored `.dev.vars` with fake `GITHUB_CLIENT_SECRET`,
  `GITHUB_OAUTH_MOCK=1`, `EMAIL_VERIFY_ENABLED=true`, `EMAIL_MOCK=1`,
  `JWT_SECRET=dev-only-insecure-secret-change-me`;
* because the GAP-020 security commit is now in the branch, local mock
  channels additionally require `SSRF_ALLOW_PRIVATE_IP=true` and an empty
  `SSRF_ALLOWED_PORTS` (empty = no port restriction in `src/security/ssrf.js`).
  Without these, the first attempt on port 8931 failed 99/1004 with
  `base_url rejected: port … is not allowed`; this was an environment flag,
  not a GAP-007 defect;
* isolated `wrangler dev --local --port 8927 --ip 127.0.0.1` on the checkpoint
  and `--port 8933` on the final head (never 8787; other sessions' ports were
  left alone);
* `python3 tests/backtest.py --mode local --no-reseed --base …` →
  **1004/1004 passed, 0 failed, 0 skipped** on both the checkpoint and the
  final head. The earlier 993/1003 baseline is superseded at this branch head;
  no regression from the three new channel types.
* `BASE=… npm run test:unit` ran 19 suites. The first 18 — including all three
  new GAP-007 suites — passed; suite 19
  (`tests/test_gap034_token.mjs`) fails with the pre-existing, unrelated
  `tokenAutoGroups is not defined` error from `src/index.js`. That failure is
  outside GAP-007 scope and was not modified here.

The isolated workerd processes, worktrees, D1 state and local `.dev.vars`
were removed after the runs.

GAP-007-DONE
