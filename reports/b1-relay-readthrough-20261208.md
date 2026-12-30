# B1 relay D1 read-through — 2026-12-09

## Change

Relay authentication and billing now read active token rows, active user rows, model pricing, and group ratio maps directly from D1 for each request. `GET /api/usage/token/` also reads its raw token row and user row directly, so the token quota-query opt-in and user status are current. Existing direct helpers are reused for pricing, group ratios, and any-status user reads; new direct helpers in `src/db.js` cover the relay token lookup and active user lookup.

Targeted GAP-050 tests prime fake KV with pre-write user/token snapshots, update D1, and verify relay direct reads return current fields without consulting KV. Static wiring checks cover relay and read-only usage authentication.

## Verification

- `npm run test:unit`: passed (`rc=0`).
- Local backtest: passed `1005/1005` (`rc=0`). The local Worker used test-only Wrangler variables for localhost mock upstream ports, GitHub OAuth mock, and email mock; no tracked runtime configuration was changed.
- `git diff --check`: passed after generated backtest artifacts were restored.
- Local Miniflare KV is strongly consistent and cannot reproduce Cloudflare cross-colo stale reads. The test establishes that these request paths bypass KV; stale-read behavior still needs online CI verification.

## CI target checks

The investigation branch `investigate/group3-mrl-20261208` at `704d12d` identified 17 relay billing/oracle checks and 8 model-request-limit (mrl) checks affected by cached reads. Local full-backtest success is not a substitute for those online checks. Their pass/fail counts will be recorded here after the deployment CI run.

Completion marker: `NEWAPI-B1-RELAY-READTHROUGH-DONE`.
