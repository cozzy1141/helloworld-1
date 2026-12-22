/**
 * Global search: real local retrieval over sessions that actually exist.
 *
 * The previous shell shipped a *decorative* search overlay whose results were a
 * fixed demo list; it was deleted (see tests/ui_beautify.test.tsx, which asserts
 * the demo surface never renders again). This module is the honest replacement:
 * it searches only data the browser really holds —
 *
 *   (a) session titles, from `SessionStore` (localStorage JSONL snapshots), and
 *   (b) the message text inside those JSONL snapshots plus the live
 *       `SessionManager` transcript of the active session.
 *
 * There is deliberately no server, no index, no third-party fuzzy library: the
 * corpus is at most `SessionStore.MAX_SESSIONS` local records, so a synchronous
 * normalized substring scan is both fast and predictable.
 *
 * Rules that keep it honest:
 *  - Empty / whitespace-only query matches nothing at all (no "everything" dump).
 *  - No match => empty result list. There is no fallback to demo rows, ever.
 *  - A document exists only if a real session record exists; nothing is invented.
 *
 * Ownership: App shell (global search retrieval).
 */

/** One searchable session. Built only from real stored sessions / the live manager. */
export interface SearchDocument {
  /** Session id used as the navigation target (must resolve in SessionStore). */
  sessionId: string;
  title: string;
  updatedAt: number;
  /** Whitespace-collapsed message text of this session (may be ""). */
  body: string;
}

/** A single result row. Snippet is already windowed and safe to render. */
export interface SearchHit {
  sessionId: string;
  title: string;
  updatedAt: number;
  /** "" when there is genuinely no snippet (e.g. title-only match on empty body). */
  snippet: string;
  /** Offset of the match **inside `snippet`**, or -1 when nothing is highlighted. */
  matchStart: number;
  matchLength: number;
  /** Which field produced the snippet: title matches outrank body matches. */
  field: "title" | "body";
}

export interface SearchOptions {
  /** Max rows returned. Defaults to 20 — a local list never needs more. */
  limit?: number;
  /** Snippet window in characters, ellipsis included. Defaults to 80. */
  snippetLength?: number;
}

export const SEARCH_SNIPPET_MAX = 80;
export const SEARCH_RESULT_LIMIT = 20;

/** Lowercase + collapse every whitespace run to a single space + trim. */
export function normalizeSearchText(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

/** Split a raw query into normalized tokens. Empty array for a blank query. */
export function tokenizeQuery(query: string): string[] {
  const normalized = normalizeSearchText(query).toLowerCase();
  return normalized ? normalized.split(" ").filter(Boolean) : [];
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
  }
  return parts.join("\n");
}

/**
 * Pull message text out of one JSONL line, or "" when the line is not a message
 * entry / is not valid JSON. Malformed lines are skipped, never guessed at.
 */
export function messageTextFromJsonlLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  let entry: unknown;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    return "";
  }
  if (!entry || typeof entry !== "object") return "";
  const record = entry as { type?: unknown; message?: { content?: unknown } };
  if (record.type !== "message") return "";
  return textFromContent(record.message?.content);
}

/** All message text inside a `SessionManager.toJsonl()` snapshot, joined by "\n". */
export function bodyFromJsonl(jsonl: string): string {
  const texts: string[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const text = messageTextFromJsonlLine(line);
    if (text.trim()) texts.push(text);
  }
  return texts.join("\n");
}

/** Minimal shape needed from a stored session; keeps this module dependency-free. */
export interface SearchableSession {
  id: string;
  opencodeSessionId?: string;
  title: string;
  updatedAt: number;
  jsonl: string;
}

/**
 * Build the corpus from real session snapshots, newest first.
 * `live` is the in-memory transcript of the active session (may be empty).
 */
export function buildSearchDocuments(
  sessions: readonly SearchableSession[],
  live?: { sessionId: string; title: string; updatedAt: number; body: string },
): SearchDocument[] {
  const documents: SearchDocument[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!session || typeof session.id !== "string" || !session.id) continue;
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    documents.push({
      sessionId: session.id,
      title: normalizeSearchText(session.title ?? ""),
      updatedAt: session.updatedAt,
      body: normalizeSearchText(bodyFromJsonl(session.jsonl ?? "")),
    });
  }
  if (live && live.sessionId) {
    const body = normalizeSearchText(live.body);
    const existing = documents.findIndex((doc) => doc.sessionId === live.sessionId);
    const liveDoc: SearchDocument = {
      sessionId: live.sessionId,
      title: normalizeSearchText(live.title),
      updatedAt: live.updatedAt,
      // Live transcript wins for the active session: it is strictly newer.
      body: body || (existing >= 0 ? documents[existing].body : ""),
    };
    if (existing >= 0) documents[existing] = liveDoc;
    else documents.unshift(liveDoc);
  }
  return documents.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Window `text` around `index` so the match stays fully visible.
 * Result length never exceeds `maxLength`; ellipsis markers are counted in it.
 */
export function windowSnippet(
  text: string,
  index: number,
  matchLength: number,
  maxLength = SEARCH_SNIPPET_MAX,
): { snippet: string; matchStart: number } {
  const budget = Math.max(1, Math.floor(maxLength));
  if (index < 0 || index >= text.length) {
    return { snippet: text.slice(0, budget), matchStart: -1 };
  }
  // The whole text already fits: no window, no ellipsis arithmetic.
  if (text.length <= budget) {
    return { snippet: text, matchStart: index };
  }
  // The match keeps priority over context and ellipsis markers. The previous
  // version appended the leading ellipsis after budgeting the window, so a
  // left-clipped match that reached the right edge lost its last character.
  const wanted = Math.max(1, Math.min(matchLength, budget));
  const extra = budget - wanted;
  let lead = Math.min(index, Math.floor(extra / 3));
  let trail = Math.min(text.length - (index + wanted), extra - lead);
  const markerCount = () =>
    (index - lead > 0 ? 1 : 0) + (index + wanted + trail < text.length ? 1 : 0);
  while (lead + trail + markerCount() > extra) {
    if (trail > 0) trail -= 1;
    else if (lead > 0) lead -= 1;
    else break;
  }
  const start = index - lead;
  const end = index + wanted + trail;
  let leftMark = start > 0;
  let rightMark = end < text.length;
  // Degenerate match (longer than the budget): markers are cosmetic, the
  // match is not; drop a marker instead of overflowing the budget.
  while ((leftMark ? 1 : 0) + (rightMark ? 1 : 0) + (end - start) > budget) {
    if (rightMark) rightMark = false;
    else if (leftMark) leftMark = false;
    else break;
  }
  const snippet = `${leftMark ? "…" : ""}${text.slice(start, end)}${rightMark ? "…" : ""}`;
  return { snippet, matchStart: lead + (leftMark ? 1 : 0) };
}

function allTokensPresent(haystack: string, tokens: readonly string[]): boolean {
  return tokens.every((token) => haystack.includes(token));
}

/** Earliest matching token (index + the token itself, so the highlight has
 * the right length even when it is not the query's first token). */
function firstTokenMatch(haystack: string, tokens: readonly string[]): { index: number; token: string } {
  let best: { index: number; token: string } = { index: -1, token: "" };
  for (const token of tokens) {
    const at = haystack.indexOf(token);
    if (at >= 0 && (best.index < 0 || at < best.index)) best = { index: at, token };
  }
  return best;
}

/**
 * Run the query. Returns [] for a blank query and [] when nothing matches —
 * callers must render an explicit empty state, never demo rows.
 */
export function searchDocuments(
  query: string,
  documents: readonly SearchDocument[],
  options: SearchOptions = {},
): SearchHit[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const limit = Math.max(0, options.limit ?? SEARCH_RESULT_LIMIT);
  const snippetLength = Math.max(8, options.snippetLength ?? SEARCH_SNIPPET_MAX);

  const hits: Array<SearchHit & { rank: number }> = [];
  for (const doc of documents) {
    const titleFolded = doc.title.toLowerCase();
    const bodyFolded = doc.body.toLowerCase();
    const inTitle = allTokensPresent(titleFolded, tokens);
    const inBody = !inTitle && allTokensPresent(bodyFolded, tokens);
    if (!inTitle && !inBody) continue;

    if (inTitle) {
      const match = firstTokenMatch(titleFolded, tokens);
      const index = Math.max(0, match.index);
      const windowed = windowSnippet(doc.title, index, match.token.length, snippetLength);
      hits.push({
        sessionId: doc.sessionId,
        title: doc.title || "未命名会话",
        updatedAt: doc.updatedAt,
        snippet: windowed.snippet,
        matchStart: windowed.matchStart,
        matchLength: match.token.length,
        field: "title",
        rank: 0,
      });
      continue;
    }

    const match = firstTokenMatch(bodyFolded, tokens);
    const windowed = windowSnippet(doc.body, match.index, match.token.length, snippetLength);
    hits.push({
      sessionId: doc.sessionId,
      title: doc.title || "未命名会话",
      updatedAt: doc.updatedAt,
      snippet: windowed.snippet,
      matchStart: windowed.matchStart,
      matchLength: match.token.length,
      field: "body",
      rank: 1,
    });
  }

  hits.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : b.updatedAt - a.updatedAt));
  return hits.slice(0, limit).map(({ rank: _rank, ...hit }) => hit);
}

/** Split a hit into pre/match/post so the UI can highlight without innerHTML. */
export function splitHighlight(hit: Pick<SearchHit, "snippet" | "matchStart" | "matchLength">): {
  before: string;
  match: string;
  after: string;
} {
  if (hit.matchStart < 0 || hit.matchLength <= 0) {
    return { before: hit.snippet, match: "", after: "" };
  }
  const end = Math.min(hit.snippet.length, hit.matchStart + hit.matchLength);
  return {
    before: hit.snippet.slice(0, hit.matchStart),
    match: hit.snippet.slice(hit.matchStart, end),
    after: hit.snippet.slice(end),
  };
}
