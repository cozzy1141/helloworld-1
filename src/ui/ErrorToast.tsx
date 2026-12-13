/**
 * OA-ERROR-TOAST-V2 (2026-12-14) — compact, dismissible error toast.
 *
 * Replaces the old full-width error strip that sat under the composer: the
 * toast is anchored top-right (top bar on narrow screens), is width-capped and
 * never covers the model selector / composer tools at the bottom.
 *
 * Accessibility: `role="alert"` announces the one-line Chinese sentence; the
 * close button is keyboard reachable and labelled.
 */

import type { ReactElement } from "react";

import { actionLabel, type UserFacingError, type ErrorToastAction } from "../app/error-toast-copy.ts";

export interface ErrorToastProps {
  error: UserFacingError;
  onAction: (action: Exclude<ErrorToastAction, null>) => void;
  onClose: () => void;
}

export function ErrorToast({ error, onAction, onClose }: ErrorToastProps): ReactElement {
  const label = actionLabel(error.action);
  return (
    <div
      className="oa-error-toast"
      data-testid="error-toast"
      data-code={error.code ?? "UNKNOWN"}
      role="alert"
      aria-live="assertive"
    >
      <span className="oa-error-toast-text" data-testid="error-toast-text">
        {error.message}
      </span>
      {label && error.action ? (
        <button
          type="button"
          className="oa-error-toast-action"
          data-testid="error-toast-action"
          onClick={() => onAction(error.action as Exclude<ErrorToastAction, null>)}
        >
          {label}
        </button>
      ) : null}
      <button
        type="button"
        className="oa-error-toast-close"
        data-testid="error-toast-close"
        aria-label="关闭错误提示"
        onClick={onClose}
      >
        ✕
      </button>
    </div>
  );
}
