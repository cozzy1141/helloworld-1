# OA history slice — 20261203 — 历史列表/恢复/删除接真实持久化

Branch `feat/oa-history-slice-20261203`, based on `main` 095b674, continued from
`0b98f5e` (same branch, same base). **main untouched.**

Marker: `OA-HISTORY-DONE` (last line of this file).

## Gate0 — credentials this time via /work/credstage (rc=0)

```
$ test -f /work/credstage/.git-credentials
  → present (root:root 0600), 397 bytes
$ git config --system credential.helper "store --file=/work/credstage/.git-credentials"   → rc=0
$ git config --global credential.helper "store --file=/work/credstage/.git-credentials"   → rc=0
$ timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD
  095b674d1b251110b62382947baef946fcc11369	HEAD
  rc=0
```

The previous run's blocker (`~/.config/git/credentials` missing under `HOME=/tmp`,
no helper configured) is resolved by the `/work/credstage` file + explicit
`store --file` helper. `/work/rclone-stage/rclone.conf` was verified present but is
not needed by this lane (no object-storage step).

## Clone (exclusive, sparse)

```
D=/work/oa-hi-2f526ef7        # random suffix 2f526ef7, did not exist before
git clone --filter=tree:0 --no-checkout --sparse \
  --branch feat/oa-history-slice-20261203 <repo> "$D"
git sparse-checkout set --no-cone '/*' '!data/'     # data/* excluded, as required
git checkout feat/oa-history-slice-20261203         # HEAD 0b98f5e
git rev-parse origin/main                            # 095b674  (branch parent)
```
`git config gc.auto=0` on every command; all git calls wrapped in `timeout 120`.

## The gap this lane closed

`SessionHistoryStore` (durable, `session-history.ts`) and `SessionStore`
(localStorage mirror, `sessionStore.ts`) both existed and were both redacting, but
the shell's three user-facing entry points read only the mirror:

| entry point | before (`0b98f5e`) | failure on a real machine |
|---|---|---|
| list | `sessionStore.list()` + one `history.list()` merge at mount | a session the mirror lost (quota eviction, cleared storage, another tab) is invisible after mount — even though its durable record exists |
| restore | `openRecentSession` → `sessionStore.get(id)`; `if (!record) return` | clicking a durable-only row does **nothing at all**, no message |
| delete | `void history.remove(id)` fire-and-forget | a failed durable delete leaves the row gone now and the record resurrected on reload |

The mirror remains the right fast path (synchronous, same-page freshness); what was
missing is the resolution layer between the two stores.

## Implementation

### 1. `src/app/session-history-wiring.ts` (new, 379 lines)

`SessionHistoryGateway` — one place where the three entry points resolve:

- `list()`: durable ∪ mirror, newest-`updatedAt` per id wins, mirror-only rows kept,
  durable hits hydrated into the mirror via `sessions.merge()`; a durable read
  failure degrades to `source: "mirror"` (honest, never throws, never empties the
  sidebar); corrupt durable ids are reported, not hidden.
- `restore(id)`: mirror first (same-page freshness), durable fallback; the decoded
  record must have ≥1 parsed entry (`PARSE_FAILED` / `NO_ENTRIES` otherwise, so a
  corrupt record never opens an empty look-alike); a durable hit is mirrored back
  so later synchronous reads agree.
- `delete(id)`: mirror row + durable record as one operation. Durable success →
  both gone. Durable failure → the optimistic mirror delete is **rolled back** and
  `DELETE_FAILED` returned, so the UI cannot show a deletion a reload will undo.
  Unknown id is idempotent (`existed:false`, `NOT_FOUND`), and concurrent deletes
  of one id are coalesced (double-click cannot interleave two index rewrites).

Also `jsonlHeader()` / `restoreSessionManager()`: `SessionManager.toJsonl()` writes
the typeless header line `{"opencodeSessionId":…}`, but `parseSessionJsonl()` skips
every line without `type`, so `fromJsonl()` silently drops it. Restoring a durable
record and saving it again would then persist a header-less JSONL. The helper
re-attaches the header (falling back to the record's `opencodeSessionId`).

### 2. `src/app/wave3-app.tsx` (wiring)

- mount: `gateway.list()` → sidebar rows + corrupt-count note; last active id
  restored through `gateway.restore()` (durable-only session now reopens).
- `openRecentSession`: mirror hit stays synchronous; miss → `gateway.restore()`,
  and a failure is rendered (`未能恢复会话：<reason>`) instead of a dead click.
- `deleteSession`: `gateway.delete()` awaited; rows refreshed from its result; a
  durable failure re-shows the row and prints the reason.
- drawer hamburger / mobile menu: `refreshHistory()` re-reads the list from both
  layers, so another tab's durable writes appear.
- `openSessionRecord` uses `restoreSessionManager` (header-preserving restore).

No new write path: every payload still passes `history.save()` / `SessionStore`'s
`scrubText`; the gateway never encodes or transforms a payload.

### 3. Tests

- `tests/oa_history_wiring_20261203.test.ts` — 13 node:test cases on the real store
  + real `SessionManager`: durable-only list/hydrate, newest-wins + mirror-only
  survival, durable read failure degradation, durable-only restore fidelity
  (entries deep-equal + header round-trip), mirror-only restore, NOT_FOUND,
  PARSE_FAILED, delete both layers (+ no resurrection, payload key gone, mirror
  bytes gone), delete-failure rollback, idempotent/concurrent delete, no-durable
  delete, and the secret-surface block.
- `tests/oa_history_live_paths_20261203.test.tsx` — 2 real-DOM cases (jsdom, real
  `localStorage` persistence, actual buttons): list / click-restore / auto-restore /
  delete / reload-no-resurrection with the mirror wiped before mount; and raw
  storage + DOM bytes free of plaintext provider/MCP secrets after a restore.
- Runners by repo convention: `tests/run_oa_history_wiring_20261203.sh`,
  `tests/run_oa_history_live_paths_20261203.sh`.

## Evidence

### Real-machine three paths (real DOM, real localStorage persistence)

File: `tests/oa_history_live_paths_20261203.test.tsx`. Sessions `hist-a`, `hist-b`
seeded through the real history store, then `oa.wave3.sessions.v1` + active-id
removed (mirror wiped) before mount:

```
ok 1 - real DOM: list / restore / delete work against the history layer when the mirror was wiped
ok 2 - real DOM + storage bytes: no plaintext provider/MCP secret in any persistent value
# pass 2
# fail 0
```
Within case 1: rows `["hist-b","hist-a"]` listed from the durable layer (mirror was
`null`), click-restore opened `hist-a` (subtitle `会话 hist-a`, tree contains the
restored `custom` `session.created` entry, `empty-state` gone, record mirrored back),
auto-restore of `ACTIVE_SESSION_KEY=hist-a` reopened it after reload, delete of
`hist-b` removed the row + `oa.history.session.v1.hist-b` + index entry, and a reload
with the mirror wiped again did not resurrect it while `hist-a` survived.

Environment note (honest): this box has no browser and no IndexedDB, so jsdom +
`localStorage` exercises the documented fallback backend (`resolveHistoryBackend()`
→ localStorage). The IndexedDB branch is covered by the unit gate, which drives the
real `SessionHistoryStore` through an injected `createMemoryBackend()` — the same
store code, not a mock of it. A real-browser IDB run is still not possible here.

### Full suite — new FAIL=0 (baseline vs branch, same command/commit-independent)

Command both sides: `OUT=<tree tmp> bash tests/run_oa_wave3_full_suite.sh`
(tsc emit → `node --test tests/*.test.js`). Baseline = a separate sparse clone of
`main` 095b674 sharing the same `node_modules`.

| tree | tests | pass | fail | skipped | exit |
|---|---|---|---|---|---|
| baseline `main` 095b674 | 543 | 542 | **0** | 1 | 0 |
| branch (this lane) | 558 | 557 | **0** | 1 | 0 |

Delta = the 13 gateway cases + 2 real-DOM cases. The single skip is the pre-existing
`A4 R-c evicted value [BLOCKED-CODEKNIFE]` known-residual, skipped on both trees.
The one-shot tsc in the runner still reports the pre-existing test-only nits
(providers_metering `at`, two `.mjs` declarations, D1 mock shape) — byte-identical
diagnostic list on baseline and branch (only the tree path differs).

### Double tsc 0

```
tsc -p tsconfig.json       → rc=0
tsc -p tsconfig.app.json   → rc=0
```

### Secret surface — closed, byte-proven

`CREDENTIAL_SHAPES` and both 128 constants are unchanged; the test pins the actual
source bytes:

| locked artefact | sha256 | bytes |
|---|---|---|
| `const CREDENTIAL_SHAPES: readonly RegExp[] = [ … ];` (secret-redaction.ts) | `a5f610cfe4c6c5fd840ecd963c621ada0ef699633df15df9b5bc4145b93bab83` | 240 |
| `const MAX_FRAGMENT_SECRET_LENGTH = 128;` | `216eeadc8d2818c965df49b5f8cbfc55450cb495d935c92c36a83db25db8fc2f` | — |
| `export const MAX_EVER_SEEN_VALUES = 128;` (secret-sink.ts) | `341522bfde58aa5554478a82226f60af355a729c53682b15dfe3f489e09585c1` | — |

Plus behavioural pins: the five shape classes still redact to `[REDACTED]` and
ordinary prose (`sn-短`) is untouched; the ever-seen FIFO holds exactly 128 values
(newest in, value 0 evicted); and after saving/listing/restoring a transcript that
echoes `sk-live-…` and `Bearer mcp-live-…`, neither the backend payload key, nor the
mirror key, nor the DOM text after restore contains the plaintext (F1 not regressed —
`saved.redacted === true` proves the write path had to redact).

## Commits (pushed)

```
5e49148 wip(oa-history-slice): 段0 骨架 — SessionHistoryGateway list/restore/delete contract [OA-HISTORY-SEG0]
57c9ab2 feat(oa-history-slice): wire history list/restore/delete to real persistence [OA-HISTORY-SEG1]
3cc1283 test(oa-history-slice): real-DOM list/restore/delete acceptance + full-suite/secret evidence [OA-HISTORY-DONE]
```
Segment 0 was pushed before the deep work (hard gate); segment 1 was pushed after the
13-case green gate; the final commit carries the real-DOM acceptance and this report.
`data/*` untouched. `main` never written.

## Residuals (registered, not hidden)

1. No real browser / IndexedDB in this sandbox: the jsdom gate covers the
   localStorage fallback backend; the IDB branch is unit-level only (real store,
   injected backend). A Playwright/Chromium run would be the remaining step.
2. `delete` on a backend that fails *silently* (resolves `false` without deleting)
   is handled; a backend that resolves `true` while not deleting cannot be detected
   by this layer — the store's contract is one key per session, so the next
   `list()` is the arbiter.
3. `parseSessionJsonl` still drops typeless lines other than the first; the restore
   helper only re-attaches the session header, not arbitrary typeless payload lines.

OA-HISTORY-DONE
