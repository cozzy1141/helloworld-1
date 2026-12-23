# ETH-RX-GHPAGES — same-URL full re-pull guard

Date: 2026-12-24
Marker: `ETH-RX-GHPAGES-DONE`
Branch: `fix/eth-rx-github-pages-loop-20261224`

## Run

```bash
./scripts/acceptance/eth-rx-ghpages-loop-20261224/run.sh
```

## Fail-first contract

`internal/artifact` fetches remote artifacts with `curl` and no cache
validators, retry class or shared backoff. The new HTTP tests are red on the
pre-fix code:

```
--- FAIL: TestEnsureHTTPConditionalFetchRefusesRepeatFullPull
    同 URL 短窗口重复全量拉取：full_bodies=2 requests=2 bytes=262144
--- FAIL: TestEnsureHTTPTransientBackoff
    503 后未退避：requests=8
--- FAIL: TestEnsureHTTPPermanentBackoff
    404 后未退避：requests=2
```

After the fix: the second ensure for the same URL/sha is blocked by shared
backoff, the next revalidation uses `If-None-Match`/`If-Modified-Since`
(zero-byte 304, no full body), and 503/404 do not re-hit the network inside the
backoff window.

## PASS_TO_PASS

The same script runs:

- `internal/artifact` legacy tests,
- `TestExactRepoFourRepoLeaseReadWriteE2E` (four-repo lease read/write),
- `internal/bridgedb` + `internal/stateowner` (`four_repo_read` canary registration),
- real `acp-remote -h` startup (spawn entrypoint),
- real `internal/laneinbox` start+done write (lane_notify).

No existing acceptance criteria are changed by this lane.
