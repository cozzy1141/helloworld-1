# newapi version marker · 20261212

Branch: `fix/newapi-version-marker-20261212` (merge target `beta`, never `main`).

## Problem

The live Worker reports only `version: "1.41.0-cloudflare"`. That string is a
hand-maintained constant, so it cannot prove which git commit is actually
deployed. A pipeline can silently skip or lag a deploy while `/api/status`
still looks healthy.

## Injection point

`/api/status` now returns a public `commit` field:

```json
{
  "success": true,
  "data": {
    "status": "ok",
    "version": "1.41.0-cloudflare",
    "engine": "cloudflare-workers",
    "commit": "<git HEAD at deploy time, or unknown>",
    "...": "..."
  }
}
```

The value comes from the Worker var `NEWAPI_COMMIT_SHA` via
`src/build_info.js` (`buildCommit(env)`). It is public build metadata, not a
secret. The commit is truncated to 64 characters and trimmed; unset, empty or
whitespace-only values become `unknown`.

## Where CI sets it

`scripts/deploy.sh` computes the commit immediately before
`wrangler deploy`:

1. Use `NEWAPI_COMMIT_SHA` if the CI step already exported it.
2. Otherwise use `git rev-parse HEAD` from the checkout.
3. Otherwise use `unknown` (for example, deploying from an extracted tarball).

It then deploys with an explicit runtime var:

```bash
npx wrangler deploy --var NEWAPI_COMMIT_SHA:"$COMMIT_SHA"
```

`.cnb.yml` wires the CNB `deploy-production / 部署` stage to pass git HEAD
explicitly:

```yaml
export NEWAPI_COMMIT_SHA="$(git rev-parse HEAD)"
bash scripts/deploy.sh
```

`.github/workflows/deploy.yml` does the equivalent with
`NEWAPI_COMMIT_SHA: ${{ github.sha }}`.

No new secret, token, account id or deploy target is introduced. The existing
`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `JWT_SECRET` handling is
unchanged.

## Verification

After a deploy (not part of this lane, which merges to `beta` only):

```bash
curl -sS https://newapi.stickland.top/api/status
# data.commit should equal: git rev-parse HEAD
```

Local/CI tests do not need a live Worker:

```bash
node tests/test_build_info.mjs
```

The suite covers injected commit, unset fallback, whitespace handling,
truncation, and the real `/api/status` response with and without the var.

## Limits

This makes a *deployed* Worker self-identify its revision. It cannot force the
CI provider to run the deploy stage; always compare `data.commit` with the
expected commit after a deploy instead of trusting a green pipeline badge.
