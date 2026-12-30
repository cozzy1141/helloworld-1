# Iteration 039–040 · GAP-039 / GAP-040

Branch: `migration/colab-20261126` · upstream baseline: `QuantumNous/new-api@185e1e5`

## GAP-039 · system task / system info / performance

### Workers 可等价 / 不适用清单（实现前）

| Upstream route | Verdict | Workers implementation |
| --- | --- | --- |
| `POST /api/system-task/log-cleanup` | 可等价 | D1 `system_tasks` row + `ctx.waitUntil` bounded DELETE loop over `logs` |
| `GET /api/system-task/list` | 可等价 | filter/offset/limit binding rules copied; `total` kept at envelope top level |
| `GET /api/system-task/current` | 可等价 | `type` required, active status order `id DESC` |
| `GET /api/system-task/:task_id` | 可等价 | 404 `task not found` |
| `DELETE /api/system-task/history` | 可等价 | preserves `MAX(id)` per type; active rows untouched |
| `GET /api/system-info/instances` | 可等价（单逻辑节点） | D1 `system_instances`; `NODE_NAME` or `cf-worker-<colo>` |
| `GET /api/system-info/sync` | **不适用** | no multi-node sync topics: `topics: []` + node online table |
| `DELETE /api/system-info/stale-instances` | 可等价 | `last_seen_at < now - 90` |
| `DELETE /api/system-info/instances/:node_name` | 可等价 | only stale rows; otherwise upstream message |
| `GET /api/performance/stats` | 部分等价 | same JSON shape; Go runtime / disk / goroutine are zero, worker block added |
| `DELETE /api/performance/disk_cache` | **不适用（no-op）** | success message preserved |
| `POST /api/performance/reset_stats` | **不适用（no-op）** | success message preserved |
| `POST /api/performance/gc` | **不适用（no-op）** | success message preserved |
| `GET /api/performance/logs` | **不适用** | `enabled:false`, no filesystem on Workers |
| `DELETE /api/performance/logs` | **不适用** | upstream `log directory not configured` after mode/value validation |

All five routes are RootAuth upstream; locally they use `requireRoot`
(role 100). PAT stays fail-closed: undeclared write routes answer 403 before
the handler.

### Implementation notes

* `src/system_ops.js` (new) owns schema, task lifecycle, instances and the
  performance response shapes. It has no Worker imports so the rules run under
  `node:sqlite` in tests.
* Task claim is a single `UPDATE ... WHERE task_id = ? AND status = 'pending'`;
  `active_key` has a partial unique index, so two concurrent creates cannot
  both start. `active_key` is cleared on success and on failure, which is what
  upstream's lock release does.
* Cleanup deletes in batches of 100 (max 1,000 batches per task, 100k rows) and
  persists `state` every 10 batches. A Workers invocation cannot run forever;
  very large cleanups should be split by `target_timestamp`.
* Instance heartbeat is throttled to 30 s per isolate and force-refreshed by
  the instances/sync endpoints so the caller always sees its own node.
* `system_tasks` / `system_instances` DDL was appended to `schema.sql`; runtime
  creation is lazy and idempotent (`ensureSystemSchema`, WeakMap-cached per D1
  binding).
* Cloudflare sets `Date.now()` to 0 in the global scope (timing side-channel
  protection). The isolate start time is therefore captured on the first
  request (`workerStartedAt()`); using a module-level constant produced
  `started_at: 0` and a bogus uptime, caught in the isolated dev smoke test.

### Verification

* `node tests/test_system_ops_gap039.mjs` — 18/18 pass (schema, create/claim/
  fail/retry, filter validation, pagination, history retention, heartbeat
  throttle/stale/delete, sync shape, performance options).
* Isolated `wrangler dev` on port 8799 with its own `--persist-to
  /tmp/gap039-d1` (never 8787, no other wrangler touched). Root probe user
  (role 100) created only in that isolated DB.
  * instances / sync / stats / logs / list / current matched upstream shapes.
  * inserted 3 old + 1 future log → cleanup deleted exactly 3, task
    `succeeded`, `result.deleted_count=3`, future row retained.
  * demo/anon → 403; bad filters → 400; missing task → 404; no-op GC / log
    cleanup errors matched upstream messages.
* Full backtest on the isolated server: **993/1003**, failures exactly
  9 pxr + 1 gemini-stream, identical to the synchronized baseline. Zero new
  regressions. The run used a `/tmp` copy of `tests/backtest.py` because HEAD's
  harness lost the `hdd` definition when the Gemini SSE block was merged; the
  repo test file was not modified. First attempt also showed 2 logaudit
  failures caused by the probe's far-future log row; the clean reseed removed
  them, confirming they were test-data pollution, not code.