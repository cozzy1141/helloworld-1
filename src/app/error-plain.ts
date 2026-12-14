/**
 * OA-ERROR-PLAIN (2026-12-14) — historical failure entries in the transcript.
 *
 * Generation failures are persisted into the session JSONL as assistant text
 * (`生成失败：credential resolution failed: VAULT_LOCKED`). New failures already
 * store the mapped Chinese copy, but every entry written before that still
 * renders the raw resolver string forever, with no way to dismiss it.
 *
 * Contract:
 *   - `resolveStoredFailure()` splits a stored failure line into one short
 *     Chinese sentence (always safe to render) plus the raw detail, which the
 *     transcript only shows inside a collapsed 详情 disclosure.
 *   - Text that is already human copy (contains CJK) is shown as-is; there is
 *     no machine detail to expand.
 *   - Non-failure assistant text returns `null` — the normal renderer stays.
 *   - `dismissedFailures` keeps "closed" entry ids on this browser only, so a
 *     dismissed error does not pop back after a reload.
 *   - Pure functions: no network, no vault, no secret access.
 */

import { toUserFacingError } from "./error-toast-copy.ts";

export interface StoredFailure {
  /** One short Chinese sentence; never contains raw machine text. */
  message: string;
  /** Stable machine code for `data-code`; `null` when unavailable. */
  code: string | null;
  /** Raw stored text, only for the collapsed 详情 disclosure; `null` = none. */
  detail: string | null;
}

const GENERATION_PREFIX = "生成失败：";
const PROVIDER_PREFIX = /^模型请求失败（[^）]*）：/;
const CJK = /[\u3400-\u9fff]/;

export const DISMISSED_FAILURES_KEY = "oa-error-dismissed-v1";
/** Keep the browser-local list bounded: oldest ids fall off first. */
export const MAX_DISMISSED_FAILURES = 200;

/** Strip the stored failure envelope; `null` when this is not a failure line. */
export function failureDetailOf(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.startsWith(GENERATION_PREFIX)) return trimmed.slice(GENERATION_PREFIX.length).trim();
  const provider = PROVIDER_PREFIX.exec(trimmed);
  if (provider) return trimmed.slice(provider[0].length).trim();
  return null;
}

/** Map a stored assistant message to its user-facing failure, or `null`. */
export function resolveStoredFailure(text: string): StoredFailure | null {
  const detail = failureDetailOf(text);
  if (detail === null) return null;
  if (detail.length === 0) return { message: "生成失败，请重试。", code: null, detail: null };
  const mapped = toUserFacingError(detail);
  // A known machine code always wins: the raw text only lives in 详情.
  if (mapped.code !== null) return { message: mapped.message, code: mapped.code, detail };
  // Already-human copy (written by a newer client) is shown unchanged.
  if (CJK.test(detail)) return { message: detail, code: null, detail: null };
  return { message: mapped.message, code: null, detail };
}

export interface DismissStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): DismissStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : (localStorage as DismissStorage);
  } catch {
    return undefined;
  }
}

/** Readable entry ids; corrupt/foreign values degrade to an empty list. */
export function parseDismissedFailures(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-MAX_DISMISSED_FAILURES);
  } catch {
    return [];
  }
}

export function loadDismissedFailures(storage: DismissStorage | undefined = browserStorage()): string[] {
  try {
    return parseDismissedFailures(storage?.getItem(DISMISSED_FAILURES_KEY) ?? null);
  } catch {
    return [];
  }
}

/** Returns whether it actually persisted; closed stays closed in memory anyway. */
export function saveDismissedFailures(
  ids: string[],
  storage: DismissStorage | undefined = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DISMISSED_FAILURES_KEY, JSON.stringify(ids.slice(-MAX_DISMISSED_FAILURES)));
    return true;
  } catch {
    return false;
  }
}

/** Append one id, bounded and duplicate-free (pure). */
export function withDismissedFailure(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids;
  const next = [...ids, id];
  return next.length > MAX_DISMISSED_FAILURES ? next.slice(-MAX_DISMISSED_FAILURES) : next;
}
