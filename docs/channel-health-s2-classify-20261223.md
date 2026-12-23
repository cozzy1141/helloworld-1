# channel-health S2: classification transfer shadow

Status: checkpoint. Scope is observational only: this does not change routing,
breaker state, the configured failover chain, or the STABLE_MODEL binding.

## Classification policy

`ClassifyHTTP(status, body)` is the single mapping used by the probe, the
shadow view and status/decide:

| response | class | transfer after | counts breaker | attempts |
|---|---|---|---|---|
| 400 | `bad_request` | - | no | 1 |
| 401 / 402 (also 403/auth hint) | `auth_disabled` | 1 | yes | 1 |
| 429 | `rate_limited` | 2 | yes | 1 |
| 503-family | `upstream_down` | 2 | yes | 1 |
| 504 | `timeout` | 2 | yes | 3 (bounded) |
| 200 with invalid body | `malformed` | 2 | yes | 1 |
| transport timeout | `timeout` | 2 | yes | 1 |

The probe keeps the `FailurePolicy` on its outcome. `CountsBreaker` treats the
classification as authoritative, so a 400 is recorded (`classification`,
`last_error`) without incrementing `consecutive_failures` or opening the
circuit, while a malformed 200 body still counts. The 504 retry budget is
enforced in `doProbeRequestBounded`: first try plus two retries, then one
breaker failure. Retries never apply to auth/rate-limit/network classes.

## Shadow decision log

The diagnostic chain is fixed:

```
TEMP_MODEL -> subq -> STABLE_MODEL
```

`ShadowChainIDs()` is the only definition. It is deliberately separate from
`DefaultFailoverChain()`: the shadow answers "what would the classification
decide across these three members", while `Decide` keeps using the
operator-configured chain.

`BuildShadowDecision(cfg, state, class, now, lookup)` is pure. Each member row
records presence, stored state/classification, consecutive failures, transfer
threshold, breaker counting, bounded attempts, observation/quota and the exact
`HealthyForDecision` reason. Each edge records `would_transfer` plus reason.
Every record carries `shadow=true` and `applied=false`; `selected` is only an
observation and nothing dispatches it.

The cutover exit is anchored to the first row of the log:
`cutover_exit_at_ms = first_generated_at_ms + min(max, 24h)`, with a hard
ceiling of 24h and a `cutover_overdue` flag at the exit. A fresh run therefore
exits in 24h (inside the 12-25h acceptance band); a long-running shadow's
remaining window shrinks instead of extending.

`AppendShadowDecisionLog(path, decision)` appends one JSON line under the same
adjacent-file flock used by channel-health state, creates the file 0600, fsyncs,
isolates a half-written trailing row before appending, and never writes a
credential value. `ReadShadowStartMS` reads only the first row to recover the
anchor after a restart.

## CLI

```
bridge channel-health shadow [-config FILE] [-state FILE] \
    -kind p0|normal|volume [-log FILE] [-shadow-max 24h] [-json]
```

Without `-log` the decision is printed only. With `-log` the same decision is
also appended as one JSON line.

## Verification

- `go test ./internal/channelhealth -run TestShadow -count=1`
- `go test ./internal/channelhealth -count=1`
- `bash test/channel_health_shadow_smoke.sh <bridge-binary>`
- `bash test/channel_health_smoke.sh <bridge-binary>`

The fail-first fixtures are `classify_failfirst_test.go` (504 stayed at one
request and 400 opened the breaker before the policy) and `shadow_test.go`
(undefined shadow API before the implementation).

## Registration surfaces

No registry, environment variable or DB schema change. `ClassBadRequest`
(`"bad_request"`) is an additive value in the existing classification enum,
which is a state-JSON value, not a schema version bump. The shadow log path is
a CLI flag, not configuration.
