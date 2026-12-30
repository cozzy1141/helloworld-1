# Iteration 024 — RBAC / authz + Casbin-style policy + step-up proof

Status at checkpoint: code + unit tests complete, isolated backtest pending.

## Baseline / Step 0

- Task source: `reports/upstream-gap-queue.md` GAP-024 (agent-native execution
  plan; upstream baseline `QuantumNous/new-api@185e1e5`).
- Workspace: `/work/newapi` is a complete git repository; no re-clone needed.
- Branch: `migration/colab-20261126`. Local HEAD and
  `git ls-remote origin refs/heads/migration/colab-20261126` agreed at
  `36daabd8e62edd16c70dcbc41d70b17def4cb2cc`; `git pull --ff-only origin
  migration/colab-20261126` → already up to date. No concurrent GAP-024 branch
  or uncommitted GAP-024 code was found; unrelated parallel work (GAP-005/055,
  passkey, channel registry) was left untouched.
- Upstream reference checkout: `/work/upstream-new-api`, inspected with
  `git show 185e1e5:<path>`; extracts kept under `/tmp/gap024-upstream/`.
- No credentials or secrets are quoted in this report or in commits.

## Upstream source cross-reference (185e1e5)

| Upstream file | Behaviour adopted locally |
| --- | --- |
| `router/authz-router.go` | `GET /api/authz/catalog` mounted on the `/authz` group behind `AdminAuth`; `RequirePermission` prepended per route with an access-token scope declaration. |
| `controller/authz.go` | Response envelope `{success,message,data:{resources,roles}}`; resources carry `label_key`/`description_key`, roles carry built-in flags and a resource→action grant matrix. |
| `service/authz/registry.go`, `permission.go`, `resolver.go`, `enforcer.go`, `seed.go` | Catalog resources/actions, `resource:action` ids, `DefaultRoles` baseline, root/superuser short-circuit, per-user override before role bindings, unknown permission → deny. |
| `service/authz/adapter.go`, `override.go`, `assignment.go` | Policy rows `(subject, permission, effect)` stored in D1 (`authz_policies`) with `user:`/`role:` subjects, last-write-wins replacement, idempotent schema. |
| `controller/secure_verification.go`, `middleware/secure_verification.go` | `GET /api/verify/methods`, `POST /api/verify`, `X-Security-Proof` header; errors `SECURITY_PROOF_REQUIRED / EXPIRED / INVALID`; proof bound to user, session/auth version, method, scope, context hash, 1-minute expiry, single use. |
| `service/security_verification.go`, `service/auth_token.go` | Method availability (password / 2FA / passkey / session), root-only `channel.key.read`, dashboard-session identity (PATs cannot step up). |
| `router/api-router.go` | `/api/channel/:id/key` is `RootAuth` + `SecureVerificationRequired` scoped to `channel.key.read` with `context.channel_id`. |

## Search for a reusable open-source implementation

- `npm view @casbin/casbin` → `E404` (no such published package).
- `npm view casbin` → `5.51.1`, but its CJS enforcer imports `node:fs`
  (`lib/cjs/enforcer.js`) and the adapter reads model/policy files; it cannot
  run unchanged in Cloudflare Workers.
- Decision: keep the existing pure evaluator in `src/auth/authz.js` and add a
  D1-backed policy table (`src/auth/authz_policy.js`) with the same
  `Casbin-shaped (sub, obj, act, eft)` semantics. No new package.json
  dependency, no Node builtins; only WebCrypto/D1.
- Existing `src/auth/passkey_session_proof.js` was reused for session basis
  (`session.sid + created_at + auth_version`), not for the proof token itself:
  its opaque one-shot proof cannot express scope/context binding, so the new
  HMAC token (`src/auth/step_up.js`) mirrors upstream's signed JWT contract.

## Changes

New modules (only new files + the explicitly named router were touched):

- `src/auth/authz_policy.js` — `authz_policies` DDL, replace/list/load policy
  rows for `user:<id>` and `role:<key>` subjects, deterministic deny > allow >
  role baseline evaluation via `authz.evaluatePermission`.
- `src/auth/authz_guard.js` — `checkPermission` (role fallback + policy +
  fail-closed on storage errors), route→permission mappers.
- `src/auth/authz_catalog.js` — upstream-shaped catalog envelope rendered from
  `authz.catalogForUser`, with additive local dashboard fields.
- `src/auth/step_up.js` — HMAC-SHA256 proof issuance/verification, canonical
  context hash, one-time D1 nonce (`authz_proof_nonces` with
  `DELETE ... RETURNING`), method enumeration, verification endpoint logic.
- `tests/test_authz_gap024.mjs` — 15 unit tests.

`src/index.js` (minimal integration):

- `GET /api/authz/catalog` → AdminAuth-effective `authz:read`, response
  `{success:true,message:'',data:{resources,roles,...}}`.
- `GET /api/verify/methods?scope=...` and `POST /api/verify` wired to the
  step-up module; successful verification writes an admin audit row keyed by
  proof id only (never the token).
- `POST /api/channel/:id/key` → RootAuth (`role === 100`) + `channel:read`
  policy gate + live dashboard session + `X-Security-Proof` bound to
  `channel_id`; returns the channel key and writes `channel_key_view` audit.
- Every former `requireAdmin(...)` route gate now calls
  `requirePermission(env, user, <catalog permission>)`: user read/write/manage,
  audit, redemption read/write, channel read/write/operate/secret_view/
  sensitive_write, log export/read, data, group, option, model read,
  perf metrics, pricing sync. `role >= 10` remains root-equivalent in
  `checkPermission`, so all legacy admin behaviour is preserved. The
  `requireAdmin` name survives only as a compatibility shim for
  `handleModelAdmin`'s deps object.

## Unit tests

Commands: `npm install sql.js --prefix external/tools --no-save` (test-only,
gitignored), then:

    node tests/test_authz.mjs          # 16 passed, 0 failed (pre-existing)
    node tests/test_authz_gap024.mjs   # 15 passed, 0 failed

Coverage: policy hit/miss/deny/unknown fail-closed/idempotent schema; role
policy grants, role deny precedence, role>=10 fallback and root equivalence,
storage error fail-closed; route→permission mapping; catalog resources/roles/
label_key/description_key/grants; proof issue→consume→replay rejection, expiry,
payload and signature tampering, scope/context/session/user binding, different
JWT secret, root-only method enumeration and password/session availability,
and the v1 login-cookie session basis used on this baseline branch.

## Checkpoint / push sequence

1. `9f8cfb4` — policy table, permission gates, catalog and step-up proof code
   + tests + draft report. Pushed after `git pull --rebase` (remote had moved
   from `36daabd` to `d9de81f`; rebase applied cleanly with autostash for the
   unrelated dirty files). `git ls-remote` matched local head after push.
2. `bc30413` — accept the legacy v1 dashboard-session identity for step-up
   (the login endpoint on this baseline still issues the v1 JWT cookie, so a
   v2-sid-only gate would make `channel.key.read` unreachable). Pushed after a
   second `git pull --rebase`; remote had moved to `ee3cb48`, no force push,
   `git ls-remote` matched local head again.
3. Final report-only commit — pushed with the same pull/rebase/verify protocol.

Only `src/auth/*` new modules, the explicitly named `src/index.js` routes and
`tests/`+`reports/` files owned by this gap were committed; unrelated
dirty/untracked work from parallel sessions (GAP-005/055, passkey, channel
registry, relay files) was left in the working tree and never force-pushed.

## Isolated backtest / smoke

- Detached worktrees from the pushed checkpoints only:
  `/tmp/gap024-wt` (first checkpoint) and `/tmp/gap024b-wt` (final). Each had a
  gitignored copy of the repository `.dev.vars` (OAuth/email mock flags and the
  oracle `JWT_SECRET`; values never printed or committed), a symlinked gitignored
  `node_modules`, and a brand-new `--persist-to` state directory
  (`/tmp/gap024-wrf-state`, then `/tmp/gap024c-state`) initialized from the
  worktree `schema.sql` + a fresh `scripts/seed.py` reset seed.
- Exclusive non-8787 ports `8879` / `8880` / `8881` with dedicated inspector
  ports `9237` / `9238` / `9239`. The pre-existing parallel instance on `:8841`
  was never touched.
- Endpoint smoke on the final checkpoint (fresh isolated state):
  `GET /api/authz/catalog` → 200 `{success,message,data:{resources,roles,...}}`
  with 12 resources and roles `root`/`admin`; `GET /api/verify/methods` for
  `channel.key.read` → root-only method list; `POST /api/verify` with the
  session method → short-lived proof; `POST /api/channel/:id/key` with
  `X-Security-Proof` → 200 key payload, replay → 403
  `SECURITY_PROOF_CONSUMED`, no proof → 403 `SECURITY_PROOF_REQUIRED`.
- Authoritative backtest (final checkpoint, fresh seed, no other instance on
  the same port):

      python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8881

  → **993/1003 passed**, failed 10, skipped 0 — identical to the synchronized
  baseline. Failures are exactly the known 9 `pxr` + 1 `gemini-stream` cases:

  | Group | Cases |
  | --- | --- |
  | pxr (9) | previous_response_id reaches a same-wire Responses channel; Responses object echoes previous_response_id; chained request is billed once; stateless cross-wire conversion rejects previous_response_id; same cross-wire call without the reference; rejected stateful conversion writes no consume log; soft error in client envelope; unpriced model admitted when channel names it; unpriced model request is billed |
  | gemini-stream (1) | fragmented functionCall args reach chat as one call |

  New failures: 0. Missing baseline failures: 0. No relay, billing or routing
  semantics were changed by this gap. All isolated servers were stopped after
  the runs and the temporary worktrees/state directories were removed only for
  this session's instances.

GAP-024-DONE
