# SSRF residual fix P1 — independent verification (step 6)

- Lane: `lane-ssrfverify-20261202-012914` (Colab lease, remote-first, never local)
- Subject: `migration/ssrf-residual-fix-20261202 @ 8b2b259f`
- Baseline: `migration/colab-20261126 @ 6cfe43d2`
- Deliverable branch: `migration/ssrf-residual-verify-20261202` (this branch; writes only `reports/**` + `tests/api-collection/**`)
- Runtime: Node v22.23.4, npm 10.8.2; `wrangler 4.162.0` + workerd from the shared install (`/work/newapi/node_modules/.bin/wrangler`)
- Mode: **test-only**. The subject branch was never modified and nothing was merged.
- Verdict: **PASS** for every item that the runtime allows us to decide. Two sub-assertions are
  reported as `CANNOT-TELL` for stated, mechanical reasons (workerd-only hop chains and any DB
  observation). No real credential, token or private key appears in this report or in the committed
  artifacts.

## 0. Verdict table

| Item | Baseline reproduces exposure | Subject blocks / behaves | Verdict |
|---|---|---|---|
| V1 DNS rebinding → private, 3 entrypoints | 12/12 requests `200` with the private IP actually dialled | 12/12 `400`, 0 private dials, `attempts=1`, channel row byte-identical | **PASS** (in-process) + **PASS** (workerd `400`, 0 dials) |
| V2 302 per-hop re-validation | 302 followed into a loopback target (`200`, second hop dialled) | Every hop re-vetted: private IP/port/domain rejected; hop cap 10; cross-origin key stripped; `307` keeps POST; no-`Location` fails closed | **PASS** |
| V3 no false positives / fail-closed / escape hatch | n/a (no gate) | public ok, env exemption 0 DoH, self-hosted 8443 ok, DoH outage `400`, escape hatch measured | **PASS** |
| V4 workerd `redirect:'manual'` Location visibility | — | Location **is** readable (`status 302`, `type "default"`), follow works | **PASS** (was `CANNOT-TELL` in 1862) |
| V5 regressions | 141-suite chain | identical rc, 1 extra suite green, gap020 27/27, ssrf-residual 16/16 | **PASS** (0 new failures) |
| V6 anti-fake-green | exposure returns | suite goes red when the DNS gate is reverted (11 red), green when restored (28/28) | **PASS** |
| Workerd hop-chain (10-hop / 307 / cross-origin over the live edge) | — | blocked by the local-only target constraint | **CANNOT-TELL** (bounded, see §7) |
| DB row / status observation in workerd | — | not inspected (no DB verification by discipline) | **CANNOT-TELL** |

## 1. What the subject changes (verified by diff, not by claim)

`git diff origin/migration/colab-20261126...HEAD` (source only): **22 files, +1188/−44** (20 source files
+936/−44, plus the 373-line new test suite).

- `src/relay/http.js` (new, 112 lines): `relayFetch()` — `redirect:'manual'` walk, ≤10 hops,
  `http`/`https` only, per-hop `validateUrlResolved`, cross-origin header strip, 303→GET,
  301/302 non-GET→GET, `307/308` keep method+body, disable downgrade key crossing.
- `src/security/ssrf.js` (+36): `resolveHostCached` DoH A/AAAA lookup, short-TTL cache,
  empty/errored answers are **not** cached (stay fail-closed).
- `src/security/index.js` (+53): `dnsPostResolveEnabled` (workerd detection, explicit env wins),
  `channelDnsResolver`, `validateChannelBaseUrlResolved`.
- `src/index.js` (+99): `relayBaseUrlResolved` + 4 resolved call sites; `relayFetch` replaces bare
  `fetch` on **19 relay dial sites across 10 files** (`src/index.js` ×7, `src/relay/images.js` ×2,
  `src/relay/embeddings.js` ×2, `src/relay/mjproxy.js` ×2, `realtime_ws`, `audio`, `mjpoll`,
  `moderations`, `rerank`, `completions` ×1 each) plus the new `src/relay/http.js` implementation.
- `src/channel_failover.js`, `src/relay_retry.js`, `src/relay/pipeline.js`: pass-through of the
  resolved base so retries/failover re-enter the same gate.

Two facts that matter for the audit narrative:

1. `relayBaseUrl` (sync) still exists and is still used for logging/display; the **dial** always uses
   `relayBaseUrlResolved`. Call sites: `src/index.js:6863/6868, 7142/7147, 7301/7306, 7811/7816`.
2. The gate is **on by default in workerd** and **off in Node** (`dnsPostResolveEnabled`). That is a
   test-runtime accommodation, and it is exactly why §6's revert probe is mandatory evidence rather
   than optional.

## 2. Method (and the one deviation)

- **Backend HTTP lane**: API Testing MCP (`mcp__api_testing`) against a real `wrangler dev --local`
  worker on `127.0.0.1:8790` (subject) and `127.0.0.1:8792` (baseline), local D1 seeded from
  `schema.sql`, DoH and upstream served by a loopback stub (`tests/api-collection/ssrf-residual-stub.mjs`).
  Every assertion below was executed through MCP `request`; the committed collection
  (`tests/api-collection/ssrf-residual-workerd.collection.json`) is the placeholder-only export.
- **Deviation (recorded, not hidden)**: V1/V2 *policy* assertions are also asserted **in-process**
  (`tests/api-collection/verify_ssrf_residual.mjs`, switchable root via `NEWAPI_ROOT`) because workerd
  cannot resolve `.test` hostnames and every loopback redirect target is private — i.e. the edge
  runtime lets us verify the *first* hop but not a multi-hop chain. The in-process harness loads the
  real `src/index.js`, `src/relay/http.js`, `src/security/*` and the real `src/db.js` against an
  in-memory D1, and stubs only the network: it records the **connect-time resolved IP per dial**, so
  "the private IP was never dialled" is an observation, not an inference.
- **Environment discipline**: all evidence is default-env. `SSRF_ALLOW_PRIVATE_IP=1` was exercised
  once **only** to demonstrate fake-green (`[V3f]`) and is labelled as unusable evidence in the
  harness output; it is never cited as a pass.
- **Segmented execution**: `test:unit` ran in segments of 20 suites, ≤180 s per segment, with a push
  after each segment (`reports/newapi-ssrf-residual-verify-20261202.rc.tsv`).

## 3. V1 — DNS rebinding to private space, three entrypoints

Private answers exercised: `A 127.0.0.1`, `A 169.254.169.254` (metadata), `AAAA ::1` with a public A
(the AAAA-poisoning shape), and bare `localhost` + `A 127.0.0.1`, each across `/v1/chat/completions`,
`/v1/messages`, `/v1/responses` = 12 cases.

In-process, subject (`NEWAPI_ROOT=$LANE`):

```
V1  12/12 PASS   status 400, private dials 0, attempts=1, channel row sha unchanged
```

In-process, baseline (`NEWAPI_ROOT=$LANE/base`): the whole suite is **11 passed / 17 failed**, and the
17 red cases are exactly the gated behaviours:

```
red  V1a-chat V1a-messages V1a-responses        (A 127.0.0.1)
red  V1b-chat V1b-messages V1b-responses        (A 169.254.169.254)
red  V1c-chat V1c-messages V1c-responses        (AAAA ::1 with a public A)
red  V2a V2b V2c V2d V2e V2f V2g V3d            (per-hop vetting, DNS fail-closed)
green V1d-* (bare `localhost` — the static host list already blocked it pre-fix)
green V2h V2i (307 / no-Location: baseline *follows*, so these assertions pass for the wrong reason)
green V3a V3b V3c V3e V3f V6a (gate-independent cases)
```

Every V1 baseline case returns `200` with the stubbed private IP dialled; the three `V1d` cases stay
green on both roots because `localhost` never needed DNS — the discriminating cases are a/b/c.

Workerd (real edge runtime, `wrangler dev --local`, channel `base_url = http://rebind.ssrfverify.test:8080/v1`,
DoH via loopback stub):

| Request | Status | Header | Upstream dials | DoH queries |
|---|---|---|---|---|
| `POST /v1/chat/completions` | `400` | `x-newapi-attempts: 1` | 0 | `A`+`AAAA` |
| `POST /v1/messages` | `400` (`type: permission_error`) | `1` | 0 | `A`+`AAAA` |
| `POST /v1/responses` | `400` | `1` | 0 | `A`+`AAAA` |

Body (chat): `channel base_url rejected: domain resolves to a private or reserved IP address`.

`attempts=1` is the no-failover proof: the rejection is a request error, not a retryable channel
failure, so the same request is not replayed against the next channel and no second dial happens.
The channel row is untouched (in-process: D1 row byte-identical before/after; no update path is
reached). In workerd the row is not inspected — **DB = CANNOT-TELL**.

## 4. V2 — 302 per-hop re-validation (two-sided)

In-process subject: 9/9 PASS.

| Case | Result |
|---|---|
| `302 → http://127.0.0.1/...` | blocked, hop never dialled |
| `302 → http://inner.test/...` (DoH private) | blocked, DoH consulted **per hop** |
| `302 → public IP, port 2375` | blocked (`port not allowed`) |
| `302 → file:///etc/passwd` | blocked (scheme) |
| `https → http` downgrade | hop **is** followed (documented fetch semantics) but `authorization`/`x-api-key` are **not** sent cross-origin |
| cross-origin 302 | key stripped; same-origin hop keeps it |
| hop limit | exactly 10 redirects succeed, the 11th is rejected |
| `307` | POST + body preserved |
| 3xx without `Location` | fails closed, never followed |

Workerd (real edge, HTTP-level):

| Case | Status | Evidence |
|---|---|---|
| `302 → http://127.0.0.1:8443/...` (allowed port) | `400` | `redirect target rejected: private or reserved IP address is not allowed`, 1 dial only |
| `302 → ...:2375` | `400` | `redirect target rejected: port 2375 is not allowed` |
| `302 → http://inner.ssrfverify.test:8080/...` | `400` | `domain resolves to a private or reserved IP address`, +2 DoH queries |
| `302` without `Location` | `502` | `upstream error: invalid json` — fail-closed (never followed) |
| **baseline** `302 → http://127.0.0.1:8443/...` | `200` | dials `POST /up/v1/chat/completions` **then** `GET /up/v1/chat/completions?done=1` |

The last row is the two-sided proof at the real edge: same upstream, same env, baseline completes the
private hop and returns `200`; the subject rejects the hop and the loopback endpoint is never touched.
The hop-cap/`307`/cross-origin rows are in-process only — workerd cannot host a *chain* of hops because
every allowed redirect target that we can reach locally is private (see §7).

## 5. V3 — no false positives, fail-closed, escape hatch

In-process subject: 6/6 PASS.

| Case | Result |
|---|---|
| public domain, public IP | `200` relayed (no false positive) |
| `env.UPSTREAM_BASE_URL` (operator-private upstream) | exempt, **0 DoH queries** |
| self-hosted gateway on public IP + `8443` | allowed |
| DoH outage (`503` from resolver) | `400`, 0 dials — fail-closed |
| `SSRF_DNS_POST_RESOLVE=false` | gate off: request reached `200` and dialled `127.0.0.1` (behaviour only, never an SSRF pass) |
| `SSRF_ALLOW_PRIVATE_IP=1` | logged as FAKE-GREEN, dialled `127.0.0.1`; harness refuses it as evidence |

Workerd:

| Case | Result |
|---|---|
| env-only upstream (`UPSTREAM_BASE_URL`), no channel | `200`, 1 dial, **0 DoH** — exemption holds at the edge |
| channel + healthy DoH + private answer | `400`, 0 dials, 2 DoH |
| channel + DoH outage | `400` `channel base_url rejected: DNS resolution failed`, 0 dials, 1 DoH attempt |
| channel + `SSRF_DNS_POST_RESOLVE=false` | `502` (`internal error`, dial attempted, 0 DoH) — gate off ⇒ exposure attempt |

## 6. V4 — workerd `redirect:'manual'` Location visibility (answers 1862's CANNOT-TELL)

Probe worker (no SSRF code, just `fetch`) under `wrangler dev --local`:

```
navigator.userAgent = "Cloudflare-Workers"
typeof process      = "undefined"
cf object           = false (local mode)
fetch(url, {redirect:'manual'}) -> status 302, type "default", headers.location "/up/ok"  (readable)
fetch(url)                      -> status 200 (followed)
```

So workerd **does** expose `Location` on a manual 302 — it does not return an `opaqueredirect`
response with an unreadable header. `relayFetch`'s `if (!next) fail closed` branch is therefore a
defensive path, not the normal path, and the CANNOT-TELL in the fix report can be closed as a
**positive finding**: manual-redirect walking is viable on the target runtime. Both behaviours
(302 shape and the follow path) were measured, not inferred.

## 7. V5 — regressions

Boundary statements first:

- `test:unit` chain length: baseline **141** commands, subject **142** (the new suite is appended).
- Common indices 0–140: **0 rc mismatches**. Subject-only index 141 (`tests/test_ssrf_residual_fix.mjs`)
  is `rc=0`.
- Non-zero on **both** sides (pre-existing, environment-caused, not regressions):
  `76 test_playground.mjs (1)`, `80 test_gap004_mj_admin.mjs (1)`, `88 test_gap055_followups.mjs (1)`,
  `114 test_subscription_payment.mjs (2 — needs a dev server on 127.0.0.1:8787, absent in both roots)`.
  Each was re-run manually on both roots and fails with the same error, so the rc table is
  "identical failure set", not "identical pass set".
- `test_gap020_security.mjs`: **27 passed / 0 failed** on both roots.
- `npm run test:ssrf-residual` (subject only, the script is added by the fix): **16 passed / 0 failed**.
- `relayBaseUrl`: 11 references on the subject (4 sync+resolved pairs at
  `6863/6868, 7142/7147, 7301/7306, 7811/7816`) vs 5 on baseline — every dial path gained the
  resolved variant, none lost the sync one.
- `relayFetch` dial sites: **19** across 10 files (see §1) — `relayFetch` is defined in
  `src/relay/http.js` and no relay dial site still calls bare `fetch`. The bare `fetch(` calls that do
  remain in `src/index.js` are non-relay paths: GitHub OAuth (`4285/4304/4310`), the admin channel
  probe/balance paths (`2427`, `2491`) and pricing-sync source fetch (`5920`) — all of them either
  carry no channel key or already pin `redirect:'manual'`; see residual R7 for the gap that matters.
- `src/index.js:6136` untouched: the diff contains **no hunk between lines 6000 and 6400**
  (hunks: 241, 347, 2213, 6559, 6582, 6836, 6938, 6965, 7018, 7098, 7147, 7252, 7372, 7434, 7485,
  7745, 7920, 8014). Baseline line 6136
  (`return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);`) is byte-identical on the
  subject at line **6149**; the +13 offset comes from unrelated import-area additions (+1 at 241,
  +2 at 347, +10 at 2213). The token-expiry block above it exists on both branches (13 `expired_time`
  references each), so it is ancestry, not this fix.

## 8. V6 — anti-fake-green

Three independent ways the suite is shown to be able to turn red:

1. **Env switch** (`SSRF_DNS_POST_RESOLVE=false`, in-process and workerd): the private target is
   dialled (`200` / edge `502` attempt) — the "green" state disappears.
2. **Code revert** (scratch copy `tmp-verify/v6`, one line: `validateChannelBaseUrlResolved` returns
   `validateUrl` and skips DoH): **17 pass / 11 fail** — exactly the DNS-dependent cases
   (V1a/b/c ×3 entrypoints, V2b private-resolving domain, V3d DoH outage). Note `V1d` (`localhost`)
   stays green because it is caught by the static host blocklist, not by DNS — the probe is
   discriminating, not blanket.
3. **Restore** the one line: **28 passed / 0 failed**, byte-identical verdicts across repeated runs.

Baseline reference for the same suite is **11 passed / 17 failed** (§3), so the suite's green state is
a property of this fix and not of the harness.

## 9. Residual risk (what this fix does *not* close)

1. **TOCTOU between validation and dial.** The gate resolves the name (DoH) and vets every answer,
   but `fetch` performs its own resolution at connect time. A resolver that answers public for the
   gate and private for the dial (a real rebinding server with per-query control, or a poisoned
   cache) is not prevented, only made harder. Workerd offers no connect-IP pinning, so this cannot be
   closed in-worker; mitigation is the short TTL cache plus fail-closed behaviour on lookup errors.
2. **DoH becomes an availability dependency.** With the gate on, a DoH outage blocks *all* channel
   traffic (fail-closed `400`). That is the intended security posture, but it is a new external
   dependency (`SSRF_DOH_ENDPOINT`, default `https://cloudflare-dns.com/dns-query`) with latency and
   rate-limit consequences per uncached host. Operators self-hosting without egress to DoH must set
   `SSRF_DOH_ENDPOINT` to an internal resolver, or (explicitly) opt out and accept the exposure.
3. **Escape hatches are operational switches.** `SSRF_DNS_POST_RESOLVE=false` disables the DNS half
   everywhere, and `SSRF_ALLOW_PRIVATE_IP=1` disables the IP half. Both are global, both are silent
   at runtime (no log line), and either one is a complete bypass. Recommend: emit one structured log
   line at boot when either is set, and forbid them in the deployment template.
4. **Node runtime is off by default** (`dnsPostResolveEnabled`). Unit tests never hit DoH — good — but
   any CLI/Node deployment of this code inherits an off gate unless the env var is set. Documented in
   code; worth a line in the deploy docs.
5. **Downgrade is followed.** `https → http` redirects are permitted by design (fetch semantics), with
   a cross-origin key strip. The verify lane measured the *behaviour*; whether the product wants to
   refuse downgrades outright is a policy decision left to 1862.
6. **Admin/health paths are outside the fix's scope.** `probeChannel` (admin "test channel",
   `src/index.js:2402`) and `queryChannelBalance` (`src/index.js:2487`) still dial `channel.base_url`
   **with the channel key** through bare `fetch(..., {redirect:'manual'})`, i.e. static URL checks +
   no redirect follow, but **no DoH post-resolve gate**. A DNS-rebinding base_url can therefore make
   an admin-triggered probe/balance call reach a private address. It is pre-existing and untouched by
   this diff (0 hunks reference either function), but it is the same class of bug and the natural
   next ticket if the threat model includes admin-triggered dials.
7. **Workerd hop chains are unverifiable locally** (every reachable target is private), so hop-cap,
   `307` body preservation and cross-origin strip at the real edge are `CANNOT-TELL`; they are covered
   in-process against the real modules.

## 10. Merge order, rollback

- **Order**: land after **1860** if both touch `package.json`. Overlap is the `scripts` block only —
  1860 and 1862 both append a `test:*` entry and extend the `test:unit` chain. Landing 1860 first and
  rebasing 1862's `package.json` hunk is the cheap path; the source files do not overlap.
- **Rollback (no code revert needed)**: set `SSRF_DNS_POST_RESOLVE=false` to restore pre-fix dial
  behaviour immediately (keeps static IP/scheme/port checks); revert the branch if the redirect walk
  itself must be removed, in which case the 19 `relayFetch` sites go back to bare `fetch` and the
  per-hop re-validation is lost with it.

## 11. Reproduce

```bash
# policy lane (in-process, real modules, fake D1, no network)
NEWAPI_ROOT=$LANE        node tests/api-collection/verify_ssrf_residual.mjs   # 28/28
NEWAPI_ROOT=$LANE/base   node tests/api-collection/verify_ssrf_residual.mjs   # V1 12/12 exposed

# edge lane
node tests/api-collection/ssrf-residual-stub.mjs         # 127.0.0.1:8899 (DoH + upstream) and :8443
wrangler d1 execute DB --local --file=schema.sql
wrangler dev --local --port 8790 \
  --var SSRF_DOH_ENDPOINT:http://127.0.0.1:8899/dns-query --var SSRF_DNS_CACHE_TTL:0 \
  --var UPSTREAM_BASE_URL:http://127.0.0.1:8899/up --var JWT_SECRET:... # placeholder
# then the requests in tests/api-collection/ssrf-residual-workerd.collection.json
```

The committed collection uses `{{BASE_URL}}` / `{{API_KEY}}` placeholders only; the environment named
`ssrf-residual-verify` holds loopback URLs and a placeholder token, no credential.

## 12. Artifacts

- `tests/api-collection/verify_ssrf_residual.mjs` — V1/V2/V3/V6 policy harness (root-switchable).
- `tests/api-collection/ssrf-residual-stub.mjs` — loopback DoH + upstream + redirect stub.
- `tests/api-collection/ssrf-residual-workerd.collection.json` — 9 MCP requests, placeholders only.
- `reports/newapi-ssrf-residual-verify-20261202.rc.tsv` — 283-row per-suite rc table (142 subject + 141 baseline).

NEWAPI-SSRF-RESIDUAL-VERIFY-DONE
