/**
 * Global search overlay (real local retrieval).
 *
 * This is the honest replacement for the deleted decorative overlay: every row
 * comes from `searchDocuments()` over real `SessionStore` records + the live
 * transcript, and Enter navigates to a session id that is guaranteed to resolve
 * in the store (the caller resolves it; a missing record is a no-op, not a 404
 * page).
 *
 * Interaction contract (also asserted in tests/global_search.test.ts):
 *   Cmd/Ctrl+K  open (bound by the shell, not here)
 *   Esc         close
 *   ArrowUp/Down move the selection, wrapping
 *   Enter       open the selected row
 *   blank query => prompt, never "all results"; no match => explicit empty state
 *
 * Ownership: App shell (global search UI).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";

import {
  searchDocuments,
  splitHighlight,
  type SearchDocument,
  type SearchHit,
} from "../app/globalSearch.ts";

export type SearchPhase = "idle" | "loading" | "done";

export interface GlobalSearchProps {
  open: boolean;
  documents: readonly SearchDocument[];
  /** Called with a real session id; the shell restores that session. */
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
  /** Debounce before re-querying, so typing does not re-scan on every keystroke. */
  debounceMs?: number;
}

export const SEARCH_DEBOUNCE_MS = 120;

/**
 * The shell's only global shortcut: Cmd/Ctrl+K opens search. Exported so the
 * binding is testable on its own (the previous overlay shipped a shortcut that
 * never fired). Extracted into a hook because the previous overlay bound it on
 * a node that was never mounted.
 */
export function useGlobalSearchShortcut(onOpen: () => void): void {
  const handler = useCallback(
    (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpen();
      }
    },
    [onOpen],
  );
  useEffect(() => {
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [handler]);
}

export function GlobalSearch({
  open,
  documents,
  onOpenSession,
  onClose,
  debounceMs = SEARCH_DEBOUNCE_MS,
}: GlobalSearchProps): ReactElement | null {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [settledQuery, setSettledQuery] = useState("");
  const [phase, setPhase] = useState<SearchPhase>("idle");
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Reset every time the overlay is (re)opened — a stale query would imply
  // results the user never asked for.
  useEffect(() => {
    if (!open) {
      setQuery("");
      setActive(0);
      setSettledQuery("");
      setPhase("idle");
      return;
    }
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (query === settledQuery) return;
    if (!query.trim()) {
      setSettledQuery("");
      setPhase("idle");
      return;
    }
    setPhase("loading");
    const timer = setTimeout(() => {
      setSettledQuery(query);
      setPhase("done");
    }, Math.max(0, debounceMs));
    return () => clearTimeout(timer);
  }, [open, query, settledQuery, debounceMs]);

  const hits: SearchHit[] = useMemo(
    () => (open && settledQuery.trim() ? searchDocuments(settledQuery, documents) : []),
    [open, settledQuery, documents],
  );

  useEffect(() => {
    setActive((current) => (hits.length === 0 ? 0 : Math.min(current, hits.length - 1)));
  }, [hits.length]);

  const close = useCallback(() => onClose(), [onClose]);
  // The shell re-renders while an Escape keydown is still being dispatched (its
  // own document handler clears menus/panels). If this effect depended on the
  // per-render `close` identity it would remove its listener mid-dispatch and
  // the event would never reach the new one, so Escape silently did nothing.
  // Keep one listener for the whole open period and read the latest onClose
  // through a ref instead.
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return;
    // Capture phase: this overlay is modal, so Escape belongs to it before any
    // inner composer/menu handler can act on (or swallow) the key.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      // Do not let the same Escape also dismiss panels layered underneath.
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  if (!open) return null;

  const submit = (hit: SearchHit | undefined) => {
    if (!hit) return;
    onOpenSession(hit.sessionId);
    close();
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((current) => (hits.length === 0 ? 0 : (current + 1) % hits.length));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((current) => (hits.length === 0 ? 0 : (current - 1 + hits.length) % hits.length));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      submit(hits[active]);
    }
  };

  const showLoading = phase === "loading";
  const showEmpty = !showLoading && phase === "done" && hits.length === 0;

  return (
    <div
      className="oa-gsearch-layer"
      data-testid="global-search-layer"
      role="dialog"
      aria-modal="true"
      aria-label="全局搜索"
      data-phase={phase}
    >
      <button
        type="button"
        className="oa-gsearch-scrim"
        data-testid="global-search-scrim"
        aria-label="关闭搜索"
        onClick={close}
      />
      <div className="oa-gsearch-panel" data-testid="global-search-panel">
        <button
          type="button"
          className="oa-gsearch-close"
          data-testid="global-search-close"
          aria-label="关闭搜索"
          onClick={close}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12" /><path d="M18 6L6 18" /></svg>
        </button>
        <input
          ref={inputRef}
          className="oa-gsearch-input"
          data-testid="global-search-input"
          type="search"
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls="oa-gsearch-results"
          aria-activedescendant={hits.length > 0 ? `oa-gsearch-hit-${active}` : undefined}
          placeholder="搜索会话标题与消息内容…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
        {showLoading ? (
          <p className="oa-gsearch-hint" data-testid="global-search-loading" aria-busy="true">
            搜索中…
          </p>
        ) : null}
        {showEmpty ? (
          <p className="oa-gsearch-hint" data-testid="global-search-empty">
            无匹配：“{settledQuery.trim()}”
          </p>
        ) : null}
        <ul className="oa-gsearch-results" data-testid="global-search-results" id="oa-gsearch-results" role="listbox">
          {hits.map((hit, index) => {
            const parts = splitHighlight(hit);
            return (
              <li key={`${hit.sessionId}-${hit.field}`} role="none">
                <button
                  type="button"
                  id={`oa-gsearch-hit-${index}`}
                  role="option"
                  aria-selected={index === active}
                  className="oa-gsearch-item"
                  data-testid="global-search-hit"
                  data-active={index === active}
                  data-field={hit.field}
                  data-session-id={hit.sessionId}
                  onClick={() => submit(hit)}
                  onMouseEnter={() => setActive(index)}
                >
                  <span className="oa-gsearch-title">{hit.title}</span>
                  {hit.snippet ? (
                    <span className="oa-gsearch-snippet" data-testid="global-search-snippet">
                      {parts.before}
                      {parts.match ? <mark>{parts.match}</mark> : null}
                      {parts.after}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
        <div className="oa-gsearch-foot">
          <span data-testid="global-search-count">{hits.length} 条</span>
        </div>
      </div>
    </div>
  );
}

export default GlobalSearch;
