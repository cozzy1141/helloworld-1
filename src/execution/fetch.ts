/**
 * Browser-side code-network fetch (blueprint Phase 9).
 *
 * Every code-class request — npm/pip package tarballs, documentation, GitHub
 * raw files, model-catalog refresh — must go through the Worker proxy. Calling
 * `fetch()` on a code host directly is a lint error
 * (`eslint-rules/no-direct-code-fetch.mjs`) and is rejected here at runtime:
 * a non-allowlisted host throws `CodeHostBlockedError` whose message names the
 * allowlist.
 *
 * The allowlist mirrors the Worker default; the Worker is the authority (it can
 * be changed by KV/var without rebuilding this bundle). This client only decides
 * *whether to proxy*, never bypasses the Worker.
 *
 * Credentials never travel to code hosts: request headers and code env are
 * scrubbed here, and the Worker scrubs again before the upstream call.
 */

/** Must match worker/src/allowlist.ts DEFAULT_CODE_ALLOWLIST. */
export const DEFAULT_CODE_ALLOWLIST: readonly string[] = [
  "registry.npmjs.org",
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "api.github.com",
  "models.dev",
];

export const CODE_PROXY_ENDPOINT = "/api/code";

const BLOCKED_REQUEST_HEADERS =
  /^(authorization|cookie|set-cookie|proxy-authorization)$/i;
const SECRET_HEADER = /(?:^|[-_])(?:token|secret|api[-_]?key|password|credential)(?:$|[-_])/i;
const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL)/i;

export class CodeHostBlockedError extends Error {
  readonly code = "CODE_HOST_NOT_ALLOWED";
  readonly host: string;
  readonly allowlist: readonly string[];
  constructor(host: string, allowlist: readonly string[]) {
    super(
      `拒绝直连代码 host ${host}：代码类网络必须经 Worker 代理。白名单：${allowlist.join(", ")}`,
    );
    this.name = "CodeHostBlockedError";
    this.host = host;
    this.allowlist = allowlist;
  }
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** Exact host, or `*.suffix` subdomain rule. */
export function hostMatches(host: string, rule: string): boolean {
  const h = normalizeHost(host);
  const r = normalizeHost(rule);
  if (!h || !r) return false;
  if (r.startsWith("*.")) return h.endsWith(r.slice(1)) && h !== r.slice(2);
  return h === r;
}

export function isCodeHostAllowed(host: string, allowlist: readonly string[] = DEFAULT_CODE_ALLOWLIST): boolean {
  return allowlist.some((rule) => hostMatches(host, rule));
}

function headerEntries(input: HeadersInit | undefined): Array<[string, string]> {
  if (!input) return [];
  if (typeof Headers !== "undefined" && input instanceof Headers) {
    const pairs: Array<[string, string]> = [];
    input.forEach((value, name) => pairs.push([name, value]));
    return pairs;
  }
  if (Array.isArray(input)) return input.map(([k, v]) => [String(k), String(v)]);
  return Object.entries(input as Record<string, string>).map(([k, v]) => [k, String(v)]);
}

/** Drop auth/cookie/secret-bearing request headers. */
export function sanitizeHeaders(input: HeadersInit | undefined): Headers {
  const out = new Headers();
  for (const [name, value] of headerEntries(input)) {
    if (BLOCKED_REQUEST_HEADERS.test(name) || SECRET_HEADER.test(name)) continue;
    out.set(name, value);
  }
  return out;
}

/** Drop secret-bearing keys before an env reaches a code backend. */
export function sanitizeEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_ENV.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export interface CodeFetchOptions {
  /** Worker proxy base, relative (browser) or absolute (tests). */
  proxyEndpoint?: string;
  /** App origin, used to absolute-ify the proxy URL when fetchImpl is Node's. */
  origin?: string;
  allowlist?: readonly string[];
  fetchImpl?: typeof fetch;
  /** Forwarded as x-oa-session so the Worker can rate-limit per session. */
  sessionId?: string;
}

export interface CodeFetchInit extends RequestInit {
  /** Extra headers merged after sanitization. */
  headers?: HeadersInit;
}

export class CodeNetworkClient {
  private readonly proxyEndpoint: string;
  private readonly origin?: string;
  private readonly allowlist: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly sessionId?: string;

  constructor(options: CodeFetchOptions = {}) {
    this.proxyEndpoint = options.proxyEndpoint ?? CODE_PROXY_ENDPOINT;
    this.origin = options.origin;
    this.allowlist = options.allowlist ?? DEFAULT_CODE_ALLOWLIST;
    // Keep the reference so tests can inject; bind to globalThis to stay legal.
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.sessionId = options.sessionId;
  }

  get allowedHosts(): readonly string[] {
    return this.allowlist;
  }

  isAllowed(host: string): boolean {
    return isCodeHostAllowed(host, this.allowlist);
  }

  /** Throw `CodeHostBlockedError` (naming the allowlist) unless the host is allowed. */
  assertAllowed(input: string | URL): URL {
    const url = input instanceof URL ? input : new URL(input, "https://placeholder.invalid");
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new CodeHostBlockedError(url.hostname || url.protocol, this.allowlist);
    }
    if (!this.isAllowed(url.hostname)) {
      throw new CodeHostBlockedError(url.hostname, this.allowlist);
    }
    return url;
  }

  /** Proxy URL in path form: <endpoint>/<host><path><search>. */
  proxyUrlFor(target: URL): string {
    const endpoint = this.proxyEndpoint.replace(/\/$/, "");
    const path = `${endpoint}/${target.hostname}${target.pathname}${target.search}`;
    if (/^https?:\/\//.test(path)) return path;
    return this.origin ? new URL(path, this.origin).toString() : path;
  }

  /** All code-class fetches funnel here. */
  async fetch(input: string | URL, init: CodeFetchInit = {}): Promise<Response> {
    const target = this.assertAllowed(input);
    const headers = sanitizeHeaders(init.headers);
    if (this.sessionId) headers.set("x-oa-session", this.sessionId);
    return this.fetchImpl(this.proxyUrlFor(target), {
      ...init,
      headers,
      credentials: "omit",
      redirect: init.redirect ?? "follow",
    });
  }

  /** Package tarball (npm) — same funnel, named for call-site intent. */
  fetchTarball(url: string, init?: CodeFetchInit): Promise<Response> {
    return this.fetch(url, init);
  }

  /** Docs / raw source — same funnel. */
  fetchDocs(url: string, init?: CodeFetchInit): Promise<Response> {
    return this.fetch(url, init);
  }

  /** Model catalog refresh — same funnel (models.dev is on the allowlist). */
  refreshModelCatalog(url = "https://models.dev/api.json", init?: CodeFetchInit): Promise<Response> {
    return this.fetch(url, init);
  }

  /** npm registry base pointing at the proxy: <origin><endpoint>/registry.npmjs.org/ */
  npmRegistryUrl(): string {
    const target = new URL("https://registry.npmjs.org/");
    const proxy = this.proxyUrlFor(target);
    return proxy.endsWith("/") ? proxy : `${proxy}/`;
  }

  /**
   * pip index URL pointing at the proxy. pypi.org is NOT in the default
   * allowlist; enable it (KV/var) before using this, otherwise the Worker
   * returns 403 naming the allowlist. Kept here so the wiring is explicit.
   */
  pipIndexUrl(host = "pypi.org", path = "/simple"): string {
    const target = new URL(`https://${host}${path}`);
    return this.proxyUrlFor(target);
  }
}

export function createCodeNetworkClient(options: CodeFetchOptions = {}): CodeNetworkClient {
  return new CodeNetworkClient(options);
}

/** Default browser client (relative proxy endpoint). */
export const codeNetwork = new CodeNetworkClient();