// GAP-040 · public information surface.
//
// Upstream reference: QuantumNous/new-api@185e1e5
//   controller/revalidated_response.go  weak ETag + 304 for public content
//   common/etag.go                      ETagFor / ETagMatches
//   controller/misc.go                  notice / about / legal / home page
//   controller/uptime_kuma.go           Uptime Kuma public status page
//   middleware/header_nav.go            HeaderNavModules enabled / requireAuth
//
// Everything here is I/O-light and testable: ETag matching, header-nav access
// parsing, uptime payload parsing and the Uptime Kuma fetch fan-out (with an
// injectable fetch) have no Worker imports.

import { sha256Hex } from './sha256.js';

export const PUBLIC_CONTENT_ETAG_NAMESPACE = 'public-content:v1';

// Weak validator over the content, exactly like upstream ETagFor (the Go
// implementation seeds the digest with its module path; the value is opaque to
// clients, only stability and change detection matter).
export function etagFor(kind, content) {
  const text = String(content ?? '');
  return `W/"${sha256Hex(`${PUBLIC_CONTENT_ETAG_NAMESPACE}\0${kind}\0${text}`)}"`;
}

// RFC 9110 §13.1.2 weak comparison: W/ is ignored on both sides, "*" matches.
export function etagMatches(ifNoneMatch, etag) {
  const raw = String(ifNoneMatch ?? '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = String(etag ?? '').trim().replace(/^W\//, '');
  return raw.split(',').some((part) => part.trim().replace(/^W\//, '') === target);
}

export function serveRevalidatedJson(request, kind, content) {
  const text = String(content ?? '');
  const body = JSON.stringify({ success: true, message: '', data: text });
  const etag = etagFor(kind, text);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    etag,
    'cache-control': 'no-cache',
    vary: 'Accept-Encoding',
  };
  const ifNoneMatch = request?.headers?.get?.('if-none-match');
  if (etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

// ---------------- HeaderNavModules gate ----------------

const DEFAULT_ACCESS = Object.freeze({ enabled: true, requireAuth: false });

function parseHeaderNavBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
    return fallback;
  }
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return fallback;
}

export function parseHeaderNavAccess(rawModule, fallback = DEFAULT_ACCESS) {
  if (rawModule === undefined || rawModule === null) return { ...fallback };
  if (typeof rawModule === 'boolean') return { enabled: rawModule, requireAuth: fallback.requireAuth };
  if (typeof rawModule === 'string' || typeof rawModule === 'number') {
    return { enabled: parseHeaderNavBool(rawModule, fallback.enabled), requireAuth: fallback.requireAuth };
  }
  if (typeof rawModule === 'object' && !Array.isArray(rawModule)) {
    return {
      enabled: 'enabled' in rawModule ? parseHeaderNavBool(rawModule.enabled, fallback.enabled) : fallback.enabled,
      requireAuth: 'requireAuth' in rawModule
        ? parseHeaderNavBool(rawModule.requireAuth, fallback.requireAuth)
        : fallback.requireAuth,
    };
  }
  return { ...fallback };
}

// Unset/blank/invalid JSON means the module stays enabled and public, which is
// upstream's fallback for a fresh install.
export function headerNavAccess(rawOption, module) {
  const text = String(rawOption ?? '').trim();
  if (!text) return { ...DEFAULT_ACCESS };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ...DEFAULT_ACCESS }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_ACCESS };
  return parseHeaderNavAccess(parsed[module]);
}

// ---------------- Uptime Kuma ----------------

export const UPTIME_HTTP_TIMEOUT_MS = 10000;
export const UPTIME_UPTIME_KEY_SUFFIX = '_24';

export function parseUptimeGroups(rawOption) {
  let parsed;
  try { parsed = JSON.parse(String(rawOption ?? '')); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((g) => g && typeof g === 'object' && !Array.isArray(g))
    .map((g) => ({
      url: typeof g.url === 'string' ? g.url : '',
      slug: typeof g.slug === 'string' ? g.slug : '',
      categoryName: typeof g.categoryName === 'string' ? g.categoryName : '',
    }));
}

function trimSlash(url) {
  return String(url).replace(/\/+$/, '');
}

async function fetchJson(fetchImpl, url, timeoutMs, AbortCtor) {
  const controller = typeof AbortCtor === 'function' ? new AbortCtor() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, controller ? { signal: controller.signal } : {});
    if (!response || response.status !== 200) throw new Error('non-200 status');
    return await response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// One group -> {categoryName, monitors}. Any transport/parse error yields the
// empty monitor list, matching upstream fetchGroupData.
export async function fetchUptimeGroup(group, {
  fetchImpl = globalThis.fetch, timeoutMs = UPTIME_HTTP_TIMEOUT_MS,
  AbortCtor = globalThis.AbortController,
} = {}) {
  const categoryName = String(group?.categoryName || '');
  const base = trimSlash(group?.url || '');
  const slug = String(group?.slug || '');
  const empty = { categoryName, monitors: [] };
  if (!base || !slug || typeof fetchImpl !== 'function') return empty;

  const [statusData, heartbeatData] = await Promise.allSettled([
    fetchJson(fetchImpl, `${base}/api/status-page/${slug}`, timeoutMs, AbortCtor),
    fetchJson(fetchImpl, `${base}/api/status-page/heartbeat/${slug}`, timeoutMs, AbortCtor),
  ]);
  if (statusData.status !== 'fulfilled' || heartbeatData.status !== 'fulfilled') return empty;

  const publicGroups = Array.isArray(statusData.value?.publicGroupList)
    ? statusData.value.publicGroupList : [];
  const heartbeats = heartbeatData.value?.heartbeatList && typeof heartbeatData.value.heartbeatList === 'object'
    ? heartbeatData.value.heartbeatList : {};
  const uptimes = heartbeatData.value?.uptimeList && typeof heartbeatData.value.uptimeList === 'object'
    ? heartbeatData.value.uptimeList : {};

  const monitors = [];
  for (const pageGroup of publicGroups) {
    const monitorList = Array.isArray(pageGroup?.monitorList) ? pageGroup.monitorList : [];
    if (!monitorList.length) continue;
    for (const m of monitorList) {
      if (!m || typeof m !== 'object') continue;
      const id = String(m.id);
      const beats = Array.isArray(heartbeats[id]) ? heartbeats[id] : [];
      const uptime = uptimes[`${id}${UPTIME_UPTIME_KEY_SUFFIX}`];
      monitors.push({
        name: String(m.name ?? ''),
        uptime: Number.isFinite(Number(uptime)) ? Number(uptime) : 0,
        status: beats.length && Number.isFinite(Number(beats[0]?.status)) ? Number(beats[0].status) : 0,
        ...(pageGroup?.name ? { group: String(pageGroup.name) } : {}),
      });
    }
  }
  return { categoryName, monitors };
}

export async function fetchUptimeStatus(groups, options = {}) {
  const list = Array.isArray(groups) ? groups : [];
  return Promise.all(list.map((g) => fetchUptimeGroup(g, options)));
}