# Cred direct-fetch S1 + canary spec — settlement (2026-12-22)

- Branch: `fix/cred-direct-fetch-canary-20261222`
- Marker: `CRED-DIRECT-FETCH-CANARY-DONE`
- Worktree: `/work/bridge-cred-direct` (isolated from `/work/bridge` on `main` @ `5460d015`; no direct push to `main`/`beta`)
- Canary spec: `docs/cred-direct-fetch-canary-20261222.md`
- Smoke script: `scripts/smoke-cred-direct-fetch.sh`

## Implementation

- `internal/credbroker/directfetch.go`: capability-gated
  `POST /v1/capability/direct-fetch` (default off; route absent when off).
  Validates capability auth/binding/repo/`op=fetch` + keystore grant ceiling,
  resolves `git/bridge-cred-direct` in memory (base64 PEM decoded only in
  memory), signs RS256 GitHub App JWT (`iss=6345853`, `iat=now-60`,
  `exp=now+180`), and mints via
  `POST /app/installations/196115378/access_tokens` with only the explicit
  single `repository_ids` for the mapped repo plus
  `permissions={contents:read,metadata:read}`. In-memory cache is keyed by
  capability+repo with a 30 s expiry guard. Audit rows carry lane/lease/repo/
  `expires_at`/keystore `fingerprint` and never token, capability, or key
  values. Revocation hooks settle cached tokens via
  `DELETE /installation/token`.
- `internal/credbroker/config.go`, `cmd/cred-broker/main.go`:
  `direct_fetch`/`direct_fetch_api_base` config, validation (requires
  keystore), startup wiring behind the default-off flag.
- `internal/credbroker/store.go`/`server.go`: revoke hooks invoked outside the
  store mutex after persistence/notification (single and batch revokes), data
  route mount only when direct-fetch is enabled.
- `internal/credtools/githelper.go`, `directfetch.go`,
  `internal/credtools/install.go`, `internal/credgate/gate.go`: `--direct`
  helper path (clean HTTPS github.com `owner/repo` only, `useHttpPath`, broker
  capability exchange, `x-access-token`, `store`/`erase` no-op, path/URL/
  exchange failures exit 1 with no output, no persistence, redirect refusal);
  `InstallDirectFetchRewrite` removes GitHub fetch `insteadOf`, adds
  `pushInsteadOf` to the broker, sets the direct helper + `useHttpPath`, keeps
  CNB rewrite; `BRIDGE_CRED_DIRECT_FETCH` defaults off and legacy path is
  unchanged when off.

## Verification

- `go build ./...` and `go vet ./...`: rc=0 (whole tree).
- `go test ./internal/credbroker ./internal/credtools ./internal/credgate ./cmd/cred-broker`: all green (`credbroker` 269.803s including existing suites; new direct-fetch tests pass).
- Fake-upstream fail-first tests pin narrowing (`repository_ids`/permissions
  exact), RS256/JWT claims, per-capability+repo cache, push-only/cross-repo
  denial without mint, revoke DELETE settlement, revoked token 401, audit no
  secrets, helper no disk persistence/path fail-closed, flag-off legacy
  behavior and push rewrite separation.
- Real-broker smoke (`scripts/smoke-cred-direct-fetch.sh`, ephemeral fake RSA
  key only; never production key):

```
smoke mint1 http_code=200
smoke mint2 cache_hit http_code=200
smoke cross_repo http_code=403
smoke revoke http_code=200
smoke revoked_token http_code=401
smoke fake_upstream mints=1 deletes=1 narrowed_body={"permissions": {"contents": "read", "metadata": "read"}, "repository_ids": [1463997650]}
smoke audit_rows=9 direct_fetch_mint=4 no_secret_values=true
SMOKE_RC=0
VERBATIM_SMOKE_RC=0
```

## Canary metrics / rollback summary

- Single canary lane only; default flag off until explicitly enabled.
- Measure control-plane `eth0` 60 s byte increments for 10 samples; compare
  against rate-limited 96 MiB/min and unlimited 483 MiB/min baselines.
- Target: ≥90% git downlink reduction (`<=9.6 MiB/min` vs rate-limited
  baseline) with functional fetch/clone checks passing.
- Rollback: flag off first (lane + broker), confirm direct route 404 and legacy
  broker rewrite restored, revoke capabilities to settle tokens via DELETE;
  keep the nft rate-limit table during rollback (only remove after acceptance +
  observation, recording deletion time and next 60 s `eth0` sample).

## 新问题 / new issues

- Production canary/deploy has **not** run here (no production broker config,
  lane env, or eth0 metrics changed). The 10-minute `eth0` numbers and ≥90%
  acceptance remain pending the post-deploy canary described in the spec.
- Signing key resolution is cached per broker process (`keyOnce`); a rotation
  of `git/bridge-cred-direct` requires broker restart (or a future key-version
  reload hook) to load the new secret.
- Direct-fetch repo-id lookup maps the five configured repository names; if
  two selected repositories ever share a bare name in different owners, the
  map must be extended to exact `owner/name` keys before minting for them.
- No other blocking issues found; `/work/bridge` and `main`/`beta` were not
  modified.

## Self-check header

Pushed branch only: `fix/cred-direct-fetch-canary-20261222`; remote branch
head and ancestry are checked via `git ls-remote` before marker settlement.
