# Broker packfile invariant acceptance (fail-first)

Marker target: `BROKER-PACKFILE-INVARIANT-DONE`
Status: **BLOCKED-DEP** - the invariant test exists and is red on the current
tree; the cred change that removes pack forwarding from the broker is not in
this branch. The marker is not claimed.

## Contract

PLAN §0: the broker only mints, authorizes and enforces `ref_allow`. Packfile
bytes never cross it.

- fetch: the lane talks to the upstream host directly (repo-scoped token);
  the broker forwards no `upload-pack` pack data.
- push: the broker admits/refuses refs; a forwarded push carries a ref update,
  not a pack (`receive-pack` pack section = 0 bytes).
- direct fetch still works (`rc=0`), and a broker push still updates the
  allowed ref.

## Test

`internal/credbroker/packinvariant_test.go` (build tag `packinvariant`) uses
the real-git e2e fixture: a real `git-http-backend` upstream, the real broker
HTTP server, and a recording hop that measures exactly what the broker
forwards.

| Subtest | Kind | Current tree |
|---|---|---|
| `DirectFetchRC0` | PASS_TO_PASS | PASS |
| `PushViaBrokerRefUpdate` | PASS_TO_PASS | PASS |
| `BrokerForwardedPackBytesZero` | FAIL_TO_PASS | **FAIL** (`upload-pack requests=4 response_bytes=515`, `receive-pack requests=1 pack_bytes=280`) |

## Run

```bash
./scripts/acceptance/broker-packfile-invariant-20261223/run.sh --self-test
./scripts/acceptance/broker-packfile-invariant-20261223/run.sh --strict
```

`--self-test` requires the current-shape failure (and the two PASS_TO_PASS
subtests green) and exits 0 only if that shape is reproduced. `--strict` is the
gate for the cred change: it exits non-zero until the broker forwards no pack
bytes.

The tag keeps `go test ./...` green while the invariant is unmet; the strict
run is the acceptance command that must be wired to the cred change.
