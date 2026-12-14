/**
 * OA-ERROR-PLAIN (2026-12-14) — one compact, dismissible error line in the
 * transcript (historical failures included).
 *
 * Only the mapped Chinese sentence is visible. The raw stored text lives in a
 * collapsed 详情 disclosure, so it is reachable for debugging but never the
 * default reading. ✕ dismisses this entry for good (id persisted by the shell).
 */

import { useState, type ReactElement } from "react";

import type { StoredFailure } from "../app/error-plain.ts";

export interface TranscriptErrorProps {
  failure: StoredFailure;
  onDismiss: () => void;
}

export function TranscriptError({ failure, onDismiss }: TranscriptErrorProps): ReactElement {
  const [open, setOpen] = useState(false);
  const showDetail = failure.detail !== null && open;
  return (
    <div
      className="oa-transcript-error"
      data-testid="transcript-error"
      data-code={failure.code ?? "UNKNOWN"}
      role="alert"
    >
      <span className="oa-transcript-error-text" data-testid="transcript-error-text">
        {failure.message}
      </span>
      {failure.detail !== null ? (
        <button
          type="button"
          className="oa-transcript-error-toggle"
          data-testid="transcript-error-detail-toggle"
          aria-expanded={showDetail}
          onClick={() => setOpen((value) => !value)}
        >
          详情
        </button>
      ) : null}
      <button
        type="button"
        className="oa-transcript-error-close"
        data-testid="transcript-error-close"
        aria-label="忽略这条错误"
        title="忽略"
        onClick={onDismiss}
      >
        ✕
      </button>
      {showDetail ? (
        <code className="oa-transcript-error-detail" data-testid="transcript-error-detail">
          {failure.detail}
        </code>
      ) : null}
    </div>
  );
}
