# Bridge + colab-lab unified state/log database design

Date: 2026-12-16
Task: `fix/bridge-unified-db-design-20261216`
Status: design + small prototype (`internal/bridgedb`)

## 0. Decision summary

1. **One SQLite database is the control-plane source of truth for mutable
   state and structured logs.** It uses `modernc.org/sqlite` (pure Go,
   `CGO_ENABLED=0`), WAL, `busy_timeout`, `_txlock=immediate`, and a single
   write connection per process. This builds directly on the already-merged
   lane-queue MVP (`internal/lanequeue`), so there is no new database engine
   or daemon dependency.
2. **Current state and history are separate.** `leases`, `provider_status`,
   `sessions`, `executors`, `relay_agents`, `lane_queue`, etc. hold the latest
   row. `lease_transitions`, `provider_status_history`, `events`,
   `metrics_samples`, `receipts`, and `lane_inbox` are append-only history.
   Retention/compaction never mutates a historical row in place.
3. **Keys are UUIDs, not hostnames or display names.** `instances.instance_id`,
   `sessions.session_id`, `leases.lease_id`, `events.event_id`, and the queue
   ticket IDs are UUIDs. Human-readable backend/executor/relay names are
   unique labels only. `source` (`bridge`, `colab-lab`, `kaggle`,
   `modelscope`, `external`) identifies the producer domain.
4. **colab-lab uses the shared schema, not a database per repository, and never
   mounts the bridge DB file.** There is one authoritative physical DB per
   control plane. colab-lab talks to it through the API. On an ephemeral
   Colab/Kaggle runtime it may keep a local SQLite DB with the same schema and
   an `outbox` as an offline buffer; that local DB is never authoritative and
   is never a file-share replacement.
5. **Credentials never enter this DB.** credbroker's keystore, master key,
   token hashes (`sha256(token)`), admin password hashes, enrollment-code
   hashes, and the MCP relay secret stay outside the unified DB. `cred_audit`
   stores capability metadata and decisions only; no token, token hash,
   password, key, or ciphertext columns exist.
6. **Every component starts standalone.** `Open` auto-creates the file,
   directory, schema, and instance row idempotently. A missing peer is empty
   state/degraded UI, never a startup error. A newer schema opens read-only in
   degraded mode. A corrupt/unwritable DB degrades the component instead of
   crash-looping it (writes fail explicitly with 503/backpressure).

The prototype in `internal/bridgedb` proves standalone initialization, all 29
tables, idempotent migration, newer-schema degradation, atomic concurrent lane
claims, lease lifecycle transitions, event dedupe/query, provider current vs
history separation, and metadata-only credential audit. See §6.

---

## 1. Inventory: state, logs, config, and secrets

Paths use `~/.local/state/bridge/` and `~/.config/bridge/` defaults; all have
environment/CLI overrides in the existing code. "Cadence" and "growth" are
derived from code defaults and call sites; production rates must be measured
during Phase 0 before setting hard retention quotas.

### 1.1 State and log files to migrate

| File (default path) | Class | Producer -> consumer | Cadence | Current bound / growth | Unified target |
|---|---|---|---|---|---|
| `lane-queue.db` | current + history | `bridge laneq serve`/CLI -> laneq, dash | per enqueue, tick, claim, complete, stale recovery; serve interval configurable (example 3s) | SQLite already; depth 26 default / 512 hard cap; TTL 45m; grant lease 2m; queue events currently unbounded | `lane_queue` + `events`; copy tickets/events; add retention |
| `sessions.jsonl` | current + history | shim, `acp-remote`, lifecycle paths -> dash, `bridge status`, snapshot | per START/ROUTE/CONNECT/RETRY/RESUME/DISCONNECT/FALLBACK/HEARTBEAT/PLACE/MIGRATE/END | 8 MiB file, trimmed to 4 MiB tail; high rewrite/churn | `sessions` (current) + `events` (history); heartbeat is an upsert/sample, not a row per tick |
| `dispatches.jsonl` | history | dispatch ledger, `acp-remote` -> `bridge dispatch show`, dash | per dispatch start/accepted/turn/receipt/unknown | 8 MiB then rename `.1`, one generation (16 MiB cap); append + flock | `dispatches` (current/latest per dispatch) + `events` (append-only detail) |
| `receipts.jsonl` | immutable history | dispatch receipt path -> dispatch show, dash | per accepted/final receipt; monthly archive | monthly `receipts-YYYY-MM.jsonl`, keep 90 days; transcript body is not copied | `receipts` (path/hash metadata only); 90-day retention |
| `tasks.jsonl` | current + history | task logger -> `bridge tasks`, dash, snapshot | start/end per trace | 8 MiB + `.1`, one generation | `tasks` (current) + `events` (history); terminal 30d |
| `executor-events.jsonl` | history | `execstate` reporter -> sched/dash/snapshot | executor start/dead/heartbeat-related events | 1 MiB, keep last 200 lines; authoritative copy in state dir, optional mirror in config dir | `events` (`kind=executor.*`); mirror removed after cutover |
| `executor-dead.json` | current | `execstate` -> sched/router | on death/recovery | one row per dead executor; stale after 30m | `executors` (`dead_at`, `state=dead`) + `events` |
| `executors.json` | current registry | executor apply/onboard/prune -> router, dash | apply/onboard/prune | small, grows with executors; pruned by `PruneState` | `executors` |
| `exec-queue.json` | current queue | `bridge exec`/shim/taskqueue -> shim, dash | waiter add/remove/poll | small but no retention; waiters can accumulate if consumers stop | `lane_queue` with `queue_kind='exec'` and `events`; same claim/expiry semantics |
| `leases.json` | current state | sched Manager -> shim, dash, snapshot | lease create/update/expire/reap | whole file rewritten under flock; bounded by active leases | `leases` (current) + `lease_transitions` (history); source `bridge` |
| `colab-lease.json`, `kaggle-lease.json`, `modelscope-lease.json` | current authoritative state | colab-lab/admin/controller -> sched, relay, dash | admin/rotation changes; probe/health updates | small atomic-replace files; `degraded` is an intermediate probe-failure state; no tokens | `leases` + `lease_transitions`; provider health into `provider_status`; source per platform |
| `colab-control.json` | control state | admin/UI -> sched/relay | manual drain/resume | tiny | `runtime_state(namespace='colab-control')` + `events`; active drain also reflected in `leases.state=draining` |
| `colab-health.json` | current health/cooldown | colab scheduler -> sched | per failed probe/cooldown change | tiny; cooldown `failure_cooldown_s * 2^(n-threshold)` capped at 1h | `provider_status` (`state=degraded`, reason/payload) + `runtime_state(namespace='colab-health')` + events |
| `colab-inflight.json` | ephemeral reservations | sched capacity -> sched | per reserve/release/expiry; TTL 60s | small, high churn; expired entries lazily filtered | `runtime_state(namespace='inflight')` with `expires_at`, or `lease_queue` reservation state; sweep by expiry |
| `sched-admission.json` | state (token buckets) | sched plateau/admission -> sched | per admission decision | small, high churn, flock read-modify-write | `runtime_state(namespace='admission')` updated in a `BEGIN IMMEDIATE` tx |
| `reap-state.json`, `reap.log` | state + log | sched reaper -> operators/dash | per reap tick | state small; log can grow without a rotation owner | `runtime_state(namespace='reap')` + `events` (`kind=reap.*`) with retention |
| `affinity.json` | current state | shim/sched -> shim/sched | per session route/resume | grows with session keys; no strong retention in current code | `affinity` (current; 90d idle prune); `resume_token` is excluded from DB |
| `placement.json` | mutable policy state | dash UI -> shim | on drag/drop edit | tiny, grows with pinned sessions/cwds | `placement_pins`; declarative policy files remain config |
| `lease-params.json` | derived metrics | dash writer every 30s -> dash/snapshot | 30s atomic rewrite | derived from leases/sessions; no independent truth | no dedicated table; compute from `leases`/`sessions`/`metrics_samples` or cache as `dash_snapshots` |
| `dash-history.jsonl` | history/metrics | dash -> dash | each refresh interval (default 10s) | max 4 MiB, rewrites all retained points; 90 points/backend | `metrics_samples` (raw + rollups) / `dash_snapshots`; retention + downsampling |
| `devices.json` (device state) | UI state | dash -> dash | hide/show actions | tiny | `runtime_state(namespace='dash-devices')` |
| `provider-status/*.json` | current + history | colab-lab/provider publisher/rotation -> dash, relay, snapshot | publisher cadence (typically 30-60s) plus dash probe tiers 5/15/30s | **known sprawl: hundreds of same-name history files**; no retention in beta (retention only in unmerged `04be934`) | `provider_status` (current) + `provider_status_history` (24h) + `events` (state changes) |
| `rotation.json` | current controller state | colab-lab rotation controller -> bridge operators/lease logic | per rotation decision/probe | overwritten atomically; can include samples/budgets | `runtime_state(namespace='rotation')` + `leases`/`provider_status` + events |
| `relay-status.json` | current state | relay process -> dash/snapshot | register/health/status updates | small atomic file; status is display-only and write failures do not stop relay | `relay_groups` + `relay_agents` (+ `events` for reject/state changes) |
| `relay-control.json` | control state | dash/CLI -> relay | manual group enable/drain | small; stale entries pruned by age/live view | `relay_groups.control_state` + `runtime_state(namespace='relay-control')` + events |
| `lane-inbox/<lane>/<seq>-<kind>-<ts>.json` | history/notification | lane writers -> keeper/readers | per lane lifecycle event | one file per event; unbounded lanes/files; summary hard limit 4000 chars (recommended <=400) | `lane_inbox` keyed `(lane_id, seq)` with dedupe; 30d after read / 90d unread |
| `agent-ops.jsonl` + `agent-status.json` | intent queue + derived status | dash -> `bridge agent reconcile` cron; status -> dash | per UI action; reconcile every minute | append-only JSONL, no retention in current code | `agent_ops` (pending/done/failed) + `events`; status derived from `agent_ops`/`executors` |
| `audit.jsonl` (admin auth) | history | dash admin auth -> admin audit | per login/admin action | append-only; no central rotation owner | `events` with `kind=admin.*` and sanitized fields; retention 180d |
| `credbroker` audit `audit.jsonl` | history | credbroker -> `cred doctor`/admin audit | per capability issue/use/revoke/decision | append-only; already sanitized with `Sanitize` | `cred_audit` metadata only; 180d; never token/hash/secret |
| `colab-proxy-status.json` | current state | colab_proxy -> dash | periodic status publish | small | `provider_status` or `runtime_state(namespace='colab-proxy')` |
| `memmon/queue_state.json` | current state | external memmon -> dash | periodic | small | `lane_queue(queue_kind='exec')` / `runtime_state`; dash reads API |

### 1.2 Config files (stay declarative, not mutable state)

These are human-reviewed/GitOps inputs, not event/state logs. They stay files
in this design (loaded through one config loader/API, never written by the DB):

- `backends.json` (backend definitions; runtime health/registry goes to `backends`/`executors`)
- `sched.json` (scheduling policy/mode; runtime decisions/state go to DB)
- `executors/*.json` (executor policy manifests; applied runtime state goes to `executors`)
- `logsources.json` (dashboard log path config)
- embedded artifact manifests (`colab.json`, `agents.json`) and content-addressed artifact cache (`<cache>/sha256/...`) — binaries/cache, not state/log.

A later config-revision audit table may snapshot hashes/metadata, but config
authority remains files so a bad DB cannot change deployment policy silently.

### 1.3 Secrets / auth boundary (never in the unified DB)

| File/material | Reason | Rule |
|---|---|---|
| credbroker keystore (`keys.json`/master key) and token hashes | Credential issuance and verification | Stays in credbroker 0600 keystore; DB only gets `cred_audit` metadata. API never returns token/hash. |
| `admins.json` | Password hashes/salts and roles | Stays auth file/keystore; admin actions go to `events` without hashes/salts. |
| `enroll-codes.json` | One-time enrollment code hashes | Stays auth boundary; not migrated. |
| `mcp-relay.secret` | Shared relay authentication secret | Stays secret file/env; never DB/event payload. |
| lane claim token | Short-lived bearer for claim heartbeat/complete | Only `sha256(token)` is stored (`lane_queue.claim_token_hash`); raw token returned once to claimer. |
| tokens in env (`BRIDGE_LANE_DISPATCH_TOKEN`, relay auth, etc.) | Process credentials | Never persisted or logged; DB stores capability/instance IDs only. |

`events.payload_json` and `cred_audit.metadata_json` are allowlisted structured
metadata, bounded in size, and sanitized at the API edge with the same rules as
`internal/credbroker/audit.go` (`Sanitize`) plus URL-userinfo and token-pattern
scrubbing. Prompts/transcripts are referenced by path/hash, not copied.

---

## 2. Database design

### 2.1 Physical layout and SQLite settings

- Default file: `BRIDGE_DB` or `<BRIDGE_STATE_DIR>/bridge.db`, otherwise
  `~/.local/state/bridge/bridge.db` (container state volume: `/var/lib/bridge/bridge.db`).
  Directory `0700`, DB/WAL/SHM `0600`.
- Driver: `modernc.org/sqlite` (same as `internal/lanequeue`, pure Go).
- Per connection: `journal_mode(WAL)`, `synchronous(NORMAL)`,
  `foreign_keys(1)`, `busy_timeout(5000)` (readers 2000),
  `_txlock=immediate`, `cache_size(-4096)` (4 MiB), `mmap_size(0)` so the DB is
  not counted as mapped RSS, `temp_store=FILE` for large sorts.
- Writer policy: one `*sql.DB` write handle with `SetMaxOpenConns(1)` per
  process. Mutations use `BEGIN IMMEDIATE`, so depth checks, claims, lease
  transitions, and current/history writes are serialized across processes.
- WAL maintenance: `wal_autocheckpoint=512` (~2 MiB at 4 KiB pages),
  `journal_size_limit=64 MiB`; periodic `PRAGMA wal_checkpoint(TRUNCATE)` under
  the maintenance lock only when the WAL is idle/large.
- Disk guard: `PRAGMA max_page_count=131072` (~512 MiB at 4 KiB pages) so a
  retention bug cannot fill the control-plane disk. On `SQLITE_FULL`, writes
  return explicit retryable/backpressure errors; retention runs before failing.
- Schema changes are forward-only migrations in `schema_migrations`, applied in
  one `BEGIN IMMEDIATE` transaction with checksums. A checksum mismatch refuses
  to start writable; a newer schema opens read-only degraded.

### 2.2 Key and state/history model

- **Identity:** every process start gets an `instances.instance_id` UUID
  (`source`, `role`, `hostname` are attributes, never keys). `session_id`,
  `lease_id`, `ticket_id`, `request_id`, `event_id`, `op_id` are UUIDs/opaque
  IDs. Backends/relay groups have UUID primary keys plus unique names; changing
  a display name does not break history.
- **Current state tables:** `instances`, `backends`, `executors`,
  `relay_groups`, `relay_agents`, `lanes`, `sessions`, `lane_queue`,
  `lease_queue`, `leases`, `provider_status`, `affinity`, `placement_pins`,
  `tasks`, `dispatches`, `agent_ops`, `runtime_state`, `outbox`,
  `advisory_locks`.
- **Append-only/history tables:** `events`, `lease_transitions`,
  `provider_status_history`, `receipts`, `lane_inbox`, `cred_audit`,
  `metrics_samples`, `dash_snapshots`.
- **Lease lifecycle:** `requested -> starting -> active -> draining -> stopped`
  with `lost` reachable from `requested/starting/active/draining`, and `lost ->
  stopped`. Each transition writes `leases` current state + one
  `lease_transitions` row in the same transaction, including timestamp and
  reason. `requested/starting/active` do not require a reason; `draining`,
  `lost`, and `stopped` do.
- **Provider current vs history:** `provider_status` has one row per
  `(source, provider, backend)` and is overwritten. Every update appends
  `provider_status_history` (24h retention). State changes also go to `events`.
- **Queues:** `lane_queue` supports `queue_kind='lane'` and `'exec'`; the
  partial index on `(priority DESC, enqueued_at ASC)` only covers `queued`, so
  terminal history does not slow claims. `lease_queue` holds demand before a
  lease exists; `leases` holds concrete lifecycle instances.
- **Source column:** every cross-domain table carries `source` (and usually
  `instance_id`). Unique keys are scoped where appropriate (provider status is
  `(source, provider, backend)`; metrics include source/subject).
- **JSON columns:** structured payloads (`payload_json`, `metadata_json`,
  `labels_json`) remain valid JSON for flexible metadata, but they are DB rows
  accessed through the API, bounded in size, and never the source of truth for
  lifecycle/queue state. This is "stop storing ad-hoc JSON files", not "never
  store a JSON-valued metadata field".

### 2.3 Retention, rotation, and compaction

Retention is enforced by one maintenance loop holding
`advisory_locks(lock_name='maintenance')` (or the single writer service), in
small batches (e.g. 5000 rows per tx) to avoid long write locks.

| Table | Retention / action |
|---|---|
| `events` | 30d hot for info/debug; 90d for warn/error/critical; batch delete by `occurred_at`; optional cold export before delete. |
| `lane_queue` | active rows keep; terminal rows 14d (`unknown` 30d for manual audit); expired queued rows transition to `expired` first. |
| `lease_queue` | terminal rows 7d; queued demand kept until expiry/cancel. |
| `leases` | stopped rows 90d; active rows keep. `lease_transitions` 180d. |
| `provider_status` | current rows keep (overwrite). |
| `provider_status_history` | 24h raw; downsample/rollup into `metrics_samples` before delete if needed. |
| `sessions` | ended/lost rows 30d; active rows keep. |
| `tasks` | terminal rows 30d. |
| `dispatches` | terminal rows 30d. `receipts` 90d (matches current receipt retention). |
| `lane_inbox` | 30d after read; unread 90d; dedupe keys prevent replay. |
| `agent_ops` | done/failed rows 30d. |
| `cred_audit` | 180d metadata; append-only until retention. |
| `metrics_samples` | raw 10s/30s samples 7d; 5m rollups 30d; 1h rollups 365d. Rollup job aggregates then deletes raw. |
| `dash_snapshots` | 7d or newest 1000 snapshots (whichever is smaller). |
| `outbox` | delivered rows 7d; pending kept with backoff. |
| `idempotency_keys` | delete where `expires_at < now` (default 24h). |
| `instances` | stopped rows 30d; active rows keep. |
| `backends`/`executors`/`relay_groups`/`relay_agents` | current rows keep; dead/offline rows 30d after last_seen. |
| `runtime_state` | delete expired rows; non-expiring keys are overwritten by namespace. |
| `affinity` | idle >90d pruned. |
| `placement_pins` | no time retention; edited/deleted by UI. |
| `advisory_locks` | delete expired locks on acquisition. |

Compaction: SQLite reuses freed pages. Run `PRAGMA optimize` after large
deletions, `PRAGMA incremental_vacuum` in bounded steps only when configured
with incremental auto-vacuum, and avoid full `VACUUM` in the request path.
WAL checkpoints run under the same maintenance lock. Retention metrics
(rows/files deleted, DB bytes, WAL bytes, oldest row) go to `metrics_samples`
and the snapshot.

### 2.4 Memory and disk budget on the 1.8 GB control plane

Budget target for the DB layer:

- **RSS:** <= 32 MiB typical, hard target <= 64 MiB. 4 MiB page cache per active
  connection; at most 2-4 active connections (writer + API readers), so cache
  <= 16 MiB. `mmap_size=0`; Go/SQLite overhead remains small.
- **Disk:** main DB <= 300 MiB typical, hard cap 512 MiB via
  `max_page_count`; WAL <= 64 MiB; SHM small (< 8 MiB). Keep > 20 GiB free on
  the volume as a deployment gate (matches the task safety rule).
- **Workload estimate:**
  - 100 lanes/day × 20 events × ~300 B = 0.6 MiB/day; 30d ≈ 18 MiB (10× burst ≈ 180 MiB, covered by cap).
  - 20 backends × 2880 provider updates/day @30s × ~200 B ≈ 11.5 MiB/day; 24h ≈ 12 MiB.
  - metrics @10s × 20 backends ≈ 173k samples/day × ~80 B ≈ 13.8 MiB/day; raw 7d ≈ 97 MiB; 5m rollups 30d ≈ 18 MiB.
  - queues/tickets/leases/sessions are small (< 50 MiB at these rates).
  - Expected steady state: 150-250 MiB DB + <= 64 MiB WAL, well inside the 1.8 GB control plane's memory/disk envelope.
- Retention must run before the cap is hit; when DB is full, non-critical
  writes (metrics/provider history) are dropped/aggregated first, while queue
  and lease state get priority.

### 2.5 Multi-container writer model

SQLite WAL is safe across processes **on the same host and local block
filesystem** (bind mount/named volume). It is **not** safe over NFS/SMB or
across hosts. Therefore:

1. **Preferred production mode (`BRIDGE_DB_MODE=service`):** one control-plane
   writer service owns the DB file and exposes the API on a unix socket
   (`/run/bridge/bridge.sock` or `$XDG_RUNTIME_DIR/bridge/bridge.sock`, mode
   `0660`, group `bridge`). dash, relay, laneq, colab-lab, and sidecars talk to
   that API. Only the writer service runs retention, rollups, and migrations.
2. **Embedded/standalone mode (`embedded` or `auto` fallback):** when the
   socket is absent, a component opens the DB directly. Multiple containers on
   the same local volume can still write safely because every writer uses one
   connection, `BEGIN IMMEDIATE`, `busy_timeout`, and short transactions.
   SQLite's file locks serialize writers. This is the fallback that guarantees
   "any component alone starts clean".
3. **Maintenance leader election:** schema migrations and retention take an
   `advisory_locks` row (with expiry/heartbeat) plus the SQLite write lock.
   Only the leader deletes/rolls up; if it dies, the lock expires and another
   writer takes over. Migrations additionally re-check `schema_migrations`
   inside `BEGIN IMMEDIATE` (implemented in `Open`).
4. **Read-only/local readers:** a same-host dash may open a read-only connection
   only on a local volume where `-shm` remains accessible; remote or
   cross-container readers should use the API by default to avoid WAL/SHM
   permission surprises.
5. **Backpressure:** if `busy_timeout` expires, API returns 503 with
   `Retry-After`; queue/lease callers retry with jitter. No busy spin.

---

## 3. Unified API

### 3.1 Go package interface

The storage package exposes domain methods (implemented core in the prototype;
remaining methods follow the same transaction/idempotency rules):

```go
package bridgedb

type API interface {
    Health(ctx context.Context) Health

    // Identity / registry
    HeartbeatInstance(ctx context.Context, state string) error
    PutBackend(ctx context.Context, Backend) error
    PutExecutor(ctx context.Context, Executor) error
    PutRelayGroup(ctx context.Context, RelayGroup) error
    PutRelayAgent(ctx context.Context, RelayAgent) error

    // Lane queue
    EnqueueLane(ctx context.Context, LaneEnqueueInput) (LaneTicket, bool, error)
    ClaimLane(ctx context.Context, ownerInstanceID string, leaseTTL time.Duration) (LaneTicket, error)
    HeartbeatLane(ctx context.Context, ticketID, claimToken string, ttl time.Duration) error
    CompleteLane(ctx context.Context, ticketID, claimToken, state, lastError string) error
    QueryLaneQueue(ctx context.Context, LaneQueueQuery) ([]LaneTicket, error)

    // Lease demand + lifecycle
    RequestLease(ctx context.Context, LeaseRequestInput) (LeaseRequest, error)
    CreateLease(ctx context.Context, LeaseInput) (Lease, error)
    TransitionLease(ctx context.Context, leaseID, toState, reason, actorInstanceID string) (Lease, error)
    HeartbeatLease(ctx context.Context, leaseID string, expiresAt int64) error
    QueryLeases(ctx context.Context, LeaseQuery) ([]Lease, error)

    // Logs / current status / metrics
    AppendEvent(ctx context.Context, EventInput) (Event, error)
    QueryEvents(ctx context.Context, EventQuery) ([]Event, error)
    UpsertProviderStatus(ctx context.Context, ProviderStatusInput) (ProviderStatus, error)
    ListProviderStatus(ctx context.Context, source string) ([]ProviderStatus, error)
    PutSession(ctx context.Context, Session) error
    PutTask(ctx context.Context, Task) error
    PutDispatch(ctx context.Context, Dispatch) error
    AppendReceipt(ctx context.Context, Receipt) error
    AppendInbox(ctx context.Context, InboxEvent) error
    AppendAgentOp(ctx context.Context, AgentOp) error
    PutRuntimeState(ctx context.Context, RuntimeState) error
    AppendMetrics(ctx context.Context, []MetricSample) error
    QueryMetrics(ctx context.Context, MetricQuery) ([]MetricSample, error)
    AppendCredAudit(ctx context.Context, CredAuditInput) error
    Snapshot(ctx context.Context, sinceRev string) (Snapshot, error)
}
```

Domain-specific stores may wrap this (`Queue`, `Leases`, `Events`, `Registry`,
`Metrics`), but they share the same DB, schema version, and auth boundary.

### 3.2 HTTP / unix-socket endpoints

Transport: unix socket by default; optional loopback HTTP behind a TLS proxy.
All timestamps are integer Unix milliseconds UTC; all IDs are UUIDs/opaque
strings; unknown response fields must be ignored by clients.

| Method + path | Purpose |
|---|---|
| `GET /v1/healthz` | Liveness + degraded reasons (200 even when degraded). |
| `GET /v1/meta` | `schema_version`, `min_reader`, feature flags, limits, build version. |
| `GET /v1/snapshot?since=rev` | Keeper/dash composite snapshot from DB (no file reads, no secrets). |
| `POST /v1/lane-queue/tickets` | Enqueue ticket; `Idempotency-Key`/`dispatch_id` dedupe. |
| `POST /v1/lane-queue/claim` | Atomic claim (priority/not_before/expiry). |
| `POST /v1/lane-queue/{ticket_id}/heartbeat` | Extend claim lease using raw claim token. |
| `POST /v1/lane-queue/{ticket_id}/complete` | Terminal state `completed/failed/cancelled`. |
| `GET /v1/lane-queue?state=&after=&limit=` | Queue list/stats. |
| `POST /v1/lease-requests` | Queue lease demand (colab/kaggle/modelscope). |
| `GET /v1/lease-queue?state=&kind=` | List lease demand. |
| `POST /v1/leases` | Create lease in `requested` state. |
| `POST /v1/leases/{lease_id}/transition` | Validated lifecycle transition + history row. |
| `POST /v1/leases/{lease_id}/heartbeat` | Extend/record lease heartbeat. |
| `GET /v1/leases?state=&kind=&source=&backend=` | Current leases. |
| `POST /v1/events` | Batch append; per-event `dedupe_key` or `Idempotency-Key`. |
| `GET /v1/events?after_seq=&source=&level=&trace=&since=&until=&limit=` | Append-only history query. |
| `PUT /v1/provider-status/{provider}/{backend}` | Upsert current + append history. |
| `GET /v1/provider-status?source=` | Current provider statuses. |
| `PUT /v1/instances/{instance_id}` / `POST .../heartbeat` | Instance registry/heartbeat. |
| `PUT /v1/backends/{backend_id}`, `PUT /v1/executors/{executor_id}` | Registry current state. |
| `PUT /v1/relay-groups/{id}`, `PUT /v1/relay-agents/{id}` | Relay current state. |
| `PUT /v1/sessions/{session_id}`, `PUT /v1/tasks/{trace_id}`, `PUT /v1/dispatches/{dispatch_id}` | Current rows (history via events). |
| `POST /v1/receipts`, `POST /v1/lane-inbox`, `POST /v1/agent-ops` | Append/immutable domain rows. |
| `POST /v1/metrics/batch`, `GET /v1/metrics?subject=&metric=&from=&to=&step=` | Metrics ingest/query with rollups. |
| `POST /v1/cred-audit`, `GET /v1/cred-audit?trace=&lane=&since=` | Metadata-only credential audit (write restricted to credbroker identity). |
| `POST /v1/maintenance/retention` | Admin-only; run retention/rollup under maintenance lock. |

Error model: `{"error":{"code":"...","message":"...","retryable":true}}`
with 400 validation, 401/403 auth, 404 not found, 409 state conflict,
429/503 backpressure. Queue/lease calls return explicit `state` and never
invent a retry for `unknown`.

### 3.3 Versioning and auth boundary

- URL version `/v1`; additive fields only within a version. Breaking changes
  use `/v2`. `schema_version` is independent from API version;
  `/v1/meta` advertises both. A binary that sees a newer schema opens
  read-only/degraded rather than writing incompatible data.
- Auth: unix socket `0660` + `SO_PEERCRED` uid/gid check; optional mTLS or
  signed bearer tokens on TCP (loopback/TLS only, never exposed publicly).
  Tokens live in env/secret files, never in DB.
- Scopes: `queue:write`, `leases:write`, `events:write`, `status:write`,
  `registry:write`, `metrics:write`, `read`, `admin`, `cred-audit:write`.
  A token is bound to `source` and `instance_id`; a colab-lab token cannot
  write `source=bridge` rows or read secrets. `cred-audit:write` is exclusive
  to credbroker; `admin` is local-socket only.
- Idempotency: `Idempotency-Key` on POST stores `(scope,key,request_hash,
  response)` in `idempotency_keys` for 24h; replay with a different body is
  409. Domain-level keys (`dispatch_id`, event `dedupe_key`, lane-inbox
  `(lane_id,seq)`, receipt `dispatch_id`) also enforce uniqueness.
- Redaction: the API rejects/redacts token patterns, Authorization headers,
  URL userinfo, and oversized payloads before persistence. No endpoint returns
  a credential or token hash.

### 3.4 colab-lab: shared schema, not a DB per repository

Decision: **shared logical schema with `source` + `instance_id`; one
authoritative physical DB per control plane; colab-lab writes through the API,
not a file share.**

Rationale:

- A DB per repo duplicates schema/migrations and fragments lease/queue truth;
  cross-repo trace/lease queries and global expiry/rotation rules become
  impossible to enforce consistently.
- Sharing the *same physical file* with ephemeral Colab/Kaggle runtimes is
  unsafe (different hosts/network filesystems, WAL/SHM and locking
  assumptions). colab-lab must not mount the bridge state volume.
- On an ephemeral runtime, colab-lab may open a **local** SQLite DB with the
  same schema subset and `outbox` table. It starts clean with no bridge, records
  its lease/provider/event writes locally, and replays them through the API
  when connectivity returns. The control-plane DB remains authoritative;
  conflict resolution uses `source`/`instance_id`, lease generation/expiry,
  and event dedupe keys. If colab-lab runs fully standalone (no bridge at all),
  its local DB still uses the same schema and source, so migration later is an
  export/outbox replay, not a format change.

---

## 4. Standalone deployment without startup errors

### 4.1 Startup contract

`Open(ctx, Options)` is idempotent and self-sufficient:

1. Resolve path (`BRIDGE_DB` > `BRIDGE_STATE_DIR/bridge.db` > home state path >
   `/tmp/bridge-state/bridge.db`), `MkdirAll(0700)`, create DB/WAL/SHM (`0600`).
2. Open with WAL/busy_timeout/foreign_keys and one connection.
3. `CREATE TABLE IF NOT EXISTS schema_migrations`; read max version.
4. `BEGIN IMMEDIATE`; re-check version under the write lock; verify applied
   migration checksums; apply pending migrations transactionally; insert rows.
5. Register a new `instances` row (UUID, source, role, version, pid, hostname).
6. If the DB schema is newer than this binary: close writable, open read-only,
   report `Health{status:"degraded", degraded_reason:"schema_newer"}`; writes
   return explicit 503, process stays alive.
7. On corrupt/unwritable storage: do not delete data silently. Start in
   degraded mode (empty/read-only/memory for non-critical UI), surface the
   error in health/events, and let the component serve empty/degraded state.
   Quarantine/recreate only with an explicit operator flag and a backed-up
   file.

No component requires a peer table/row to exist. Missing queue/relay/leases/
provider rows are empty results, not errors.

### 4.2 Component-alone behavior

| Component alone | Startup | Read behavior | Write behavior |
|---|---|---|---|
| dash (no queue/relay/leases) | Auto-create/init DB, start HTTP | Empty cards/arrays, `200`, health degraded reason `empty:<domain>` optional | Admin/UI state only; no failure if peers absent |
| relay (no dash) | Auto-create/init DB, start relay | Reads own config/control; DB status upserts | Writes `relay_groups`/`relay_agents`/events; no dash dependency |
| colab-lab (no bridge/API) | Auto-create local DB + outbox; no network required | Local leases/provider status available | Writes local outbox/current state; replay when API returns |
| laneq (no dash/relay/dispatch endpoint) | Auto-create/init DB; CLI works | Queue list/stats | Enqueue/claim/complete work; dispatch remains fail-closed without endpoint/token |
| credbroker (no bridge) | Auto-create local DB/audit store | Keystore local | Audit write failure remains fail-closed for security; DB init itself is idempotent |
| keeper/snapshot (no daemon) | Read-only DB open or API; absent DB returns empty snapshot | Empty/degraded fields per source | None |

### 4.3 Feature flags and degraded modes

- `BRIDGE_DB` (path), `BRIDGE_DB_MODE=auto|service|embedded` (default `auto`),
  `BRIDGE_DB_SOCKET` (writer socket path).
- `BRIDGE_DB_ENABLE` comma list of domains (`queue,leases,events,provider,
  metrics,relay,cred,state`), default all. A disabled domain returns empty/
  degraded and hides its UI card instead of crashing.
- `BRIDGE_DB_WRITE=0` read-only mode; `BRIDGE_DB_REQUIRE_WRITER=1` for
  production readiness checks (still keeps liveness 200; readiness reports
  degraded).
- `BRIDGE_DB_DUAL_WRITE=1` during migration; legacy path overrides
  (`BRIDGE_LANE_QUEUE`, `BRIDGE_COLAB_LEASE`, etc.) keep precedence in Phase 1
  and are retired per domain in Phase 3.
- `BRIDGE_DB_RETENTION=off` for tests/maintenance windows; retention is on by
  default in writer/service mode.

---

## 5. Migration from JSON/JSONL

Principles: per-domain cutover behind flags, dual-write while baking, DB read
preferred with JSON read-compat, idempotent backfill, and a tested rollback
path. No big-bang migration; credential material never moves into DB.

### 5.1 Phases

**Phase 0 — Freeze contracts and measure (1-2 dev days)**

- Freeze JSON DTOs and file-to-table mapping; add `internal/bridgedb` schema +
  Open/init tests; measure actual file sizes/counts/rates in production.
- Add DB/feature flags default off; no runtime behavior change.
- Acceptance: `go test ./internal/bridgedb` PASS; all 29 tables present;
  standalone init for dash/relay/laneq/colab-lab/kaggle; no secret columns;
  newer schema degrades; design approved.

**Phase 1 — Shadow/dual-write + backfill (5-8 dev days)**

- Add writer/read adapters and `bridge db import` (dry-run first) with
  checkpoints. Import order: instances/backends -> lanes/sessions ->
  leases/transitions -> tasks/dispatches/receipts -> lane_queue ->
  lane_inbox/agent_ops -> events/provider_status/metrics/cred_audit.
- Legacy files remain authoritative. Every writer also writes DB (synchronous
  for cred audit; fail-open with metric for observability, fail-closed only
  for existing security invariants). Readers still read JSON.
- Backfill is idempotent (unique keys/dedupe), skips corrupt lines with
  counters, preserves timestamps, strips/redacts secrets, never copies
  transcripts or prompts (path/hash/ref only). Historical provider-status
  duplicate files: import newest per provider/backend as current, preserve
  distinct observations in history if timestamped, log duplicate names.
- Acceptance:
  - `bridge db import --dry-run` reports counts/errors; run twice produces
    identical row counts/checksums.
  - Shadow parity checks: lane counts/states, lease states, latest provider
    status, event counts/trace samples, no token/secret strings in DB.
  - JSON primary behavior unchanged; disabling/removing shadow DB does not
    break components; standalone components still start with empty DB.
  - Rollback: delete/ignore shadow DB; zero production impact.

**Phase 2 — Domain cutover (10-16 dev days, can split lanes)**

Cutover order (lowest risk first):

1. **Observability/read-mostly (2-3d):** events, provider_status, dash
   metrics/snapshots, relay status/agents, executor registry, admin/cred
   audit. Dual-write to JSON mirror remains for rollback.
2. **Queues/inbox (2-3d):** `lane_queue` (import existing lane-queue.db),
   exec queue, lane_inbox, agent_ops. Run concurrent claim/recovery tests.
3. **Leases/colab lifecycle (3-5d):** lease_queue, leases, transitions,
   runtime_state, provider health/rotation; colab-lab switches to API writes
   + local outbox when offline; JSON lease files remain dual-written as a
   read-compat mirror.
4. **Sessions/tasks/dispatch/receipts (2-3d):** sessions/tasks/dispatches/
   receipts; transcript storage remains filesystem/archive, DB stores refs.
5. **Cred audit (1-2d):** credbroker writes `cred_audit` metadata; keystore
   and token verification stay outside DB; failure remains fail-closed.

- Read flags per domain (`BRIDGE_DB_READ=<domain>`) prefer DB; fallback to
  legacy JSON if DB is degraded/empty during bake. Missing peer returns empty
  state, not an error.
- Acceptance per domain: existing CLI/API output parity; restart/upgrade;
  standalone matrix; queue claim no duplicates (prototype test); lease
  lifecycle timestamps/reason/history; provider current vs history; event
  dedupe/query; colab offline outbox replay idempotent; `cred_audit` has no
  token/hash columns; retention keeps DB under 512 MiB and RSS under budget.
- Rollback: flip read flag to legacy + keep JSON mirror current; DB remains
  shadow until issue is fixed. No data loss because dual-write ran.

**Phase 3 — Retire JSON writers/readers (3-5 dev days + 7-day bake)**

- After 7 days green in Phase 2, stop writing retired JSON/JSONL files
  (except config files and secret/keystore files), remove read fallbacks,
  enable retention/rollups by default, and remove legacy env overrides.
- Keep one pre-cutover backup (`bridge.db` SQLite backup + tar of legacy
  state/config metadata, not secrets) and an export command.
- Rollback after Phase 3: restore the pre-cutover backup or reconstruct from
  retained events/DB backup; rollback must be drilled before deleting legacy
  files. Credentials/keystore are never part of this rollback.
- Acceptance: runtime grep/tests show no writes to retired files; snapshot/
  dash/relay/queue/lease/colab all run from DB/API; standalone matrix passes
  with no legacy files; retention and disk/memory budget tests pass; rollback
  drill documented.

### 5.2 Effort summary

| Phase | Effort | Notes |
|---|---|---|
| Phase 0 | 1-2 dev days | schema/init tests + production measurements |
| Phase 1 | 5-8 dev days | adapters, importer, dual-write/read-compat, parity checks |
| Phase 2 | 10-16 dev days | split by domain; queues/leases are the critical path |
| Phase 3 | 3-5 dev days | cleanup, retention, rollback drill, bake |
| **Total** | **19-31 dev days** | plus 7-day production bake; no large single-change cutover |

---

## 6. Prototype and verification

Prototype files:

- `internal/bridgedb/schema.go` — migration v1, 29 tables, indexes, checks,
  state/history separation, secret-free credential audit schema.
- `internal/bridgedb/store.go` — `Open`/idempotent migrations/instance
  registration, degraded newer-schema open, append/query events with dedupe,
  lane enqueue/claim/heartbeat/complete with hashed claim token, lease request/
  create/validated transition + history, provider current/history upsert,
  metadata-only credential audit.
- `internal/bridgedb/store_test.go` — standalone init for dash/relay/laneq/
  colab-lab/kaggle, reopen/idempotency, required tables/no credential columns,
  newer-schema degradation, queue dedupe/claim/heartbeat/complete, concurrent
  claims across two handles, lease lifecycle/history, events/provider/cred
  audit.

Verified locally on branch `fix/bridge-unified-db-design-20261216`:

```sh
go test ./internal/bridgedb -count=1 -v
CGO_ENABLED=0 go test ./internal/bridgedb -count=1
```

Result: PASS (7 tests). The prototype is intentionally small and does not wire
existing components or fix runtime behavior; it proves standalone init and the
core schema/state-machine contracts before the phased migration.

---

## Appendix A — Migration v1 DDL

Canonical source: `internal/bridgedb/schema.go` (`schemaV1`). The prototype
applies this in one transaction and records its checksum in
`schema_migrations`.

```sql
CREATE TABLE IF NOT EXISTS instances (
	instance_id TEXT PRIMARY KEY,
	source TEXT NOT NULL CHECK (source IN ('bridge','colab-lab','kaggle','modelscope','external')),
	role TEXT NOT NULL,
	hostname TEXT NOT NULL DEFAULT '',
	version TEXT NOT NULL DEFAULT '',
	pid INTEGER NOT NULL DEFAULT 0,
	started_at INTEGER NOT NULL,
	last_seen_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('starting','active','degraded','stopping','stopped','lost')),
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_instances_source_seen ON instances(source, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_instances_state ON instances(state, last_seen_at);

CREATE TABLE IF NOT EXISTS backends (
	backend_id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL DEFAULT 'unknown' CHECK (kind IN ('resident','leased','local','remote','unknown')),
	url TEXT NOT NULL DEFAULT '',
	priority INTEGER NOT NULL DEFAULT 0,
	session_enabled INTEGER NOT NULL DEFAULT 1,
	exec_enabled INTEGER NOT NULL DEFAULT 0,
	max_sessions INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','draining','disabled')),
	config_revision TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(url) <= 2048),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_backends_state ON backends(state, priority DESC);

CREATE TABLE IF NOT EXISTS relay_groups (
	relay_group_id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	listen TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	control_state TEXT NOT NULL DEFAULT 'active' CHECK (control_state IN ('active','draining','disabled')),
	updated_at INTEGER NOT NULL,
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(metadata_json) <= 4096)
);

CREATE TABLE IF NOT EXISTS executors (
	executor_id TEXT PRIMARY KEY,
	instance_id TEXT NOT NULL,
	backend_id TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL,
	relay_group_id TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('starting','online','draining','offline','dead','unknown')),
	version TEXT NOT NULL DEFAULT '',
	capabilities_json TEXT NOT NULL DEFAULT '{}',
	last_seen_at INTEGER NOT NULL DEFAULT 0,
	dead_at INTEGER NOT NULL DEFAULT 0,
	reason TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(capabilities_json) <= 8192),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_executors_state_seen ON executors(state, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_executors_backend ON executors(backend_id, state);

CREATE TABLE IF NOT EXISTS relay_agents (
	relay_agent_id TEXT PRIMARY KEY,
	relay_group_id TEXT NOT NULL,
	backend_id TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('connecting','online','draining','offline','rejected','unknown')),
	remote_addr TEXT NOT NULL DEFAULT '',
	version TEXT NOT NULL DEFAULT '',
	connected_at INTEGER NOT NULL DEFAULT 0,
	last_seen_at INTEGER NOT NULL DEFAULT 0,
	reason TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	UNIQUE (relay_group_id, name),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_relay_agents_group_state ON relay_agents(relay_group_id, state, last_seen_at);

CREATE TABLE IF NOT EXISTS lanes (
	lane_id TEXT PRIMARY KEY,
	external_id TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL CHECK (source IN ('bridge','colab-lab','kaggle','modelscope','external')),
	state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','draining','completed','failed','cancelled','unknown')),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(metadata_json) <= 8192)
);
CREATE INDEX IF NOT EXISTS idx_lanes_external ON lanes(source, external_id);
CREATE INDEX IF NOT EXISTS idx_lanes_state_updated ON lanes(state, updated_at);

CREATE TABLE IF NOT EXISTS sessions (
	session_id TEXT PRIMARY KEY,
	lane_id TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	external_id TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	agent TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	mode TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT 'starting' CHECK (state IN ('starting','active','draining','ended','lost','unknown')),
	pid INTEGER NOT NULL DEFAULT 0,
	started_at INTEGER NOT NULL,
	heartbeat_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL DEFAULT 0,
	exit_code INTEGER NOT NULL DEFAULT 0,
	reason TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(metadata_json) <= 8192)
);
CREATE INDEX IF NOT EXISTS idx_sessions_state_heartbeat ON sessions(state, heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_sessions_trace ON sessions(trace);
CREATE INDEX IF NOT EXISTS idx_sessions_lane ON sessions(lane_id);

CREATE TABLE IF NOT EXISTS lane_queue (
	ticket_id TEXT PRIMARY KEY,
	dispatch_id TEXT NOT NULL UNIQUE,
	queue_kind TEXT NOT NULL DEFAULT 'lane' CHECK (queue_kind IN ('lane','exec')),
	lane_id TEXT NOT NULL DEFAULT '',
	agent_type TEXT NOT NULL DEFAULT '',
	working_dir TEXT NOT NULL DEFAULT '',
	prompt_ref TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	priority INTEGER NOT NULL DEFAULT 0,
	est_mb INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','granted','dispatched','completed','cancelled','expired','failed','unknown')),
	backend TEXT NOT NULL DEFAULT '',
	owner_instance_id TEXT NOT NULL DEFAULT '',
	claim_token_hash TEXT NOT NULL DEFAULT '',
	attempts INTEGER NOT NULL DEFAULT 0,
	max_attempts INTEGER NOT NULL DEFAULT 5,
	enqueued_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	not_before_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0,
	granted_at INTEGER NOT NULL DEFAULT 0,
	lease_expires_at INTEGER NOT NULL DEFAULT 0,
	dispatched_at INTEGER NOT NULL DEFAULT 0,
	finished_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT NOT NULL DEFAULT '',
	CHECK (length(payload_json) <= 1048576),
	CHECK (length(last_error) <= 2048)
);
CREATE INDEX IF NOT EXISTS idx_lane_queue_queued
	ON lane_queue(priority DESC, enqueued_at ASC, ticket_id ASC) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS idx_lane_queue_state_updated ON lane_queue(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_lane_queue_owner ON lane_queue(owner_instance_id, state);
CREATE INDEX IF NOT EXISTS idx_lane_queue_lane ON lane_queue(lane_id, state);

CREATE TABLE IF NOT EXISTS lease_queue (
	request_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('colab','kaggle','modelscope','leased','resident')),
	backend TEXT NOT NULL DEFAULT '',
	account TEXT NOT NULL DEFAULT '',
	priority INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','requested','starting','fulfilled','cancelled','failed','expired')),
	requested_by_instance_id TEXT NOT NULL DEFAULT '',
	requested_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL DEFAULT 0,
	fulfilled_lease_id TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(payload_json) <= 16384),
	CHECK (length(reason) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_lease_queue_queued
	ON lease_queue(priority DESC, requested_at ASC, request_id ASC) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS idx_lease_queue_kind_state ON lease_queue(kind, state, updated_at);

CREATE TABLE IF NOT EXISTS leases (
	lease_id TEXT PRIMARY KEY,
	request_id TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL CHECK (kind IN ('colab','kaggle','modelscope','leased','resident')),
	source TEXT NOT NULL CHECK (source IN ('bridge','colab-lab','kaggle','modelscope','external')),
	backend_id TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	account TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	provider TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'active' CHECK (role IN ('active','warm','pool')),
	state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','starting','active','draining','lost','stopped')),
	generation INTEGER NOT NULL DEFAULT 0,
	requested_at INTEGER NOT NULL,
	starting_at INTEGER NOT NULL DEFAULT 0,
	active_at INTEGER NOT NULL DEFAULT 0,
	draining_at INTEGER NOT NULL DEFAULT 0,
	lost_at INTEGER NOT NULL DEFAULT 0,
	stopped_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0,
	heartbeat_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	relay_group TEXT NOT NULL DEFAULT '',
	endpoint TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(endpoint) <= 2048),
	CHECK (length(reason) <= 1024),
	CHECK (length(metadata_json) <= 8192)
);
CREATE INDEX IF NOT EXISTS idx_leases_state_updated ON leases(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_leases_kind_backend_state ON leases(kind, backend, state);
CREATE INDEX IF NOT EXISTS idx_leases_instance ON leases(instance_id, state);
CREATE INDEX IF NOT EXISTS idx_leases_expires ON leases(expires_at) WHERE expires_at > 0;

CREATE TABLE IF NOT EXISTS lease_transitions (
	transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
	lease_id TEXT NOT NULL REFERENCES leases(lease_id),
	from_state TEXT NOT NULL,
	to_state TEXT NOT NULL,
	at INTEGER NOT NULL,
	reason TEXT NOT NULL DEFAULT '',
	actor_instance_id TEXT NOT NULL DEFAULT '',
	CHECK (length(reason) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_lease_transitions_lease ON lease_transitions(lease_id, transition_id);
CREATE INDEX IF NOT EXISTS idx_lease_transitions_at ON lease_transitions(at);

CREATE TABLE IF NOT EXISTS affinity (
	affinity_key TEXT PRIMARY KEY,
	agent TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL,
	runtime_id TEXT NOT NULL DEFAULT '',
	cwd TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	revision INTEGER NOT NULL DEFAULT 0,
	-- resume_token is intentionally excluded from the DB; it stays outside
	-- the unified state store until a dedicated secret reference exists.
	CHECK (length(affinity_key) <= 512),
	CHECK (length(cwd) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_affinity_backend ON affinity(backend, updated_at);
CREATE INDEX IF NOT EXISTS idx_affinity_session ON affinity(session_id);

CREATE TABLE IF NOT EXISTS placement_pins (
	pin_key TEXT PRIMARY KEY,
	backend TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT 'bridge',
	CHECK (length(pin_key) <= 512),
	CHECK (length(note) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_placement_backend ON placement_pins(backend, updated_at);

CREATE TABLE IF NOT EXISTS tasks (
	trace_id TEXT PRIMARY KEY,
	source TEXT NOT NULL DEFAULT 'bridge',
	lane_id TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT 'starting' CHECK (state IN ('starting','active','completed','failed','cancelled','unknown')),
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	exit_code INTEGER NOT NULL DEFAULT 0,
	error TEXT NOT NULL DEFAULT '',
	prompt_ref TEXT NOT NULL DEFAULT '',
	prompt_sha256 TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(error) <= 2048),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_tasks_state_updated ON tasks(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_instance ON tasks(instance_id, state);

CREATE TABLE IF NOT EXISTS dispatches (
	dispatch_id TEXT PRIMARY KEY,
	ticket_id TEXT NOT NULL DEFAULT '',
	lane_id TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT 'started' CHECK (state IN ('started','duplicate','accepted','turn_retry','turn_end','receipt','unknown','abandoned')),
	attempts INTEGER NOT NULL DEFAULT 0,
	started_at INTEGER NOT NULL,
	accepted_at INTEGER NOT NULL DEFAULT 0,
	finished_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	last_error TEXT NOT NULL DEFAULT '',
	receipt_id TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(last_error) <= 2048),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_dispatches_state_updated ON dispatches(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_dispatches_trace ON dispatches(trace);
CREATE INDEX IF NOT EXISTS idx_dispatches_ticket ON dispatches(ticket_id);

CREATE TABLE IF NOT EXISTS receipts (
	receipt_id TEXT PRIMARY KEY,
	dispatch_id TEXT NOT NULL UNIQUE,
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	transcript_path TEXT NOT NULL DEFAULT '',
	transcript_sha256 TEXT NOT NULL DEFAULT '',
	accepted INTEGER NOT NULL DEFAULT 1,
	received_at INTEGER NOT NULL,
	archived_at INTEGER NOT NULL DEFAULT 0,
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(transcript_path) <= 1024),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_receipts_received ON receipts(received_at);
CREATE INDEX IF NOT EXISTS idx_receipts_trace ON receipts(trace);

CREATE TABLE IF NOT EXISTS lane_inbox (
	lane_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	event_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('start','milestone','done','blocked')),
	external_id TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	branch TEXT NOT NULL DEFAULT '',
	commit_ref TEXT NOT NULL DEFAULT '',
	marker TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	read_at INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (lane_id, seq),
	UNIQUE (event_id, seq),
	CHECK (length(summary) <= 4000),
	CHECK (length(marker) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_lane_inbox_unread ON lane_inbox(lane_id, read_at, seq);
CREATE INDEX IF NOT EXISTS idx_lane_inbox_external ON lane_inbox(lane_id, external_id, seq);

CREATE TABLE IF NOT EXISTS agent_ops (
	op_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('create','load','unload','purge','resident')),
	registry_id TEXT NOT NULL DEFAULT '',
	actor TEXT NOT NULL DEFAULT '',
	requested_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','done','failed')),
	args_json TEXT NOT NULL DEFAULT '{}',
	trace TEXT NOT NULL DEFAULT '',
	error TEXT NOT NULL DEFAULT '',
	result_json TEXT NOT NULL DEFAULT '{}',
	updated_at INTEGER NOT NULL,
	CHECK (length(args_json) <= 8192),
	CHECK (length(result_json) <= 8192),
	CHECK (length(error) <= 2048)
);
CREATE INDEX IF NOT EXISTS idx_agent_ops_state_requested ON agent_ops(state, requested_at, op_id);
CREATE INDEX IF NOT EXISTS idx_agent_ops_registry ON agent_ops(registry_id, state);

CREATE TABLE IF NOT EXISTS runtime_state (
	namespace TEXT NOT NULL,
	state_key TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'bridge',
	instance_id TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	updated_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (namespace, state_key),
	CHECK (length(payload_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS idx_runtime_state_expires ON runtime_state(expires_at) WHERE expires_at > 0;
CREATE INDEX IF NOT EXISTS idx_runtime_state_namespace ON runtime_state(namespace, updated_at);

CREATE TABLE IF NOT EXISTS events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id TEXT NOT NULL UNIQUE,
	occurred_at INTEGER NOT NULL,
	received_at INTEGER NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('bridge','colab-lab','kaggle','modelscope','external')),
	instance_id TEXT NOT NULL DEFAULT '',
	level TEXT NOT NULL CHECK (level IN ('debug','info','warn','error','critical')),
	kind TEXT NOT NULL,
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	lane_id TEXT NOT NULL DEFAULT '',
	lease_id TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	message TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	dedupe_key TEXT UNIQUE,
	CHECK (length(message) <= 4096),
	CHECK (length(payload_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_source_level ON events(source, level, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_lease ON events(lease_id, occurred_at);

CREATE TABLE IF NOT EXISTS provider_status (
	source TEXT NOT NULL CHECK (source IN ('bridge','colab-lab','kaggle','modelscope','external')),
	provider TEXT NOT NULL,
	backend TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'unknown' CHECK (kind IN ('resident','leased','unknown')),
	state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('starting','active','degraded','draining','lost','stopped','unknown')),
	health_ok INTEGER NOT NULL DEFAULT 0,
	load REAL NOT NULL DEFAULT 0,
	mem_pct REAL NOT NULL DEFAULT 0,
	sessions_active INTEGER NOT NULL DEFAULT 0,
	sessions_max INTEGER NOT NULL DEFAULT 0,
	lease_id TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	payload_json TEXT NOT NULL DEFAULT '{}',
	PRIMARY KEY (source, provider, backend),
	CHECK (length(payload_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS idx_provider_status_state ON provider_status(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_provider_status_lease ON provider_status(lease_id);

CREATE TABLE IF NOT EXISTS provider_status_history (
	history_id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL,
	provider TEXT NOT NULL,
	backend TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'unknown',
	state TEXT NOT NULL,
	health_ok INTEGER NOT NULL DEFAULT 0,
	load REAL NOT NULL DEFAULT 0,
	mem_pct REAL NOT NULL DEFAULT 0,
	sessions_active INTEGER NOT NULL DEFAULT 0,
	sessions_max INTEGER NOT NULL DEFAULT 0,
	lease_id TEXT NOT NULL DEFAULT '',
	instance_id TEXT NOT NULL DEFAULT '',
	observed_at INTEGER NOT NULL,
	payload_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(payload_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS idx_provider_history_key_time
	ON provider_status_history(source, provider, backend, observed_at);

CREATE TABLE IF NOT EXISTS cred_audit (
	audit_id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	actor TEXT NOT NULL DEFAULT '',
	action TEXT NOT NULL,
	entry TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT '',
	capability_id TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	lane_id TEXT NOT NULL DEFAULT '',
	lease_id TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	repo TEXT NOT NULL DEFAULT '',
	decision TEXT NOT NULL DEFAULT '',
	code TEXT NOT NULL DEFAULT '',
	result TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	-- No token, token hash, password, private key, or ciphertext columns exist here.
	CHECK (length(metadata_json) <= 4096),
	CHECK (length(reason) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_cred_audit_at ON cred_audit(at);
CREATE INDEX IF NOT EXISTS idx_cred_audit_trace ON cred_audit(trace, at);
CREATE INDEX IF NOT EXISTS idx_cred_audit_lane ON cred_audit(lane_id, at);

CREATE TABLE IF NOT EXISTS dash_snapshots (
	snapshot_id TEXT PRIMARY KEY,
	collected_at INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT 'bridge',
	instance_id TEXT NOT NULL DEFAULT '',
	rev TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	CHECK (length(payload_json) <= 65536)
);
CREATE INDEX IF NOT EXISTS idx_dash_snapshots_collected ON dash_snapshots(collected_at);

CREATE TABLE IF NOT EXISTS metrics_samples (
	sample_id INTEGER PRIMARY KEY AUTOINCREMENT,
	observed_at INTEGER NOT NULL,
	source TEXT NOT NULL DEFAULT 'bridge',
	subject TEXT NOT NULL DEFAULT '',
	metric TEXT NOT NULL,
	value REAL NOT NULL,
	unit TEXT NOT NULL DEFAULT '',
	labels_json TEXT NOT NULL DEFAULT '{}',
	UNIQUE (source, subject, metric, observed_at, labels_json),
	CHECK (length(labels_json) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_metrics_metric_time ON metrics_samples(metric, observed_at);
CREATE INDEX IF NOT EXISTS idx_metrics_subject_time ON metrics_samples(subject, observed_at);
CREATE INDEX IF NOT EXISTS idx_metrics_time ON metrics_samples(observed_at);

CREATE TABLE IF NOT EXISTS outbox (
	outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL DEFAULT 'colab-lab',
	topic TEXT NOT NULL,
	dedupe_key TEXT NOT NULL UNIQUE,
	payload_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	next_attempt_at INTEGER NOT NULL DEFAULT 0,
	attempts INTEGER NOT NULL DEFAULT 0,
	delivered_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT NOT NULL DEFAULT '',
	CHECK (length(payload_json) <= 65536),
	CHECK (length(last_error) <= 2048)
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, next_attempt_at, outbox_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
	scope TEXT NOT NULL,
	key TEXT NOT NULL,
	request_hash TEXT NOT NULL,
	response_code INTEGER NOT NULL DEFAULT 0,
	response_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (scope, key),
	CHECK (length(response_json) <= 65536)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);

CREATE TABLE IF NOT EXISTS advisory_locks (
	lock_name TEXT PRIMARY KEY,
	owner_instance_id TEXT NOT NULL,
	acquired_at INTEGER NOT NULL,
	heartbeat_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_advisory_locks_expires ON advisory_locks(expires_at);
```
