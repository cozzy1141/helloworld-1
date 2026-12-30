# NEWAPI-ANTHROPIC-ERRFIX-20261211 — Anthropic relay error passthrough

Lane: `NEWAPI-ANTHROPIC-ERRFIX-20261211`
Branch: `fix/newapi-anthropic-error-passthrough-20261211` (branch-only; no main
merge, no deploy)
Base commit: `a14b72b8240f296b53344160cb0fa336cf82c8a3`
Fix commit: `3f7922c31f3ec94ef8b711c4da3a9368accfef36`

Date: 2026-12-11

## Gate 0 / isolation

- Host: `3d208985b378` (not `hcss-ecs-47d5`); `/work` exists.
- Work tree: `/work/newapi-errfix`, created as
  `git clone --filter=tree:0 --no-checkout --single-branch -b main …` at base
  `a14b72b`; the investigation branch was fetched only for `tests/simtest/`
  and its report, never used as the working branch.
- Temp/evidence: only `/tmp/lane-newapi-errfix/`.
- Git operations used the staged credential helper by path; no credential
  value was read, printed or recorded.
- No production config, D1, Cloudflare resource or real key was accessed.
  The mocks use synthetic keys only.

## Changes

1. `src/index.js` — non-streaming Anthropic replies now return the real
   upstream HTTP status (400/401/429/...) for hard upstream errors, with the
   original error JSON body. HTTP-200 soft-error envelopes and the offline echo
   keep their existing status.
2. `src/index.js` — error responses copy upstream `content-type` and
   `retry-after`, matching the Gemini relay's `passthroughHeaders` policy.
   Happy-path response headers are unchanged.
3. `src/index.js` — a non-2xx reply to a streaming request is no longer
   converted into an empty successful SSE. The reservation is released (no
   `bill()`, no quota settlement/consumption log) and the provider's error
   envelope is returned with the upstream status/headers.
4. `tests/simtest/run_simtest.mjs` — CLAUDE-06 now also asserts the error
   envelope, absence of SSE, no consumption log and no wallet debit; temp
   directory moved to `/tmp/lane-newapi-errfix`.
5. `tests/simtest/mock_anthropic.mjs`, `tests/simtest/mock_gemini.mjs` —
   default log paths moved to `/tmp/lane-newapi-errfix`.
6. `tests/simtest/test_anthropic_error_regression.mjs` (new) — dedicated
   mock-level regression test asserting upstream-status passthrough and that a
   streaming upstream error is not billed. Verified to fail 2/2 on base
   `a14b72b` and pass 2/2 on the fix commit.
7. `package.json` — added `test:anthropic-error-regression` script.

The Gemini relay path and all happy paths are unchanged.

## Verification

`node tests/simtest/run_simtest.mjs` (after fix): **12 PASS / 0 FAIL**.

- Previously failing: CLAUDE-03 400, CLAUDE-04 401, CLAUDE-05 429 with
  `retry-after: 1`, CLAUDE-06 400 error envelope with no consumption log or
  quota debit — all PASS.
- Previously passing: CLAUDE-01/02 and GEMINI-01/02/03/04/05/06 — all PASS.

`node tests/simtest/test_anthropic_error_regression.mjs` (or
`npm run test:anthropic-error-regression`): **2 PASS / 0 FAIL**.

`npm run test:unit`: **exit 0** (all unit tests passed; the two live e2e suites
self-skip when `http://127.0.0.1:8971` is unreachable, as on base).

Raw logs/evidence: `/tmp/lane-newapi-errfix/` (`baseline-simtest.log`,
`after-fix-simtest.log`, `after-regression-simtest.log`, `regression.log`,
`regression-on-base.log`, `unit-suite.log`, `simtest-evidence.json`).

NEWAPI-ANTHROPIC-ERRFIX-20261211-DONE
