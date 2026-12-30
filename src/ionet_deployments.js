// GAP-036 · io.net deployment client (upstream pkg/ionet/{client,deployment,hardware,container,jsonutil}.go).
//
// Workers equivalent: plain fetch + a small response decoder. No third-party
// SDK is imported: upstream's own HTTP contract (X-API-KEY, /enterprise/v1
// prefix, `data` envelopes, flexible timestamps) is reproduced here so the
// admin routes in model_admin_route.js stay a thin translation layer.
// `fetchImpl` is injectable for offline tests, just like model_sync_gap036.js.

export const ENTERPRISE_BASE_URL = 'https://api.io.solutions/enterprise/v1/io-cloud/caas';
export const PUBLIC_BASE_URL = 'https://api.io.solutions/v1/io-cloud/caas';
export const OPTION_ENABLED = 'model_deployment.ionet.enabled';
export const OPTION_API_KEY = 'model_deployment.ionet.api_key';
export const NOT_ENABLED_MESSAGE = 'io.net model deployment is not enabled or api key missing';

const KNOWN_STATUSES = [
  'running', 'completed', 'failed', 'deployment requested',
  'termination requested', 'destroyed',
];

export class IoNetClientError extends Error {
  constructor(message, status = 0, details = '') {
    super(message);
    this.name = 'IoNetClientError';
    this.status = status;
    this.details = details;
  }
}

// Options are persisted as strings; older rows may carry a JSON-quoted value.
export function optionText(row) {
  if (!row || row.value === undefined || row.value === null) return '';
  let value = row.value;
  if (typeof value === 'string' && value.trim().startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') value = parsed;
    } catch { /* keep the raw value */ }
  }
  return String(value).trim();
}

export async function loadDeploymentSettings(DB) {
  const rows = await DB.prepare('SELECT key, value FROM options WHERE key IN (?, ?)')
    .bind(OPTION_ENABLED, OPTION_API_KEY).all();
  const byKey = new Map((rows?.results || []).map((r) => [r.key, optionText(r)]));
  const enabled = String(byKey.get(OPTION_ENABLED) || '').toLowerCase() === 'true';
  const apiKey = byKey.get(OPTION_API_KEY) || '';
  return { enabled, configured: !!apiKey, can_connect: enabled && !!apiKey, apiKey };
}

// Upstream decodeWithFlexibleTimes: timestamps without a timezone are UTC.
export function normalizeTimes(value) {
  if (Array.isArray(value)) return value.map(normalizeTimes);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeTimes(v);
    return out;
  }
  if (typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value.trim())) {
    return `${value.trim()}Z`;
  }
  return value;
}

export function unixSeconds(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.trunc(n);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.trunc(t / 1000) : fallback;
}

const lower = (v) => String(v ?? '').trim().toLowerCase();
const int = (v, fallback = 0) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};

function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'number' && value === 0) continue;
    q.set(key, typeof value === 'boolean' ? String(value) : String(value));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

function encodeId(id) {
  return encodeURIComponent(String(id));
}

export function createIoNetClient({
  apiKey, fetchImpl, enterpriseBaseUrl, publicBaseUrl,
} = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch is unavailable');

  async function request(method, endpoint, {
    body, enterprise = true, wrap = 'data', rawText = false,
  } = {}) {
    const base = String(enterprise ? (enterpriseBaseUrl || ENTERPRISE_BASE_URL)
      : (publicBaseUrl || PUBLIC_BASE_URL)).replace(/\/+$/, '');
    const init = {
      method,
      headers: { 'X-API-KEY': String(apiKey || ''), 'Content-Type': 'application/json' },
    };
    if (body !== undefined && body !== null) init.body = JSON.stringify(body);
    let response;
    try {
      response = await doFetch(base + endpoint, init);
    } catch (e) {
      throw new IoNetClientError(`request failed: ${e?.message || e}`);
    }
    const status = Number(response?.status ?? 200);
    const text = await (response?.text ? response.text() : Promise.resolve(String(response?.body ?? '')));
    if (status >= 400) {
      let message = '';
      try {
        const parsed = JSON.parse(text);
        message = String(parsed?.detail || parsed?.message || '').trim();
      } catch { /* fall back to the status */ }
      throw new IoNetClientError(message || `API request failed with status ${status}`, status, text);
    }
    if (rawText) return text;
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { throw new IoNetClientError('failed to parse response'); }
    }
    if (wrap === 'data' && parsed && typeof parsed === 'object'
      && Object.prototype.hasOwnProperty.call(parsed, 'data')) {
      parsed = parsed.data;
    }
    return normalizeTimes(parsed);
  }

  return {
    request,
    // pkg/ionet/hardware.go + controller TestIoNetConnection
    async getMaxGPUsPerContainer() {
      return request('GET', '/hardware/max-gpus-per-container');
    },
    async listHardwareTypes() {
      const result = await this.getMaxGPUsPerContainer();
      const hardware = Array.isArray(result?.hardware) ? result.hardware : [];
      const types = hardware.map((hw) => ({
        id: int(hw.hardware_id),
        name: String(hw.hardware_name || '').trim() || `Hardware ${int(hw.hardware_id)}`,
        description: '', gpu_type: '', gpu_memory: 0,
        max_gpus: int(hw.max_gpus_per_container),
        cpu: '', memory: 0, storage: 0, hourly_rate: 0,
        available: int(hw.available) > 0,
        brand_name: String(hw.brand_name || '').trim(),
        available_count: int(hw.available),
      }));
      const total = int(result?.total)
        || types.reduce((sum, hw) => sum + hw.available_count, 0);
      return { types, total_available: total };
    },
    // pkg/ionet/deployment.go
    async listDeployments({ status = '', page = 1, pageSize = 10 } = {}) {
      const query = buildQuery({
        status: lower(status), page, page_size: pageSize,
        sort_by: 'created_at', sort_order: 'desc',
      });
      const result = await request('GET', `/deployments${query}`);
      return {
        deployments: Array.isArray(result?.deployments) ? result.deployments : [],
        total: int(result?.total),
        statuses: Array.isArray(result?.statuses) ? result.statuses : [],
      };
    },
    async getDeployment(id) {
      return request('GET', `/deployment/${encodeId(id)}`);
    },
    async deployContainer(body) {
      return request('POST', '/deploy', { body, wrap: 'direct' });
    },
    async updateDeployment(id, body) {
      return request('PATCH', `/deployment/${encodeId(id)}`, { body, wrap: 'direct' });
    },
    async extendDeployment(id, body) {
      return request('POST', `/deployment/${encodeId(id)}/extend`, { body });
    },
    async deleteDeployment(id) {
      return request('DELETE', `/deployment/${encodeId(id)}`, { wrap: 'direct' });
    },
    async checkClusterNameAvailability(name) {
      const query = buildQuery({ cluster_name: String(name).trim() });
      const result = await request('GET', `/clusters/check_cluster_name_availability${query}`, { wrap: 'direct' });
      if (typeof result === 'object' && result !== null) return result.available === true;
      return result === true;
    },
    async updateClusterName(id, name) {
      const available = await this.checkClusterNameAvailability(name);
      if (!available) {
        throw new IoNetClientError('deployment name is not available, please choose a different name', 409);
      }
      return request('PUT', `/clusters/${encodeId(id)}/update-name`, {
        body: { cluster_name: String(name).trim() }, wrap: 'direct',
      });
    },
    async availableReplicas(hardwareId, gpuCount) {
      const query = buildQuery({ hardware_id: hardwareId, hardware_qty: gpuCount });
      const result = await request('GET', `/available-replicas${query}`);
      const rows = Array.isArray(result) ? result : (Array.isArray(result?.replicas) ? result.replicas : []);
      return {
        replicas: rows.map((r) => ({
          location_id: int(r.id ?? r.location_id),
          location_name: String(r.name ?? r.location_name ?? ''),
          hardware_id: hardwareId,
          hardware_name: String(r.hardware_name ?? ''),
          available_count: int(r.available_replicas ?? r.available_count),
          max_gpus: gpuCount,
        })),
      };
    },
    async priceEstimation(body) {
      const detail = normalizePriceRequest(body);
      if (detail.error) throw new IoNetClientError(detail.error, 400);
      const query = buildQuery({
        location_ids: JSON.stringify(detail.location_ids),
        hardware_id: detail.hardware_id,
        hardware_qty: detail.hardware_qty,
        gpus_per_container: detail.gpus_per_container,
        duration_type: detail.api_duration_type,
        duration_qty: detail.duration_qty,
        duration_hours: detail.duration_hours,
        replica_count: detail.replica_count,
        currency: detail.currency,
      });
      const result = await request('GET', `/price${query}`);
      const total = Number(result?.total_cost_usdc) || 0;
      const fee = Number(result?.ionet_fee) || 0;
      const conversion = Number(result?.currency_conversion_fee) || 0;
      return {
        estimated_cost: total,
        currency: detail.currency.toUpperCase(),
        estimation_valid: true,
        price_breakdown: {
          compute_cost: total - fee - conversion,
          total_cost: total,
          hourly_rate: total / Math.max(1, detail.rate_hours),
        },
      };
    },
    // pkg/ionet/hardware.go ListLocations (public API, not enterprise)
    async listLocations() {
      const result = await request('GET', '/locations', { enterprise: false });
      const locations = Array.isArray(result?.locations) ? result.locations : [];
      return {
        locations: locations.map((loc) => ({ ...loc, iso2: String(loc.iso2 || '').trim().toUpperCase() })),
        total: int(result?.total) || locations.reduce((sum, loc) => sum + int(loc.available), 0),
      };
    },
    // pkg/ionet/container.go
    async listContainers(id) {
      const result = await request('GET', `/deployment/${encodeId(id)}/containers`);
      return { total: int(result?.total), workers: Array.isArray(result?.workers) ? result.workers : [] };
    },
    async getContainerDetails(id, containerId) {
      return request('GET', `/deployment/${encodeId(id)}/container/${encodeId(containerId)}`, { wrap: 'direct' });
    },
    async getContainerLogsRaw(id, containerId, opts = {}) {
      const query = buildQuery({
        level: opts.level, stream: opts.stream, limit: opts.limit,
        cursor: opts.cursor, follow: opts.follow ? 'true' : '',
        start_time: opts.start_time, end_time: opts.end_time,
      });
      return request('GET', `/deployment/${encodeId(id)}/log/${encodeId(containerId)}${query}`,
        { enterprise: false, rawText: true });
    },
  };
}

// controller/deployment.go mapping helpers, exported for direct unit tests.
export function mapIoNetDeployment(d, now = Math.floor(Date.now() / 1000)) {
  const item = d || {};
  const created = unixSeconds(item.created_at, now);
  const minutes = int(item.compute_minutes_remaining);
  const hours = Math.trunc(minutes / 60);
  const mins = minutes % 60;
  const timeRemaining = hours > 0 ? `${hours} hour ${mins} minutes`
    : (mins > 0 ? `${mins} minutes` : 'completed');
  return {
    id: item.id || '',
    deployment_name: item.name || '',
    container_name: item.name || '',
    status: lower(item.status),
    type: 'Container',
    time_remaining: timeRemaining,
    time_remaining_minutes: minutes,
    hardware_info: `${item.brand_name || ''} ${item.hardware_name || ''} x${int(item.hardware_quantity)}`,
    hardware_name: item.hardware_name || '',
    brand_name: item.brand_name || '',
    hardware_quantity: int(item.hardware_quantity),
    completed_percent: Number(item.completed_percent) || 0,
    compute_minutes_served: int(item.compute_minutes_served),
    compute_minutes_remaining: minutes,
    created_at: created,
    updated_at: created,
    model_name: '',
    model_version: '',
    instance_count: int(item.hardware_quantity),
    resource_config: { cpu: '', memory: '', gpu: String(int(item.hardware_quantity)) },
    description: '',
    provider: 'io.net',
  };
}

export function statusCounts(total, deployments) {
  const counts = { all: int(total) };
  for (const status of KNOWN_STATUSES) counts[status] = 0;
  for (const d of deployments || []) {
    const status = lower(d?.status);
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

export function mapDeploymentDetail(details, id) {
  const d = details || {};
  const created = unixSeconds(d.created_at);
  return {
    id: d.id || id,
    deployment_name: id,
    model_name: '',
    model_version: '',
    status: lower(d.status),
    instance_count: int(d.total_containers),
    hardware_id: int(d.hardware_id),
    resource_config: { cpu: '', memory: '', gpu: String(int(d.total_gpus)) },
    created_at: created,
    updated_at: created,
    description: '',
    amount_paid: Number(d.amount_paid) || 0,
    completed_percent: Number(d.completed_percent) || 0,
    gpus_per_container: int(d.gpus_per_container),
    total_gpus: int(d.total_gpus),
    total_containers: int(d.total_containers),
    hardware_name: d.hardware_name || '',
    brand_name: d.brand_name || '',
    compute_minutes_served: int(d.compute_minutes_served),
    compute_minutes_remaining: int(d.compute_minutes_remaining),
    locations: Array.isArray(d.locations) ? d.locations : [],
    container_config: d.container_config || {},
  };
}

export function mapContainerEvent(event) {
  return { time: unixSeconds(event?.time), message: String(event?.message || '') };
}

export function mapContainer(c) {
  const item = c || {};
  return {
    container_id: item.container_id || '',
    device_id: item.device_id || '',
    status: lower(item.status),
    hardware: item.hardware || '',
    brand_name: item.brand_name || '',
    created_at: unixSeconds(item.created_at),
    uptime_percent: int(item.uptime_percent),
    gpus_per_container: int(item.gpus_per_container),
    public_url: item.public_url || '',
    events: (Array.isArray(item.container_events) ? item.container_events : []).map(mapContainerEvent),
  };
}

export function validateDeploymentRequest(body) {
  if (!body || typeof body !== 'object') return 'invalid request body';
  if (!String(body.resource_private_name || '').trim()) return 'resource_private_name is required';
  if (!Array.isArray(body.location_ids) || body.location_ids.length === 0) return 'location_ids is required';
  if (!(int(body.hardware_id) > 0)) return 'hardware_id is required';
  if (!String(body.registry_config?.image_url || '').trim()) return 'registry_config.image_url is required';
  if (!(int(body.gpus_per_container) >= 1)) return 'gpus_per_container must be at least 1';
  if (!(int(body.duration_hours) >= 1)) return 'duration_hours must be at least 1';
  if (!(int(body.container_config?.replica_count) >= 1)) return 'container_config.replica_count must be at least 1';
  return '';
}

// Upstream pkg/ionet/deployment.go GetPriceEstimation normalisation.
export function normalizePriceRequest(body) {
  if (!body || typeof body !== 'object') return { error: 'invalid request body' };
  const locationIds = Array.isArray(body.location_ids) ? body.location_ids : [];
  if (locationIds.length === 0) return { error: 'location_ids is required' };
  const hardwareId = int(body.hardware_id);
  if (!hardwareId) return { error: 'hardware_id is required' };
  let replicaCount = int(body.replica_count);
  if (replicaCount < 1) return { error: 'replica_count must be at least 1' };
  const gpuCount = int(body.gpus_per_container);
  const hardwareQty = int(body.hardware_qty) >= 1 ? int(body.hardware_qty) : gpuCount;
  if (hardwareQty < 1) return { error: 'hardware_qty must be at least 1' };
  const durationType = lower(body.duration_type) || 'hour';
  let durationQty = int(body.duration_qty);
  if (durationQty < 1) durationQty = int(body.duration_hours);
  if (durationQty < 1) return { error: 'duration_qty must be at least 1' };
  let durationHours = int(body.duration_hours);
  let apiType = 'hourly';
  let rateHours = durationHours;
  if (['hour', 'hours', 'hourly'].includes(durationType)) {
    apiType = 'hourly'; rateHours = durationQty;
  } else if (['day', 'days', 'daily'].includes(durationType)) {
    apiType = 'daily'; rateHours = durationQty * 24;
  } else if (['week', 'weeks', 'weekly'].includes(durationType)) {
    apiType = 'weekly'; rateHours = durationQty * 24 * 7;
  } else if (['month', 'months', 'monthly'].includes(durationType)) {
    apiType = 'monthly'; rateHours = durationQty * 24 * 30;
  }
  if (rateHours < 1) rateHours = 1;
  if (durationHours < 1) durationHours = durationQty;
  const currency = String(body.currency || '').trim() || 'usdc';
  return {
    location_ids: locationIds, hardware_id: hardwareId, replica_count: replicaCount,
    gpus_per_container: gpuCount, hardware_qty: hardwareQty,
    duration_type: durationType, api_duration_type: apiType,
    duration_qty: durationQty, duration_hours: durationHours,
    rate_hours: rateHours, currency,
  };
}
