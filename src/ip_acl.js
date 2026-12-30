// newapi · token IP allowlist (upstream: model/token.go::GetIpLimits +
// common/ip.go::IsIpInCIDRList + middleware/auth.go token-IP check).
//
// Pure standard-library logic, no I/O, no Node builtins, safe in a Cloudflare
// Worker. The client IP is taken from Cloudflare's trusted `CF-Connecting-IP`
// header (with `x-forwarded-for` as a local-dev / non-CF fallback). Upstream
// new-api does the same check right after token auth: if a token has IP
// limits and the client IP is unresolvable or outside every entry, the request
// is rejected with 403 (fail closed).
//
// Upstream GetIpLimits(): strip spaces, split by newline / comma, drop empty
// entries. IsIpInCIDRList(): for each entry try CIDR containment first, then
// fall back to an exact single-IP match. This module mirrors both.

/** Normalize a raw allow_ips value into a de-duplicated, non-empty list.
 *  Accepts a string (comma/newline/space separated) or an array. */
export function parseAllowIps(raw) {
  if (raw === null || raw === undefined) return [];
  let parts;
  if (Array.isArray(raw)) {
    parts = raw;
  } else {
    parts = String(raw).split(/[\n,]/);
  }
  const out = [];
  const seen = new Set();
  for (const item of parts) {
    const v = String(item == null ? '' : item).replace(/\s+/g, '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** Parse an IPv4 string to a 0..2^32-1 integer, or null. Strict dotted quad. */
function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const oct = m[i];
    if (oct.length > 1 && oct[0] === '0') return null; // no leading zeros
    const v = Number(oct);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

/** Parse an IPv6 string to a BigInt (128-bit), or null.
 *  Handles `::` compression, embedded IPv4 (::ffff:a.b.c.d), upper/lowercase. */
function parseIPv6(s) {
  if (!s || s.indexOf(':') < 0) return null;
  s = s.toLowerCase();
  const zi = s.indexOf('%'); // strip zone id
  if (zi >= 0) s = s.slice(0, zi);

  // Expand a trailing embedded IPv4 (e.g. ::ffff:192.0.2.1) into two hex groups.
  const lastC = s.lastIndexOf(':');
  const tail = s.slice(lastC + 1);
  if (tail.indexOf('.') >= 0) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = s.slice(0, lastC + 1) + hi + ':' + lo;
  }

  const dcCount = (s.match(/::/g) || []).length;
  if (dcCount > 1) return null;
  let left, right;
  if (dcCount === 1) {
    const idx = s.indexOf('::');
    left = s.slice(0, idx);
    right = s.slice(idx + 2);
  } else {
    left = s;
    right = '';
  }
  const groupsOf = (part) => {
    if (part === '') return [];
    const out = [];
    for (const p of part.split(':')) {
      if (p === '' || !/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  const lg = groupsOf(left);
  const rg = groupsOf(right);
  if (lg === null || rg === null) return null;
  let groups;
  if (dcCount === 1) {
    const zeros = 8 - lg.length - rg.length;
    if (zeros < 0) return null;
    groups = lg.concat(new Array(zeros).fill(0), rg);
  } else {
    if (lg.length + rg.length !== 8) return null;
    groups = lg.concat(rg);
  }
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) val = (val << 16n) | BigInt(g);
  return val;
}

/** Normalize any IP string to { version: 4|6, value: BigInt }, or null. */
function parseIP(s) {
  if (typeof s !== 'string') return null;
  s = s.trim();
  if (!s) return null;
  if (s.indexOf(':') >= 0) {
    const v = parseIPv6(s);
    if (v === null) return null;
    // Go's net.IP.Equal treats IPv4-mapped IPv6 (::ffff:a.b.c.d) as equal to
    // its plain IPv4 form. Upstream IsIpInCIDRList relies on that, so normalize
    // mapped addresses to version 4 (high 96 bits == 0xffff marker).
    if ((v >> 32n) === 0xffffn) {
      return { version: 4, value: v & 0xffffffffn };
    }
    return { version: 6, value: v };
  }
  const v = parseIPv4(s);
  return v === null ? null : { version: 4, value: BigInt(v) };
}

/** Whether a single allowlist entry matches the client IP.
 *  Mirrors upstream IsIpInCIDRList(): CIDR containment first, then exact IP. */
export function ipMatchesEntry(clientIP, entry) {
  const ip = parseIP(clientIP);
  if (!ip || entry === undefined || entry === null) return false;
  entry = String(entry).trim();
  if (!entry) return false;

  const slash = entry.lastIndexOf('/');
  if (slash >= 0) {
    const baseStr = entry.slice(0, slash);
    const bitsStr = entry.slice(slash + 1);
    if (!/^\d+$/.test(bitsStr)) return false;
    const bits = Number(bitsStr);
    const base = parseIP(baseStr);
    if (!base || base.version !== ip.version) return false;
    const max = base.version === 4 ? 32 : 128;
    if (bits < 0 || bits > max) return false;
    if (bits === 0) return true;
    const shift = BigInt(max - bits);
    const mask = ((1n << BigInt(bits)) - 1n) << shift;
    return (ip.value & mask) === (base.value & mask);
  }

  // Single IP (upstream fallback: net.ParseIP(entry) && ip.Equal).
  const single = parseIP(entry);
  if (!single || single.version !== ip.version) return false;
  return single.value === ip.value;
}

/** Final decision for a token with an allowlist.
 *  Returns { enforced:false } when no limits configured (request proceeds).
 *  Returns { enforced:true, allowed:true, matched } on a hit.
 *  Returns { enforced:true, allowed:false, reason } otherwise (fail closed). */
export function checkIpAllowlist(rawAllowIps, clientIP) {
  const entries = parseAllowIps(rawAllowIps);
  if (entries.length === 0) return { enforced: false, allowed: true };
  if (!clientIP || parseIP(clientIP) === null) {
    return { enforced: true, allowed: false, reason: 'unresolved_client_ip' };
  }
  for (const entry of entries) {
    if (ipMatchesEntry(clientIP, entry)) {
      return { enforced: true, allowed: true, matched: entry };
    }
  }
  return { enforced: true, allowed: false, reason: 'ip_not_allowed' };
}

/** Extract the client IP from a Request using Cloudflare's trusted header. */
export function clientIpFromRequest(request) {
  if (!request || !request.headers) return '';
  const cf = request.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return cf.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff && xff.trim()) return xff.split(',')[0].trim();
  return '';
}
