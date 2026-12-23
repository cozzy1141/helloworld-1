# Dash DB-read shadow (2026-12-21)

Status: shadow-only; legacy JSON + probe overview remains authoritative.
Branch: `fix/dash-db-read-shadow-20261221` (Wave A infrastructure: branch push
only, no beta merge / no traffic cutover).

## What is compared

The dashboard snapshot now computes the existing legacy overview and a
read-only unified-DB view from the same snapshot inputs:

- Legacy side: the existing `OverviewSummary` built from JSON + probes
  (`legacy_json_probe`).
- DB side: `bridge.db` dash collection rows (`backends`, `sessions`, `leases`,
  `events`) read through `bridgedb.OpenPassiveReadOnly` (`mode=ro&immutable=1`,
  no migrations, no registration, no `-wal`/`-shm` sidecar mutation).
- Output: `Snapshot.db_read_shadow` (also visible in `/api/state`,
  `/api/snapshot`). Per pool `colab`, `kaggle`, `local` (常驻) it compares:
  `components_total`, `components_online`, `sessions`, `live_sessions`.
- Per-source freshness is emitted for `components`, `leases`, `sessions`,
  `events` from `source_observations` with a 300s freshness window.

Missing DB/schema/watermark/metric is always `UNKNOWN` with a nil value for
that side. It is never coerced to `0`. An observed empty set
(`source_observations.row_count=0`) is a real observed zero and can `match`.
Legacy `sessions_status=no_data/error` is also treated as `UNKNOWN`.

## Traffic rule

`applied` stays `false` until the evidence gate below is green. The shadow only
logs one bounded line:

`dash: db-read-shadow applied=false status=<...> ...`

It does not mutate `out.Backends`, `out.Overview`, routing, `BRIDGE_DB_READ`,
or any authority flag.

### Cutover evidence wiring (2026-12-23)

The shadow report itself remains observe-only, but the explicit cutover gate
is now wired end-to-end for review and rollback evidence:

- `applied=true` requires **all three**: explicit `BRIDGE_DASH_DB_READ_ENABLE=1`
  (or `-dash-db-read-enable`), the review date `>= 2026-12-28` (overridable for
  tests/ops with `DASH_DB_READ_NOW_DATE=YYYY-MM-DD`; malformed dates fail
  closed), and a successfully persisted `0600` marker
  (`BRIDGE_DASH_DB_READ_MARKER` or `-dash-db-read-marker`, default
  `~/.local/state/bridge/dash-db-read-applied.json`). Any marker error keeps
  `applied=false`.
- Rollback (`BRIDGE_DASH_DB_READ_DISABLED=1`) wins, reports
  `applied=false (rollback_disabled)`, and clears the persisted applied flag.
  A missing marker is not created while `applied=false`; a malformed or
  group/world-readable existing marker fails closed and is left untouched.
- Optional `BRIDGE_DASH_DB_READ_SHADOW_LEDGER` / `-dash-db-read-shadow-ledger`
  appends one JSONL row per refresh (`ts`, `applied=false`, `read_only=true`,
  `status`, `pools`, `freshness`, `reported_at`) under an `flock` lock so the
  diff state can be replayed. Ledger rows are always recorded as
  `applied=false, read_only=true` even after cutover so the audit trail never
  borrows live authority.

### Evidence gate: applied is not the flag alone (2026-12-23 r4)

`applied=true` additionally requires a **green shadow report**, checked in the
same refresh that writes the marker:

- timer criterion: `freshness.status=ok` for every source (300s window);
  `stale`/`UNKNOWN` blocks with reason `timer_<status>`;
- diff criterion: all three pools (`colab`, `kaggle`, `local`) present and every
  metric `match`. A `diff` metric may survive only when it is **named**:
  `BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW="pool/metric[,pool/metric...]"` and the
  metric carries an attribution detail. `UNKNOWN`/missing metrics can never be
  named, and a named residual is never rewritten to zero - the report keeps
  `legacy`, `db`, `delta` and `detail` for each residual.
- Any non-green report clears the marker to `applied=false` with the blocking
  reason (`residual_<pool>/<metric>`, `timer_<status>`, `pool_missing_<pool>`).

Named residuals are an explicit operator decision, not a default: the
allowlist is empty unless set. Known unresolved residual: DB collection writes
every configured backend as `state=active` and does not ingest provider health,
so colab/kaggle `components_online` can over-count. The read side only knows a
health fact for backends present in `provider-status/<pool>.json`; for the rest
it keeps the numeric diff but attributes it in `detail`
(`db online unverified=N: no provider-status health fact, state=active is
config not health`). Old-caliber data (10 colab / 7 kaggle rows, provider status
only for 5 colab) reproduces `colab legacy=5 db=10` and `kaggle legacy=0 db=7`.
It must be fixed in the collector or explicitly named, never hidden.

### The read switch is marker-gated (two-phase)

`dashDBReadCutoverEnabled` requires the enable flag + review date + rollback
clear **and** the persisted marker with `applied=true`. A fresh process with the
enable flag therefore does one refresh against the real legacy overview: if the
evidence is green it writes the marker, and the *next* refresh switches the
read path. This keeps the first cutover decision non-circular (the shadow is
not comparing the DB with itself) and makes rollback immediate: clearing the
marker returns the read path to legacy.

After the marker is set, the cutover opens `bridgedb.OpenPassiveReadOnly`
(`mode=ro&immutable=1`, no migrations, no `-wal`/`-shm` sidecar mutation) and no
longer requires the `-legacy-sqlite-reads` opt-in. A missing/empty DB stays
`no_data`, never zero. The legacy live-WAL read remains available only through
the explicit `-legacy-sqlite-reads` compatibility flag.

## Exit conditions / observation window / legacy retirement

- Observation start: **2026-12-21**.
- Minimum observation: **7 days** (through **2026-12-28**).
- Exit criteria (also embedded in every report):
  1. For the observation window, `applied=false` remains true and shadow logs
     are recorded on every refresh (no cutover hidden in shadow).
  2. `colab`, `kaggle`, `local` all report `match` for the same-input compare,
     with no unexplained `diff` or `UNKNOWN`.
  3. All four DB collection sources are `ok` fresh (`<=300s`); missing/stale
     sources keep the report non-green.
  4. Any cutover requires a separate approved change that explicitly wires a
     read switch; this lane wires it behind the evidence gate + rollback and
     the persisted marker remains the authority.
- Review date: **2026-12-28**. If criteria are not met, delete the shadow read
  path on review rather than leaving it indefinitely.
- Legacy retirement (拆旧): after a green cutover and no regression, retire the
  legacy JSON+probe overview read path by **2027-01-04**. Until then both sides
  remain observable; the single source of truth for displayed traffic stays
  legacy.
