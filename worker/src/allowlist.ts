/**
 * Code-host allowlist for the Worker proxy (blueprint Phase 9).
 *
 * The allowlist is data, not code: it can come from a KV entry or a Worker var
 * so widening/narrowing it is a redeploy (or KV write), never a browser bundle
 * rebuild.
 *
 * SSRF: literal RFC1918 / loopback / link-local / metadata addresses and
 * `localhost`-style names are rejected before the allowlist is even consulted.
 * The allowlist remains the primary control because a Worker cannot resolve DNS
 * to re-check a hostname at connect time; only vetted hosts are reachable.
 */

export const ALLOWLIST_KV_KEY = "CODE_ALLOWLIST";

/** Code hosts allowed by default. Keep in sync with src/execution/fetch.ts. */
export const DEFAULT_CODE_ALLOWLIST: readonly string[] = [
  "registry.npmjs.org",
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "api.github.com",
  "models.dev",
];

export interface KvLike {
  get(key: string): Promise<string | null>;
}

export class AllowlistError extends Error {
  readonly code = "CODE_HOST_NOT_ALLOWED";
  readonly status = 403;
  readonly host: string;
  readonly allowlist: readonly string[];
  constructor(host: string, allowlist: readonly string[]) {
    super(
      `拒绝代理 ${host}：不在代码白名单内。白名单：${allowlist.join(", ")}`,
    );
    this.name = "AllowlistError";
    this.host = host;
    this.allowlist = allowlist;
  }
}

export class SsrfError extends Error {
  readonly code = "SSRF_BLOCKED";
  readonly status = 403;
  readonly host: string;
  readonly reason: string;
  constructor(host: string, reason: string) {
    super(`拒绝代理 ${host}：${reason}`);
    this.name = "SsrfError";
    this.host = host;
    this.reason = reason;
  }
}

export class BadTargetError extends Error {
  readonly code = "BAD_TARGET";
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "BadTargetError";
  }
}

function cleanEntry(entry: string): string {
  let value = entry.trim().toLowerCase();
  if (!value) return "";
  if (value.includes("://")) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return "";
    }
  } else {
    value = value.split("/")[0].split("@").pop() ?? value;
    value = value.replace(/:\d+$/, "");
  }
  return value.replace(/\.$/, "");
}

/** Accept an array or a comma/whitespace separated string; dedupe and lower-case. */
export function normalizeAllowlist(input: readonly string[] | string | undefined): string[] {
  if (!input) return [];
  const raw = typeof input === "string" ? input.split(/[\s,]+/) : input;
  const out = new Set<string>();
  for (const entry of raw) {
    const clean = cleanEntry(String(entry));
    if (clean) out.add(clean);
  }
  return [...out];
}

export function parseAllowlistConfig(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return normalizeAllowlist(parsed.map(String));
    } catch {
      // Fall through to comma parsing below.
    }
  }
  return normalizeAllowlist(text);
}

/**
 * Resolve the active allowlist: KV first, then a var, then defaults. Reading
 * from KV on every request is cheap and means a KV write takes effect without a
 * redeploy; a var change takes effect on redeploy. Neither needs a browser build.
 */
export async function loadAllowlist(source: {
  kv?: KvLike;
  env?: string;
} = {}): Promise<{ allowlist: string[]; origin: "kv" | "env" | "default" }> {
  if (source.kv) {
    try {
      const fromKv = parseAllowlistConfig(await source.kv.get(ALLOWLIST_KV_KEY));
      if (fromKv && fromKv.length > 0) return { allowlist: fromKv, origin: "kv" };
    } catch {
      // A broken KV read must not open the proxy; fall through to env/defaults.
    }
  }
  const fromEnv = parseAllowlistConfig(source.env);
  if (fromEnv && fromEnv.length > 0) return { allowlist: fromEnv, origin: "env" };
  return { allowlist: [...DEFAULT_CODE_ALLOWLIST], origin: "default" };
}

/** Exact host, or `*.suffix` for subdomains (apex not included). */
export function hostMatches(host: string, rule: string): boolean {
  const h = cleanEntry(host);
  const r = cleanEntry(rule);
  if (!h || !r) return false;
  if (r.startsWith("*.")) return h.endsWith(r.slice(1)) && h !== r.slice(2);
  return h === r;
}

export function isHostAllowed(host: string, allowlist: readonly string[]): boolean {
  return allowlist.some((rule) => hostMatches(host, rule));
}

function isPrivateIpv4(host: string): string | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return undefined;
  const octets = parts.map(Number);
  if (octets.some((o) => o > 255)) return undefined;
  const [a, b] = octets;
  if (a === 10) return "RFC1918 10.0.0.0/8";
  if (a === 127) return "loopback 127.0.0.0/8";
  if (a === 0) return "0.0.0.0/8";
  if (a === 169 && b === 254) return "link-local / metadata 169.254.0.0/16";
  if (a === 172 && b >= 16 && b <= 31) return "RFC1918 172.16.0.0/12";
  if (a === 192 && b === 168) return "RFC1918 192.168.0.0/16";
  if (a === 100 && b >= 64 && b <= 127) return "CGNAT 100.64.0.0/10";
  if (a === 198 && (b === 18 || b === 19)) return "benchmark 198.18.0.0/15";
  if (a === 192 && b === 0) return "192.0.0.0/24";
  if (a === 192 && b === 0 && octets[2] === 2) return "documentation 192.0.2.0/24";
  if (a >= 224) return "multicast/reserved 224.0.0.0/4";
  return undefined;
}

function isPrivateIpv6(host: string): string | undefined {
  let h = host;
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h.includes(":")) return undefined;
  const lower = h.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return "IPv6 loopback ::1";
  if (lower === "::") return "IPv6 unspecified ::";
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return "IPv6 ULA fc00::/7";
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return "IPv6 link-local fe80::/10";
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  if (lower.startsWith("::ffff:")) {
    const hex = lower.slice("::ffff:".length).match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const a = parseInt(hex[1], 16);
      const b = parseInt(hex[2], 16);
      return isPrivateIpv4(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
    }
  }
  return undefined;
}

/** Returns a reason string when the host is a blocked local/metadata address. */
export function blockedHostReason(host: string): string | undefined {
  const h = cleanEntry(host);
  if (!h) return "空 host";
  if (h === "localhost" || h.endsWith(".localhost")) return "localhost";
  if (h.endsWith(".local") || h.endsWith(".internal") || h === "metadata.google.internal") {
    return "内部域名";
  }
  return isPrivateIpv4(h) ?? isPrivateIpv6(h);
}

export interface ValidateTargetOptions {
  /** Allow plain http (tests / local fixtures only). */
  allowHttp?: boolean;
  /** Allow non-default ports (tests only). */
  allowNonDefaultPort?: boolean;
}

/**
 * Validate a proxy target. Order: shape → SSRF → allowlist, so an attacker
 * learning the allowlist cannot probe private ranges.
 */
export function validateProxyTarget(
  raw: string,
  allowlist: readonly string[],
  options: ValidateTargetOptions = {},
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadTargetError(`目标 URL 非法: ${raw.slice(0, 200)}`);
  }
  if (url.protocol !== "https:" && !(options.allowHttp && url.protocol === "http:")) {
    throw new BadTargetError(`只允许 https 目标（收到 ${url.protocol}）`);
  }
  if (url.username || url.password) throw new BadTargetError("目标 URL 不得内嵌凭据");
  const host = url.hostname.toLowerCase();
  if (!host) throw new BadTargetError("目标 URL 缺少 host");
  if (!options.allowNonDefaultPort) {
    const port = url.port;
    if (port && !(port === "443" || (options.allowHttp && port === "80"))) {
      throw new SsrfError(host, `非默认端口 ${port}`);
    }
  }
  const blocked = blockedHostReason(host);
  if (blocked) throw new SsrfError(host, blocked);
  if (!isHostAllowed(host, allowlist)) throw new AllowlistError(host, allowlist);
  return url;
}