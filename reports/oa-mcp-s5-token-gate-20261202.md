# OA-MCP S5=A — gateway token gate on the credential-attach step only

- Lane: one-agent execution lane (Colab lease, remote origin)
- Branch: `oa-mcp-s5-token-gate-20261202` (**branch only — never merged to main**)
- Base: `oa-mcp-auth-b-failopen-20261201` @ `9db5943` (1577, model B + fail-open rewrite)
- Target main: `1048ba0`
- Workdir: the task named `/home/collin/one-agent`; that path does not exist on this lease, so
  the lane runs in a per-lane clone of `https://github.com/stickland1101/one-agent`
  (`/work/one-agent/lane-s5tokengate-20261202T0645Z`, see §1.3 for why it was re-cloned).
- Started: 2026-12-02T06:05Z · finished: 2026-12-02T06:50Z

## 0. 开工自证 (self-attestation, pushed before any code change)

| item | value |
|---|---|
| branch created from | `9db5943` (`oa-mcp-auth-b-failopen-20261201`) |
| main at start | `1048ba0` (local == `origin/main`) |
| clone filter | `tree:0` partial clone + sparse checkout — **never `blob:none`** |
| runtime | node v22.23.4 · npm 10.8.2 |
| first push | `966f6e2` (self-attestation only, no source touched) |

### Scope (owner ruling 2026-12-02 13:43 #11, S5=A, revised C2)

Only the **credential-attach** step requires the gateway token. Everything else keeps the
model-B fail-open behaviour. `1528`'s fail-closed branch `oa-mcp-auth-gate-20261201 @ 77eced1c`
is **not** merged, and the shipped change does not reintroduce its "deny all calls" semantics.

Discipline held:
1. 90 s checkpoint: branch + self-attestation pushed before implementation.
2. Rebase onto `main 1048ba0` first, conflicts logged (§1), full baseline **before** code (§2).
3. No long-lived key in code or report; the only credential-shaped strings in the repo are
   obvious fixtures (`CONFIGURED-CREDENTIAL-ATTACHED`, `Bearer upstream-fixture-credential`).
   The lease token used for F4 lives only in the F4 command line / environment, never in a file.

---

## 1. Rebase log

### 1.1 `git rebase 1048ba0` — 0 conflicts

`9db5943`, `8559e77`, `dfd7a33` are already **ancestors of main `1048ba0`** (verified
`git merge-base --is-ancestor`; main is 0 behind / 84 ahead of the auth-b branch). The rebase is
therefore a replay of the single self-attestation commit onto `1048ba0`:

```
git checkout -b oa-mcp-s5-token-gate-20261202 9db5943
git rebase 1048ba0
→ Successfully rebased and updated refs/heads/oa-mcp-s5-token-gate-20261202
→ HEAD = 97be6e7 (self-attestation) on top of 1048ba0
```

Conflict registry: **none** — no file was auto-merged, no conflict markers, no `--skip`,
no `--theirs/--ours`. Nothing from the sealed S3+S4 surfaces was touched by the rebase:
`git diff 1048ba0 --stat` before implementation was empty.

### 1.2 Untracked `node_modules`

A pre-existing untracked `node_modules/` is present in every lane clone. It is **not** committed
(and is now a symlink in this lane's clone, see §1.3). No `.gitignore` change was needed.

### 1.3 Incident: a concurrent lane committed onto this branch (registered, excluded)

The first clone (`/work/one-agent/lane-cspverify-r2-20261202T0555Z`) is shared with a second
agent (the `csp-verify-r2` lane). Between 06:2xZ and 06:42Z that agent ran 4 commits **while my
branch was the checked-out HEAD**, so they landed on `oa-mcp-s5-token-gate-20261202`:

```
2c7916e e24f104 da5621c 9b97191   docs(csp-verify-r2): V2..V6 (报告 + 截图, 仅 reports/ …)
```

Handling:
- Those 4 commits are **not mine and are excluded**. Diff surface: only
  `reports/oa-container-csp-merge-verify-r2-20261202/**` (markdown + PNG), zero source/test files,
  so no work was lost and nothing of mine was overwritten — but the branch head was wrong.
- `origin` was never polluted: the only push before this report was `966f6e2` (self-attestation).
- Recovery: fresh lane clone `lane-s5tokengate-20261202T0645Z` (`--filter=tree:0`, sparse), replay
  of §1.1 from `origin`, then the working tree copied in. All gates below were re-run **in the
  clean clone** (§3–§6); the numbers quoted are the clean-clone numbers.
- Push is `--force-with-lease` against `966f6e2` (rewrite of the rebase is unavoidable and the
  remote branch contains only my own self-attestation commit).
- Lesson recorded: a lane clone must not be shared between two agents; `HEAD` is global state.

## 2. Baseline — full suite **before** any code change

`bash tests/run_oa_wave3_full_suite.sh` (OUT=/tmp/oa-s5-baseline):

| gate | result |
|---|---|
| full suite | **433 tests / 432 pass / 0 fail / 1 skip** |
| `tsc -p tsconfig.app.json` | rc=0 |
| `tsc -p tsconfig.json --noEmit` | rc=0 |
| `run_oa_wave2_p8_backtest.sh` | 13/13 |
| `run_oa_mcp_auth_b_20261201.sh` | 10/10 |

Matches `main 1048ba0` exactly (same 433/432/0/1), so the lane started from a known-green tree.

## 3. F1 — locate the attach point (audit 1708 / P1)

The single place where the gateway puts allowlisted upstream credentials on the wire is
`worker/src/mcp.ts → handleMcpProxy`, at the upstream fetch:

```ts
headers: buildUpstreamHeaders(request, entry, /* attach: */ authState !== "degraded")
```

`buildUpstreamHeaders` merges `entry.headers` (the configured, allowlisted credentials) minus any
hop-by-hop / caller-supplied auth, so `entry.headers` **is** the credential set. Everything else in
the route is credential-free:

| path | credential attach? | behaviour after S5=A |
|---|---|---|
| `POST /api/mcp/<server>` where the allowlist entry has `headers` | **yes** | gated (§4) |
| `POST /api/mcp/<server>` where the entry has no `headers` | no | fail-open, unchanged |
| `GET /api/mcp/_servers` (enumeration) | no | fail-open, unchanged |
| `POST /api/mcp/_token` (mint) | no | unchanged (own pre-existing 401/200 answer) |
| `?server=` narrowing, rate limit, SSRF/https/CORS | n/a | untouched (sealed S1–S4) |

Refinement made in F1: the old gate test was `if (entry.headers)` — truthy for `{}` too, so an
entry declaring an empty header map was treated as credential-bearing. It is now
`attachesCredentials = entry.headers && Object.keys(entry.headers).length > 0`, which is what the
ruling actually says ("an entry that carries configured credentials").

## 4. F2 — the gate

`resolveMcpAuth` was rewritten from the model-B 4-state lattice to the two states S5=A allows:

```ts
export type McpAuthState = "ok" | "denied";   // "open" and "degraded" removed
```

| condition | old (model B) | now (S5=A) |
|---|---|---|
| `MCP_GATEWAY_TOKEN` unset | `open` → **attach anyway** | `denied: gateway_token_unconfigured` |
| secret set, no `Authorization: Bearer` | `degraded` → call proceeds **with credentials stripped** | `denied: token_missing` |
| static token, timing-safe equal | `ok` | `ok` |
| signed token valid (sig + exp + scope + server binding) | `ok` | `ok` |
| signed token bad/expired/wrong scope/wrong `srv` | `degraded` (open) / `denied` (closed) | `denied: <reason>` |

Only the attach step changed: `MCP_AUTH_MODE` no longer widens the call path (it used to mean
"deny *everything*" when `closed`); it is still read by `POST /api/mcp/_token`, so the operator
env contract is unchanged. **No mode can cause an unauthenticated attach**, and no mode can block a
credential-free call.

Refusal shape — one fixed response for every cause, zero upstream bytes, no oracle:

```
HTTP/1.1 401 Unauthorized
www-authenticate: Bearer realm="mcp-gateway"
x-oa-mcp-auth: denied
{"code":"MCP_AUTH_REQUIRED","error":"该 MCP server 需要网关凭据"}
```

- body is a constant: it names neither the server's credentials nor which check failed;
- `authReason` (`gateway_token_unconfigured` / `token_missing` / `bad_signature` / `expired` /
  `wrong_scope` / `wrong_server`) is written to the audit-log entry (`McpLogEntry.authReason`,
  server-side only) and never to the response;
- the refusal is emitted **before** the rate limiter and before any `fetch`, so a probe cannot
  spend the session's budget (S4 ordering preserved, pinned by S5-8);
- the `www-authenticate` header is exposed via the existing CORS `expose-headers` list, so a
  browser client can read it (same-origin policy from 1708 unchanged).

## 5. F3 — tests

### 5.1 New suite `tests/oa_mcp_s5_token_gate_20261202.test.ts` (runner: `tests/run_oa_mcp_s5_token_gate_20261202.sh`)

| id | claim |
|---|---|
| S5-1 | anonymous call to a credential entry is **refused** and never attaches (no silent attach) |
| S5-2 | gateway secret unconfigured ⇒ attach refused **explicitly** (fail-closed on attach only) |
| S5-3 | refusal is byte-identical across every denial reason ⇒ no credential/existence oracle |
| S5-4 | valid static token ⇒ attach happens; the browser token never reaches the upstream |
| S5-5 | short-lived minted token works; expired and wrong-server-bound ones are refused |
| S5-6 | credential-free entry stays fail-open: no token, no gate, no `x-oa-mcp-auth` |
| S5-7 | `_servers` listing and `_token` minting keep their previous behaviour |
| S5-8 | a refused call does not consume the session rate-limit budget (S4 order kept) |
| S5-9 | `McpClient` presents the token; without one the Worker refuses instead of attaching |

Cycle: **red first** — 3 pass / 6 fail (S5-1/2/3/5/8/9 failing with `200 !== 401` and
"anonymous call succeeded"), i.e. the red baseline is exactly "an anonymous call gets the
configured credentials attached". After F2: **9/9**.

### 5.2 Existing tests that encoded the superseded model-B contract

These asserted fail-open **attach**, which the ruling replaces. They are updated, not deleted, and
each rewrite is strictly stronger than the original (it now also asserts zero upstream calls):

| test | was | now |
|---|---|---|
| B1 | unset secret ⇒ fail-open, call passes **with** credentials | 401 `MCP_AUTH_REQUIRED`, **zero upstream calls** |
| B4 | secret set, no token ⇒ 200 degrade (credentials stripped) | 401, credentials never attached |
| B5 | wrong/expired ⇒ degraded in open, 401 in closed | 401 in **every** mode (no mode can attach) |
| B9 | `McpClient` without credential still worked | `assert.rejects` — refused, no attach |
| B6 | credential-free fail-open | **unchanged** (still fail-open) |
| p8 W1 | `Bearer BROWSER-SECRET`, no gateway secret in env | uses a gateway token + matching bearer, so the deliberately-credentialed p8 path stays measurable |

`oa_mcp_auth_b_failopen_20261201.sh` 10/10 · `run_oa_wave2_p8_backtest.sh` 13/13.

### 5.3 Ablation (the gate must be load-bearing)

| # | ablation | result |
|---|---|---|
| 1 | `authState = "ok"` after the decision | **9/9 still green** — ineffective ablation, because the refusal branch keys off `decision.state`, not `authState`. Recorded as a negative result rather than hidden. |
| 2 | `if (decision.state === "denied" && false)` | **6 fail** (S5-1/2/3/5/8/9) — the gate is what turns the suite red. |
| 3 | leaky refusal `error: \`denied: ${decision.reason}\`` | S5-3 **fails** on "body must be byte-identical (no oracle)" — the anti-oracle assertion is load-bearing too. |

`worker/src/mcp.ts` was restored from the saved green copy after each ablation and re-verified
(`grep -c ABLATION` = 0; s5 9/9, auth-b 10/10, p8 13/13).

### 5.4 Full suite + dual tsc (clean clone, post-change)

| gate | baseline | after | verdict |
|---|---|---|---|
| `run_oa_wave3_full_suite.sh` | 433 / 432 / 0 / 1 | **442 / 441 / 0 / 1** | 0 new failures (`not ok` = 0) |
| delta | — | +9 (new S5 suite) and 3 renamed B-cases | test-name set diff vs the clean run = empty |
| `tsc -p tsconfig.app.json` | rc=0 | **rc=0** | |
| `tsc -p tsconfig.json --noEmit` | rc=0 | **rc=0** | |

## 6. F4 — backend verification with `@cocaxcode/api-testing-mcp` (real HTTP)

Tool: `@cocaxcode/api-testing-mcp@0.14.3`, lease-only install under `/tmp` (**not** added to
`package.json`), one stdio instance per run, driven by `tests/api-testing/f4-driver.mjs` through
its own MCP tool surface (`env_create` → `import_postman_collection` → `bulk_test` → `assert` →
`export_collection`). So the HTTP client is independent of the harness that owns the code.

In-repo artifacts:

| file | role |
|---|---|
| `tests/api-testing/oa-mcp-s5-token-gate-20261202.postman_collection.json` | the collection itself (5 requests, tags `s5-ok` / `s5-denied`); the token variable is **empty on purpose** and supplied by the run-time environment |
| `tests/api-testing/f4-driver.mjs` | MCP-stdio driver; prints a JSON summary |
| `tests/api-testing/run_f4_lease.sh` | one-command reproduction: compiles the real `mcp.ts`, starts the stubs, runs the driver, tears down |
| `tests/api-testing/gateway-host.mjs` | serves the real compiled `handleMcpProxy` over a Node HTTP server |
| `tests/api-testing/upstream-stub.mjs` | fake upstream that echoes the headers it received and marks the configured credential |

### 6.1 Positive run (gateway secret configured) — all green

```
import     Postman Collection importada: 5 requests guardados.
bulk s5-ok     ✅ 3/3
bulk s5-denied ✅ 2/2   (expected_status 401)
PASS  anon credential call is refused and leaks no upstream detail   5/5
      status === 401 · headers.x-oa-mcp-auth === "denied" · body.code === "MCP_AUTH_REQUIRED"
      body not contains "authorization" · body not contains "upstream-fixture-credential"
PASS  valid token: 200 and the upstream received the configured credential   4/4
      status === 200 · headers.x-oa-mcp-auth === "ok"
      body.result.received.authorization === "CONFIGURED-CREDENTIAL-ATTACHED"
      body.result.received.authorization !== "Bearer <the gateway token>"
PASS  wrong token is refused exactly like no token    2/2
PASS  credential-free entry stays fail-open (no token, 200, no auth header)   2/2
PASS  _servers stays fail-open: 200, ids not exposed anonymously   3/3
allPassed: true
```

The second-to-last line is the core of S5=A as a *black box*: the anonymous caller gets 401 and the
upstream never sees a request; the token-bearing caller gets 200 and the upstream sees the
**configured** credential, which is provably **not** the gateway token.

### 6.2 Negative run (gateway secret unconfigured) — only the token case flips

Same collection against a host with `MCP_GATEWAY_TOKEN` unset: `s5-ok-1` → **401** (a token cannot
be valid when no secret exists ⇒ attach refused, F2's first clause), while `s5-denied` 2/2,
credential-free entry 200, and `_servers` 200 are unchanged. That is the intent: the *only*
behaviour that changed is the attach.

### 6.3 Deployed entry (real Worker runtime, `wrangler dev --local` on `src/index.js`)

Routing through the actual deployed entry (workerd, env bindings, CORS) rather than the harness:

```
A) POST /api/mcp/filesystem, no token
   → 401 Unauthorized · www-authenticate: Bearer realm="mcp-gateway" · x-oa-mcp-auth: denied
   → {"code":"MCP_AUTH_REQUIRED","error":"该 MCP server 需要网关凭据"}
B) POST /api/mcp/filesystem, valid token
   → gate passes (no 401, request proceeds to the upstream fetch) → 502 UPSTREAM_ERROR
     (the collection points at an unreachable fixture host; the reference id is the generic
      error envelope, so no upstream/detail leak on the error path either)
C) POST /api/mcp/weather, no token (credential-free entry)
   → 502 (same upstream unreachability) — *not* 401: the fail-open path is intact on the real entry
D) GET  /api/mcp/_servers, no token
   → 200 {"serverCount":2,"origin":"env"}  (ids not exposed anonymously)
```

### 6.4 Fixture notes (honesty about the harness)

- Loopback literals are (correctly) rejected by the SSRF guard, so the fixtures use
  `127.0.0.1.nip.io`, which resolves to loopback and passes the same host checks a real target
  would — the production code path runs unmodified, no bypass flag in the Worker.
- `gateway-host.mjs` passes `allowInsecure` (the existing test escape hatch) and compiles the real
  `worker/src/mcp.ts`; `wrangler dev` was used as the second, independent runtime for §6.3.
- The upstream stub marks the configured credential `CONFIGURED-CREDENTIAL-ATTACHED` instead of a
  real secret; nothing sensitive is transmitted, logged or committed.

### 6.5 DB effects — **CANNOT-TELL**

The audit-log write path (`settleLog` / `logToD1`) is exercised, but on this lease there is no D1
binding: the host logs
`{"code":"D1_LOG_NO_DB","reason":"DB binding missing (DB env var / logs table not configured)"}`.
So **this lane cannot tell** whether a row with `auth:"denied"` + `authReason` would be persisted in
a real deployment: no row counts, no query results, no claims about persisted data. What *is*
verified is only the in-process envelope handed to `logToD1` (asserted in the S5 tests) and the
warning the degradation path emits.

## 7. Non-regression of the sealed surfaces

| surface | status |
|---|---|
| S3 `?server=` narrowing / `MCP_SERVER_NOT_ALLOWED` | untouched (no diff hunk) |
| S4 rate limit key/order | touched only in *order* (gate now runs earlier), pinned by S5-8 |
| 1708 cross-origin / CORS / `expose-headers` | untouched; `x-oa-mcp-auth` was already exposed |
| 1708 SSRF (https-only, literal-IP/private block, no redirect follow) | untouched; verified live in §6.4 |
| `1528` fail-closed branch `@77eced1c` | **not merged**; its "deny every call" semantics is not present (credential-free calls stay fail-open) |
| `_token` minting | untouched, S5-7 |
| tools/list & tool-call proxying, SSE/streaming | untouched |

`git diff 1048ba0 --stat` for the whole lane:

```
 worker/src/mcp.ts                            | 83 ++++++++++---------
 tests/oa_mcp_auth_b_failopen_20261201.test.ts | 51 +++++-----
 tests/oa_wave2_p8_backtest.test.ts            |  5 +-
 (+ new: tests/oa_mcp_s5_token_gate_20261202.test.ts, tests/run_oa_mcp_s5_token_gate_20261202.sh,
         tests/api-testing/* (5 files), this report)
```

No production file other than `worker/src/mcp.ts` is modified.

## 8. Residual risk / follow-ups (not fixed here)

1. **`_token` still answers optimistically.** With `MCP_GATEWAY_TOKEN` unset, `POST /api/mcp/_token`
   keeps its old 200/`auth:"open"`-style answer while attach would then be refused. A client learns
   the truth only on its first real call. Same-ruling follow-up: make `_token` report
   `attach_possible:false` when the secret is unconfigured.
2. **`401` is itself one bit of information** — "this server id is credential-bearing". Ids are
   already enumerable same-origin (`_servers` `serverCount`), so this does not widen enumeration,
   but it does confirm per-id credential status to a same-origin caller. Accepted; the ruling only
   forbids leaking *credential* content/existence details, which the fixed body does.
3. **The static-token path does not expire.** Model B's long-lived `MCP_GATEWAY_TOKEN` still
   authorises attach indefinitely; only minted tokens are short-lived. Migrating operators to
   minted-only is a separate step.
4. **Scope of evidence.** `wrangler dev --local` is workerd locally, not a deployed Cloudflare
   environment (no real DNS/egress/TLS), and the upstream MCP server is a fixture. Deployment-time
   behaviour (real upstream handshake, SSE through the edge) is **not** verified here.
5. **DB/D1 effect: CANNOT-TELL** (§6.5).
6. **Ablation #1 was ineffective** (§5.3) — the test suite pins the refusal *branch*, not the
   `authState` variable's value at that point; a future refactor that keys the branch off
   `authState` would need a new ablation.

## 9. Ruling compliance

| requirement | evidence |
|---|---|
| only the attach step needs the token | §3 path table + S5-6/S5-7 + F4 `credential-free`/`_servers` cases |
| unset token or failed validation ⇒ refuse attach, never silent | S5-1/S5-2/S5-9, B1/B4/B5/B9, F4 §6.1/§6.2 |
| refusal leaks no upstream credential detail | S5-3 (byte-identical body) + ablation #3 + F4 `not_contains` assertions |
| tokens to the browser are not secrets: short-lived + least-privilege | minted tokens carry `exp`/`scope`/`srv` and are verified per server (S5-5); nothing long-lived added to code or report |
| fail-open elsewhere unchanged | S5-6/S5-7, B6 unchanged, p8 13/13, F4 §6.1 |
| red → green + ablation + zero new failures + dual tsc | §5.1, §5.3, §5.4 |
| branch only, no merge to main | push is `oa-mcp-s5-token-gate-20261202` only; `main` untouched |

## 10. Verdict

S5=A is implemented at the single attach point, with the token required **there and nowhere else**.
Red baseline (anonymous attach) → green (refuse / token works), certified by an ablation that turns
6 tests red, a full suite of 442/441/0/1 with zero new failures, dual `tsc` at rc=0, and an
independent HTTP client (`@cocaxcode/api-testing-mcp`) confirming over real sockets that the
anonymous caller is refused while the token-bearing caller's upstream receives the configured
credential and never the gateway token. Fail-open behaviour outside the attach step is unchanged on
both the harness and the real Worker entry. DB effects are CANNOT-TELL.

OA-MCP-S5-TOKEN-GATE-DONE
