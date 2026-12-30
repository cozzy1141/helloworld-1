# Iteration 039–040 · GAP-040

Branch: `migration/colab-20261126` · upstream baseline: `QuantumNous/new-api@185e1e5`

## GAP-040 · public information and first-run setup

### Workers equivalence

| Upstream route | Verdict | Workers implementation |
| --- | --- | --- |
| `GET /api/setup` | 可等价 | state derived from D1 (`users.role=100` or a `setups` row) |
| `POST /api/setup` | 可等价 + stricter | creates root only when neither a root nor a setup row exists; same messages |
| `GET /api/status/test` | 部分等价 | DB ping + `Server is running`; `http_stats.active_connections` is always `0` (no shared Go counter) |
| `GET /api/models` | 部分等价 | same `{type: [models]}` shape; source is enabled D1 channels grouped by channel type (no Go adaptor registry) |
| `GET /api/notice` / `about` / `home_page_content` | 可等价 | option read + weak ETag / `304` |
| `GET /api/user-agreement` / `privacy-policy` | 可等价 | `UserAgreement` / `PrivacyPolicy`, falling back to upstream config-style `legal.*` keys |
| `GET /api/uptime/status` | 可等价 | Uptime Kuma status + heartbeat fetch per group, 10 s timeout, failures degrade to empty monitors |
| `GET /api/rankings` | 可等价 | same snapshot math/limits; aggregates `logs` (type 2, prompt+completion) because this port has no `quota_data` |
| `GET /api/perf-metrics[/summary]` | 读写部分等价 | read/aggregation paths match; this Worker has no in-process perf recorder yet |
| `GET /api/data/perf-metrics/summary` | 可等价 | AdminAuth, all configured ratio groups + `auto` |

### Install-hijack guard (security red line)

`POST /api/setup` refuses when **either** a `setups` row exists **or** any
`users.role = 100` row exists. The root insert itself is a single guarded
statement:

```sql
INSERT INTO users (...) SELECT ...
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 100)
```

so two concurrent setup requests cannot create two roots, and the loser
returns `The system is already initialized` without writing a setup row. The
setup marker insert carries the same `NOT EXISTS` race guard. This is stricter
than upstream `PostSetup`, which skips root creation when one exists but still
marks the system initialized.

### Implementation notes

* New modules: `src/setup_security.js`, `src/public_info.js`, `src/rankings.js`,
  `src/perf_metrics.js`. All are Worker-import-free except the SHA-256 helper,
  so their rules run under `node:sqlite` in unit tests.
* Router order: `/api/data/perf-metrics/summary` is matched before the generic
  `/api/data` prefix. `/api/models` is matched before the `/api/` 404, and
  `/api/models/missing` keeps its earlier exact match.
* Public content uses `W/"sha256(namespace\0kind\0content)"`, RFC 9110 weak
  `If-None-Match`, `Cache-Control: no-cache`, `Vary: Accept-Encoding`.
* `HeaderNavModules` follows upstream middleware: missing/invalid JSON means
  enabled + public; `pricing` disabled still lets a bearer holder through only
  as root. `/api/rankings` uses `HeaderNavModuleAuth`, perf endpoints use
  `HeaderNavModulePublicOrUserAuth("pricing")`.
* Perf group filtering mirrors `usablePerfMetricGroups`: usable groups that
  carry a ratio, plus `auto` for the dashboard variant; an empty list means
  zero groups, not all groups.
* `setups` and `perf_metrics` DDL were appended to `schema.sql`; runtime
  creation is lazy and idempotent.
* Uptime groups are read from `console_setting.uptime_kuma_groups` (the
  upstream option key), with the bare `UptimeKumaGroups` key accepted as a
  fallback.

### Verification

* `node tests/test_gap040_public_surface.mjs` — **22/22 pass**: setup state,
  happy path, root-exists refusal, repeat refusal, lost-race refusal, non-root
  accounts allowed, payload validation; ETag/304; header-nav fallbacks and
  gating values; uptime parsing/fetch/failure; ranking math, vendor join,
  movers, caps, log source and cache; perf schema/window/query/summary/limits.
* Isolated `wrangler dev` on port 8799 with dedicated `--persist-to` dirs
  (never 8787, no other wrangler touched).
  * Fresh DB: `GET /api/setup` → `status:false`; mismatch → upstream message;
    valid POST → `System initialized successfully`; repeat POST →
    `The system is already initialized`; invalid JSON → `Invalid parameters`.
  * `GET /api/setup` afterwards → `{status:true,root_init:false,database_type:""}`.
  * Root login; `/api/status/test` admin 200 with `http_stats`, anonymous 403.
  * `/api/models` returned enabled channels grouped by type; anonymous 401.
  * Notice/legal/about/home returned option content; `If-None-Match` → 304
    with zero body and the same ETag.
  * Nav gate: `rankings.requireAuth` → anonymous 401, admin 200; `pricing`
    disabled → anonymous perf 401, admin 200. Dashboard summary non-admin 403.
  * Rankings and perf payloads matched upstream shapes (`series_schema`,
    window, groups/summary, recent success series). 51 `recent_model` values →
    400 `Invalid parameters`.
* Full backtest on a clean isolated seed: **993/1003**, failures exactly
  **9 pxr + 1 gemini-stream**, identical to the synchronized baseline. Zero new
  regressions. The run used a `/tmp` copy of `tests/backtest.py` with the same
  `hdd` fixture restoration noted in milestone 1; the repo harness was not
  modified. The isolated server was stopped after the run.

GAP-039-040-DONE