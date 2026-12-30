// newapi · channel priority ordering (iteration 41)
//
// Mirrors upstream QuantumNous/new-api:
//   controller/channel_priority.go -> GET  /api/channel/priority/order
//                                     POST /api/channel/priority/reorder
//   model/channel_priority.go      -> GetChannelPriorityOrder / ReorderChannelPriority /
//                                     planChannelPriorityMove
//
// The Cloudflare build has stored `channels.priority` since iteration 9 and
// selectChannel() already honours it (only the highest-priority tier is picked).
// What was missing is the admin surface to *reorder* those priorities safely:
//   - optimistic concurrency via a revision hash of (id, priority) pairs, so a
//     stale console cannot silently overwrite a colleague's reorder;
//   - preview (plan without writing) and undo (restore) as first-class moves;
//   - equal-priority channels stay grouped as a tier; inserting into a dense
//     integer run shifts the smaller adjacent tier;
//   - priorities are kept inside ±(2^53-1) so they stay lossless in JS/JSON.
//
// Cloudflare-specific adaptations (stricter / different from upstream):
//   - D1 has no SELECT ... FOR UPDATE row locks. Concurrency safety is the
//     revision check performed by applyMove() against a fresh D1 snapshot; the
//     Worker handler reads + applies in one isolate invocation.
//   - sha256Hex uses WebCrypto (async) in both the Worker and Node 22 tests, so
//     revision helpers are async. No Node-only crypto is used.
//   - Every module function is pure (no D1, no fetch) so it is unit-testable
//     offline; only index.js performs persistence.

import { sha256Hex } from './lib.js';

// Keep priorities lossless in the web console's JSON number representation.
// Upstream uses `1<<53 - 1`; in JS that is Number.MAX_SAFE_INTEGER.
export const MAX_SORTABLE_PRIORITY = Number.MAX_SAFE_INTEGER; // 9007199254740991

export const ERR_CONFLICT = 'CHANNEL_PRIORITY_CONFLICT';
export const ERR_INVALID = 'CHANNEL_PRIORITY_INVALID';
export const ERR_RANGE = 'CHANNEL_PRIORITY_RANGE';

export const ERROR_MESSAGES = {
  [ERR_CONFLICT]: '渠道优先级已变更，请刷新后重试',
  [ERR_INVALID]: '无效的渠道优先级移动',
  [ERR_RANGE]: '渠道优先级超出可排序范围',
};

const POSITIONS = ['before', 'after', 'same'];
const MAX_ITEMS = 10000;              // bound plan/restore work inside the isolate
const MAX_REVISION_LEN = 128;

// A missing/null priority behaves as zero (matches Go's *int64 nil -> 0 value()).
export function priorityValue(item) {
  if (!item) return 0;
  const p = item.priority;
  if (p === null || p === undefined || p === '') return 0;
  const n = Number(p);
  return Number.isFinite(n) ? n : 0;
}

function equalPriority(a, b) {
  const an = a === null || a === undefined ? null : Number(a);
  const bn = b === null || b === undefined ? null : Number(b);
  if (an === null || bn === null) return an === null && bn === null;
  return an === bn;
}

// Normalise DB rows into the canonical {id, priority} shape, ascending by id.
// Priority is preserved verbatim (null stays null) so revision hashes are stable.
export function normalizeItems(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && Number.isSafeInteger(Number(r.id)))
    .map((r) => ({ id: Number(r.id), priority: r.priority === undefined ? null : r.priority }))
    .sort((a, b) => a.id - b.id);
}

// SHA-256 over the deterministic JSON of the (id, priority) pairs, mirroring
// upstream common.Marshal(items) -> sha256. Async because WebCrypto.digest is.
export async function channelPriorityRevision(items) {
  const canonical = normalizeItems(items).map((it) => ({
    id: it.id,
    priority: it.priority === undefined ? null : it.priority,
  }));
  return sha256Hex(JSON.stringify(canonical));
}

// Build the order response consumed by the admin console.
export async function buildPriorityOrder(rows) {
  const items = normalizeItems(rows);
  return { revision: await channelPriorityRevision(items), items, changes: [] };
}

// Validate + normalise a move request body. Returns {move, error}.
export function parseMove(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.revision !== 'string' || !b.revision || b.revision.length > MAX_REVISION_LEN) {
    return { error: ERR_CONFLICT };
  }
  const toId = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };

  let restore = [];
  if (b.restore !== undefined && b.restore !== null) {
    if (!Array.isArray(b.restore) || b.restore.length > MAX_ITEMS) return { error: ERR_INVALID };
    restore = b.restore.map((ch) => {
      const id = toId(ch && ch.id);
      const parseNullable = (v) => {
        if (v === null || v === undefined) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };
      return { id, previous: parseNullable(ch && ch.previous), priority: parseNullable(ch && ch.priority) };
    });
    if (restore.some((ch) => ch.id === 0 || ch.previous === undefined || ch.priority === undefined)) {
      return { error: ERR_INVALID };
    }
  }

  const position = typeof b.position === 'string' && POSITIONS.includes(b.position) ? b.position : '';
  const move = {
    revision: b.revision,
    id: toId(b.id),
    targetId: toId(b.target_id),
    position,
    preview: b.preview === true,
    restore,
  };
  return { move };
}

// Core planner (pure). Returns {changes, error}. Each change is
// {id, previous, priority}; `previous` preserves null for undo fidelity.
export function planMove(items, move) {
  const changes = [];
  const rows = normalizeItems(items);
  if (!Array.isArray(items) || items.length > MAX_ITEMS) return { error: ERR_INVALID };
  const byId = new Map();
  for (const it of rows) {
    const v = priorityValue(it);
    if (v < -MAX_SORTABLE_PRIORITY || v > MAX_SORTABLE_PRIORITY) return { error: ERR_RANGE };
    byId.set(it.id, it);
  }

  // Undo path: restore a list of (id, previous, priority) changes.
  if (move.restore && move.restore.length > 0) {
    if (move.id !== 0 || move.targetId !== 0 || move.position !== '') return { error: ERR_INVALID };
    const seen = new Set();
    for (const ch of move.restore) {
      const it = byId.get(ch.id);
      if (!it || seen.has(ch.id) ||
          (ch.priority !== null && (ch.priority < -MAX_SORTABLE_PRIORITY || ch.priority > MAX_SORTABLE_PRIORITY))) {
        return { error: ERR_INVALID };
      }
      if (!equalPriority(it.priority, ch.previous)) return { error: ERR_CONFLICT };
      seen.add(ch.id);
      if (!equalPriority(it.priority, ch.priority)) {
        changes.push({ id: ch.id, previous: ch.previous, priority: ch.priority });
      }
    }
    return { changes };
  }

  const item = byId.get(move.id);
  const target = byId.get(move.targetId);
  if (!item || !target || move.id === move.targetId || !POSITIONS.includes(move.position)) {
    return { error: ERR_INVALID };
  }

  const values = new Map();
  for (const e of rows) values.set(e.id, priorityValue(e));

  if (move.position === 'same') {
    values.set(item.id, priorityValue(target));
  } else {
    // Distinct priority levels among the OTHER channels, descending (high first).
    const counts = new Map();
    for (const e of rows) {
      if (e.id !== item.id) {
        const v = priorityValue(e);
        counts.set(v, (counts.get(v) || 0) + 1);
      }
    }
    const levels = [...counts.keys()].sort((a, b) => b - a);
    let index = levels.indexOf(priorityValue(target));
    if (move.position === 'after') index++;

    let hi = MAX_SORTABLE_PRIORITY + 1;
    let lo = -MAX_SORTABLE_PRIORITY - 1;
    if (index > 0) hi = levels[index - 1];
    if (index < levels.length) lo = levels[index];

    // Dropping into the channel's existing slot must not renumber it.
    if (priorityValue(item) < hi && priorityValue(item) > lo) return { changes };

    if (hi - lo < 2) {
      // Need to open a gap: shift the shorter contiguous run of occupied levels.
      let up = index - 1, down = index;
      let upCost = 0, downCost = 0;
      while (up >= 0) {
        upCost += counts.get(levels[up]) || 0;
        if ((up === 0 && levels[up] < MAX_SORTABLE_PRIORITY) ||
            (up > 0 && levels[up - 1] - levels[up] > 1)) break;
        up--;
      }
      while (down < levels.length) {
        downCost += counts.get(levels[down]) || 0;
        if ((down === levels.length - 1 && levels[down] > -MAX_SORTABLE_PRIORITY) ||
            (down + 1 < levels.length && levels[down] - levels[down + 1] > 1)) break;
        down++;
      }
      const canUp = up >= 0 && index > 0;
      const canDown = down < levels.length && index < levels.length;
      if (!canUp && !canDown) return { error: ERR_RANGE };
      if (canUp && (!canDown || upCost < downCost)) {
        for (const [id, v] of values) {
          if (id !== item.id && v >= levels[index - 1] && v <= levels[up]) values.set(id, v + 1);
        }
        hi++;
      } else {
        for (const [id, v] of values) {
          if (id !== item.id && v <= levels[index] && v >= levels[down]) values.set(id, v - 1);
        }
        lo--;
      }
    }

    let value = lo + Math.floor((hi - lo) / 2);
    if (index === 0) value = Math.min(MAX_SORTABLE_PRIORITY, lo + 10);
    else if (index === levels.length) value = Math.max(-MAX_SORTABLE_PRIORITY, hi - 10);
    values.set(item.id, value);
  }

  for (const entry of rows) {
    const v = values.get(entry.id);
    if (v !== priorityValue(entry)) {
      changes.push({ id: entry.id, previous: entry.priority, priority: v });
    }
  }
  return { changes };
}

// Full apply: verify revision against the snapshot, plan, then compute the new
// order (without writing). The handler persists `changes` when !preview.
export async function applyMove(rows, move) {
  const items = normalizeItems(rows);
  const current = await channelPriorityRevision(items);
  if (!move || typeof move.revision !== 'string' || move.revision !== current) {
    return { error: ERR_CONFLICT };
  }
  const { changes, error } = planMove(items, move);
  if (error) return { error };
  const nextItems = items.map((it) => ({ id: it.id, priority: it.priority }));
  const byId = new Map(nextItems.map((it) => [it.id, it]));
  for (const ch of changes) byId.get(ch.id).priority = ch.priority;
  const revision = await channelPriorityRevision(nextItems);
  return { revision, items: nextItems, changes };
}
