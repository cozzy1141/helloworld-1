# unicom dynamic routing shadow scoring (2026-12-23)

- Lane: `fix/unicom-routing-shadow-20261223`
- Marker: `UNICOM-ROUTING-SHADOW-DONE`
- Repo: `stickland1101/colab-lab`
- Isolated clone: `/work/colab-unicomshadow-20261223-205902-117520`
  (unique suffix; session tmp `/tmp/unicomshadow-20261223-205902-117520`)
- Base: `origin/fix/unicom-true-canary-successor-20261223` (`076c607`,
  settled awaiting merge) on top of `origin/main` `7fd7cee`
- Checkpoint: `79f57aa` (`feat(routing): measured-input shadow candidate scoring`)
- Status: settled awaiting merge; only the fix branch is pushed. No production
  `backends.json` / `sched.json` / custom-agent spec was read or written, and the
  `-backend colab` pin was **not** flipped.

**Real-machine status: `UNKNOWN`.** This lease has no `unicom-win` host and no
production `~/.config/bridge`. The 8101 relay used by the smoke is a real
loopback HTTP server, not a Windows unicom host. `UNKNOWN != PASS`.

## Gate0 evidence

| Gate | Evidence | Verdict |
| --- | --- | --- |
| Lease host | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`; `/work` mounted | PASS |
| `/work/colab-lab` git repo | `git rev-parse --show-toplevel` -> `/work/colab-lab` | PASS |
| Remote via broker | `origin` -> `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| `insteadOf` rewrites | `url.https://code.stickland.top/...github/.insteadof` for `https://github.com/` and `git@github.com:`; same for `cnb.cool` | PASS |
| Disk | `df -h /work`: overlay 108G, 105G available (>= 20G) | PASS |

Hostname is `56674d5190d4` (12 hex). It is recorded but **not** used as sandbox
proof by itself; the lease env, workspace mount and broker remote are the
evidence. The isolated clone was made with
`git clone https://github.com/stickland1101/colab-lab.git <isolated>` while the
`insteadOf` rewrite was active. No credential value was printed or written to
the log/report.

## What landed

- `harness/routing_shadow.py`: dynamic shadow candidate scoring with measured
  inputs only.
  - Real local measurements: affinity CPU count, `/proc/meminfo`
    MemTotal/MemAvailable, cgroup memory limit-minus-usage (v2 and v1), load1,
    uptime; `os` from the platform.
  - Remote health: real HTTP GET of the candidate URL, 64KiB max body, only
    numeric fields (bool rejected) are merged. Missing fields stay `UNKNOWN`.
  - Score: resource + stability + capability + small config weights
    (`priority/1000`, `-0.05 * order_index`, `+0.35` for wanted) + at most
    `-0.10 * 3` for UNKNOWN fields. It never excludes a candidate.
  - `routing.order` is only a weight; ranking is by score, tie-break by input
    index. `est_mb` is recorded in the decision row but is **not** a divisor,
    cap, or admission rule (measured `mem_avail`/`mem_budget` only).
  - Appends real decision rows to a JSONL log (fsync, 0600) and atomically
    writes the shadow cutover exit (0600, `mode=shadow`, `applied=false`).
- `tests/test_routing_shadow_20261223.py`: 19 unittest cases (real local
  measurement, order-not-fixed, est-not-a-cap, budget-vs-host, UNKNOWN marking,
  stability penalties, lease unknown, tie-break, real loopback HTTP health,
  bool rejection, unreachable health, URL redaction, real log/shadow files,
  append behavior, CLI success/error).
- `tests/smoke_routing_shadow_20261223.py`: real smoke that binds
  `127.0.0.1:8101`, serves measured host fields, invokes the CLI as a
  subprocess, then reads back the JSONL and shadow JSON.

## Scoring semantics (shadow only)

`score = resource + stability + capability + priority_w + order_w + want_w + unknown_penalty`

- Resource: measured memory headroom (MiB/1024, saturated at 4), CPU
  (`min(3, cores) * 0.25`), load penalty `min(2, load1/cores)`, session idle
  ratio. No cap from `est_mb`.
- Stability: local/resident/leased source, draining and lease remaining,
  uptime, failures, cooldown, spawn success, real health status.
- Capability: OS reported/unknown, adapter path verified or a small downweight.
- Unknown fields are listed in the row and penalized; they are never treated as
  zero resources.

## Real decision-log row (smoke, desensitized)

Trace `SMOKE-ROUTING-SHADOW-8101`, `ts=2026-12-22T21:10:11Z`, two real rows
appended to `routing-shadow.jsonl`. Selected row, trimmed to the measured
fields (full row is in the log):

```json
{"candidate":"unicom-relay-8101","components":{"resource":4.0,"stability":3.9271,"capability":0.1,"priority":0.2,"order":-0.0,"want":0.35,"unknown_penalty":-0.0},"health":{"latency_ms":1045.82,"status":"online"},"inputs":{"cpu_cores":2,"mem_total_mb":12975,"mem_avail_mb":9195,"mem_budget_mb":0,"load1":28.736328125,"sessions":1,"max_sessions":4,"uptime_s":4515,"lease_remaining_s":7200,"spawn_success":0.8,"os":"windows"},"mode":"shadow","rank":1,"score":8.5771,"selected":true,"unknown":[]}
```

`mem_budget_mb=0` means the cgroup reported no limit, not "0 MB available".
The same run's local candidate measured `cpu_cores=2`, `mem_total_mb=12975`,
`mem_avail_mb=9137`, `load1=27.88`, and marked `slots,spawn_success` UNKNOWN.

Shadow cutover exit (`applied=false`):

```json
{"version":1,"mode":"shadow","applied":false,"event":"route.shadow.cutover","selected":"unicom-relay-8101","ranked":[{"rank":1,"candidate":"unicom-relay-8101","score":8.5771,"selected":true},{"rank":2,"candidate":"local","score":4.0275,"selected":false}],"cutover_exit":".../routing-cutover-shadow.json"}
```

## Tests and raw rc (desensitized)

| Command | Raw rc | Result |
| --- | --- | --- |
| `python3 -m pytest -q tests/test_routing_shadow_20261223.py` | 0 | 19 passed |
| `python3 -m pytest -q tests/test_unicom_accept_20261223.py tests/test_routing_shadow_20261223.py` | 0 | 34 passed |
| `python3 -m py_compile harness/routing_shadow.py tests/test_routing_shadow_20261223.py tests/smoke_routing_shadow_20261223.py` | 0 | syntax OK |
| `python3 harness/unicom_accept.py` | 3 | `UNICOM-ACCEPTANCE-UNKNOWN ... real_canary=UNKNOWN` (no config in lease; no fake PASS) |

## Smoke section

| Module | Exact command | Desensitized raw result |
| --- | --- | --- |
| `routing_shadow` + real 8101 relay | `TMPDIR=/tmp/unicomshadow-20261223-205902-117520 python3 tests/smoke_routing_shadow_20261223.py` | raw `rc=0`; `ROUTING-SHADOW-DONE selected=unicom-relay-8101 applied=false`; `SMOKE rows=2 selected=unicom-relay-8101 applied=False relay_health=online relay_cpu=2 relay_mem_avail=9195MB`; `SMOKE-ROUTING-SHADOW-PASS` |
| `routing_shadow` CLI (real local measurement) | `python3 harness/routing_shadow.py --candidates <(echo '[{"name":"local","kind":"local","adapter_fits":true}]') --decision-log ... --shadow-out ... --json` | raw `rc=0`; one real row with `cpu_cores=2 mem_avail_mb=9745 load1=16.31 uptime_s=4086 os=linux`; `unknown=[slots,spawn_success]`; shadow `applied=false` |
| `unicom_accept` (predecessor, unchanged) | `python3 harness/unicom_accept.py` | raw `rc=3`; `UNICOM-ACCEPTANCE-UNKNOWN checks=backends.file,token.file,sched.routing,spec.probe,spec.remote-pin,nginx.patch,relay.health,canary.evidence real_canary=UNKNOWN` |

The 8101 relay is a real HTTP server but a loopback stub; its `os=windows`
self-report is not evidence of a real Windows unicom host. No real unicom-win
execution was possible in this lease.

## Registry surface list

- registry: **none** - no backend/agent identity is added or changed; the CLI
  only reads a caller-provided candidate JSON.
- env: **none** - no new environment variable. `BRIDGE_TRACE_ID` is only read if
  already present; every other knob is a CLI flag.
- dual-write surface: **none to production** - the only writes are the shadow
  decision log JSONL and the shadow cutover exit JSON, both with
  `mode=shadow` / `applied=false`. Production routing/backends/spec are not
  dual-written.
- conflict surface: **none** - no alias is resolved, renamed or dropped; ties
  are broken by input index, never by a fixed routing order.
- schema: **new shadow-only schema owned here** - `route.decision` JSONL rows
  and `route.shadow.cutover` v1 (`version/mode/applied/selected/ranked/
  decision_log/cutover_exit/host_measured/notes`). No bridge `backends.json`,
  `sched.json` or custom-agent schema is changed.

Reason: this lane is a shadow decision module plus tests/smoke; it does not
register a runtime or write production config.

## New issues

1. **8101 relay not observed listening in this lease (new).** The task note
   says relay resident 1 is online, but `ss -ltn` shows no listener on 8101
   before/after the smoke (`no-listener-8101`). Evidence: the smoke had to bind
   its own loopback server on 8101. Impact: there is no live unicom relay to
   score here; the smoke proves the measurement/decision path, not the relay.
   Suggestion: run this lane where the resident relay is actually reachable,
   or provide its health URL in the candidate file.
2. **No real unicom-win host in this lease (carried).** No production bridge
   config, codeg token or Windows host; real dispatch/transcript growth remains
   unprovable. `UNKNOWN != PASS`; no pin flip is justified.
3. **Bridge-side changes are not pushable from this capability (carried).**
   `git ls-remote` to the bridge broker returned raw `403`; the reference
   dynamic scheduler is Go in `stickland1101/bridge`, so this lane lands the
   shadow semantics in colab-lab instead.
4. **Cross-repo scoring drift risk (new).** The Go `internal/sched/dynamic.go`
   weights and this Python port can diverge. Evidence: both encode the same
   component names and UNKNOWN penalty. Impact: shadow ranking may not match
   the real router. Suggestion: pin a shared fixture/expected-score table or
   move the scorer to one side.

Merge is required before this is complete; this settlement is
settled-awaiting-merge only.

UNICOM-ROUTING-SHADOW-DONE
