// newapi · email verification codes & password recovery (iteration 15)
// Faithful to upstream: controller/verification.go (send email code),
// controller/email.go + api/user/reset (password recovery via emailed token),
// and common/random.go (crypto/rand codes). Codes are random strings; the DB
// stores only their SHA-256 hash. Delivery is pluggable: in production a
// generic HTTP mail webhook is used when configured; with EMAIL_MOCK=1 the
// plaintext code is echoed in the API response so the offline backtest can
// exercise the full flow without any external mail provider (mirrors the
// GITHUB_OAUTH_MOCK pattern from iteration 14).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validEmail(email) {
  const s = String(email || '').trim();
  return s.length <= 120 && EMAIL_RE.test(s);
}

export function normalizeEmail(email) {
  // Email addresses are case-insensitive for identity purposes; lowercase to
  // keep issue/consume lookups consistent (upstream stores as given but the
  // verification record is keyed by the submitted address).
  return String(email || '').trim().toLowerCase();
}

// Uniform random alphanumeric code of a given length via WebCrypto rejection
// sampling (no modulo bias). Alphabet excludes ambiguous 0/O/1/l/I to match
// human-friendly codes; reset tokens use the full hex alphabet separately.
export function randomCode(length = 6, alphabet = '0123456789') {
  const chars = [...alphabet];
  const n = chars.length;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let out = '';
  while (out.length < length) {
    crypto.getRandomValues(buf);
    if (buf[0] >= limit) continue;
    out += chars[buf[0] % n];
  }
  return out;
}

// UUID-like token without dashes (32 hex), matching upstream password reset
// (code = strings.ReplaceAll(uuid.NewString(), "-", "")).
export function resetToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 12-character random password for password recovery (upstream generates a
// 12-char random password and returns it to the user).
export function randomPassword(length = 12) {
  return randomCode(length, 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789');
}

// Attempt delivery of a code/token via a generic HTTP webhook. The webhook
// receives {to, subject, code, purpose, ttl} as JSON. Returns true when a
// webhook was configured and responded 2xx; false otherwise. Delivery is
// best-effort — issuing the code never fails because mail is down.
// Shared underlying POST for every pluggable delivery channel below.
// Returns true only when a webhook was configured and responded 2xx.
// Never throws: delivery failure is data for the caller, not an exception.
async function postWebhook(env, payload, { timeoutMs = 0 } = {}) {
  const url = env?.MAIL_WEBHOOK_URL || '';
  if (!url) return false;
  try {
    const opts = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    };
    if (timeoutMs > 0) opts.signal = AbortSignal.timeout(timeoutMs);
    const r = await fetch(url, opts);
    return r.ok;
  } catch {
    return false;
  }
}

export async function deliverCode(env, { to, code, purpose, ttl }) {
  const subject = purpose === 'reset'
    ? '重置您的账户密码'
    : '您的邮箱验证码';
  return postWebhook(env, { to, subject, code, purpose, ttl });
}

// GAP-033 slice3: account-security notices (upstream
// service/account_security.go NotifyAccountSecurityChange at 185e1e5).
// Returns notification_failed (true = caller must set notification_warning):
//   empty recipient        -> false, no delivery attempt (upstream :48-50)
//   EMAIL_MOCK=1           -> false (local mock channel counts as delivered)
//   webhook 2xx            -> false
//   no webhook / non-2xx / network error / timeout -> true
// The body is constant plain text per event: it never interpolates a
// recipient, token, proof or credential, so a webhook consumer rendering
// the content as HTML cannot be fed attacker-controlled markup by us.
const SECURITY_NOTICE_TEXT = Object.freeze({
  login_unlinked: 'A third-party login was unlinked from your account. If this was not you, secure your account immediately and contact an administrator.',
  email_changed: 'The email address on your account was changed. If this was not you, secure your account immediately and contact an administrator.',
  email_confirmed: 'A new email address was confirmed on your account. If this was not you, secure your account immediately and contact an administrator.',
});

export async function notifyAccountSecurityChange(env, to, event) {
  const recipient = String(to || '').trim();
  if (!recipient) return false;
  if (String(env?.EMAIL_MOCK || '') === '1') return false;
  const appName = String(env?.APP_NAME || 'NewAPI');
  const content = SECURITY_NOTICE_TEXT[event]
    || 'Your account security settings changed. If this was not you, secure your account immediately and contact an administrator.';
  const delivered = await postWebhook(env, {
    to: recipient,
    subject: `${appName} 安全通知`,
    content,
    event: String(event || ''),
    purpose: 'security-notice',
  }, { timeoutMs: 10000 });
  return !delivered;
}
