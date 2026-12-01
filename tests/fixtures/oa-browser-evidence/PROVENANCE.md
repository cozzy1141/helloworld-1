# Provenance of browser-evidence fixtures

The two modules under test live on **unmerged** branches and are not present on
the `main` baseline (`1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`). This directory
contains byte-exact copies plus type-stripped ESM builds so that
`tests/oa_browser_evidence_20261130.mjs` can load the *real implementations* in
a real Chromium page without merging product code into this evidence branch.

| fixture (source) | origin | pinned commit | sha256 |
|---|---|---|---|
| `source/execution/host-bridge.ts` | `src/execution/host-bridge.ts` | `53f772173b32019539388a73fad2302189d1a107` (`oa-host-bridge-57a-20261130`) | `3727fd8bc8270c3f2413afff046e8a01699d64471e3ec11147af6d52b4e0a62a` |
| `source/app/host-health.ts` | `src/app/host-health.ts` | `53f772173b32019539388a73fad2302189d1a107` (`oa-host-bridge-57a-20261130`) | `5b9a86fa0db3b5b78eb472b912261d7304dcd529b0bc74d43fb36eaa073d3d7a` |
| `source/execution/capability-snapshot.ts` | `src/execution/capability-snapshot.ts` | `f06f9ce00063c1055f6795eb47b2573a063392d5` (`oa-capability-snapshot-20261130`) | `ae00b7be338217dc0795e40949c1cb2df9bc6892efb11e9ee6c37817c98a912f` |

`dist/**` was generated from `source/**` by `typescript@5.9.3`
`ts.transpileModule({ target: ES2022, module: ESNext })` (type stripping only;
no source rewrite, the original `../execution/host-bridge.ts` specifier is kept
and mapped to the transpiled module by the test server). No product file is
modified by this evidence branch.

Regenerate (optional, requires the pinned TypeScript version):

```sh
npx -y -p typescript@5.9.3 node --input-type=module -e "..."
```
(see the runner's README section in `reports/iteration-oa-browser-evidence-20261130.md`).
