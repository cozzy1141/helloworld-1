// users/fields.js — GAP-030 · upstream User fields missing from the D1 schema
// and the dashboard "self" projection.
//
// Reference: upstream QuantumNous/new-api model/user.go (User struct) and
// controller/user.go (buildSelfUserData / calculateUserPermissions).
//
// This module only declares and normalises data; it imports nothing from
// db.js/index.js so the unit tests can run without D1. The DDL below is meant
// to be appended to scripts/migrate.py by the integration session (see
// reports/iteration-030-user-fields.md) — schema.sql must not be edited here.

export const ROLE_USER = 1;
export const ROLE_ADMIN = 10;
export const ROLE_ROOT = 100;

export const USERNAME_MAX_LENGTH = 20;
export const DISPLAY_NAME_MAX_LENGTH = 20;
export const REMARK_MAX_LENGTH = 255;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

// ---- columns ---------------------------------------------------------------
//
// name -> { sql, ddl?, nullable?, deprecated? }
// `sql` is the column definition used by tests/fresh DDL. `ddl` is the ALTER
// statement the migration must run (D1 has no `ADD COLUMN IF NOT EXISTS`, so
// migrate.py has to check pragma table_info first, like it does for group_name).

export const USER_FIELD_COLUMNS = Object.freeze({
  display_name: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT ''",
  },
  remark: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN remark TEXT NOT NULL DEFAULT ''",
  },
  setting: {
    sql: "TEXT NOT NULL DEFAULT '{}'",
    ddl: "ALTER TABLE users ADD COLUMN setting TEXT NOT NULL DEFAULT '{}'",
  },
  inviter_id: {
    sql: 'INTEGER NOT NULL DEFAULT 0',
    ddl: 'ALTER TABLE users ADD COLUMN inviter_id INTEGER NOT NULL DEFAULT 0',
  },
  last_login_at: {
    sql: 'INTEGER NOT NULL DEFAULT 0',
    ddl: 'ALTER TABLE users ADD COLUMN last_login_at INTEGER NOT NULL DEFAULT 0',
  },
  auth_version: {
    sql: 'INTEGER NOT NULL DEFAULT 1',
    ddl: 'ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 1',
  },
  deleted_at: {
    sql: 'INTEGER',
    nullable: true,
    ddl: 'ALTER TABLE users ADD COLUMN deleted_at INTEGER',
  },
  stripe_customer: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN stripe_customer TEXT NOT NULL DEFAULT ''",
  },
  // Third-party identities. github_id already exists locally.
  discord_id: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN discord_id TEXT NOT NULL DEFAULT ''",
  },
  oidc_id: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN oidc_id TEXT NOT NULL DEFAULT ''",
  },
  wechat_id: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN wechat_id TEXT NOT NULL DEFAULT ''",
  },
  telegram_id: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN telegram_id TEXT NOT NULL DEFAULT ''",
  },
  linux_do_id: {
    sql: "TEXT NOT NULL DEFAULT ''",
    ddl: "ALTER TABLE users ADD COLUMN linux_do_id TEXT NOT NULL DEFAULT ''",
  },
  // Deprecated in upstream: the CF edition uses signed session cookies and
  // PATs (src/auth/access_token.js). Listed for parity only; the migration
  // intentionally does NOT add these.
  access_token: {
    sql: 'TEXT',
    nullable: true,
    deprecated: true,
    ddl: 'ALTER TABLE users ADD COLUMN access_token TEXT',
  },
  access_token_created_at: {
    sql: 'INTEGER',
    nullable: true,
    deprecated: true,
    ddl: 'ALTER TABLE users ADD COLUMN access_token_created_at INTEGER',
  },
});

export const USER_FIELD_ORDER = Object.freeze([
  'display_name', 'remark', 'setting', 'inviter_id', 'last_login_at',
  'auth_version', 'deleted_at', 'stripe_customer', 'discord_id', 'oidc_id',
  'wechat_id', 'telegram_id', 'linux_do_id',
]);

export const DEPRECATED_USER_FIELDS = Object.freeze(['access_token', 'access_token_created_at']);

// DDL the integration session applies, in dependency-free order.
export const USER_FIELD_DDL = Object.freeze(
  USER_FIELD_ORDER.map((name) => USER_FIELD_COLUMNS[name].ddl)
);

// Indexes upstream declares (model/user.go gorm tags). Created by migrate.py
// after the ALTERs; SQLite allows repeated CREATE INDEX IF NOT EXISTS.
export const USER_FIELD_INDEXES = Object.freeze([
  'CREATE INDEX IF NOT EXISTS idx_users_display_name ON users(display_name)',
  'CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)',
  'CREATE INDEX IF NOT EXISTS idx_users_inviter ON users(inviter_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_deleted ON users(deleted_at)',
  'CREATE INDEX IF NOT EXISTS idx_users_discord ON users(discord_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_oidc ON users(oidc_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_wechat ON users(wechat_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_telegram ON users(telegram_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_linux_do ON users(linux_do_id)',
  'CREATE INDEX IF NOT EXISTS idx_users_stripe ON users(stripe_customer)',
]);

// ---- user setting JSON (upstream dto.UserSetting) --------------------------

export const NOTIFY_TYPES = Object.freeze(['email', 'webhook', 'bark', 'gotify']);

export const USER_SETTING_DEFAULTS = Object.freeze({
  notify_type: '',
  quota_warning_threshold: 0,
  quota_warning_enabled: null,
  webhook_url: '',
  webhook_secret: '',
  notification_email: '',
  bark_url: '',
  gotify_url: '',
  gotify_token: '',
  gotify_priority: 0,
  upstream_model_update_notify_enabled: false,
  channel_notify_enabled: null,
  accept_unset_model_ratio_model: false,
  record_ip_log: false,
  sidebar_modules: '',
  billing_preference: '',
  language: '',
});

const USER_SETTING_KEYS = Object.freeze(Object.keys(USER_SETTING_DEFAULTS));

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Tolerates NULL/''/invalid JSON (upstream logs the unmarshal error and keeps
// defaults). Unknown keys are dropped so a write cannot smuggle arbitrary data
// into the JSON blob.
export function parseUserSetting(raw) {
  const setting = { ...USER_SETTING_DEFAULTS };
  if (raw === null || raw === undefined || raw === '') return setting;
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return setting; }
  }
  if (!isPlainObject(parsed)) return setting;
  for (const key of USER_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) setting[key] = parsed[key];
  }
  return setting;
}

export function serializeUserSetting(setting) {
  const clean = {};
  const src = isPlainObject(setting) ? setting : {};
  for (const key of USER_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const value = src[key];
    if (value === null) { clean[key] = null; continue; }
    if (typeof value === 'string' && value === '') continue;
    if (typeof value === 'number' && value === 0) continue;
    if (typeof value === 'boolean' && value === false) continue;
    clean[key] = value;
  }
  return JSON.stringify(clean);
}

// Merge only keys the caller actually supplied (controller/user.go:
// UpdateUserSetting keeps language/sidebar/billing and fields absent from the
// request).
export function mergeUserSetting(current, patch) {
  const base = parseUserSetting(current);
  if (!isPlainObject(patch)) return base;
  for (const key of USER_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) base[key] = patch[key];
  }
  return base;
}

// Sidebar modules are stored as a JSON string upstream (`sidebar_modules`).
// Accept the object form the dashboard may send and stringify it once.
export function normalizeSidebarModules(value) {
  if (typeof value === 'string') return value;
  if (isPlainObject(value) || Array.isArray(value)) return JSON.stringify(value);
  return null;
}

// ---- validation / normalisation -------------------------------------------

export function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export function isValidEmail(email) {
  const e = normalizeEmail(email);
  return e.length > 0 && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

export function validateUsername(username) {
  const value = String(username ?? '').trim();
  if (!value) return { ok: false, message: '用户名不能为空' };
  if (value.length > USERNAME_MAX_LENGTH) {
    return { ok: false, message: `用户名不能超过 ${USERNAME_MAX_LENGTH} 个字符` };
  }
  return { ok: true, value };
}

export function validateDisplayName(displayName) {
  const value = String(displayName ?? '').trim();
  if (value.length > DISPLAY_NAME_MAX_LENGTH) {
    return { ok: false, message: `显示名称不能超过 ${DISPLAY_NAME_MAX_LENGTH} 个字符` };
  }
  return { ok: true, value };
}

export function validateRemark(remark) {
  const value = String(remark ?? '').trim();
  if (value.length > REMARK_MAX_LENGTH) {
    return { ok: false, message: `备注不能超过 ${REMARK_MAX_LENGTH} 个字符` };
  }
  return { ok: true, value };
}

export function validatePassword(password) {
  const value = String(password ?? '');
  if (value.length < PASSWORD_MIN_LENGTH || value.length > PASSWORD_MAX_LENGTH) {
    return {
      ok: false,
      message: `密码长度需为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 个字符`,
    };
  }
  return { ok: true, value };
}

// ---- self-user projection -------------------------------------------------

// Mirrors model.GetSelfUserById's SELECT list. `password_hash` is selected
// only for the CASE alias so the hash itself is never returned to callers.
export const SELF_USER_COLUMNS = Object.freeze([
  'id', 'username', 'display_name', 'role', 'status', 'email',
  'github_id', 'discord_id', 'oidc_id', 'wechat_id', 'telegram_id',
  'group_name', 'quota', 'used_quota', 'request_count', 'aff_code', 'aff_count',
  'aff_quota', 'aff_history_quota', 'inviter_id', 'linux_do_id', 'setting',
  'stripe_customer', 'auth_version', 'created_at', 'last_login_at',
  "CASE WHEN password_hash <> '' THEN 1 ELSE 0 END AS has_password",
].join(', '));

// controller/user.go:calculateUserPermissions.
export function calculateUserPermissions(role) {
  if (role === ROLE_ROOT) {
    return { sidebar_settings: false, sidebar_modules: {} };
  }
  if (role >= ROLE_ADMIN) {
    return { sidebar_settings: true, sidebar_modules: { admin: { setting: false } } };
  }
  return { sidebar_settings: true, sidebar_modules: { admin: false } };
}

// controller/user.go:buildSelfUserData. `adminPermissions` maps to upstream
// authz.Capabilities and is passed by the caller (keeps this module pure).
export function selfUserView(row, { adminPermissions = [] } = {}) {
  const setting = parseUserSetting(row?.setting);
  const permissions = calculateUserPermissions(row?.role);
  permissions.admin_permissions = adminPermissions;
  return {
    id: row?.id,
    username: row?.username,
    display_name: row?.display_name || row?.username || '',
    has_password: Number(row?.has_password ?? (row?.password_hash ? 1 : 0)) === 1,
    role: row?.role,
    status: row?.status,
    email: row?.email || '',
    github_id: row?.github_id || '',
    discord_id: row?.discord_id || '',
    oidc_id: row?.oidc_id || '',
    wechat_id: row?.wechat_id || '',
    telegram_id: row?.telegram_id || '',
    group: row?.group_name || 'default',
    quota: row?.quota ?? 0,
    used_quota: row?.used_quota ?? 0,
    request_count: row?.request_count ?? 0,
    aff_code: row?.aff_code || '',
    aff_count: row?.aff_count ?? 0,
    aff_quota: row?.aff_quota ?? 0,
    aff_history_quota: row?.aff_history_quota ?? 0,
    inviter_id: row?.inviter_id ?? 0,
    linux_do_id: row?.linux_do_id || '',
    setting: row?.setting || '',
    stripe_customer: row?.stripe_customer || '',
    sidebar_modules: setting.sidebar_modules || '',
    permissions,
  };
}
