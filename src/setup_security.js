// GAP-040 · install wizard and the setup-hijack guard.
//
// Upstream reference: QuantumNous/new-api@185e1e5
//   controller/setup.go          GET/POST /api/setup
//   model/main.go                CheckSetup backfills a setup row when a root exists
//   model/user.go                RootUserExists
//   common/account_password.go   8..128 character account passwords
//
// Security invariant (stricter than upstream PostSetup, which merely skips
// root creation when one already exists): this Worker refuses to initialize
// whenever a root user (role = 100) exists OR a setups row exists. The root
// insert additionally carries a NOT EXISTS(role = 100) guard in the same SQL
// statement, so two concurrent setup requests cannot create two roots and a
// request that loses the race never writes a setups row.
//
// Workers has no process-global constant.Setup flag; state is derived from D1
// on every call, which is also what makes the guard survive isolate recycling.

import { setOption } from './option_registry.js';

export const SETUP_VERSION = '1.41.0-cloudflare';
export const ROOT_ROLE = 100;
export const ROOT_QUOTA = 100000000;
export const SETUP_USERNAME_MAX = 12;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const DATABASE_TYPE = 'sqlite';

export const MESSAGES = Object.freeze({
  alreadyInitialized: 'The system is already initialized',
  invalidParameters: 'Invalid parameters',
  usernameTooLong: `Username must be ${SETUP_USERNAME_MAX} characters or fewer`,
  passwordMismatch: 'Passwords do not match',
  passwordLength: `Password must contain between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
  systemError: 'System error',
  createFailed: 'Failed to create the administrator account',
  initFailed: 'Failed to initialize the system',
  success: 'System initialized successfully',
});

const SETUP_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS setups (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     version        TEXT NOT NULL,
     initialized_at INTEGER NOT NULL
   )`,
]);

const schemaByDb = new WeakMap();

export function ensureSetupSchema(DB) {
  let pending = schemaByDb.get(DB);
  if (!pending) {
    pending = (async () => {
      for (const sql of SETUP_SCHEMA) await DB.prepare(sql).run();
    })().catch((e) => {
      schemaByDb.delete(DB);
      throw e;
    });
    schemaByDb.set(DB, pending);
  }
  return pending;
}

export async function rootUserExists(DB) {
  const row = await DB.prepare('SELECT 1 AS ok FROM users WHERE role = ? LIMIT 1')
    .bind(ROOT_ROLE).first();
  return !!row;
}

export async function setupRowExists(DB) {
  await ensureSetupSchema(DB);
  const row = await DB.prepare('SELECT 1 AS ok FROM setups LIMIT 1').first();
  return !!row;
}

// Mirrors model.CheckSetup: an existing root with no setups row counts as
// initialized (upstream backfills the row at boot; we derive it instead).
export async function readSetupState(DB) {
  const [hasRoot, hasSetup] = [await rootUserExists(DB), await setupRowExists(DB)];
  return { initialized: hasRoot || hasSetup, rootInit: hasRoot, hasSetupRow: hasSetup };
}

export function setupStatusPayload(state) {
  if (state?.initialized) {
    return { status: true, root_init: false, database_type: '' };
  }
  return { status: false, root_init: !!state?.rootInit, database_type: DATABASE_TYPE };
}

// Upstream checks byte length (`len(string)`), not runes, against 12.
function byteLength(text) {
  return new TextEncoder().encode(text).length;
}
function runeLength(text) {
  return [...text].length;
}

export function validateSetupPayload(body) {
  const username = typeof body?.username === 'string' ? body.username : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const confirmPassword = typeof body?.confirmPassword === 'string' ? body.confirmPassword : '';
  if (byteLength(username) > SETUP_USERNAME_MAX) {
    return { ok: false, message: MESSAGES.usernameTooLong };
  }
  if (password !== confirmPassword) {
    return { ok: false, message: MESSAGES.passwordMismatch };
  }
  const length = runeLength(password);
  if (length < MIN_PASSWORD_LENGTH || length > MAX_PASSWORD_LENGTH) {
    return { ok: false, message: MESSAGES.passwordLength };
  }
  return {
    ok: true,
    values: {
      username,
      password,
      selfUseModeEnabled: body?.SelfUseModeEnabled === true || body?.selfUseModeEnabled === true,
      demoSiteEnabled: body?.DemoSiteEnabled === true || body?.demoSiteEnabled === true,
    },
  };
}

function randomAffCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return 'SETUP' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// Returns {ok, message, status} where status is an envelope-level error tag
// (already_initialized | invalid_parameters | ...), not an HTTP status.
export async function initializeSystem(DB, body, {
  hashPassword, now = Math.floor(Date.now() / 1000),
} = {}) {
  await ensureSetupSchema(DB);
  if (await setupRowExists(DB)) {
    return { ok: false, status: 'already_initialized', message: MESSAGES.alreadyInitialized };
  }
  if (await rootUserExists(DB)) {
    return { ok: false, status: 'already_initialized', message: MESSAGES.alreadyInitialized };
  }

  const validated = validateSetupPayload(body);
  if (!validated.ok) {
    return { ok: false, status: 'invalid_parameters', message: validated.message };
  }
  if (typeof hashPassword !== 'function') {
    return { ok: false, status: 'system_error', message: MESSAGES.systemError };
  }

  let passwordHash;
  try {
    passwordHash = await hashPassword(validated.values.password);
  } catch (e) {
    return { ok: false, status: 'system_error', message: `${MESSAGES.systemError}: ${e?.message || e}` };
  }

  // Single-statement guard: the NOT EXISTS is evaluated against the database at
  // execution time, so SQLite serialises two concurrent setup requests and only
  // the first one inserts a root.
  const insertUser = await DB.prepare(
    `INSERT INTO users
       (username, password_hash, email, role, status, group_name, display_name,
        quota, aff_code, created_at, updated_at)
     SELECT ?, ?, '', ?, 1, 'default', 'Root User', ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = ?)`
  ).bind(
    validated.values.username, passwordHash, ROOT_ROLE, ROOT_QUOTA,
    randomAffCode(), now, now, ROOT_ROLE,
  ).run();
  if (!(Number(insertUser?.meta?.changes) > 0)) {
    const raced = await rootUserExists(DB).catch(() => true);
    return raced
      ? { ok: false, status: 'already_initialized', message: MESSAGES.alreadyInitialized }
      : { ok: false, status: 'create_failed', message: MESSAGES.createFailed };
  }

  try {
    const insertSetup = await DB.prepare(
      `INSERT INTO setups (version, initialized_at)
       SELECT ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM setups)`
    ).bind(SETUP_VERSION, now).run();
    if (!(Number(insertSetup?.meta?.changes) > 0)) {
      // Another request finished between our root insert and this statement.
      // The system is initialized by that request; never overwrite it.
      return { ok: false, status: 'already_initialized', message: MESSAGES.alreadyInitialized };
    }
    await setOption(DB, 'SelfUseModeEnabled', validated.values.selfUseModeEnabled ? 'true' : 'false');
    await setOption(DB, 'DemoSiteEnabled', validated.values.demoSiteEnabled ? 'true' : 'false');
  } catch (e) {
    return { ok: false, status: 'init_failed', message: `${MESSAGES.initFailed}: ${e?.message || e}` };
  }

  return { ok: true, message: MESSAGES.success };
}

export async function readSetupRow(DB) {
  await ensureSetupSchema(DB);
  return DB.prepare('SELECT * FROM setups ORDER BY id ASC LIMIT 1').first();
}

// Kept for callers that want the upstream-shaped setup record (unused by the
// routes today; the dashboard only reads status/root_init/database_type).
export async function getSetup(DB) {
  const row = await readSetupRow(DB);
  return row ? { id: Number(row.id), version: String(row.version), initialized_at: Number(row.initialized_at) } : null;
}