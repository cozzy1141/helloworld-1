// Build metadata for the deployed Worker.
//
// The commit SHA is public build metadata, never a secret. It is injected at
// deploy time (see scripts/deploy.sh) from the CI checkout's git HEAD:
//
//   NEWAPI_COMMIT_SHA="$(git rev-parse HEAD)" npx wrangler deploy \
//     --var NEWAPI_COMMIT_SHA:"$NEWAPI_COMMIT_SHA"
//
// `/api/status` exposes it so a live Worker can be tied to an exact commit,
// which the plain version string (`1.41.0-cloudflare`) cannot prove. When the
// variable is absent (local `wrangler dev`, old deployment, tarball without
// git metadata) the field is `'unknown'` instead of empty or missing.

export const COMMIT_ENV = 'NEWAPI_COMMIT_SHA';
export const UNKNOWN_COMMIT = 'unknown';
const MAX_COMMIT_LENGTH = 64;

export function normalizeCommit(value) {
  if (value === undefined || value === null) return UNKNOWN_COMMIT;
  const commit = String(value).trim();
  if (!commit) return UNKNOWN_COMMIT;
  return commit.slice(0, MAX_COMMIT_LENGTH);
}

// `env` is the Worker environment binding object (wrangler [vars] / --var).
export function buildCommit(env) {
  return normalizeCommit(env?.[COMMIT_ENV]);
}
