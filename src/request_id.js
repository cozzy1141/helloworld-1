// newapi · per-request correlation ids (iteration 26)
//
// Mirrors upstream New API's request-id middleware:
//   middleware/request-id.go  -> always mint a fresh id, expose it as
//                                `X-Oneapi-Request-Id` on the response
//   common.NewRequestId()     -> <14-digit timestamp><9-digit sub-second>
//                                <8-char instance prefix><8 random chars>
//   model/log.go              -> persist it on the log row and let admins
//                                filter by `request_id`
//
// Incoming request-id headers are deliberately ignored (upstream does the
// same): a client must not be able to forge, reuse or collide with another
// request's id, because the id is the support handle used to look up a log row.
//
// Pure module: no D1, no network. `newRequestId` only needs WebCrypto, which is
// available in Workers and in Node >= 19 (used by the unit tests).

export const REQUEST_ID_HEADER = 'x-oneapi-request-id';

// Providers disagree on the header name; OpenAI uses x-request-id, New API and
// several gateways use x-oneapi-request-id. First present value wins.
export const UPSTREAM_REQUEST_ID_HEADERS = ['x-oneapi-request-id', 'x-request-id'];

const MAX_UPSTREAM_ID_LEN = 128;
// Control characters would corrupt headers / NDJSON lines.
const INVALID_ID_CHARS = /[\u0000-\u001f\u007f]/;

function pad(value, width) {
  return String(Math.trunc(Math.abs(value))).padStart(width, '0');
}

function randomHex(bytes = 4) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Stable per-isolate prefix, mirroring upstream's build-derived prefix: it makes
// ids from different deployments distinguishable at a glance. Random per boot is
// fine — uniqueness only needs the timestamp + random suffix. It must be created
// lazily: Workers forbid random values in global scope.
let instancePrefix = '';
function getInstancePrefix() {
  if (!instancePrefix) instancePrefix = randomHex(4);
  return instancePrefix;
}

// 14-digit UTC timestamp, e.g. 20251118083601.
export function timestamp14(now = Date.now()) {
  const d = new Date(now);
  return (
    pad(d.getUTCFullYear(), 4) + pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2) +
    pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2) + pad(d.getUTCSeconds(), 2)
  );
}

// Upstream uses UnixNano()%1e9; Workers only expose millisecond time, so the
// missing six digits are random. Format and length (39) stay identical.
export function newRequestId(now = Date.now()) {
  const subSecond = pad(now % 1000, 3) + pad(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000, 6);
  return `${timestamp14(now)}${subSecond}${getInstancePrefix()}${randomHex(4)}`;
}

export function isValidRequestId(value) {
  const v = String(value ?? '');
  return /^[0-9a-z]{16,64}$/i.test(v);
}

// Upstream `common.MessageWithRequestId` (common/utils.go):
//     "%s (request id: %s)"
// The correlation id must be readable from the response *body*, not only from a
// header: most SDKs surface the parsed error body to the user while dropping
// unknown headers, and a pasted error message is what a user actually reports.
// Idempotent, and refuses ids that are not ours (a provider id or a forged
// value must never end up inside a message a client can quote back to us).
export function messageWithRequestId(message, requestId) {
  const msg = String(message ?? '');
  const id = String(requestId ?? '');
  if (!isValidRequestId(id) || msg.includes(`(request id: ${id})`)) return msg;
  return `${msg} (request id: ${id})`;
}

// Resolve the current request's id from a response header bag. Returns '' unless
// the value is one of ours, so a provider-supplied header can never be echoed
// back as if it were our support handle. Every relay handler already receives
// this bag with the id attached (see handleV1 in index.js).
export function relayRequestId(headers) {
  const id = String(headers?.[REQUEST_ID_HEADER] || '');
  return isValidRequestId(id) ? id : '';
}

// Read the provider's request id from a fetch Response's headers. Returns ''
// when absent or unsafe so a hostile upstream cannot inject header/NDJSON
// control characters into our logs.
export function upstreamRequestIdFromHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return '';
  for (const name of UPSTREAM_REQUEST_ID_HEADERS) {
    let raw;
    try { raw = headers.get(name); } catch { raw = null; }
    if (!raw) continue;
    const value = String(raw).trim().slice(0, MAX_UPSTREAM_ID_LEN);
    if (!value || INVALID_ID_CHARS.test(value)) continue;
    return value;
  }
  return '';
}

// Attach the correlation id to any outgoing Response without buffering its
// body: a streaming SSE relay keeps streaming through the re-wrapped response.
// Existing provider ids are never overwritten.
export function withRequestId(response, requestId) {
  if (!response || !response.headers) return response;
  try {
    const headers = new Headers(response.headers);
    if (!headers.has(REQUEST_ID_HEADER)) headers.set(REQUEST_ID_HEADER, requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (e) {
    // Never let observability break a response (e.g. opaque/immutable headers).
    console.error('failed to attach request id', e);
    return response;
  }
}
