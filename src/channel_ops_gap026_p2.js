// GAP-026 (批次 2) · 渠道运维写 API
//
// 对齐上游 QuantumNous/new-api @185e1e5 `router/channel-router.go` 的
// channelPermissionRoutes（全部挂 `middleware.AdminAuth()`）。本批新增：
//
//   POST   /api/channel/upstream_updates/detect      controller.DetectChannelUpstreamModelUpdates
//   POST   /api/channel/upstream_updates/detect_all  controller.DetectAllChannelUpstreamModelUpdates
//   POST   /api/channel/upstream_updates/apply       controller.ApplyChannelUpstreamModelUpdates
//   POST   /api/channel/upstream_updates/apply_all   controller.ApplyAllChannelUpstreamModelUpdates
//   DELETE /api/channel/disabled                     controller.DeleteDisabledChannel
//   POST   /api/channel/batch                        controller.DeleteChannelBatch
//   POST   /api/channel/fix                          controller.FixChannelsAbilities
//   POST   /api/channel/tag/disabled                 controller.DisableTagChannels
//   POST   /api/channel/tag/enabled                  controller.EnableTagChannels
//   PUT    /api/channel/tag                          controller.EditTagChannels
//   POST   /api/channel/batch/tag                    controller.BatchSetChannelTag
//
// 与批次 1 同口径：本模块只做纯逻辑 + D1 读写，HTTP/鉴权（role>=10）与
// admin_audit 都在 index.js 的 handleChannel 内完成。所有集合操作走 D1 SQL，
// 不引入新依赖。

import * as systemOps from './system_ops.js';
import * as abilityIndex from './ability_index.js';
import { invalidateChannels, kvFor } from './hotpath_cache.js';

async function afterChannelWrite(DB) {
  await abilityIndex.rebuildAllAbilities(DB);
  await invalidateChannels(kvFor(DB));
}

// 上游 constant/channel.go 的渠道状态：1 启用、2 手动禁用、3 自动禁用。
export const STATUS_ENABLED = 1;
export const STATUS_MANUALLY_DISABLED = 2;
export const STATUS_AUTO_DISABLED = 3;
export const DISABLED_STATUSES = Object.freeze([STATUS_MANUALLY_DISABLED, STATUS_AUTO_DISABLED]);

// 上游 service/system_task.go SystemTaskTypeModelUpdate。
export const MODEL_UPDATE_TASK_TYPE = 'model_update';

// 上游把“待确认的上游模型变更”持久化在 channels.settings（JSON）里。本移植没有
// settings 列，故用一张惰性创建的小表承载同样的状态（与 system_ops 的
// ensureSystemSchema 同一套路，不改 schema.sql、不碰其它会话文件）。
export const UPSTREAM_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS channel_upstream_updates (
     channel_id           INTEGER PRIMARY KEY,
     last_detected_models TEXT NOT NULL DEFAULT '',
     last_removed_models  TEXT NOT NULL DEFAULT '',
     ignored_models       TEXT NOT NULL DEFAULT '',
     last_check_time      INTEGER NOT NULL DEFAULT 0,
     updated_at           INTEGER NOT NULL DEFAULT 0
   )`,
]);

const schemaByDb = new WeakMap();
export function ensureUpstreamSchema(DB) {
  let pending = schemaByDb.get(DB);
  if (!pending) {
    pending = (async () => {
      for (const sql of UPSTREAM_SCHEMA) await DB.prepare(sql).run();
    })().catch((e) => {
      schemaByDb.delete(DB);
      throw e;
    });
    schemaByDb.set(DB, pending);
  }
  return pending;
}

// 渠道行读取用到的列。BATCH 操作用不到 key（只有 detect 需要），但一次取全省得
// 维护两份列清单；key 绝不写入审计或响应。
const CHANNEL_FULL_COLS = 'id, name, models, group_name, status, model_mapping, priority, weight, base_url, key';

// ---------------------------------------------------------------------------
// 纯逻辑：模型名集合运算（逐位移植 controller/channel_upstream_update.go）
// ---------------------------------------------------------------------------

// 对应上游 lo.Uniq(lo.FilterMap(trim, != ""))：去空白、丢空、保序去重。
export function normalizeModelNames(models) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(models) ? models : []) {
    const name = String(raw ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function mergeModelNames(base, appended) {
  const merged = normalizeModelNames(base);
  const seen = new Set(merged);
  for (const name of normalizeModelNames(appended)) {
    if (seen.has(name)) continue;
    seen.add(name);
    merged.push(name);
  }
  return merged;
}

export function subtractModelNames(base, removed) {
  const removeSet = new Set(normalizeModelNames(removed));
  return normalizeModelNames(base).filter((name) => !removeSet.has(name));
}

export function intersectModelNames(base, allowed) {
  const allowedSet = new Set(normalizeModelNames(allowed));
  return normalizeModelNames(base).filter((name) => allowedSet.has(name));
}

// Add wins on conflict (上游注释：same model in both lists -> add).
export function applySelectedModelChanges(originModels, addModels, removeModels) {
  const add = normalizeModelNames(addModels);
  const remove = subtractModelNames(normalizeModelNames(removeModels), add);
  return subtractModelNames(mergeModelNames(originModels, add), remove);
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function modelsFromChannel(channel) {
  return normalizeModelNames(String(channel?.models ?? '').split(','));
}

// channels.model_mapping 存 JSON {alias: real}。解析失败或空对象按“无映射”处理
// （上游 normalizeChannelModelMapping 同此）。
export function parseModelMapping(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === '{}') return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    const source = String(k ?? '').trim();
    const target = String(v ?? '').trim();
    if (!source || !target) continue;
    out[source] = target;
  }
  return out;
}

// 上游 collectPendingUpstreamModelChangesFromModels：对比本地 models 与上游
// models，得到“可新增/可移除”的候选。ignored 支持 `regex:<body>` 前缀（上游同）。
export function collectPendingChanges({ localModels, upstreamModels, ignoredModels, modelMapping } = {}) {
  const local = normalizeModelNames(localModels);
  const upstream = normalizeModelNames(upstreamModels);
  const ignored = normalizeModelNames(ignoredModels);
  const mapping = modelMapping && typeof modelMapping === 'object' ? modelMapping : {};
  const localSet = new Set(local);
  const upstreamSet = new Set(upstream);
  const redirectSource = new Set(Object.keys(mapping));
  const redirectTarget = new Set(Object.values(mapping));
  const covered = new Set([...localSet, ...redirectTarget]);

  const isIgnored = (model) => ignored.some((entry) => {
    if (entry.startsWith('regex:')) {
      try { return new RegExp(entry.slice('regex:'.length).trim()).test(model); } catch { return false; }
    }
    return entry === model;
  });

  const addModels = upstream.filter((m) => !covered.has(m) && !isIgnored(m));
  // 重定向的“虚拟源模型”不因其不在上游列表里而被移除（上游同）。
  const removeModels = local.filter((m) => !redirectSource.has(m) && !upstreamSet.has(m));
  return {
    addModels: normalizeModelNames(addModels),
    removeModels: normalizeModelNames(removeModels),
  };
}

// ---------------------------------------------------------------------------
// 上游模型列表拉取（OpenAI 兼容 GET <base>/v1/models）
// ---------------------------------------------------------------------------

// 上游按 adaptor 类型分派（OpenAI/Gemini/Ollama/插件…）。本移植绝大多数渠道是
// OpenAI 兼容（type=1），这里实现 OpenAI 兼容的 `/models` 拉取，其余类型统一
// 走同一 HTTP 约定；差异登记进报告。base 已以 /v1 结尾则不重复拼接。
export function buildModelsUrl(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return null;
  return /\/v1$/.test(base) ? `${base}/models` : `${base}/v1/models`;
}

// 兼容 OpenAI {data:[{id}]}、Ollama {models:[{name|model}]}、以及字符串/对象数组。
export function extractModelIds(payload) {
  const ids = [];
  const push = (v) => { if (typeof v === 'string' && v.trim()) ids.push(v.trim()); };
  const take = (item) => {
    if (typeof item === 'string') push(item);
    else if (item && typeof item === 'object') push(item.id ?? item.name ?? item.model);
  };
  if (Array.isArray(payload)) {
    payload.forEach(take);
  } else if (payload && typeof payload === 'object') {
    const arr = Array.isArray(payload.data) ? payload.data
      : Array.isArray(payload.models) ? payload.models : [];
    arr.forEach(take);
  }
  return normalizeModelNames(ids);
}

function firstKey(key) {
  return String(key ?? '').split('\n').map((s) => s.trim()).find(Boolean) || '';
}

export async function fetchUpstreamModelIds(channel, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const url = buildModelsUrl(channel?.base_url);
  if (!url) return { error: 'NO_BASE_URL' };
  if (typeof fetchImpl !== 'function') return { error: 'NO_FETCH' };
  const headers = { accept: 'application/json' };
  const key = firstKey(channel?.key);
  if (key) headers.authorization = `Bearer ${key}`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller?.signal });
    if (!res || res.ok === false) return { error: `UPSTREAM_HTTP_${res ? res.status : 'ERR'}` };
    const body = await res.json();
    return { models: extractModelIds(body) };
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_FETCH_FAILED' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 待确认状态持久化（channel_upstream_updates）
// ---------------------------------------------------------------------------

function splitField(raw) {
  return normalizeModelNames(String(raw ?? '').split(','));
}

export async function getUpstreamState(DB, channelId) {
  await ensureUpstreamSchema(DB);
  const row = await DB.prepare('SELECT * FROM channel_upstream_updates WHERE channel_id = ?').bind(channelId).first();
  return {
    lastDetected: row ? splitField(row.last_detected_models) : [],
    lastRemoved: row ? splitField(row.last_removed_models) : [],
    ignored: row ? splitField(row.ignored_models) : [],
    lastCheckTime: row ? Math.trunc(Number(row.last_check_time) || 0) : 0,
  };
}

export async function saveUpstreamState(DB, channelId, state, now = Math.floor(Date.now() / 1000)) {
  await ensureUpstreamSchema(DB);
  const detected = (state?.lastDetected || []).join(',');
  const removed = (state?.lastRemoved || []).join(',');
  const ignored = (state?.ignored || []).join(',');
  const lastCheck = Math.trunc(Number(state?.lastCheckTime) || 0);
  await DB.prepare(
    `INSERT INTO channel_upstream_updates
       (channel_id, last_detected_models, last_removed_models, ignored_models, last_check_time, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       last_detected_models = excluded.last_detected_models,
       last_removed_models  = excluded.last_removed_models,
       ignored_models       = excluded.ignored_models,
       last_check_time      = excluded.last_check_time,
       updated_at           = excluded.updated_at`
  ).bind(channelId, detected, removed, ignored, lastCheck, now).run();
}

// ---------------------------------------------------------------------------
// detect / apply 单渠道
// ---------------------------------------------------------------------------

// 上游 DetectChannelUpstreamModelUpdates：拉取上游 models -> 计算待新增/待移除 ->
// 持久化 pending 状态 -> 返回 {channel_id,channel_name,add_models,remove_models,
// last_check_time,auto_added_models}。拉取失败时只刷新 last_check_time 并返回 error
// （上游同：先落 last_check_time 再抛错）。
export async function detectChannelUpdates(DB, channel, { fetchImpl, now = Math.floor(Date.now() / 1000) } = {}) {
  const state = await getUpstreamState(DB, channel.id);
  const fetched = await fetchUpstreamModelIds(channel, { fetchImpl });
  if (fetched.error) {
    await saveUpstreamState(DB, channel.id, { ...state, lastCheckTime: now }, now);
    return { error: fetched.error };
  }
  const pending = collectPendingChanges({
    localModels: modelsFromChannel(channel),
    upstreamModels: fetched.models,
    ignoredModels: state.ignored,
    modelMapping: parseModelMapping(channel.model_mapping),
  });
  await saveUpstreamState(DB, channel.id, {
    lastDetected: pending.addModels,
    lastRemoved: pending.removeModels,
    ignored: state.ignored,
    lastCheckTime: now,
  }, now);
  return {
    channel_id: channel.id,
    channel_name: channel.name,
    add_models: pending.addModels,
    remove_models: pending.removeModels,
    last_check_time: now,
    auto_added_models: 0,
  };
}

// 上游 ApplyChannelUpstreamModelUpdates：只接受与 pending 交集内的 add/remove，
// 忽略项从 pending 中剔除并并入 ignored，最后把结果写回 channels.models。
export async function applyChannelUpdates(DB, channel, body = {}, { now = Math.floor(Date.now() / 1000) } = {}) {
  const state = await getUpstreamState(DB, channel.id);
  const pendingAdd = normalizeModelNames(state.lastDetected);
  const pendingRemove = normalizeModelNames(state.lastRemoved);

  const addModels = intersectModelNames(body.add_models, pendingAdd);
  const ignoredModels = intersectModelNames(body.ignore_models, pendingAdd);
  let removeModels = intersectModelNames(body.remove_models, pendingRemove);
  removeModels = subtractModelNames(removeModels, addModels);

  const origin = modelsFromChannel(channel);
  const next = applySelectedModelChanges(origin, addModels, removeModels);
  const modelsChanged = !arraysEqual(origin, next);

  let ignored = mergeModelNames(state.ignored, ignoredModels);
  if (addModels.length) ignored = subtractModelNames(ignored, addModels);
  const remainingAdd = subtractModelNames(pendingAdd, [...addModels, ...ignoredModels]);
  const remainingRemove = subtractModelNames(pendingRemove, removeModels);

  if (modelsChanged) {
    await DB.prepare('UPDATE channels SET models = ?, updated_at = ? WHERE id = ?')
      .bind(next.join(','), now, channel.id).run();
    await afterChannelWrite(DB);
  }
  await saveUpstreamState(DB, channel.id, {
    lastDetected: remainingAdd,
    lastRemoved: remainingRemove,
    ignored,
    lastCheckTime: now,
  }, now);

  const models = next.join(',');
  return {
    id: channel.id,
    added_models: addModels,
    removed_models: removeModels,
    ignored_models: ignoredModels,
    remaining_models: remainingAdd,
    remaining_remove_models: remainingRemove,
    models,
    settings: {
      upstream_model_update_last_detected_models: remainingAdd,
      upstream_model_update_last_removed_models: remainingRemove,
      upstream_model_update_ignored_models: ignored,
      upstream_model_update_last_check_time: now,
    },
  };
}

// ---------------------------------------------------------------------------
// detect_all / apply_all / 任务记录
// ---------------------------------------------------------------------------

export async function listEnabledChannels(DB) {
  const res = await DB.prepare(
    `SELECT ${CHANNEL_FULL_COLS} FROM channels WHERE status = ? ORDER BY id ASC`
  ).bind(STATUS_ENABLED).all();
  return res.results || [];
}

export async function listChannelById(DB, id) {
  return DB.prepare(`SELECT ${CHANNEL_FULL_COLS} FROM channels WHERE id = ?`).bind(id).first();
}

// 上游把 detect_all 投入 model_update 系统任务异步执行；Workers 单请求内无后台
// 任务执行器，这里同步跑完后落一条已完成任务以便 task_id 可回读（与批次 1
// update_balance 的做法一致）。
export async function detectAllChannels(DB, channels, { fetchImpl, now = Math.floor(Date.now() / 1000) } = {}) {
  const results = [];
  const failedIds = [];
  let changed = 0;
  let added = 0;
  let removed = 0;
  for (const ch of channels || []) {
    if (!ch) continue;
    const r = await detectChannelUpdates(DB, ch, { fetchImpl, now });
    if (r.error) { failedIds.push(ch.id); continue; }
    results.push(r);
    added += r.add_models.length;
    removed += r.remove_models.length;
    if (r.add_models.length || r.remove_models.length) changed += 1;
  }
  return {
    processed_channels: results.length,
    changed_channels: changed,
    added_models: added,
    removed_models: removed,
    failed_channels: failedIds.length,
    failed_channel_ids: failedIds,
    results,
  };
}

export async function applyAllChannels(DB, channels, { now = Math.floor(Date.now() / 1000) } = {}) {
  const results = [];
  const failedIds = [];
  let added = 0;
  let removed = 0;
  for (const ch of channels || []) {
    if (!ch) continue;
    const state = await getUpstreamState(DB, ch.id);
    if (!state.lastDetected.length && !state.lastRemoved.length) continue;
    try {
      const r = await applyChannelUpdates(DB, ch, {
        add_models: state.lastDetected,
        remove_models: state.lastRemoved,
      }, { now });
      results.push({
        channel_id: ch.id,
        channel_name: ch.name,
        added_models: r.added_models,
        removed_models: r.removed_models,
        remaining_models: r.remaining_models,
        remaining_remove_models: r.remaining_remove_models,
      });
      added += r.added_models.length;
      removed += r.removed_models.length;
    } catch {
      failedIds.push(ch.id);
    }
  }
  return {
    processed_channels: results.length,
    added_models: added,
    removed_models: removed,
    failed_channels: failedIds.length,
    failed_channel_ids: failedIds,
    results,
  };
}

export async function recordModelUpdateTask(DB, summary, now = Math.floor(Date.now() / 1000)) {
  await systemOps.ensureSystemSchema(DB);
  const s = summary || {};
  const processed = Math.max(0, Math.trunc(Number(s.processed_channels) || 0));
  const failed = Math.max(0, Math.trunc(Number(s.failed_channels) || 0));
  const status = processed === 0 && failed > 0
    ? systemOps.TASK_STATUS_FAILED
    : systemOps.TASK_STATUS_SUCCEEDED;
  const state = JSON.stringify({
    processed_channels: processed,
    changed_channels: Math.max(0, Math.trunc(Number(s.changed_channels) || 0)),
    added_models: Math.max(0, Math.trunc(Number(s.added_models) || 0)),
    removed_models: Math.max(0, Math.trunc(Number(s.removed_models) || 0)),
    failed_channels: failed,
  });
  const result = JSON.stringify(Array.isArray(s.results) ? s.results : []);
  const error = status === systemOps.TASK_STATUS_FAILED ? 'all channel upstream detections failed' : '';
  const taskId = systemOps.newTaskId();
  await DB.prepare(
    `INSERT INTO system_tasks
       (task_id, type, status, active_key, payload, state, result, error, locked_by, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, '', ?, ?)`
  ).bind(taskId, MODEL_UPDATE_TASK_TYPE, status, JSON.stringify({ manual: true }), state, result, error, now, now).run();
  return { task_id: taskId, status };
}

// ---------------------------------------------------------------------------
// 批量删除 / 标签运维 / fix
// ---------------------------------------------------------------------------

export function normalizeIds(ids) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(ids) ? ids : []) {
    const n = Math.trunc(Number(raw));
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function changedCount(result) {
  return result?.meta?.changes ?? result?.changes ?? 0;
}

export async function deleteChannelsByIds(DB, ids) {
  const list = normalizeIds(ids);
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  const r = await DB.prepare(`DELETE FROM channels WHERE id IN (${placeholders})`).bind(...list).run();
  if (changedCount(r)) await afterChannelWrite(DB);
  return changedCount(r);
}

export async function listDisabledChannelIds(DB) {
  const res = await DB.prepare(
    'SELECT id FROM channels WHERE status IN (?, ?) ORDER BY id ASC'
  ).bind(STATUS_MANUALLY_DISABLED, STATUS_AUTO_DISABLED).all();
  return (res.results || []).map((r) => Number(r.id));
}

export async function deleteDisabledChannels(DB) {
  const r = await DB.prepare(
    'DELETE FROM channels WHERE status IN (?, ?)'
  ).bind(STATUS_MANUALLY_DISABLED, STATUS_AUTO_DISABLED).run();
  if (changedCount(r)) await afterChannelWrite(DB);
  return changedCount(r);
}

export async function listChannelsByTag(DB, tag) {
  const res = await DB.prepare(
    `SELECT ${CHANNEL_FULL_COLS} FROM channels WHERE group_name = ? ORDER BY id ASC`
  ).bind(tag).all();
  return res.results || [];
}

export async function setStatusByTag(DB, tag, status, now = Math.floor(Date.now() / 1000)) {
  const r = await DB.prepare(
    'UPDATE channels SET status = ?, updated_at = ? WHERE group_name = ?'
  ).bind(status, now, tag).run();
  if (changedCount(r)) await afterChannelWrite(DB);
  return changedCount(r);
}

// 本移植无独立 tag 列，group_name 同时承担“分组/标签”。PUT /tag 可写字段白名单。
export const TAG_EDITABLE = Object.freeze(['group_name', 'model_mapping', 'models', 'priority', 'weight']);

export const TAG_EDIT_ERROR_MESSAGES = Object.freeze({
  INVALID_BODY: '无效的参数',
  EMPTY_NEW_TAG: 'New tag 不能为空',
  EMPTY_GROUPS: '分组不能为空',
  INVALID_PRIORITY: '优先级无效',
  INVALID_WEIGHT: '权重无效',
  OVERRIDE_UNSUPPORTED: '本移植不支持 param_override/header_override',
});

// 上游 ChannelTag：{tag,new_tag,priority,weight,model_mapping,models,groups,
// param_override,header_override}。映射到本地列；param/header override 本地无列，
// 显式拒绝而非静默忽略。
export function buildTagEditPatch(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'INVALID_BODY' };
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const patch = {};
  if (has('new_tag')) {
    const v = String(body.new_tag ?? '').trim();
    if (!v) return { error: 'EMPTY_NEW_TAG' };
    patch.group_name = v;
  }
  if (has('groups')) {
    const v = String(body.groups ?? '').trim();
    if (!v) return { error: 'EMPTY_GROUPS' };
    patch.group_name = v;
  }
  if (has('models') && body.models !== null) {
    const v = String(body.models).trim();
    if (v) patch.models = v; // 上游仅在非空时更新
  }
  if (has('model_mapping') && body.model_mapping !== null) {
    patch.model_mapping = String(body.model_mapping).trim();
  }
  if (has('priority')) {
    const n = Math.trunc(Number(body.priority));
    if (!Number.isFinite(n)) return { error: 'INVALID_PRIORITY' };
    patch.priority = n;
  }
  if (has('weight')) {
    const n = Math.trunc(Number(body.weight));
    if (!Number.isFinite(n) || n < 0) return { error: 'INVALID_WEIGHT' };
    patch.weight = n;
  }
  if (has('param_override') || has('header_override')) return { error: 'OVERRIDE_UNSUPPORTED' };
  return { patch };
}

export async function updateChannelsByTag(DB, tag, patch, now = Math.floor(Date.now() / 1000)) {
  const entries = Object.entries(patch || {}).filter(([k]) => TAG_EDITABLE.includes(k));
  if (!entries.length) return { updated: 0 };
  const sets = entries.map(([k]) => `${k} = ?`).join(', ');
  const r = await DB.prepare(
    `UPDATE channels SET ${sets}, updated_at = ? WHERE group_name = ?`
  ).bind(...entries.map(([, v]) => v), now, tag).run();
  if (changedCount(r)) await afterChannelWrite(DB);
  return { updated: changedCount(r) };
}

export async function setTagByIds(DB, ids, tag, now = Math.floor(Date.now() / 1000)) {
  const list = normalizeIds(ids);
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  const r = await DB.prepare(
    `UPDATE channels SET group_name = ?, updated_at = ? WHERE id IN (${placeholders})`
  ).bind(String(tag ?? ''), now, ...list).run();
  if (changedCount(r)) await afterChannelWrite(DB);
  return changedCount(r);
}

export async function loadAllChannelsForFix(DB) {
  const res = await DB.prepare('SELECT id, models, status, group_name FROM channels ORDER BY id ASC').all();
  return res.results || [];
}

// 上游 FixAbility 重建 abilities 表。本移植的 abilities 是从 channels.models 实时
// 派生的（见 model_meta.js），不存在可漂移的物化表，因此 fix 的等价物是对全部
// 渠道做一次派生校验并报告计数：合法渠道计 success，畸形行计 fails。幂等。
export function summarizeAbilityFix(rows) {
  let success = 0;
  let fails = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row?.id);
    if (row && typeof row === 'object' && Number.isInteger(id) && id > 0) success += 1;
    else fails += 1;
  }
  return { success, fails };
}