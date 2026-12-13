/**
 * OA-ERROR-TOAST-V2 (2026-12-14) — user-facing copy for the generation error
 * toast.
 *
 * The raw engine text (e.g. `credential resolution failed: VAULT_LOCKED`) is
 * kept in `generation.status` / the session record for debugging, but it must
 * never be the copy a user reads. This module maps the stable machine codes to
 * one short Chinese sentence plus an actionable route.
 *
 * Rules:
 *   - Never echo the raw error text or the machine code in `message`.
 *   - No key material, passphrase, endpoint or vault internals.
 *   - Callers pass text that already went through `safeError` redaction.
 */

export type ErrorToastAction = "unlock-vault" | "settings" | "retry" | null;

export interface UserFacingError {
  /** One short Chinese sentence, safe to render. */
  message: string;
  /** Stable machine code for `data-code` (never shown in `message`). */
  code: string | null;
  /** Where the action button should lead. */
  action: ErrorToastAction;
}

const CREDENTIAL_CODES = [
  "VAULT_LOCKED",
  "VAULT_UNAVAILABLE",
  "UNKNOWN_KEY",
  "DECRYPT_FAILED",
  "STALE_ENVELOPE",
  "INVALID_ENVELOPE",
  "STORAGE_FAILURE",
  "INVALID_SECRET_SOURCE",
  "INVALID_CONFIG",
] as const;

type CredentialCode = (typeof CREDENTIAL_CODES)[number];

/** A stable code embedded in a resolver error message, if any. */
export function credentialCodeOf(raw: string): CredentialCode | null {
  for (const code of CREDENTIAL_CODES) {
    if (raw.includes(code)) return code;
  }
  return null;
}

const CREDENTIAL_COPY: Record<CredentialCode, Omit<UserFacingError, "code">> = {
  VAULT_LOCKED: { message: "金库未解锁，消息没有发出去。", action: "unlock-vault" },
  VAULT_UNAVAILABLE: { message: "本部署未接入金库，无法读取密钥。", action: "settings" },
  UNKNOWN_KEY: { message: "没有找到可用的 API key，请先保存密钥。", action: "settings" },
  DECRYPT_FAILED: { message: "金库口令不对，请重新解锁。", action: "unlock-vault" },
  STALE_ENVELOPE: { message: "金库里的密钥已过期，请重新保存密钥。", action: "settings" },
  INVALID_ENVELOPE: { message: "金库数据无法解开，请重新保存密钥。", action: "settings" },
  STORAGE_FAILURE: { message: "浏览器存储不可用，密钥读写失败。", action: "settings" },
  INVALID_SECRET_SOURCE: { message: "密钥来源配置无效，请检查部署设置。", action: null },
  INVALID_CONFIG: { message: "密钥配置不完整，请检查设置。", action: "settings" },
};

/**
 * Map a redacted generation error to compact Chinese copy + a next step.
 * Unknown failures fall back to a retry sentence: the raw text stays out of
 * the visible toast.
 */
export function toUserFacingError(raw: string): UserFacingError {
  const credential = credentialCodeOf(raw);
  if (credential) {
    return { code: credential, ...CREDENTIAL_COPY[credential] };
  }
  if (/maximum context|context length|too many tokens/i.test(raw)) {
    return { code: "PROVIDER_CONTEXT_LIMIT", message: "对话超出模型上下文上限，请精简后重试。", action: "retry" };
  }
  if (/未配置 API key/i.test(raw)) {
    return { code: "MISSING_API_KEY", message: "还没有配置 API key，请先保存密钥。", action: "settings" };
  }
  return { code: null, message: "生成失败，请重试。", action: "retry" };
}

/** Button copy for an action; `null` means no action button. */
export function actionLabel(action: ErrorToastAction): string | null {
  switch (action) {
    case "unlock-vault":
      return "解锁金库";
    case "settings":
      return "去配置";
    case "retry":
      return "重试";
    default:
      return null;
  }
}
