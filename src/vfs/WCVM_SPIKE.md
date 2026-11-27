# wcvm spike — go/no-go

Status: **NO-GO for production storage now** (adapter kept behind the VFS
interface; revisit only as a time-boxed spike).

Date: 2026-11-27 (CST) · Group OA-Wave1-B · baseline P0/v48 `4a01a16`

## What was evaluated

| Field | Value |
|---|---|
| Package | `wcvm` |
| Version | 0.3.4 (npm `latest`, published 2026-11-19 window) |
| License | ISC (permissive) |
| Repository | https://github.com/duyduc-dev/wcvm |
| Homepage | https://wcvmjs.com |
| Unpacked size | 3,288,297 B (17 files) |
| Weekly downloads | **27** (npm API, 2026-11-19 → 2026-11-25) |
| Peer/runtime need | browser tab, Web Workers, `SharedArrayBuffer`, cross-origin isolation (`COOP: same-origin`, `COEP: require-corp`) |

## Evidence collected

1. **Package inspected locally** (not copied into the repo):
   `curl https://registry.npmjs.org/wcvm/-/wcvm-0.3.4.tgz` → `package/README.md`,
   `dist/index.d.ts`, `dist/index.js` (14,584 B public entry).
2. **API surface**: `boot({ persist, root, lazyDepth })`, `wc.fs.*`
   (`readFile writeFile exists readdir mkdir stat lstat rm rename cp symlink
   readlink realpath chmod mount fetch sync reset`), `wc.spawn`.
3. **Its own README states the failure mode we must not accept**:
   > "Persistence is write-behind. A syscall answers before its OPFS write
   > finishes." … "before anything that could lose recent writes (closing the
   > tab right after an `npm install`) do: `await wc.fs.sync()`".
   That is exactly the 50-files-then-reload loss mode the acceptance test
   forbids.
4. **Cross-origin isolation is mandatory**: `boot()` throws `ERR_NOT_ISOLATED`
   without `SharedArrayBuffer`; hosting must set COOP/COEP headers and allow
   `blob:` workers in CSP. The current live bundle is served without these
   headers, so wcvm cannot be dropped in without changing deployment.
5. **Not runnable in this environment**: no Chromium/Chrome/Firefox binary is
   installed on the executor, and the control-plane SSH path is down
   (`8.219.203.228:22` times out). A Node smoke test confirms it is
   browser-only:
   ```
   import('wcvm') → ok
   wcvm.boot()    → ReferenceError: self is not defined
   ```
   Therefore the full `boot → npm install → OPFS persist → reload` flow could
   not be executed here; that is a limitation of this spike, not a pass.

## Decision

**NO-GO** as the production VFS / task backend:

- 27 downloads/week and a 0.x API mean breakage risk is carried by us;
- write-behind persistence without mandatory `sync()` is the exact data-loss
  mode called out in the task (our OPFS backend flushes every write instead);
- requiring COOP/COEP would change the deployment CSP/headers for the whole
  app, not just the VFS;
- we do not copy its code (ISC is permissive, but the repo has no LICENSE file
  of its own, so no code is lifted).

The adapter (`src/vfs/adapters.ts` → `WcvmFsBackend`) stays as a thin
interface-compatible spike hook. Switching is one config line:
`createVfsFromConfig({ kind: "wcvm", wcvmFs })`.

## If we revisit: 2-day, time-boxed spike plan

Pass criteria (all required, measured with the real browser, not Node):

1. Serve a page with COOP/COEP; `boot({ persist: true })` succeeds.
2. `npm install` of a tiny package completes; `wc.fs.sync()` resolves.
3. Kill the tab right after sync; reopen: files and `node_modules` are present.
4. Kill the tab **without** sync after 50 writes: count loss — must be 0 for
   our acceptance, or the write-behind risk is confirmed.
5. Two tabs: second boot shows the same `NoModificationAllowedError` warning
   the README documents; our lock-file / `navigator.locks` lease must gate it.
6. Measure boot time and OPFS write latency for 50 × 1 KB files.

Stop immediately if step 4 loses any acknowledged write. Do not promote wcvm
to authoritative task storage in any case; the task ledger stays on our
flushing OPFS backend.