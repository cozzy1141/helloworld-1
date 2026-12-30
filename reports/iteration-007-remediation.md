# GAP-007 remediation — native vendor registry, entry wiring, protocol gaps

## 1. Scope and audit judgement

This report closes the P0 downgrade item recorded in `reports/upstream-gap-queue.md`
and re-audited in `reports/queue-audit-20261129.md`.  The audit's GAP-007 claim was
partly stale:

* the repository **already** shipped native adapters for Baidu ERNIE (15), Tencent
  Hunyuan (23), Workers AI (37), Baidu Qianfan v2 (46), Dify (39) and Coze (49)
  in `src/channels/gap007_registry.js` / `src/channels/native_adapters.js`;
* the audit table's Xunfei type `24` is wrong — upstream `constant/channel.go`
  pins `XunfeiChannel = 18` (`24` is `OpenAICompatible`);
* the real defects were (a) no production entry wiring for the GAP-007 registry,
  (b) no adapters for Ali (17), Xunfei (18), MokaAI (44) and Xinference (47), and
  (c) no declaration of the video/task channel types.

Only the parts that are missing by code evidence were changed.  No other GAP
report, audit file or existing assertion was modified, and no assertion was
removed.

## 2. Upstream evidence (`QuantumNous/new-api @185e1e5`)

Inspected in the pinned upstream checkout at `/tmp/gap007-upstream` (HEAD
`185e1e5`):

| Type | Upstream evidence | Wire behaviour mirrored here |
| ---- | ----------------- | ---------------------------- |
| 15 Baidu ERNIE | `relay/channel/baidu/adaptor.go` | native chat/embedding/rerank, already present |
| 17 Ali DashScope | `relay/channel/ali/adaptor.go` | `/compatible-mode/v1/chat/completions`, `X-DashScope-SSE: enable`, `X-DashScope-Plugin`, multimodal embedding, text rerank, HTTP-200 `code/message` soft errors |
| 18 Xunfei Spark | `relay/channel/xunfei/relay-xunfei.go` | WebSocket v1.1/v2.1/v3.1/v3.5/v4.0 → lite/generalv2/generalv3/generalv3.5/4.0Ultra, HMAC-SHA256 signed URL, first-frame handshake, frame accumulation |
| 23 Tencent Hunyuan | `relay/channel/tencent/adaptor.go` | native chat, already present |
| 37 Dify / 39 Workers AI / 46 Qianfan v2 / 49 Coze | respective `relay/channel/*` adaptors | native chat/embedding, already present |
| 44 MokaAI | `relay/channel/mokaai/adaptor.go` | `chat/` suffix; `m3e*` prefix selects `/embeddings` with `{input: string[], model}`; `error_code/error_msg` |
| 47 Xinference | `relay/relay_adaptor.go` uses `openai.Adaptor`; `relay/common_handler/rerank.go` uses `XinRerankResponse` | OpenAI `/v1/*` chat/embeddings, native `/v1/rerank` `results[]` parsing, prompt-only usage |
| 50 Kling / 51 Jimeng / 52 Vidu / 54 DoubaoVideo / 55 Sora | upstream task/video plugins | registered as recognised channel types only; they do not share the chat relay boundary |

## 3. Fixes landed

1. `src/channels/ali.js` — Ali DashScope adapter (type 17): compatible-mode chat,
   stream header/plugin, multimodal embedding, rerank, soft errors, score
   normalisation and `top_p` bounds matching upstream.
2. `src/channels/xunfei.js` — Xunfei Spark adapter (type 18): credential parsing
   (`appId|apiSecret|apiKey`), signed WS URL, handshake headers, frame
   completion, OpenAI-SSE conversion and error-code prefixes.
3. `src/channels/mokaai.js` — MokaAI adapter (type 44): `chat/` URL, model-prefix
   embedding routing, request/response/error translation and SSE rewrite.
4. `src/channels/xinference.js` — Xinference adapter (type 47): OpenAI wire
   chat/embeddings plus native rerank parsing.
5. `src/channels/native_adapters.js` — registered the four new adapters and
   added them to `NATIVE_CHANNEL_TYPES` / `NATIVE_ADAPTERS` / `capProbe()`;
   Xunfei is marked `requiresPreparedRequest`.
6. `src/channels/gap007_registry.js` — `GAP007_CHANNEL_TYPES` now covers
   `15,17,18,23,37,39,44,46,47,49`; added video/task constants and helpers
   (`50,51,52,54,55`), row and chat adapters, select-plan helpers, and the
   `installGap007()` handle (`installed`, `via: 'entry-resolvers'`, registry and
   resolver exports).  Relay conversion still fails closed: only `openai`
   source protocol receives a GAP-007 adapter.
7. `src/index.js` — installed the handle in production and delegated
   `adapterForChannelType`, `adapterForRelay` and `channelSelectPlan` to it.
   The existing three-tier plan is preserved: GAP-005 `[3,4,33,34]` and GAP-008
   `[58]` tiers are unchanged; only the GAP-007 types are removed from the base
   tier's `excludeTypes`.  Video/task types are recognised but never enter the
   chat adapter path.
8. `package.json` — added the five new suites to `test:unit`, immediately after
   the existing Coze suite.

## 4. Unit tests

Every new suite passed in isolation and in the full `test:unit` chain:

| Suite | Result |
| ----- | ------ |
| `tests/test_channel_ali.mjs` | 5 passed, 0 failed |
| `tests/test_channel_xunfei.mjs` | 7 passed, 0 failed |
| `tests/test_channel_mokaai.mjs` | 4 passed, 0 failed |
| `tests/test_channel_xinference.mjs` | 4 passed, 0 failed |
| `tests/test_gap007_remediation_wiring.mjs` | passed (production resolvers, tiers, fail-closed conversion, video/task recognition) |
| `tests/test_gap005_production_wiring.mjs` | 9 passed, 0 failed (GAP-005/GAP-008 tiers intact) |

The complete `BASE=http://127.0.0.1:8993 npm run test:unit` chain ran against the
isolated worker.  The GAP-007 suites and all suites before them passed.  Three
**pre-existing, unrelated** failures stop the legacy `&&` chain at later
suites; all three reproduce on the untouched branch head and none touch GAP-007
files:

* `tests/test_gap014_topup.mjs` — stale source-text assertion
  `if (isGap014BillingPath(request.method, path))` (0 occurrences in
  `origin/migration/colab-20261126:src/index.js` before this change);
* `tests/test_gap029_2fa_admin.mjs` — timing-sensitive same-second legacy
  cookie assertion (`200 !== 401`);
* `tests/test_subscription_payment.mjs` — requires payment-gateway dev vars
  that are intentionally absent from the isolated mock-only `.dev.vars`.

The remaining suites were run manually after those stops; the only additional
failure was another pre-existing seed-dependent assertion in
`test_gap032_route_matrix_e2e.mjs` ("seed demo has no audited operations").
The GAP-032/033 offline and top-up e2e suites otherwise passed.

## 5. Isolated fresh-D1 full backtest

* Worktree: `/tmp/gap007-rem-wt` (detached from
  `origin/migration/colab-20261126`), `node_modules` symlinked from the control
  workspace; no shared 8787 instance was touched.
* Fresh D1 state: `/tmp/gap007-rem-state/state`; root `schema.sql` →
  `scripts/migrate.py --local` semantics → `scripts/seed.py --local --reset`.
  Because wrangler CLI cold starts are very slow on this host, the migration
  constants from `migrate.py` were applied as one equivalent `wrangler d1
  execute --local --file` batch (47 statements, 1 column added by fresh schema
  introspection: `task.poll_failures`); seed used the repository script itself.
* Gitignored `.dev.vars` contained only mocks/fakes: `GITHUB_OAUTH_MOCK=1`,
  `EMAIL_VERIFY_ENABLED=true`, `EMAIL_MOCK=1`, fake GitHub secret,
  `JWT_SECRET=dev-only-insecure-secret-change-me`, `COOKIE_SECURE=false`,
  `SSRF_ALLOW_PRIVATE_IP=true`, empty `SSRF_ALLOWED_PORTS`.  No real credential
  was printed or committed.
* `wrangler dev --local --port 8993 --ip 127.0.0.1 --inspector-port 8994
  --persist-to /tmp/gap007-rem-state/state`.
* Authoritative command:
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8993 --no-reseed`
  → exit 0, **`==> 1004/1004 passed`**, 0 failed, 0 skipped.
  (An earlier run after unit suites had mutated the shared seed returned
  1003/1004 on "redeem welcome code"; re-running from a fresh `--reset` seed
  on a restarted worker produced the authoritative 1004/1004 result.)

After `git pull --rebase` onto the current branch head (which added the GAP-022
passkey work and nine extra `test:unit` suites), the five GAP-007 suites and
`test_gap005_production_wiring.mjs` were re-run (5/7/4/4/7/9 passed, 0 failed),
and a second fresh `--reset` seed plus restarted isolated worker reproduced
**1004/1004 passed** on the final rebased commit.  The three pre-existing unit
failures above remain outside this change.

The generated `reports/backtest-local.{json,md}` are backtest artefacts and are
restored before commit; the isolated workerd process, D1 state, `.dev.vars` and
temporary worktree are removed after verification.

GAP-007-DONE
