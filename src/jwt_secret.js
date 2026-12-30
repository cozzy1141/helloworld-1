// newapi · single source of truth for the deployment's JWT/HMAC secret.
//
// Wiring chain (one name end to end — `.cnb.yml` deploy stage, scripts/deploy.sh,
// scripts/deploy_preflight.sh, wrangler.toml, src/build_info.js style):
//
//   CI env JWT_SECRET            (CNB `imports:` keys repo / GitHub secrets)
//     → scripts/deploy.sh        `npx wrangler secret put JWT_SECRET`
//     → Worker secret binding    env.JWT_SECRET  (a secret: never a [vars] entry)
//     → src/jwt_secret.js        jwtSecret(env)  ← every HMAC/AES consumer
//
// Two halves of the same guard:
//   * deploy time — scripts/deploy_preflight.sh refuses to deploy when the
//     variable is unset or blank;
//   * run time — this module refuses to fall back to the public dev literal when
//     the deployment is production (`ENVIRONMENT=production`, pinned in
//     wrangler.toml), so a wiring regression fails closed instead of silently
//     signing sessions with a value that is in the public repository.
//
// The dev literal is for local `wrangler dev` and unit tests only: the local
// pipeline overrides `ENVIRONMENT` (`--var ENVIRONMENT:local`), production never
// does. The secret value is never logged, echoed or returned in a response.

export const SECRET_ENV = 'JWT_SECRET';
export const ENVIRONMENT_ENV = 'ENVIRONMENT';
export const PRODUCTION = 'production';
export const DEV_FALLBACK_SECRET = 'dev-only-insecure-secret-change-me';

function rawSecret(env) {
  if (!env || env[SECRET_ENV] === undefined || env[SECRET_ENV] === null) return '';
  return String(env[SECRET_ENV]);
}

export function isProduction(env) {
  const value = env && env[ENVIRONMENT_ENV] !== undefined && env[ENVIRONMENT_ENV] !== null
    ? String(env[ENVIRONMENT_ENV])
    : '';
  return value.trim().toLowerCase() === PRODUCTION;
}

// Non-empty after trimming blanks. Whitespace-only counts as missing, matching
// the deploy guard's intent (`: "${JWT_SECRET:?}"` + a trim check).
export function hasJwtSecret(env) {
  return rawSecret(env).trim().length > 0;
}

export function jwtSecret(env) {
  const raw = rawSecret(env);
  if (raw.trim()) return raw;
  if (isProduction(env)) {
    // Fail closed: never derive a session/2FA/token key from a public literal.
    throw new Error(
      `${SECRET_ENV} is missing or blank in a production deployment; refusing to fall back to the built-in dev secret`,
    );
  }
  return DEV_FALLBACK_SECRET;
}

// Optional override used for token sealing (GAP-034): TOKEN_KEY_SECRET may
// replace JWT_SECRET, but a blank override must not disable the guard.
export function tokenKeySecret(env) {
  const override = env && env.TOKEN_KEY_SECRET !== undefined && env.TOKEN_KEY_SECRET !== null
    ? String(env.TOKEN_KEY_SECRET)
    : '';
  return override.trim() ? override : jwtSecret(env);
}
