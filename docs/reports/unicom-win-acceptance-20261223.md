# unicom-win acceptance + alignment gap list (2026-12-23)

- Lane: `fix/unicom-true-canary-successor-20261223`
- Marker: `UNICOM-TRUE-CANARY-SUCCESSOR-DONE`
- Repo: `stickland1101/colab-lab` (isolated clone `/work/colab-unicom2-27aaf66a`)
- Base: `origin/main` `7fd7cee`
- Status: settled awaiting merge; only the fix branch is pushed. No production
  `backends.json` / `sched.json` / codeg spec was read or written, and the
  `-backend colab` pin was **not** flipped.

**Real-machine status: `UNKNOWN`.** This lease has no `unicom-win` host, no
production `~/.config/bridge`, no codeg API/token and no `codeg-cli`. Nothing
below is a real unicom PASS; `UNKNOWN != PASS`.

## What landed

- `harness/unicom_accept.py`: read-only acceptance CLI. It checks, never writes:
  - `backends.json`: single unicom alias entry (canonical `unicom`; legacy
    `unicom-win` / `agent` are read-only aliases), **top-level** `allowed_roots`
    exactly `C:\work` + `C:\Windows\Temp`, entry-level roots rejected, loopback
    URL, resident/priority 200/session/exec/max_concurrent 4, `unicom.token`
    reference;
  - token file via `lstat` only (regular, 0600, 1..8192 bytes) and never opens it;
  - `sched.json`: no unicom alias in `routing.order` while pinned to colab;
  - custom-agent specs: exactly one `-backend`, no `-fallback`; probe spec must
    use a unicom alias, pi-remote must still be pinned to `colab`;
  - nginx site: `# codeg-ui-sdk-preflight-patch` + `sub_filter`;
  - relay `/v1/health` with a real HTTP GET: only `200` + `os=windows` +
    `ok != false` is PASS; unreachable is UNKNOWN, wrong OS is BLOCKED;
  - evidence file: rejects `fixture=1` / `--check-only` / preflight-only text
    and requires a real `TRUE-CANARY-PASS` marker.
- `tests/test_unicom_accept_20261223.py`: 15 unittest cases, including a real
  loopback HTTP relay server and CLI subprocess runs.
- Exit contract: `0` only when every check PASS (including real evidence),
  `2` on hard config errors, `3` for UNKNOWN. Default invocation is UNKNOWN.

## Alignment gap list

| # | Gap | Bridge side | colab-lab side | Impact | Suggested next step |
| --- | --- | --- | --- | --- | --- |
| 1 | Real dispatch / transcript growth / serve.log | `deploy/canary/unicom-canary/true-canary.mjs` | no dispatcher | real canary remains UNKNOWN | run the bridge runbook on the control plane |
| 2 | codeg API `installed_version` + nginx bypass | `codeg-api.mjs`, `preflight-unpin.mjs` | nginx text check only; no codeg client/token | installed_version UNKNOWN | vendor a read-only codeg client or keep this in bridge |
| 3 | `-backend colab` pin lives in codeg DB/spec | `preflight-unpin.mjs` + runbook | reads spec files only; never calls codeg API | unpin not attempted (correct) | bridge owns any flip; colab-lab only detects |
| 4 | Backend canonicalization (`agent`/`unicom-win` -> `unicom`) | `internal/backendname` | accepts aliases, does not canonicalize/write | alias identity UNKNOWN, never silently rewritten | share the alias table or a fixture contract |
| 5 | Relay member raw names | `internal/bridgedb/relay_agents.go` | only `/v1/health` | member identity not verified | read relay-status/agents when available |
| 6 | Production config absent in this lease | control plane has it | no `~/.config/bridge` here | every file check UNKNOWN unless operator passes paths | run with explicit paths on the control plane |
| 7 | Token validity | only `lstat` by design | only `lstat` by design | cannot prove the token works | real dispatch is the only proof |
| 8 | Windows-native behavior | real `unicom-win` host | this lease is Linux | `os=windows` only observable via relay health | real host required |
| 9 | Cross-repo schema duplication | `backends-validate.mjs` | `harness/unicom_accept.py` | drift risk between two validators | see New issues |

## Tests and raw rc (desensitized)

| Command | Raw rc | Result |
| --- | --- | --- |
| `python3 -m pytest -q tests/test_unicom_accept_20261223.py` | 0 | 15 passed |
| `python3 -m py_compile harness/unicom_accept.py tests/test_unicom_accept_20261223.py` | 0 | syntax OK |
| `python3 harness/unicom_accept.py` | 3 | `UNICOM-ACCEPTANCE-UNKNOWN ... real_canary=UNKNOWN` |
| `python3 harness/unicom_accept.py --relay-health-url http://127.0.0.1:19024/v1/health --timeout-s 2` | 3 | `relay.health UNKNOWN unreachable: URLError` |

## Smoke section

| Module | Exact command | Desensitized raw result |
| --- | --- | --- |
| `unicom_accept` CLI (default) | `python3 harness/unicom_accept.py` | raw `rc=3`; last line `UNICOM-ACCEPTANCE-UNKNOWN checks=backends.file,token.file,sched.routing,spec.probe,spec.remote-pin,nginx.patch,relay.health,canary.evidence real_canary=UNKNOWN` |
| `unicom_accept` real HTTP server | `python3 -m pytest -q tests/test_unicom_accept_20261223.py -k "relay_windows_pass_linux_blocked or relay_unreachable_unknown"` | raw `rc=0`; `2 passed`; real `ThreadingHTTPServer` on loopback returns `os=windows` (PASS) and `os=linux` (BLOCKED), plus connection-refused (UNKNOWN) |
| `unicom_accept` full PASS gate | `python3 -m pytest -q tests/test_unicom_accept_20261223.py -k "cli_pass_only or cli_all_config or cli_no_args"` | raw `rc=0`; `3 passed`; proves PASS requires real-marker evidence, while valid config + `os=windows` relay without evidence stays `rc=3` UNKNOWN |
| `bridge` CLI present | `bridge version` | raw `rc=0`; `bridge 4c29f40` (no unicom config in this lease) |

No real unicom-win execution was possible; the smoke is fixture/loopback backed
and explicitly not a real-machine PASS.

## Registry surface list

- registry: **none** - no backend identity is added or changed; the checker only
  reads the canonical `unicom` name and its read-only aliases.
- env: **none** - no new environment variables; only optional CLI flags.
- dual-write surface: **none** - the checker is read-only and writes no config.
- conflict surface: **none** - alias conflicts are reported BLOCKED, never
  resolved or renamed.
- schema: **none owned by colab-lab** - it consumes the existing bridge
  `backends.json` / `sched.json` / custom-agent spec shapes without changing
  them.

Reason: this lane is a read-only acceptance script plus tests and a report.

## New issues

1. **Cross-repo validator duplication / drift risk.** The unicom canary schema
   knowledge now exists both in bridge (`backends-validate.mjs`,
   `preflight-unpin.mjs`) and here (`harness/unicom_accept.py`). Evidence: both
   encode top-level `allowed_roots`, alias names and the no-fallback rule.
   Impact: one side can accept what the other rejects. Suggestion: move the
   shared validator to bridge or pin a shared fixture contract.
2. **Lane/repo capability mismatch.** The unicom canary package is in
   `stickland1101/bridge`, while this session's credential lease is
   `lease-cred-colab-lab-20261216`; `git ls-remote` / push dry-run to the bridge
   broker returned raw `403`. Impact: bridge-side acceptance cannot be pushed
   from this lane, so the read-only part was landed in colab-lab instead.
   Suggestion: route unicom canary lanes to a bridge capability.
3. **No real unicom host in this lease.** Evidence: relay health unreachable and
   no production config/codeg token. Impact: real-machine PASS remains UNKNOWN;
   no pin flip is justified. Suggestion: run the bridge runbook on the control
   plane with the real host.
