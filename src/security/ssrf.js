// newapi · iteration H · SSRF filter for channel base_url (pure logic, no bindings).
//
// Modelled on upstream QuantumNous/new-api (verified at 185e1e5):
//   common/ssrf_protection.go        private-IP nets, domain/IP allow/block
//                                    lists, port ranges, resolved-IP check
//   setting/system_setting/fetch_setting.go  defaultFetchSetting
//   service/http_client.go           redirects re-validated per hop
// Defaults follow fetch_setting: protection on, private IPs denied, domain and
// IP lists in BLACKLIST mode (every domain received `false` from the
// setting-config layer, so this is the active runtime default), ports
// 80/443/8080/8443, ApplyIPFilterForDomain on (DNS answers are checked).
//
// Workers cannot pin a resolved IP for the subsequent fetch(), so DNS rebinding
// cannot be fully closed here; `validateUrlResolved` (DoH pre-resolution) only
// narrows it. Callers must keep `redirect: 'manual'` on the upstream fetch
// (upstream re-validates every redirect hop).

const PRIVATE_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];
const PRIVATE_V6 = [
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
  '2001:db8::/32', '100::/64', '2001::/23',
];
// Names that always point inside a network boundary regardless of DNS.
const INTERNAL_SUFFIXES = ['localhost', 'local', 'internal', 'localdomain', 'lan', 'home.arpa'];

export const DEFAULT_ALLOWED_PORTS = ['80', '443', '8080', '8443'];

export function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || ''));
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x <= 255) ? b : null;
}

export function parseIPv6(input) {
  let s = String(input || '').replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;
  if (s.includes('.')) {
    const cut = s.lastIndexOf(':');
    const v4 = parseIPv4(s.slice(cut + 1));
    if (!v4) return null;
    s = `${s.slice(0, cut + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  let groups;
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const tail = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  const bytes = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  return bytes;
}

// Returns a byte array (4 or 16 long) or null when `host` is not an IP literal.
export function parseIp(host) {
  return parseIPv4(host) || parseIPv6(host);
}

function parseCidr(entry) {
  const [addr, bitsRaw] = String(entry || '').trim().split('/');
  const bytes = parseIp(addr);
  if (!bytes) return null;
  const max = bytes.length * 8;
  const bits = bitsRaw === undefined ? max : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { bytes, bits };
}

function inCidr(ip, cidr) {
  if (!cidr || ip.length !== cidr.bytes.length) return false;
  let bits = cidr.bits;
  for (let i = 0; i < ip.length && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((ip[i] & mask) !== (cidr.bytes[i] & mask)) return false;
  }
  return true;
}

const PRIV4 = PRIVATE_V4.map(parseCidr);
const PRIV6 = PRIVATE_V6.map(parseCidr);
const V4_MAPPED = parseCidr('::ffff:0:0/96');
const V4_COMPAT = parseCidr('::/96');
const NAT64 = parseCidr('64:ff9b::/96');

// IPv6 forms that embed an IPv4 address are judged by the embedded address.
function embeddedV4(ip) {
  if (ip.length !== 16) return null;
  if (inCidr(ip, V4_MAPPED) || inCidr(ip, NAT64) || inCidr(ip, V4_COMPAT)) return ip.slice(12);
  return null;
}

export function isPrivateIp(host) {
  const ip = Array.isArray(host) ? host : parseIp(host);
  if (!ip) return false;
  if (ip.length === 4) return PRIV4.some((c) => inCidr(ip, c));
  if (PRIV6.some((c) => inCidr(ip, c))) return true;
  const v4 = embeddedV4(ip);
  return v4 ? PRIV4.some((c) => inCidr(v4, c)) : false;
}

export function ipInList(host, list) {
  const ip = Array.isArray(host) ? host : parseIp(host);
  if (!ip) return false;
  const v4 = embeddedV4(ip);
  return (list || []).some((entry) => {
    const c = parseCidr(entry);
    return inCidr(ip, c) || (v4 ? inCidr(v4, c) : false);
  });
}

// Upstream `isDomainListed`: exact match, or for a `*.example.com` entry a
// suffix match (`HasSuffix("."+suffix) || == suffix`, so it also matches the
// bare `example.com`). Substring matches never count.
export function domainInList(host, list) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  return (list || []).some((raw) => {
    const d = String(raw || '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
    return d !== '' && (h === d || h.endsWith(`.${d}`));
  });
}

export function isInternalHostname(host) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (h === '') return true;
  if (!h.includes('.') && !parseIp(h)) return true; // single-label intranet name
  return INTERNAL_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

// Names that are never a legitimate channel upstream even when private IPs
// are allowed (upstream has no such list; this is a deliberate hardening).
const ALWAYS_BLOCKED = ['metadata.google.internal', 'metadata.google.internal.', 'metadata', 'instance-data'];

export function portAllowed(port, allowed) {
  const list = (allowed || []).map((p) => String(p).trim()).filter(Boolean);
  if (list.length === 0) return true; // empty list = no port restriction (upstream)
  const n = Number(port);
  return list.some((entry) => {
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(entry);
    if (m) return n >= Number(m[1]) && n <= Number(m[2]);
    return /^\d+$/.test(entry) && Number(entry) === n;
  });
}

function splitList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
}
function flag(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}
function mode(v) {
  return String(v ?? '').trim().toLowerCase() === 'whitelist' ? 'whitelist' : 'blacklist';
}

// Env names mirror the fetch_setting JSON fields (prefixed for env use).
// Defaults = setting/system_setting/fetch_setting.go defaultFetchSetting.
export function loadSsrfConfig(env = {}) {
  return {
    enabled: flag(env.SSRF_PROTECTION_ENABLED, true),
    allowPrivateIp: flag(env.SSRF_ALLOW_PRIVATE_IP, false),
    domainFilterMode: mode(env.SSRF_DOMAIN_FILTER_MODE),
    domainList: splitList(env.SSRF_DOMAIN_LIST),
    ipFilterMode: mode(env.SSRF_IP_FILTER_MODE),
    ipList: splitList(env.SSRF_IP_LIST),
    allowedPorts: env.SSRF_ALLOWED_PORTS === undefined
      ? [...DEFAULT_ALLOWED_PORTS] : splitList(env.SSRF_ALLOWED_PORTS),
    applyIpFilterForDomain: flag(env.SSRF_APPLY_IP_FILTER_FOR_DOMAIN, true),
  };
}

function deny(reason) { return { ok: false, reason }; }

function checkIp(ip, cfg) {
  if (!cfg.allowPrivateIp && isPrivateIp(ip)) return 'private or reserved IP address is not allowed';
  const listed = ipInList(ip, cfg.ipList);
  if (cfg.ipFilterMode === 'whitelist') {
    if (!listed) return 'IP address is not in the allowed list';
  } else if (listed) return 'IP address is in the blocked list';
  return '';
}

// Synchronous validation of a channel base_url. An empty value is accepted
// (the channel then falls back to the deployment default upstream).
export function validateUrl(raw, cfg = loadSsrfConfig()) {
  const value = String(raw ?? '').trim();
  if (value === '') return { ok: true, url: null };
  if (/[\u0000- \\]/.test(value)) return deny('base_url contains whitespace, control characters or backslashes');
  let url;
  try { url = new URL(value); } catch { return deny('base_url is not a valid URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return deny('base_url must use http or https');
  if (url.username || url.password) return deny('base_url must not contain credentials');
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '') return deny('base_url has no host');
  if (!cfg.enabled) return { ok: true, url, host };

  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (!portAllowed(port, cfg.allowedPorts)) return deny(`port ${port} is not allowed`);

  const ip = parseIp(host);
  if (ip) {
    const reason = checkIp(ip, cfg);
    return reason ? deny(reason) : { ok: true, url, host, isIp: true };
  }
  if (ALWAYS_BLOCKED.includes(host)) return deny('cloud instance metadata endpoint is not allowed');
  if (!cfg.allowPrivateIp && isInternalHostname(host)) return deny('internal hostname is not allowed');
  const listed = domainInList(host, cfg.domainList);
  if (cfg.domainFilterMode === 'whitelist') {
    if (!listed) return deny('domain is not in the allowed list');
  } else if (listed) return deny('domain is in the blocked list');
  return { ok: true, url, host, isIp: false };
}

export const DEFAULT_DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
// Short positive-only cache. A rebinding attacker controls the TTL of the
// authoritative answer, but this cache bounds how often we pay a DoH round trip
// and how long a benign answer can mask a later private one. It does NOT close
// the resolve-then-connect race (Workers cannot pin the resolved IP).
export const DEFAULT_DNS_CACHE_TTL_SEC = 30;
const DNS_CACHE = new Map();

export function clearDnsCache() { DNS_CACHE.clear(); }
export function dnsCacheSize() { return DNS_CACHE.size; }

// DNS-over-HTTPS resolver (JSON API). Returns the A/AAAA addresses of `host`.
export async function resolveHostDoH(host, fetchImpl = fetch, endpoint = DEFAULT_DOH_ENDPOINT) {
  const out = [];
  for (const type of ['A', 'AAAA']) {
    const res = await fetchImpl(`${endpoint}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
    });
    if (!res.ok) throw new Error(`DoH lookup failed: ${res.status}`);
    const data = await res.json();
    for (const a of data.Answer || []) {
      if ((a.type === 1 || a.type === 28) && parseIp(a.data)) out.push(a.data);
    }
  }
  return out;
}

// Cached DoH lookup. Successful answers are cached per (endpoint, host) for
// `ttlSec`; failures and empty answers are never cached (they stay fail-closed
// on every attempt). `now` is injectable so expiry is testable without sleeping.
export async function resolveHostCached(host, opts = {}) {
  const {
    fetchImpl = fetch,
    endpoint = DEFAULT_DOH_ENDPOINT,
    ttlSec = DEFAULT_DNS_CACHE_TTL_SEC,
    now = Date.now,
    cache = DNS_CACHE,
  } = opts;
  const key = `${endpoint}|${String(host || '').toLowerCase()}`;
  const at = Number(now());
  const hit = cache.get(key);
  if (hit && hit.expiresAt > at) return hit.addrs.slice();
  const addrs = await resolveHostDoH(host, fetchImpl, endpoint);
  const ttl = Number(ttlSec);
  if (addrs.length > 0 && Number.isFinite(ttl) && ttl > 0) {
    cache.set(key, { addrs: addrs.slice(), expiresAt: at + ttl * 1000 });
  }
  return addrs;
}

// validateUrl + resolved-address check for domain hosts (upstream
// ApplyIPFilterForDomain). Runs the DNS step whenever protection is on for a
// domain host, unless private IPs are explicitly allowed and the IP filter is
// not applied to domains. A failed or empty lookup is rejected (fail closed).
export async function validateUrlResolved(raw, cfg = loadSsrfConfig(), resolve = resolveHostDoH) {
  const res = validateUrl(raw, cfg);
  if (!res.ok || !res.url || res.isIp || !cfg.enabled) return res;
  if (cfg.allowPrivateIp && !cfg.applyIpFilterForDomain) return res;
  let addrs;
  try { addrs = await resolve(res.host); } catch { return deny('DNS resolution failed'); }
  if (!addrs || addrs.length === 0) return deny('domain does not resolve');
  for (const addr of addrs) {
    const ip = parseIp(addr);
    if (!ip) return deny('DNS returned an invalid address');
    if (!cfg.allowPrivateIp && isPrivateIp(ip)) return deny('domain resolves to a private or reserved IP address');
    if (cfg.applyIpFilterForDomain) {
      const reason = checkIp(ip, cfg);
      if (reason) return deny(`resolved ${reason}`);
    }
  }
  return res;
}
