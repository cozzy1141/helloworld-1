// newapi · iteration E · HTTP conventions for the billing endpoints.
// Shared with the rest of the Worker: {success,message,data} for every API
// reply. Payment initiation endpoints keep the legacy new-api shape
// {message:'success', data, url?} that the bundled dashboard checks for
// (`json.message === 'success' || json.success`).

export function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}
export function ok(data = {}, message = '') { return jsonResponse({ success: true, message, data }); }
export function fail(message = 'error', status = 200) { return jsonResponse({ success: false, message }, status); }

// Upstream paymentError(): {"message":"error","data":"<text>"}.
export function paymentError(message, data) {
  return jsonResponse({ message: 'error', data: data === undefined ? message : data }, 200);
}
export function paymentOk(data = {}, extra = {}) {
  return jsonResponse({ message: 'success', data, ...extra }, 200);
}

export async function readJson(request, limit = 65536) {
  try {
    const text = await request.text();
    if (text.length > limit) return null;
    if (!text) return {};
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

// Form parameters of an epay-style callback: POST body (urlencoded, or JSON
// from a test tool) plus the URL query, last value winning. Mirrors Go's
// c.Request.PostForm / c.Request.URL.Query() flattening upstream does.
export async function epayCallbackParams(request, url, maxBody = 65536) {
  const out = {};
  const parse = (s) => { for (const [k, v] of new URLSearchParams(s || '')) out[k] = v; };
  if (request.method === 'POST' || request.method === 'PUT') {
    const text = (await request.text().catch(() => '')).slice(0, maxBody);
    const ct = String(request.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj)) out[k] = v === null || v === undefined ? '' : String(v);
        }
      } catch { /* ignore malformed JSON */ }
    } else {
      parse(text);
    }
  }
  parse(url.search);
  return out;
}

export function textResponse(text, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

export function redirect(url, status = 302) {
  return new Response(null, { status, headers: { location: url, 'cache-control': 'no-store' } });
}
