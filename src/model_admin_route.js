// GAP-036 · 模型 / 厂商 / 预填分组 管理 HTTP 层
// （上游 router/api-router.go + controller/{model_meta,vendor_meta,prefill_group,model_sync}.go）
//
// 本模块只负责鉴权、参数解析与响应封装；业务逻辑在 model_meta.js /
// vendor_meta.js / prefill_group.js / model_sync_gap036.js。返回 null 表示
// 不是本模块认领的路径，交由调用方继续（通常是 404）。
//
// /api/models/missing 与 GET /api/models 由 index.js 更早的路由处理，
// 这里只认领尚未处理的管理路径。

import { ok, fail, json, nowSec } from './lib.js';
import * as pricing from './model_pricing.js';
import {
  SQUARE_VISIBLE, SQUARE_UNAVAILABLE, SQUARE_HIDDEN, SQUARE_PARTIAL,
  toInt, modelView, enrichRows, configuredFromChannels, parseStatusFilter, parseSyncFilter,
  listModels, getModel, createModel, updateModel, deleteModels,
  allMetadata, vendorModelCounts, missingNames,
} from './model_meta.js';
import {
  searchVendors, getVendor, createVendor, updateVendor,
  buildVendorOperationPreview, applyVendorOperation, deleteVendors,
} from './vendor_meta.js';
import {
  listPrefillGroups, createPrefillGroup, updatePrefillGroup, deletePrefillGroup,
} from './prefill_group.js';
import { buildSyncPreview, applyMetadataSync, fetchCatalog } from './model_sync_gap036.js';
import { ensureModelMetaSchema } from './model_admin_schema.js';
import {
  parseSquareUsageDays, loadModelUsageTotals, buildSquareUsageRows,
  SQUARE_USAGE_DAYS_ERROR,
} from './model_square_usage.js';
import {
  createIoNetClient, loadDeploymentSettings, NOT_ENABLED_MESSAGE,
  mapIoNetDeployment, mapDeploymentDetail, mapContainer, statusCounts,
  validateDeploymentRequest,
} from './ionet_deployments.js';

const ROLE_ROOT = 100;
const DEFAULT_PAGE_SIZE = 10;

export function claimsModelAdminPath(path) {
  if (path === '/api/models' || path === '/api/models/' || path.startsWith('/api/models/')) return 'models';
  if (path === '/api/vendors' || path === '/api/vendors/' || path.startsWith('/api/vendors/')) return 'vendors';
  if (path === '/api/prefill_group' || path === '/api/prefill_group/' || path.startsWith('/api/prefill_group/')) return 'prefill';
  if (path === '/api/deployments' || path === '/api/deployments/' || path.startsWith('/api/deployments/')) return 'deployments';
  return null;
}

function parsePageInfo(url) {
  const num = (k) => { const n = Number.parseInt(url.searchParams.get(k), 10); return Number.isFinite(n) ? n : 0; };
  let page = num('p');
  if (page < 1) page = num('p') !== 0 ? num('p') : 1;
  if (page < 1) page = 1;
  let pageSize = num('page_size');
  if (pageSize === 0) pageSize = num('ps');
  if (pageSize === 0) pageSize = num('size');
  if (pageSize === 0) pageSize = DEFAULT_PAGE_SIZE;
  if (pageSize > 100) pageSize = 100;
  if (pageSize < 1) pageSize = DEFAULT_PAGE_SIZE;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function parseBool(raw, fallback = false) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 't', 'true', 'yes', 'y'].includes(v)) return true;
  if (['0', 'f', 'false', 'no', 'n'].includes(v)) return false;
  return fallback;
}

function parseId(raw) {
  if (!/^\d+$/.test(String(raw || ''))) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

function enrichOne(view, channels, allMeta) {
  if (!view) return view;
  enrichRows([view], { channels, allMetadata: allMeta });
  return view;
}

// Upstream mutateModelPricingOptions: remove selected names from every persisted
// ratio map (ModelRatio/CompletionRatio/ModelPrice/CacheRatio/CreateCacheRatio).
async function removePricingForNames(DB, names) {
  const set = new Set(names || []);
  if (set.size === 0) return;
  for (const key of pricing.PRICING_OPTION_KEYS) {
    const row = await DB.prepare('SELECT value FROM options WHERE key = ?').bind(key).first();
    if (!row || row.value === undefined || row.value === null) continue;
    let obj;
    try { obj = typeof row.value === 'string' ? JSON.parse(row.value) : row.value; } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    let changed = false;
    for (const name of set) {
      if (Object.prototype.hasOwnProperty.call(obj, name)) { delete obj[name]; changed = true; }
    }
    if (changed) await pricing.setPricingOption(DB, key, obj);
  }
}

function vendorError(res) {
  if (res.code === 'VENDOR_REFERENCED') {
    return json({ success: false, message: res.error, code: res.code, reference_counts: res.reference_counts || {} }, 409);
  }
  if (res.code === 'VENDOR_CONFLICT') {
    return json({ success: false, message: res.error, code: res.code }, 409);
  }
  return fail(res.error, 400);
}

function modelListData(rows, total, page, vendor_counts) {
  return { items: rows, total, page: page.page, page_size: page.pageSize, vendor_counts };
}

async function listModelsResponse(env, channels, url, { keyword = '', vendor = '' }) {
  const squareState = String(url.searchParams.get('square_state') || '');
  if (!['', SQUARE_VISIBLE, SQUARE_UNAVAILABLE, SQUARE_HIDDEN, SQUARE_PARTIAL].includes(squareState)) {
    return fail('Invalid model square state', 400);
  }
  const page = parsePageInfo(url);
  const includeChannels = url.searchParams.get('include_channel_models') === 'true';
  const status = url.searchParams.get('status') || '';
  const syncOfficial = url.searchParams.get('sync_official') || '';
  const allMeta = await allMetadata(env.DB);

  const fullSet = !!squareState || includeChannels;
  let rows; let total;
  if (fullSet) {
    const r = await listModels(env.DB, { keyword, vendor, status, syncOfficial, offset: 0, limit: -1 });
    rows = r.items; total = r.total;
  } else {
    const r = await listModels(env.DB, { keyword, vendor, status, syncOfficial, offset: page.offset, limit: page.pageSize });
    rows = r.items; total = r.total;
  }

  if (includeChannels) {
    const st = parseStatusFilter(status);
    const sy = parseSyncFilter(syncOfficial);
    if (!st.ok && !sy.ok && (vendor === '' || vendor === '0')) {
      const configured = configuredFromChannels(channels);
      const exact = new Set(allMeta.filter((m) => toInt(m.name_rule) === 0).map((m) => m.model_name));
      const lower = keyword.toLowerCase();
      for (const name of [...configured.keys()].sort()) {
        if (exact.has(name)) continue;
        if (keyword && !name.toLowerCase().includes(lower)) continue;
        // Upstream synthetic row: only the name and exact rule are set.
        rows.push(modelView({ model_name: name, name_rule: 0, status: 0, sync_official: 0 }));
      }
      total = rows.length;
    }
  }

  enrichRows(rows, { channels, allMetadata: allMeta });

  if (squareState) {
    rows = rows.filter((r) => r.square_state === squareState);
    total = rows.length;
    rows = rows.slice(page.offset, page.offset + page.pageSize);
  } else if (fullSet) {
    rows = rows.slice(page.offset, page.offset + page.pageSize);
  }

  const counts = await vendorModelCounts(env.DB);
  const vendor_counts = {};
  for (const [id, n] of counts) vendor_counts[String(id)] = n;
  return ok(modelListData(rows, total, page, vendor_counts));
}

async function handleModels(request, env, path, url, viewer, deps) {
  const method = request.method;
  const rest = path === '/api/models' ? ''
    : path.slice('/api/models'.length).replace(/^\//, '');

  if (rest === 'missing') return null; // GET handled earlier; others fall through to 404
  // GAP-058 · upstream c27abf3626: model square usage for the order preview.
  if (rest === 'square_usage') {
    if (method !== 'GET') return fail('not found', 404);
    const parsed = parseSquareUsageDays(url.searchParams.get('days'));
    if (!parsed.ok) return fail(SQUARE_USAGE_DAYS_ERROR, 400);
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    const vendors = (await searchVendors(env.DB, { offset: 0, limit: -1 })).items;
    const totals = await loadModelUsageTotals(env.DB, { days: parsed.days, now: nowSec() });
    return ok(buildSquareUsageRows(pricing.pricingList(cfg), vendors, totals));
  }
  if (rest === 'sync_upstream/preview') {
    if (method !== 'GET') return fail('not found', 404);
    const channels = await deps.allChannels(env.DB);
    const catalog = await fetchCatalog({
      locale: url.searchParams.get('locale') || '',
      base: env.SYNC_UPSTREAM_BASE,
      fetchImpl: deps.fetchImpl,
    });
    if (!catalog.ok) return fail(catalog.error);
    const source = {
      locale: catalog.locale,
      models_url: catalog.urls.models_url,
      vendors_url: catalog.urls.vendors_url,
      version: catalog.version,
    };
    const allMeta = await allMetadata(env.DB);
    const vendors = (await searchVendors(env.DB, { offset: 0, limit: -1 })).items;
    const enabledNames = channels
      .filter((c) => toInt(c.status) === 1)
      .flatMap((c) => String(c.models || '').split(',').map((s) => s.trim()).filter(Boolean));
    const missing = missingNames(enabledNames, allMeta.map((m) => m.model_name));
    const locals = new Map(allMeta.map((m) => [m.model_name, m]));
    const preview = buildSyncPreview({
      source, upstreamModels: catalog.models, upstreamVendors: catalog.vendors,
      locals, localVendors: vendors, missing,
    });
    return ok(preview);
  }
  if (rest === 'sync_upstream') {
    if (method !== 'POST') return fail('not found', 404);
    const body = await readJsonBody(request);
    if (!body || !Array.isArray(body.selections) || body.selections.length === 0 || !body.source_version) {
      return json({ success: false, message: 'Preview and select metadata changes before applying' }, 400);
    }
    const result = await applyMetadataSync(env.DB, {
      locale: body.locale || '', base: env.SYNC_UPSTREAM_BASE,
      fetchImpl: deps.fetchImpl,
      sourceVersion: body.source_version, selections: body.selections, now: nowSec(),
    });
    if (!result.ok) return json({ success: false, message: result.error }, result.status || 400);
    return ok(result.result);
  }
  if (rest === 'delete') {
    if (method !== 'POST') return fail('not found', 404);
    const body = await readJsonBody(request);
    if (!body || !Array.isArray(body.model_ids)) return fail('select between 1 and 1000 models');
    const ids = body.model_ids;
    if (ids.length === 0 || ids.length > 1000) return fail('select between 1 and 1000 models');
    if (!ids.every((id) => Number.isInteger(id) && id > 0)) return fail('invalid model ID');
    const removePricing = !!body.remove_pricing;
    if (removePricing && viewer.role !== ROLE_ROOT) {
      return fail('Model pricing is managed by a super administrator.', 403);
    }
    const res = await deleteModels(env.DB, ids, { removeFromChannels: !!body.remove_from_channels }, nowSec());
    if (!res.ok) return fail(res.error);
    if (removePricing) await removePricingForNames(env.DB, res.names);
    return ok(res.result);
  }
  if (rest === 'search') {
    if (method !== 'GET') return fail('not found', 404);
    const channels = await deps.allChannels(env.DB);
    return listModelsResponse(env, channels, url, {
      keyword: url.searchParams.get('keyword') || '',
      vendor: url.searchParams.get('vendor') || '',
    });
  }
  if (rest === '') {
    if (method === 'GET') {
      const channels = await deps.allChannels(env.DB);
      return listModelsResponse(env, channels, url, {});
    }
    if (method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body');
      const res = await createModel(env.DB, body, nowSec());
      if (!res.ok) return fail(res.error);
      const channels = await deps.allChannels(env.DB);
      const allMeta = await allMetadata(env.DB);
      return ok(enrichOne(res.model, channels, allMeta));
    }
    if (method === 'PUT') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body');
      const statusOnly = parseBool(url.searchParams.get('status_only'));
      const res = await updateModel(env.DB, body, { statusOnly }, nowSec());
      if (!res.ok) return fail(res.error);
      const channels = await deps.allChannels(env.DB);
      const allMeta = await allMetadata(env.DB);
      return ok(enrichOne(res.model, channels, allMeta));
    }
    return fail('not found', 404);
  }
  const id = parseId(rest);
  if (id) {
    if (method === 'GET') {
      const view = await getModel(env.DB, id);
      if (!view) return fail('record not found');
      const channels = await deps.allChannels(env.DB);
      const allMeta = await allMetadata(env.DB);
      return ok(enrichOne(view, channels, allMeta));
    }
    if (method === 'DELETE') {
      const removeFromChannels = parseBool(url.searchParams.get('remove_from_channels'));
      const removePricing = parseBool(url.searchParams.get('remove_pricing'));
      if (removePricing && viewer.role !== ROLE_ROOT) {
        return fail('Model pricing is managed by a super administrator.', 403);
      }
      const res = await deleteModels(env.DB, [id], { removeFromChannels }, nowSec());
      if (!res.ok) return fail(res.error);
      if (removePricing) await removePricingForNames(env.DB, res.names);
      return ok(res.result);
    }
    return fail('not found', 404);
  }
  return null;
}

async function handleVendors(request, env, path, url) {
  const method = request.method;
  const rest = path === '/api/vendors' ? ''
    : path.slice('/api/vendors'.length).replace(/^\//, '');

  if (rest === 'operations/preview') {
    if (method !== 'POST') return fail('not found', 404);
    const body = await readJsonBody(request);
    if (!body) return fail('invalid request body', 400);
    const res = await buildVendorOperationPreview(env.DB, body);
    if (!res.ok) return vendorError(res);
    return ok(res.preview);
  }
  if (rest === 'operations') {
    if (method !== 'POST') return fail('not found', 404);
    const body = await readJsonBody(request);
    if (!body) return fail('invalid request body', 400);
    const res = await applyVendorOperation(env.DB, body, nowSec());
    if (!res.ok) return vendorError(res);
    return ok(res.result);
  }
  if (rest === '' || rest === 'search') {
    if (method === 'GET') {
      const page = parsePageInfo(url);
      const res = await searchVendors(env.DB, {
        keyword: url.searchParams.get('keyword') || '',
        association: url.searchParams.get('association') || '',
        offset: page.offset,
        limit: page.pageSize,
      });
      return ok({ items: res.items, total: res.total, page: page.page, page_size: page.pageSize });
    }
    if (rest !== '') return fail('not found', 404);
    if (method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body', 400);
      const res = await createVendor(env.DB, body, nowSec());
      if (!res.ok) return vendorError(res);
      return ok(res.vendor);
    }
    if (method === 'PUT') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body', 400);
      const res = await updateVendor(env.DB, body, nowSec());
      if (!res.ok) return vendorError(res);
      return ok(res.vendor);
    }
    return fail('not found', 404);
  }
  const id = parseId(rest);
  if (id) {
    if (method === 'GET') {
      const vendor = await getVendor(env.DB, id);
      if (!vendor) return fail('record not found', 400);
      return ok(vendor);
    }
    if (method === 'DELETE') {
      const res = await deleteVendors(env.DB, [id], nowSec());
      if (!res.ok) return vendorError(res);
      return ok(null);
    }
    return fail('not found', 404);
  }
  return null;
}

async function handlePrefill(request, env, path, url) {
  const method = request.method;
  const rest = path === '/api/prefill_group' ? ''
    : path.slice('/api/prefill_group'.length).replace(/^\//, '');

  if (rest === '') {
    if (method === 'GET') {
      const groups = await listPrefillGroups(env.DB, url.searchParams.get('type') || '');
      return ok(groups);
    }
    if (method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body');
      const res = await createPrefillGroup(env.DB, body, nowSec());
      if (!res.ok) return fail(res.error);
      return ok(res.group);
    }
    if (method === 'PUT') {
      const body = await readJsonBody(request);
      if (!body) return fail('invalid request body');
      const res = await updatePrefillGroup(env.DB, body, nowSec());
      if (!res.ok) return fail(res.error);
      return ok(res.group);
    }
    return fail('not found', 404);
  }
  const id = parseId(rest);
  if (id && method === 'DELETE') {
    const res = await deletePrefillGroup(env.DB, id, nowSec());
    if (!res.ok) return fail(res.error);
    return ok(null);
  }
  if (id) return fail('not found', 404);
  return null;
}

function ioErrorMessage(error) {
  const message = String(error && error.message || error || '').trim();
  return message || 'io.net request failed';
}

// Upstream router/api-router.go deployments group (controller/deployment.go).
// All routes are AdminAuth. Settings and connection tests intentionally work
// before the integration is enabled so an admin can validate a candidate key.
async function handleDeployments(request, env, path, url, deps) {
  const method = request.method;
  const rest = path === '/api/deployments' ? ''
    : path.slice('/api/deployments'.length).replace(/^\//, '');
  const params = url.searchParams;
  const settings = await loadDeploymentSettings(env.DB);
  const clientOptions = (apiKey) => ({
    apiKey,
    fetchImpl: deps.fetchImpl,
    enterpriseBaseUrl: env.IONET_ENTERPRISE_BASE_URL,
    publicBaseUrl: env.IONET_PUBLIC_BASE_URL,
  });

  if (rest === 'settings' && method === 'GET') {
    return ok({
      provider: 'io.net',
      enabled: settings.enabled,
      configured: settings.configured,
      can_connect: settings.can_connect,
    });
  }
  // Both upstream /settings/test-connection and /test-connection bind to
  // TestIoNetConnection: an explicit api_key wins, otherwise the stored one.
  if ((rest === 'settings/test-connection' || rest === 'test-connection') && method === 'POST') {
    const body = await readJsonBody(request);
    const apiKey = String((body && body.api_key) || '').trim() || settings.apiKey;
    if (!apiKey) return fail('api_key is required');
    try {
      const client = createIoNetClient(clientOptions(apiKey));
      const result = await client.getMaxGPUsPerContainer();
      const hardware = Array.isArray(result && result.hardware) ? result.hardware : [];
      let total = Number(result && result.total) || 0;
      if (!total) total = hardware.reduce((sum, hw) => sum + (Number(hw && hw.available) || 0), 0);
      return ok({ hardware_count: hardware.length, total_available: total });
    } catch (e) { return fail(ioErrorMessage(e)); }
  }

  if (!settings.enabled || !settings.apiKey) return fail(NOT_ENABLED_MESSAGE);
  const client = createIoNetClient(clientOptions(settings.apiKey));
  const jsonBody = async () => {
    const body = await readJsonBody(request);
    if (!body) throw new Error('invalid request body');
    return body;
  };

  try {
    if (rest === '') {
      if (method === 'GET') {
        const page = parsePageInfo(url);
        const result = await client.listDeployments({
          status: params.get('status') || '', page: page.page, pageSize: page.pageSize,
        });
        return ok({
          page: page.page,
          page_size: page.pageSize,
          total: result.total,
          items: result.deployments.map((d) => mapIoNetDeployment(d)),
          status_counts: statusCounts(result.total, result.deployments),
        });
      }
      if (method === 'POST') {
        const body = await jsonBody();
        const invalid = validateDeploymentRequest(body);
        if (invalid) return fail(invalid);
        const result = await client.deployContainer(body);
        return ok({
          deployment_id: result && result.deployment_id || '',
          status: result && result.status || '',
          message: 'Deployment created successfully',
        });
      }
      return fail('not found', 404);
    }
    if (rest === 'search' && method === 'GET') {
      const page = parsePageInfo(url);
      const result = await client.listDeployments({
        status: params.get('status') || '', page: page.page, pageSize: page.pageSize,
      });
      const keyword = String(params.get('keyword') || '').trim().toLowerCase();
      const rows = keyword
        ? result.deployments.filter((d) => String(d && d.name || '').toLowerCase().includes(keyword))
        : result.deployments;
      return ok({
        page: page.page, page_size: page.pageSize,
        total: keyword ? rows.length : result.total,
        items: rows.map((d) => mapIoNetDeployment(d)),
      });
    }
    if (rest === 'hardware-types' && method === 'GET') {
      const result = await client.listHardwareTypes();
      return ok({
        hardware_types: result.types,
        total: result.types.length,
        total_available: result.total_available,
      });
    }
    if (rest === 'locations' && method === 'GET') {
      return ok(await client.listLocations());
    }
    if (rest === 'available-replicas' && method === 'GET') {
      const hardwareId = parseId(params.get('hardware_id'));
      if (!hardwareId) {
        return fail(params.get('hardware_id') ? 'invalid hardware_id parameter' : 'hardware_id parameter is required');
      }
      let gpuCount = 1;
      if (params.get('gpu_count')) {
        const parsed = parseId(params.get('gpu_count'));
        if (parsed) gpuCount = parsed;
      }
      return ok(await client.availableReplicas(hardwareId, gpuCount));
    }
    if (rest === 'price-estimation' && method === 'POST') {
      return ok(await client.priceEstimation(await jsonBody()));
    }
    if (rest === 'check-name' && method === 'GET') {
      const name = String(params.get('name') || '').trim();
      if (!name) return fail('name parameter is required');
      const available = await client.checkClusterNameAvailability(name);
      return ok({ available, name });
    }

    const parts = rest.split('/');
    const id = decodeURIComponent(parts[0] || '');
    if (!id) return fail('not found', 404);
    if (parts.length === 1) {
      if (method === 'GET') return ok(mapDeploymentDetail(await client.getDeployment(id), id));
      if (method === 'PUT') {
        const result = await client.updateDeployment(id, await jsonBody());
        return ok({
          status: result && result.status || '',
          deployment_id: result && result.deployment_id || '',
        });
      }
      if (method === 'DELETE') {
        const result = await client.deleteDeployment(id);
        return ok({
          status: result && result.status || '',
          deployment_id: result && result.deployment_id || '',
          message: 'Deployment termination requested successfully',
        });
      }
      return fail('not found', 404);
    }
    if (parts.length === 2 && parts[1] === 'name' && method === 'PUT') {
      const body = await jsonBody();
      const name = String(body.name || '').trim();
      if (!name) return fail('deployment name cannot be empty');
      const result = await client.updateClusterName(id, name);
      return ok({
        status: result && result.status || '',
        message: result && result.message || '',
        id, name,
      });
    }
    if (parts.length === 2 && parts[1] === 'extend' && method === 'POST') {
      const body = await jsonBody();
      if (!(Number.parseInt(body.duration_hours, 10) >= 1)) return fail('duration_hours must be at least 1');
      const d = await client.extendDeployment(id, body);
      return ok(mapIoNetDeployment({
        id: d && d.id || id,
        status: d && d.status || '',
        name: id,
        completed_percent: d && d.completed_percent || 0,
        hardware_quantity: d && d.total_gpus || 0,
        brand_name: d && d.brand_name || '',
        hardware_name: d && d.hardware_name || '',
        compute_minutes_served: d && d.compute_minutes_served || 0,
        compute_minutes_remaining: d && d.compute_minutes_remaining || 0,
        created_at: d && d.created_at,
      }));
    }
    if (parts.length === 2 && parts[1] === 'logs' && method === 'GET') {
      const containerId = String(params.get('container_id') || '').trim();
      if (!containerId) return fail('container_id parameter is required');
      const rawLimit = Number.parseInt(params.get('limit'), 10);
      const opts = {
        container_id: containerId,
        level: params.get('level') || '',
        stream: params.get('stream') || '',
        cursor: params.get('cursor') || '',
        follow: params.get('follow') === 'true',
        limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 100,
      };
      for (const key of ['start_time', 'end_time']) {
        const value = params.get(key);
        if (value) {
          if (!Number.isFinite(Date.parse(value))) return fail(`invalid ${key} parameter`);
          opts[key] = value;
        }
      }
      return ok(await client.getContainerLogsRaw(id, containerId, opts));
    }
    if (parts.length === 2 && parts[1] === 'containers' && method === 'GET') {
      const result = await client.listContainers(id);
      return ok({
        total: result.total,
        containers: result.workers.map(mapContainer),
      });
    }
    if (parts.length === 3 && parts[1] === 'containers' && method === 'GET') {
      const containerId = decodeURIComponent(parts[2]);
      if (!containerId) return fail('container ID is required');
      const details = await client.getContainerDetails(id, containerId);
      if (!details) return fail('container details not found');
      return ok({ deployment_id: id, ...mapContainer(details) });
    }
    return fail('not found', 404);
  } catch (e) {
    return fail(ioErrorMessage(e));
  }
}

// deps: { currentUser, requireAdmin, requireRoot, allChannels, fetchImpl?, fetchCatalog? }
export async function handleModelAdmin(request, env, path, url, deps) {
  const scope = claimsModelAdminPath(path);
  if (!scope) return null;

  const viewer = await deps.currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = deps.requireAdmin(viewer);
  if (denied) return denied;

  if (scope === 'deployments') return handleDeployments(request, env, path, url, deps);

  await ensureModelMetaSchema(env.DB);
  if (scope === 'models') return handleModels(request, env, path, url, viewer, deps);
  if (scope === 'vendors') return handleVendors(request, env, path, url);
  return handlePrefill(request, env, path, url);
}