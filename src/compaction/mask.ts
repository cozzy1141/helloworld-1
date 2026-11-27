/**
 * Deterministic observation masking (zero LLM calls).
 *
 * Background: JetBrains Research, "The Complexity Trap: Simple Observation
 * Masking Is as Efficient as LLM Summarization for Agent Context Management"
 * (arXiv:2508.21433, DL4C @ NeurIPS 2025) found observation masking matches or
 * beats LLM summarization on SWE tasks at roughly half the cost. Phase 1
 * therefore makes masking the first, always-available step and keeps LLM
 * summarization as an independent switch.
 *
 * This module is intentionally pure and deterministic. It never calls a model,
 * never splits a tool-call/tool-result pair, and produces the same output for
 * the same input.
 */

import { DEFAULT_COMPACTION_MASK_SETTINGS, type CompactionMaskSettings } from "./settings.ts";

export const MASK_MARKER = "[masked tool result]";

export interface MaskContentText {
  type: "text";
  text: string;
}

export interface MaskableMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface MaskStats {
  maskedCount: number;
  bytesBefore: number;
  bytesAfter: number;
  savedBytes: number;
  savedTokensEstimate: number;
}

export interface MaskResult<T extends MaskableMessage = MaskableMessage> {
  messages: T[];
  stats: MaskStats;
}

/** Deterministic, dependency-free digest for the recovery reference. */
export function digestText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function messageText(message: MaskableMessage): string {
  const content = message.content;
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  let text = "";
  for (const block of content) {
    if (block && block.type === "text") text += block.text ?? "";
    else text += JSON.stringify(block);
  }
  return text;
}

export function isToolResultMessage(message: MaskableMessage): boolean {
  return message.role === "toolResult";
}

export function isMaskedMessage(message: MaskableMessage): boolean {
  return messageText(message).startsWith(MASK_MARKER);
}

function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

function deterministicPreview(message: MaskableMessage, text: string, previewChars: number): string {
  const candidate = firstLine(text).replace(/\s+/g, " ").trim();
  if (!candidate) return "";
  const clipped = candidate.length <= previewChars ? candidate : `${candidate.slice(0, previewChars)}…`;
  return clipped;
}

/**
 * Build the replacement observation. Format:
 *   [masked tool result] name=read call=abc bytes=12345 digest=1a2b3c4d preview="…"
 *
 * `bytes` is UTF-8 bytes of the original payload, not characters, so the model
 * can reason about how much was removed even for non-ASCII output.
 */
export function buildMaskedObservation(
  message: MaskableMessage,
  settings: Pick<CompactionMaskSettings, "previewChars"> = DEFAULT_COMPACTION_MASK_SETTINGS,
): { text: string; bytes: number } {
  const original = messageText(message);
  const bytes = utf8Bytes(original);
  const preview = deterministicPreview(message, original, settings.previewChars);
  const parts = [
    `${MASK_MARKER} name=${message.toolName ?? "unknown"}`,
    `call=${message.toolCallId ?? "unknown"}`,
    `bytes=${bytes}`,
    `digest=${digestText(original)}`,
  ];
  if (message.isError) parts.push("status=error");
  if (preview) parts.push(`preview=${JSON.stringify(preview)}`);
  return { text: parts.join(" "), bytes };
}

export function maskToolResultMessage<T extends MaskableMessage>(
  message: T,
  settings: Pick<CompactionMaskSettings, "previewChars"> = DEFAULT_COMPACTION_MASK_SETTINGS,
): T {
  const { text, bytes } = buildMaskedObservation(message, settings);
  return {
    ...message,
    content: [{ type: "text", text }] as unknown as T["content"],
    details: {
      ...(message.details ?? {}),
      masked: true,
      maskedBytes: bytes,
      maskedDigest: digestText(messageText(message)),
    },
    masked: true,
    maskedBytes: bytes,
  } as T;
}

/**
 * Mask old tool results, keeping the most recent `keepRecentToolResults`
 * observations verbatim. Small payloads below `minBytes` are left alone because
 * their summary would not save space.
 *
 * Idempotent: already-masked messages are never re-masked or double-counted.
 */
export function maskMessages<T extends MaskableMessage>(
  messages: T[],
  settings: CompactionMaskSettings = DEFAULT_COMPACTION_MASK_SETTINGS as CompactionMaskSettings,
): MaskResult<T> {
  const stats: MaskStats = {
    maskedCount: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    savedBytes: 0,
    savedTokensEstimate: 0,
  };
  if (!settings.enabled) return { messages: messages.slice(), stats };

  const toolResultIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (isToolResultMessage(messages[i]) && !isMaskedMessage(messages[i])) toolResultIndexes.push(i);
  }

  const keep = Math.max(0, settings.keepRecentToolResults);
  const maskable = keep === 0 ? toolResultIndexes : toolResultIndexes.slice(0, Math.max(0, toolResultIndexes.length - keep));
  if (maskable.length === 0) return { messages: messages.slice(), stats };

  const out = messages.slice();
  for (const index of maskable) {
    const message = out[index];
    const before = messageText(message);
    const beforeBytes = utf8Bytes(before);
    if (beforeBytes < settings.minBytes) continue;

    const masked = maskToolResultMessage(message, settings);
    const after = messageText(masked);
    const afterBytes = utf8Bytes(after);

    out[index] = masked;
    stats.maskedCount++;
    stats.bytesBefore += beforeBytes;
    stats.bytesAfter += afterBytes;
    stats.savedBytes += Math.max(0, beforeBytes - afterBytes);
    // Conservative display estimate; callers with tiktoken can recompute exactly.
    stats.savedTokensEstimate += Math.max(0, Math.ceil(beforeBytes / 4) - Math.ceil(afterBytes / 4));
  }
  return { messages: out, stats };
}

/** Alias used by the runtime/UI when talking about tool observations. */
export const maskObservations = maskMessages;

/**
 * Mask a session entry's message while preserving the entry envelope. Kept here
 * (rather than in entries.ts) so masking stays independent of session storage.
 */
export function maskEntryMessages<T extends { type: string; message?: MaskableMessage }>(
  entries: T[],
  settings: CompactionMaskSettings = DEFAULT_COMPACTION_MASK_SETTINGS as CompactionMaskSettings,
): { entries: T[]; stats: MaskStats } {
  const messages = entries.map((entry) => entry.message).filter(Boolean) as MaskableMessage[];
  if (messages.length === 0) {
    return {
      entries: entries.slice(),
      stats: { maskedCount: 0, bytesBefore: 0, bytesAfter: 0, savedBytes: 0, savedTokensEstimate: 0 },
    };
  }
  const maskedByMessage = new Map<MaskableMessage, MaskableMessage>();
  const result = maskMessages(messages, settings);
  for (let i = 0; i < messages.length; i++) maskedByMessage.set(messages[i], result.messages[i]);

  const out = entries.map((entry) =>
    entry.message && maskedByMessage.has(entry.message)
      ? { ...entry, message: maskedByMessage.get(entry.message) as MaskableMessage }
      : entry,
  );
  return { entries: out as T[], stats: result.stats };
}