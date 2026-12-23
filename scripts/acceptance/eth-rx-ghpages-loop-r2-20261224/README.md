# ETH-RX-GHPAGES-R2 — same-URL full re-pull guard (continued)

Date: 2026-12-24
Marker: `ETH-RX-GHPAGES-R2-DONE`
Branch: `fix/eth-rx-github-pages-loop-r2-20261224`
Base: `origin/beta` `5931b059` + carried-forward `fix/eth-rx-github-pages-loop-20261224` `cc9de18b`

## Run

```bash
./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/run.sh
```

## Fail-first (red -> green)

Pre-fix code (`git show 5931b059:internal/artifact/artifact.go`):

```
go test ./internal/artifact -run 'TestEnsureHTTP' -count=1 -v   # rc=1
--- FAIL: TestEnsureHTTPConditionalFetchRefusesRepeatFullPull
    同 URL 短窗口重复全量拉取：full_bodies=2 requests=2 bytes=262144（期望第二次退避，不再拉全量）
--- FAIL: TestEnsureHTTPTransientBackoff
    503 后未退避：requests=8（期望 1）
--- FAIL: TestEnsureHTTPPermanentBackoff
    404 后未退避：requests=2（期望 1）
```

With fix (`cc9de18b` + r2 acceptance/report):

```
go test ./internal/artifact -run 'TestEnsureHTTP' -count=1 -v   # rc=0
--- PASS: TestEnsureHTTPConditionalFetchRefusesRepeatFullPull
--- PASS: TestEnsureHTTPTransientBackoff
--- PASS: TestEnsureHTTPPermanentBackoff
```

## Real smoke of the modified module

`internal/artifact` key path: `EnsureScript` -> real `/bin/sh` + real `curl` ->
local HTTP server. Not unit/build only.

```bash
go run ./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/probe_artifact_http
# rc=0
{"concurrent_bytes_sent":65536,"concurrent_full_bodies":1,"concurrent_requests":1,"ok":true,"repeat_bytes_sent":[131072,131072,131072,262144],"repeat_conditional":[0,0,1],"repeat_full_bodies":[1,1,1,2],"repeat_not_modified":[0,0,1],"repeat_requests":[1,1,2,3]}
```

Second ensure is blocked with zero new request/bytes; after backoff expiry the
next request is conditional (`If-None-Match`) and accepts a 0-byte 304; ETag
change allows exactly one new full pull; two concurrent ensures share one
download via the mkdir lock + cache re-check.

## PASS_TO_PASS

The same script runs:

- `internal/artifact` legacy tests,
- `TestExactRepoFourRepoLeaseReadWriteE2E` (four-repo lease read/write),
- `internal/bridgedb` + `internal/stateowner`,
- real `acp-remote -h` startup (spawn entrypoint),
- real `internal/laneinbox` start+done write (lane_notify).

Full settlement, root-cause attribution evidence levels, hypothesis table,
registration surface and resource lifecycle are in
`reports/eth-rx-ghpages-loop-r2-20261224.md`.
