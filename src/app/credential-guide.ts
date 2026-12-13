/**
 * Credential failure → one-sentence Chinese guidance + the single action that
 * fixes it (OA-VAULT-FLOW, 2026-12-14).
 *
 * Why this exists: in `OA_SECRET_SOURCE=vault` mode a locked vault makes every
 * send fail closed, and the failure used to surface as the raw English
 * `credential resolution failed: VAULT_LOCKED` — in two places at once (the
 * transcript and the composer status line) with no way out. The sidebar also
 * called the panel "本机密钥（可选）", which is simply false: sending needs it.
 *
 * Contract:
 *   - Pure copy + routing. No vault, storage or credential access happens here;
 *     the message is code-derived and never contains key material.
 *   - `code` stays machine-readable (rendered as `data-code`, never as the
 *     visible sentence) so evidence/tests do not depend on wording.
 *   - Unknown / non-credential errors return `null`; the caller keeps its
 *     existing (already redacted) error path unchanged.
 */

import { CredentialResolutionError, type CredentialErrorCode } from "../execution/host-credentials.ts";

/** What the user has to do next; `null` = nothing to click (report only). */
export type CredentialGuideAction = "unlock" | "init" | "config" | null;

export interface CredentialGuide {
  /** Stable machine code for evidence and tests. */
  code: CredentialErrorCode;
  /** One short Chinese sentence: what happened + what to do. */
  text: string;
  action: CredentialGuideAction;
}

export const VAULT_ACTION_LABEL: Record<"unlock" | "init", string> = {
  unlock: "解锁金库",
  init: "设置金库",
};

const COPY: Record<CredentialErrorCode, { text: string; action: CredentialGuideAction }> = {
  VAULT_LOCKED: { text: "金库未解锁，消息没有发出去。", action: "unlock" },
  UNKNOWN_KEY: { text: "金库里没有 API key：解锁后在「模型与网关」重新保存。", action: "unlock" },
  DECRYPT_FAILED: { text: "金库口令或数据不匹配，无法解密。重新解锁后再发送。", action: "unlock" },
  INVALID_ENVELOPE: { text: "金库条目已损坏，无法解密。重新解锁后再发送。", action: "unlock" },
  STALE_ENVELOPE: { text: "金库条目需重写：解锁后在「模型与网关」重新保存 key。", action: "unlock" },
  STORAGE_FAILURE: { text: "本机存储读写失败，金库暂不可用。稍后重试。", action: null },
  INVALID_SECRET_SOURCE: { text: "凭据来源配置无效（OA_SECRET_SOURCE）。已停止，不回退环境变量。", action: null },
  INVALID_CONFIG: { text: "凭据配置无效，无法发送。", action: null },
};

/** Non-credential errors (and non-errors) return `null`. */
export function describeCredentialFailure(error: unknown): CredentialGuide | null {
  if (!(error instanceof CredentialResolutionError)) return null;
  const copy = COPY[error.code] ?? { text: "凭据读取失败，无法发送。", action: null };
  return { code: error.code, text: copy.text, action: copy.action };
}
