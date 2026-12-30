# GAP-055 follow-up · i18n / theme / dashboard live updates

Branch: `migration/colab-20261126`. Scope: the static `public/` console from
GAP-055 only. No new backend endpoint, no React/Vite build, no change to
`src/` for this iteration.

## 1. Upstream comparison (QuantumNous/new-api @ 185e1e5)

The upstream snapshot was read from `/tmp/newapi-upstream-185e1e5`
(`web/src/i18n/*`, `web/src/lib/theme-storage.ts`,
`web/src/context/theme-provider.tsx`, `web/src/styles/theme*.css`,
`web/src/features/dashboard/*`). Decisions:

| Upstream behaviour at 185e1e5 | Decision here | Rationale |
| --- | --- | --- |
| 7 locale files: `en`, `zhCN`, `zhTW`, `ja`, `fr`, `ru`, `vi`; **no `ko-KR`**; `supportedLngs` + `fallbackLng: 'en'`; English source string is the key | **Adopted** as the key convention, language set and fallback rule (`public/i18n/*.json`, `public/js/i18n.js`) | Keeps wording and locale IDs compatible with upstream; the picker still offers 한국어, which deliberately resolves to `en` so a label is never blank. |
| `i18next` + `react-i18next` + `LanguageDetector`, React `useTranslation` | **Rejected** | GAP-055 ships static HTML with no bundler and no React runtime. A ~9 KB vanilla runtime with preloaded JSON gives synchronous switching, `data-i18n-*` DOM rewriting and the same `translation` JSON shape. |
| `newapi:theme:v1:mode` in `localStorage`, `system` mode via `matchMedia('(prefers-color-scheme: dark)')`, `.light`/`.dark` class on `<html>`, colours in CSS custom properties | **Adopted conceptually; adapted** | Same storage key is read for migration; the static site uses `html[data-theme="light|dark"]` plus `data-theme-pref`, writes `ui-theme` and the upstream key, and resolves `system` on `prefers-color-scheme` changes. React context/preset/font/radius controls are **rejected** (no React, out of scope). |
| Upstream dashboard polls `/api/data*`, `/api/user/self` via react-query with manual `refetch`; **no dashboard SSE endpoint** exists at 185e1e5 | **Adopted the endpoint set and manual refresh; wrapped it in an SSE-shaped event adapter** | `public/js/dashboard-stream.js` polls the already-wired routes, normalises responses into `snapshot` events (`event: snapshot\ndata: {...}\n\n`) and emits a typed `status: degraded` on failure. No new server code and no fake SSE route were added. |
| Upstream full theme presets (`theme-presets.css`) | **Rejected** | Would duplicate colour decisions across seven static pages. A single `public/styles/theme-tokens.css` now owns the canonical `--ui-*` palette and every legacy alias; per-page stylesheets were stripped of their own token definitions. |

## 2. Implemented

### 2.1 Seven-language static UI

- Added `public/i18n/{en,zhCN,zhTW,ja,fr,ru,vi}.json` (1189 keys each). Keys are
  the English source strings extracted from every `data-i18n-*` attribute and
  `L(zh, en)` / `Admin.L(zh, en)` call; translations come from the upstream
  locale files where the key exists and from the original Chinese source
  otherwise. `{zh}` are indexed as aliases so legacy source strings resolve.
- `public/js/i18n.js`: `LANGUAGES` (includes 한국어), `SUPPORTED` (the 7 upstream
  codes), `FALLBACK='en'`, browser/locale alias normalisation, async
  `loadResources()`, `setLanguage/current/isEnglish/localeTag`, `t(key, vars)`
  with `{{var}}` interpolation, en fallback and never-blank behaviour, and
  `applyI18n()` for keyed/text/placeholder/title/aria-label attributes.
  Dynamic messages keep their Chinese source under `zhCN` and use the English
  source in other locales.
- `public/js/preferences.js` keeps the previous global API
  (`getCurrentLanguage`, `getCurrentTheme`, `setLanguage`, `setTheme`,
  `translateText`, `t`, `applyI18n`) and the `languageChanged` / `themeChanged`
  events, so no existing page script had to be rewritten. Language is stored in
  `ui-language`, with `system` as an explicit option; `data-lang-pref` mirrors
  the attribute for no-storage environments.
- `admin-core.js` (`Admin.L`), `ui.js` (`isEnglish`) and the `T()` helpers in
  `account.js`, `security.js`, `playground.js` now resolve through `I18n.t`,
  so dynamically rendered admin/account tables follow the selected language.
- Theme toggle, language `<select>` and `theme-tokens.css` were added to all
  seven full pages (`admin`, `dashboard`, `index`, `login`, `oauth-callback`,
  `reset-confirm`, `reset-password`). `i18n.js` loads before `preferences.js`.

### 2.2 Light / dark / system theme

- `public/styles/theme-tokens.css` is the single source of truth: canonical
  `--ui-*` values for `:root` and `html[data-theme="dark"]`, plus all legacy
  aliases (`--bg-body`, `--text-secondary`, `--accent-color`, `--card-bg`, …).
  Duplicate token blocks were removed from `shared.css` and
  `upstream-theme.css` (the latter keeps only layout metrics such as
  `--up-radius`).
- `setTheme('system')` follows `prefers-color-scheme` and registers a change
  listener; explicit `light`/`dark` override it. Selection persists in both
  `ui-theme` and the upstream `newapi:theme:v1:mode` key; invalid values
  normalise to `system`; theme changes dispatch `themeChanged`.
- Contrast fixes: warning badges/hints, nav labels, field hints, the security
  muted text and the login secret box no longer hard-code low-contrast hex
  values — they resolve through the central palette. Added a
  `data-lang-select` style and shared `.stream-status` / summary-card styles.
  `color-scheme` is declared per theme so native controls stay readable.

### 2.3 Dashboard usage / balance / channel status without page reload

- `public/js/dashboard-stream.js` exposes `buildSnapshot`, `parseFrame`,
  `toFrame`, `createStream` and `stopAll`. Every 10 s it fans out to
  `GET /api/data` (usage rows), `GET /api/user/self` (balance) and two
  `GET /api/channel/?…status=1|2` calls (channel status), normalising them into:

  ```
  event: snapshot
  data: {"type":"snapshot","ts":1700000000,
         "data":{"usage":{"requests":5,"tokens":150,"quota":750000,"rows":2,"usd":1.5},
                 "balance":{"quota":1500000,"usd":3},
                 "channels":{"enabled":4,"disabled":1,"total":5}}}
  ```

- `public/js/admin-dashboard.js` renders six summary cards from that event and
  loads the three detail tables once per selected range (no whole-page
  refresh). The status banner shows live/last-updated or a degraded message
  with the error and retry countdown; a **Refresh now** button calls
  `refresh()` immediately. Failures (transport error or `success:false`
  envelope) retain the last good snapshot, emit `status: degraded`, and retry
  with exponential backoff 20/40/… s capped at 60 s. A successful manual
  refresh returns to `live` and resets the failure counter. Leaving the
  dashboard view calls `DashboardStream.stopAll()`; returning restarts it.
  Language switches repaint cached data via the view's `render()` hook.

## 3. Verification

- Rebase before the backtest: `git -c rebase.autoStash=true pull --rebase origin
  migration/colab-20261126` at `b1ade24` — remote was already up to date,
  autostash was reapplied, no conflicts and no merge with `main`. Parallel
  commits (`gap021`, `gap023`) remained intact; none of their files were
  overwritten.
- New unit suite: `node tests/test_gap055_followups.mjs` → **13 passed, 0
  failed** (locale completeness/fallback, code aliases, instant DOM
  translation, persistence, theme/media-query behaviour, token centralisation,
  snapshot frame format, live/degraded/manual-refresh transitions, page
  wiring). It is appended to `test:unit` in `package.json` (verified present in
  the branch head).
- Existing static-console suite: `node tests/test_admin_frontend.mjs` → **36
  passed, 0 failed** (ids, actions, routes, scripts unchanged).
- Full `npm run test:unit` was run: every suite before `test_gap029_2fa_admin`
  passed; that pre-existing, time-sensitive suite failed one check
  (`legacy cookie minted in the bump second is stale`, 18 passed / 1 failed)
  against the shared local worker on port 8787 used by several parallel
  sessions. The new GAP-055 suite was therefore also run standalone and is
  green. No failure is attributable to this change.
- Isolated fresh-D1 backtest: copied this tree to `/tmp/gap055-followup-backtest`
  with its own `.wrangler` state, applied `schema.sql`, the
  `scripts/migrate.py` statements (batched into one `wrangler d1 execute`:
  two attempts at the per-column helper exceeded 20–25 min under 30+ concurrent
  wrangler D1 processes from parallel work; only `task.poll_failures` was
  missing on the fresh schema) and `scripts/seed.py --local --reset`. Started a
  dedicated worker on port **8817** with
  `GITHUB_OAUTH_MOCK=1`, `EMAIL_VERIFY_ENABLED=true`, `EMAIL_MOCK=1` and an
  empty `JWT_SECRET`. Ran
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8817 --no-reseed`
  → **1004/1004 passed**. Reports were written only inside the isolated copy:
  the shared `reports/backtest-local.json` / `.md` MD5s are unchanged
  (`74840c2b0164eb26de303e73101b1e23` / `f9d1c38747f7222f98ddae715a26dfec`).
  Static assets (`i18n/en.json`, `i18n/ja.json`, `styles/theme-tokens.css`,
  `js/i18n.js`, `js/dashboard-stream.js`) all return HTTP 200 from that worker.

## 4. Known boundaries

- No server-side SSE endpoint was introduced: the "stream" is a 10 s poll with
  an SSE-compatible event envelope. Disconnect detection is per poll cycle
  (up to one interval), not a socket-level `onclose` event.
- 한국어 is shown in the picker but falls back to English because upstream
  185e1e5 has no `ko` locale; this is intentional and tested.
- Theme presets/fonts/radius from upstream remain out of scope; only
  light/dark/system are controlled.
- Detail tables refresh when the search form is submitted, not on every poll;
  the streamed fields are the summary usage, balance and channel counters.
- The two unit/backtest runs share a host with several other workers; the
  full `test:unit` chain's unrelated `gap029` timing failure is documented
  above and does not affect the isolated 1004/1004 gate.

GAP-055-FOLLOWUP-DONE
