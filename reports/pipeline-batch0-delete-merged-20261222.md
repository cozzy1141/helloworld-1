# Pipeline batch 0B: trusted `delete-merged` endpoint (2026-12-22)

Lane: `fix/pipeline-batch0-delete-merged-20261222` (notify id: `fix-pipeline-batch0-delete-merged-20261222`)
Branch: `fix/pipeline-batch0-delete-merged-20261222`
Marker: `PIPELINE-BATCH0-DELETE-MERGED-DONE`
Scope: push this branch only; no merge to beta/main, no deploy.

## 1. Findings that shaped the change

### 1.1 What blocks branch deletion in the broker today

Inspection found four stacked denial layers, all currently denying a lane delete:

1. Capability grant `delete=false` — `Store.AuthorizePush` → `Capability.AuthorizePush` → `checkDeleteGrant`.
2. Keystore entry policy `AllowDelete=false` — `KeyStore.CheckGrant` returns `delete-denied` / `scope-exceeded`.
3. Issuance/lease/dispatch validation rejects `Delete` outright (`lease.Validate`, `dispatch.Validate`, `dispatch.ValidateLeaseGrants`; merge grant + delete rejected at Issue).
4. Relay-level namespace/ancestry restrictions in `gitrelay.go`: `protectedDelete(ref) || !deletableSourceRef(ref)` denies anything outside merged `fix/*`/`feat/*`; protected refs are never deletable; unproven beta ancestry is refused.

The new endpoint does **not** weaken any of those layers and does **not** issue/consume a capability token. It is a separate trusted admin-socket operation that mirrors the existing trusted bundle-plane deletion gate ordering but adds main-or-beta ancestry proof and the mandatory `expected_head` match for batch 0.

### 1.2 7495 promoter payload

A repo-wide search found **no 7495 promoter payload and no `changes`/`trains` schema in this repository**. `7495` appears only inside unrelated commit SHAs in old branch-cleanup reports; `promot*` matches only deploy manifest checks and reports. No third stack or guessed payload was added.

### 1.3 Optional probe endpoint

The optional read-only probe endpoint was **cut** to keep the P0 delete endpoint small and fail-closed. It is recorded as a PLAN debt below. No credential/scope value is echoed anywhere.

## 2. Implementation

Modules touched/added:

- `internal/credbroker/delete_merged.go` (new): trusted `DeleteMerged` handler, request/response types, repo allowlist, branch normalization, live `ls-remote` self-check, ancestry proof via `GitRelay` shared cache/fetch helpers, exact one-ref deletion, post-delete `ls-remote` verification, append-only audit rows, in-memory transient backoff, escape switch.
- `internal/credbroker/server.go`: adds `Server.DeleteMerged`, creates it in `NewServer` (default on per approval), mounts `POST /v1/delete-merged` only on `AdminHandler()` (admin unix socket); `DataHandler()` remains without the route.
- `internal/credbroker/delete_merged_test.go` (new): fake git/HTTP-upstream broker fixture tests.

Endpoint contract:

- Route: `POST /v1/delete-merged` on the admin unix socket (trusted localhost/loopback too). No token, no new credential holder; uses the existing configured git entry's credential reference internally and never logs/echoes it.
- Request fields: `mode` (`manual` in batch 0; empty/`auto` fails closed), `repo` (exact `owner/repo` or `owner/repo.git`), `ref` or `branch` (mutually exclusive), `expected_head`. Future batch-1 fields `change_id`/`train_id` are parsed but batch 0 denies auto mode because no `trains` table exists.
- Whitelist: `stickland1101/bridge` → entry `git/github` only. Other repos return `repo-not-allowed`.
- Gate order (all fail-closed before mutation):
  1. trusted admin-socket/localhost caller + POST JSON shape;
  2. escape switch `BRIDGE_CRED_DELETE_MERGED`: default on; `off/0/false/no/disabled` returns `delete-denied` before upstream;
  3. mode: batch-0 auto always `delete-denied` (no trains table); manual rejects `change_id`/`train_id`;
  4. repo whitelist + configured git entry + branch name valid;
  5. protected/ref namespace check: `protectedDelete(ref) || !deletableSourceRef(ref)` → `delete-denied` (main/beta/backup/live/crawl/outside `fix/*`/`feat/*` never deletable);
  6. mandatory valid non-zero `expected_head`; missing is `delete-denied` (UNKNOWN), malformed is `bad-request`;
  7. in-memory transient backoff check;
  8. broker self-check `ls-remote --heads`; absent source = idempotent success (`deleted:false, already_deleted:true`); live tip differing from `expected_head` = `stale-base` (409);
  9. require live main or beta; fetch commit graphs only through existing `GitRelay` cache/fetch helpers and prove `merge-base --is-ancestor <source> <main|beta>`; non-ancestor or unreadable graph = `delete-denied`;
 10. write allow audit row before mutation (audit failure = `audit-unavailable`, no delete);
 11. one non-forced delete refspec `:refs/heads/...`, then re-read with `ls-remote` to confirm absence;
 12. permanent policy denials never set transient backoff; upstream failures set a 15s in-memory backoff and return `upstream-error` with `Retry-After`.
- Audit: `Event=use.delete-merged`, `Actor=admin`, entry/repo/ref/decision/code/result and detail carrying `via=admin-socket mode=... branch=... head=... expected=... ancestry=... result=...` (who/branch/head/ancestry evidence/result). Credential values are never included; tests assert neither the fake upstream secret nor capability token appears in the audit file.
- No new table or schema migration: audit reuses existing `AuditLog` (JSONL + unified `cred_events` sink); idempotence is live-absence based. New-table collision rule (7636 lesson) is avoided entirely.

## 3. Test-first acceptance matrix

All tests use the real git client + real broker HTTP fixture (`newE2E`) with a local git-http-backend upstream; no real GitHub credential or branch is touched.

| Acceptance case | Test |
|---|---|
| non-ancestor deny | `TestDeleteMergedNonAncestorAndHeadChangedDeny` |
| head-changed deny (`stale-base`) | `TestDeleteMergedNonAncestorAndHeadChangedDeny` |
| protected deny (plus missing expected UNKNOWN + repo whitelist) | `TestDeleteMergedProtectedAndUnknownDeny` |
| no-trains auto deny | `TestDeleteMergedAutoNoTrainsFailClosed` |
| ancestor+head-match delete success (beta and main) | `TestDeleteMergedSuccessIdempotentAuditAndSwitchOff` |
| repeat-delete idempotent | `TestDeleteMergedSuccessIdempotentAuditAndSwitchOff` |
| audit row written + no secret/token leaked | `TestDeleteMergedSuccessIdempotentAuditAndSwitchOff` |
| escape-off deny | `TestDeleteMergedSuccessIdempotentAuditAndSwitchOff` |
| admin-only (not on data plane) | `TestDeleteMergedAdminOnlyNotOnDataPlane` |
| transient backoff | `TestDeleteMergedTransientBackoff` |
| trusted caller only | `TestDeleteMergedTrustedCallerOnly` |

Exact test command and raw rc:

```
$ go test ./internal/credbroker -run 'TestDeleteMerged' -count=1 -v
=== RUN   TestDeleteMergedNonAncestorAndHeadChangedDeny
--- PASS: TestDeleteMergedNonAncestorAndHeadChangedDeny (0.37s)
=== RUN   TestDeleteMergedProtectedAndUnknownDeny
--- PASS: TestDeleteMergedProtectedAndUnknownDeny (0.31s)
=== RUN   TestDeleteMergedAutoNoTrainsFailClosed
--- PASS: TestDeleteMergedAutoNoTrainsFailClosed (0.16s)
=== RUN   TestDeleteMergedSuccessIdempotentAuditAndSwitchOff
--- PASS: TestDeleteMergedSuccessIdempotentAuditAndSwitchOff (0.91s)
=== RUN   TestDeleteMergedAdminOnlyNotOnDataPlane
--- PASS: TestDeleteMergedAdminOnlyNotOnDataPlane (0.06s)
=== RUN   TestDeleteMergedTransientBackoff
--- PASS: TestDeleteMergedTransientBackoff (0.08s)
=== RUN   TestDeleteMergedTrustedCallerOnly
--- PASS: TestDeleteMergedTrustedCallerOnly (0.06s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	1.961s
TEST_RC=0
```

Whole-tree gate:

```
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
$ go test ./internal/credbroker -count=1
ok  	github.com/stickland1101/bridge/internal/credbroker	216.638s
TEST_RC=0
```

## 4. Real started broker test-instance smoke (fake local upstream, no real credential)

Procedure: built `cmd/cred-broker`; seeded a local bare `stickland1101/bridge.git` with `fix/smoke-ok` merged into `main`; started a local git-http-backend helper and the real broker binary with a temporary config (`keystore:false`, entry `git/github` pointed at the local helper, dummy token env, temp admin unix socket/state); called the real endpoint through `curl --unix-socket`. No real GitHub credential was used; no real branch was deleted.

Raw smoke output:

```
SEEDED_HEAD=e16ade9e4668fa41987dccc48d96ca8f889907fe
--- healthz ---
{"ok":true}
HTTP_STATUS=200
--- delete-merged success request ---
CURL_RC=0 HTTP_CODE=200
{"ok":true,"mode":"manual","repo":"stickland1101/bridge.git","ref":"refs/heads/fix/smoke-ok","deleted":true,"head":"e16ade9e4668fa41987dccc48d96ca8f889907fe","expected_head":"e16ade9e4668fa41987dccc48d96ca8f889907fe","ancestor_of":"main","merge_base":"e16ade9e4668fa41987dccc48d96ca8f889907fe"}
--- post-delete branch rev-parse ---
BRANCH_ABSENT_RC=1
--- repeat delete (idempotent) ---
CURL_RC2=0 HTTP_CODE2=200
{"ok":true,"mode":"manual","repo":"stickland1101/bridge.git","ref":"refs/heads/fix/smoke-ok","deleted":false,"already_deleted":true,"expected_head":"e16ade9e4668fa41987dccc48d96ca8f889907fe"}
--- auto no-trains fail-closed ---
CURL_RC3=0 HTTP_CODE3=403
{"code":"delete-denied","entry":"","hint":"auto-delete is unavailable in batch 0 (no trains table); fail-closed default deny","op":"delete-merged","scope":""}
```

Exact endpoint commands used:

```
curl --unix-socket "$TMP/admin.sock" -sS -o "$TMP/resp.json" -w '%{http_code}' \
  -X POST http://localhost/v1/delete-merged -H 'Content-Type: application/json' \
  --data "{\"mode\":\"manual\",\"repo\":\"stickland1101/bridge\",\"branch\":\"fix/smoke-ok\",\"expected_head\":\"$HEAD_OID\"}"

curl --unix-socket "$TMP/admin.sock" -sS -o "$TMP/resp3.json" -w '%{http_code}' \
  -X POST http://localhost/v1/delete-merged -H 'Content-Type: application/json' \
  --data '{"change_id":"chg-smoke","train_id":"train-smoke"}'
```

Audit rows from the smoke (sanitized; no secret/token values appear):

```
{"actor":"admin","event":"use.delete-merged","entry":"git/github","op":"delete-merged","scope":"refs/heads/fix/smoke-ok","decision":"allow","result":"ok","detail":"via=admin-socket mode=manual branch=refs/heads/fix/smoke-ok head=e16ade9e4668fa41987dccc48d96ca8f889907fe expected=e16ade9e4668fa41987dccc48d96ca8f889907fe ancestry=ancestor-of-main:base-e16ade9e4668fa41987dccc48d96ca8f889907fe result=ok reason=none","repo":"stickland1101/bridge.git","ref":"refs/heads/fix/smoke-ok"}
{"actor":"admin","event":"use.delete-merged","entry":"git/github","op":"delete-merged","scope":"refs/heads/fix/smoke-ok","decision":"allow","result":"already-absent","detail":"via=admin-socket mode=manual branch=refs/heads/fix/smoke-ok head=unknown expected=e16ade9e4668fa41987dccc48d96ca8f889907fe ancestry=not-needed result=already-absent reason=none","repo":"stickland1101/bridge.git","ref":"refs/heads/fix/smoke-ok"}
{"actor":"admin","event":"use.delete-merged","op":"delete-merged","decision":"deny","code":"delete-denied","result":"denied","detail":"via=admin-socket mode=auto branch=none head=unknown expected=none ancestry=not-checked result=denied reason=delete-denied change_id=chg-smoke train_id=train-smoke"}
```

Broker startup logged `data plane on 127.0.0.1:<port>` and `admin plane on unix:<tmp>/admin.sock (0600)`.

## 5. Full-flow section

### Touched resources

| Resource | Touched by | If absent / unavailable |
|---|---|---|
| `internal/credbroker/delete_merged.go` + `server.go` route | new endpoint and `AdminHandler()` wiring | If handler nil or server not started, no route/no deletion; if git binary or entry config missing, requests return `upstream-error` / `entry-not-authorized` and never mutate. |
| Admin unix socket (existing 0600 root-owned) | HTTP transport for trusted endpoint | No socket = no admin access; non-local/unix caller is refused `scope-exceeded`; data-plane listener has no route (404 tested). |
| `stickland1101/bridge` → `git/github` allowlist + existing credential reference | internal self-check/delete git operations | Repo not whitelisted → `repo-not-allowed`; secret unavailable/entry missing → `upstream-error`/`entry-not-authorized`, no capability minted, no credential echo. |
| Existing upstream git refs (`fix/*`/`feat/*`, `main`, `beta`) + broker shared commit cache/mirror | live `ls-remote`, ancestry fetch/merge-base, single delete refspec, post-delete verify | Source absent → idempotent success (`already-absent`); main/beta both absent → `delete-denied`; fetch/graph unreadable → `delete-denied`; push fails/ref remains → `upstream-error` with backoff, permanent refusals stay permanent. |
| Existing audit sink (`audit.jsonl` + unified `cred_events` sink) | pre-mutation allow row and all deny/result rows | If configured audit write fails before mutation → `audit-unavailable` (502), no delete; audit row carries who/branch/head/expected/ancestry/result; secrets/tokens scrubbed and tested absent. |
| `BRIDGE_CRED_DELETE_MERGED` env escape | operator switch | Unset/on = enabled (per approval); off/0/false/no/disabled = `delete-denied` before upstream read/mutation (tested). |
| Local test fixture upstream + real started broker binary | tests and smoke | Fixture/upstream unavailable in tests fails transiently/denies; smoke used fake local upstream and dummy token only. |

### PLAN debts

1. **Batch 1 trains/changes wiring**: add `changes`/`trains` schema and make auto mode accept only `change_id`/`train_id`; replace the batch-0 no-trains fail-closed deny while preserving repo whitelist, namespace/protection, live head match, main/beta ancestry proof, audit, idempotence, and switch.
2. **Optional read-only probe endpoint** cut from batch 0: if needed, return only `protected` true/false and permission booleans; never echo credential or scope values; use existing read-only/credential-reference path.
3. **Transient backoff persistence**: current backoff is in-memory per broker process; if multiple broker processes or restarts must share cooldown, add a versioned timestamp-safe table with writer+reader in the same batch (or derive from audit/receipts) rather than an unversioned table.
4. **In-flight/PR-serving denial**: batch-0 manual mode depends on whitelist + registered/passed `expected_head` + merged ancestry; there is no GitHub PR-open API check. Batch 1 trains/PR inventory should explicitly mark in-flight/PR-serving heads and deny them.
5. **Promoter caller wiring**: the 7495 promoter payload does not exist in this repository; no caller/deploy wiring was invented here. This lane pushes the endpoint only; batch 1/operator must wire the admin-socket caller and deploy separately.
6. **Keep-list single source of truth**: endpoint reuses existing `protectedDeletePatterns`/`deletableSourcePrefixes`; keep it aligned with branch-cleanup keep rules (backup/live/crawl targets never deletable) when batch 1 adds train-aware cleanup.

## 6. New problems

- **Direct shallow-clone push to broker fails with HTTP 400** (reported via `lane_notify` during this lane): `/work/bridge` is a shallow clone (`.git/shallow` contains `6e16c990...`). A direct `git push` gets `HTTP/2 400` body `{"code":"bad-request","entry":"git/github","hint":"empty receive-pack command list","op":"push","scope":""}`; auth/info-refs return 200. Workaround without `--unshallow`: use the full clone `/tmp/bridge-full` (`git clone -q --no-checkout --single-branch --branch main <broker-url> /tmp/bridge-full`), fetch the lane branch from `/work/bridge`, then push from `/tmp/bridge-full`. All lane pushes must use this route.
- No other new production defects found. The first smoke attempt used `owner/demo`, which correctly returned `repo-not-allowed` because the v1 whitelist is `stickland1101/bridge`; the successful smoke therefore used a local fake `stickland1101/bridge.git` upstream (no real credential/branch).
