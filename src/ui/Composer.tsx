/**
 * Composer with Pi-style steering/follow-up behavior.
 *
 * - idle: Enter sends a prompt through `onSend`.
 * - running: Enter queues a steering message (injected at the next turn
 *   boundary); the toggle or the secondary button queues a follow-up (runs
 *   after the agent would otherwise stop).
 * - queued messages render as chips that can be edited or cancelled.
 * - the queue is mirrored to IndexedDB so a reload does not lose chips.
 *
 * This is the only UI file Wave 1 Group A owns; everything else under src/ui
 * belongs to the UI group.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { AgentQueues, QueueKind, QueuedMessage } from "../agent/queues.ts";
import { scrubPersistedText } from "../execution/secret-redaction.ts";

export type ComposerQueueMode = "steer" | "follow-up";

export interface PersistedComposerItem {
  id: string;
  kind: QueueKind;
  text: string;
  enqueuedAt: number;
}

export interface ComposerProps {
  queues: AgentQueues<AgentMessage>;
  /** True while the agent is streaming; gives access to steer/follow-up/abort. */
  isRunning: boolean;
  onSend: (text: string) => void | Promise<void>;
  /** Optional; defaults to `queues.abort()`. */
  onAbort?: () => void;
  /** Optional default queue kind while running. */
  defaultQueueMode?: ComposerQueueMode;
  /** IndexedDB key; `false` disables persistence. */
  storageKey?: string | false;
  disabled?: boolean;
  placeholder?: string;
  /** Optional DOM id so a shell can focus the textarea after a real new-task action. */
  inputId?: string;
  /**
   * Optional one-shot text injection (e.g. an empty-state example). Applied when
   * `nonce` changes so the same text can be seeded again; it only fills the
   * input — sending still requires the user.
   */
  seed?: { text: string; nonce: number } | null;
}

const DB_NAME = "one-agent-composer";
const DB_VERSION = 1;
const STORE = "queues";

function openDatabase(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
      request.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export async function loadComposerQueue(storageKey = "default"): Promise<PersistedComposerItem[]> {
  const db = await openDatabase();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).get(storageKey);
      request.onsuccess = () => {
        const value = request.result;
        resolve(Array.isArray(value) ? (value as PersistedComposerItem[]) : []);
        db.close();
      };
      request.onerror = () => {
        resolve([]);
        db.close();
      };
    } catch {
      resolve([]);
      db.close();
    }
  });
}

export async function saveComposerQueue(
  items: PersistedComposerItem[],
  storageKey = "default",
): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  // The queue holds raw user prompts; scrub the live secret whitelist before the
  // IndexedDB put so a pasted/echoed credential cannot become durable queue text.
  const scrubbed = items.map((item) => ({ ...item, text: scrubPersistedText(item.text) }));
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      if (scrubbed.length === 0) store.delete(storageKey);
      else store.put(scrubbed, storageKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

function textOf(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text",
    )
    .map((block) => block.text)
    .join("");
}

function withText(message: AgentMessage, text: string): AgentMessage {
  return {
    ...(message as Record<string, unknown>),
    role: "user",
    content: [{ type: "text", text }],
  } as AgentMessage;
}

function toPersisted(items: QueuedMessage<AgentMessage>[]): PersistedComposerItem[] {
  return items.map((item) => ({
    id: item.id,
    kind: item.kind,
    text: textOf(item.message),
    enqueuedAt: item.enqueuedAt,
  }));
}

const styles = {
  root: {
    display: "flex",
    flexDirection: "column",
    gap: 8,
    border: "1px solid var(--oa-border-strong,#b8b8b8)",
    borderRadius: 10,
    padding: 10,
    font: "13px/1.45 system-ui, sans-serif",
  } as const,
  chips: { display: "flex", flexDirection: "column", gap: 6 } as const,
  chip: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    border: "1px dashed var(--oa-border-strong,#b8b8b8)",
    borderRadius: 8,
    padding: "6px 8px",
  } as const,
  badge: {
    fontSize: 11,
    textTransform: "uppercase" as const,
    letterSpacing: 0.4,
    opacity: 0.75,
    whiteSpace: "nowrap" as const,
  },
  chipText: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } as const,
  row: { display: "flex", gap: 8, alignItems: "flex-end" } as const,
  textarea: {
    flex: 1,
    minHeight: 44,
    maxHeight: 160,
    resize: "vertical" as const,
    padding: "8px 10px",
    borderRadius: 8,
    border: "1px solid var(--oa-border-strong,#b8b8b8)",
    background: "transparent",
    color: "inherit",
    font: "inherit",
  },
  button: {
    padding: "7px 10px",
    borderRadius: 8,
    border: "1px solid var(--oa-border-strong,#b8b8b8)",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
  } as const,
  primary: {
    padding: "7px 10px",
    borderRadius: 8,
    border: "1px solid var(--oa-accent,#4f6f6a)",
    background: "var(--oa-accent-bg,#e7eded)",
    color: "inherit",
    cursor: "pointer",
  } as const,
  danger: {
    padding: "7px 10px",
    borderRadius: 8,
    border: "1px solid var(--oa-error-border,#cdb0b0)",
    background: "var(--oa-error-bg,#f2ebeb)",
    color: "inherit",
    cursor: "pointer",
  } as const,
  meta: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" as const, opacity: 0.8 },
  small: { fontSize: 12 } as const,
};

export function Composer(props: ComposerProps) {
  const {
    queues,
    isRunning,
    onSend,
    onAbort,
    defaultQueueMode = "steer",
    storageKey = "default",
    disabled = false,
    placeholder,
    inputId,
    seed,
  } = props;

  const [value, setValue] = useState("");
  const [snapshot, setSnapshot] = useState(() => queues.snapshot());
  const [mode, setMode] = useState<ComposerQueueMode>(defaultQueueMode);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setSnapshot(queues.snapshot());
    return queues.subscribe(setSnapshot);
  }, [queues]);

  // One-shot seed from the shell (empty-state example): fill the input, keep the
  // caret at the end, and leave sending to the user.
  const seedNonce = seed?.nonce;
  useEffect(() => {
    if (seedNonce === undefined || !seed) return;
    setValue(seed.text);
    const field = textareaRef.current;
    if (field) {
      field.focus();
      const end = seed.text.length;
      try {
        field.setSelectionRange(end, end);
      } catch {
        /* selection is cosmetic */
      }
    }
    // Only the nonce is a trigger: retyping does not re-seed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedNonce]);

  useEffect(() => {
    let cancelled = false;
    if (storageKey === false) {
      setHydrated(true);
      return () => {
        cancelled = true;
      };
    }
    void loadComposerQueue(storageKey).then((items) => {
      if (cancelled) return;
      const restored: QueuedMessage<AgentMessage>[] = items
        .filter((item) => item && typeof item.text === "string")
        .map((item) => ({
          id: item.id,
          kind: item.kind === "follow-up" ? "follow-up" : "steering",
          enqueuedAt: item.enqueuedAt || Date.now(),
          message: withText({ role: "user", content: [], timestamp: item.enqueuedAt } as AgentMessage, item.text),
        }));
      if (restored.length > 0) queues.restore(restored);
      setHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, [queues, storageKey]);

  useEffect(() => {
    if (!hydrated || storageKey === false) return;
    const items = [...snapshot.steering, ...snapshot.followUps];
    void saveComposerQueue(toPersisted(items), storageKey);
  }, [hydrated, snapshot, storageKey]);

  const submit = useCallback(() => {
    const text = value.trim();
    if (!text || disabled) return;
    if (isRunning) {
      const message = withText({ role: "user", content: [], timestamp: Date.now() } as AgentMessage, text);
      if (mode === "steer") queues.steer(message);
      else queues.followUp(message);
    } else {
      void onSend(text);
    }
    setValue("");
    textareaRef.current?.focus();
  }, [disabled, isRunning, mode, onSend, queues, value]);

  const abort = useCallback(() => {
    if (onAbort) onAbort();
    else queues.abort();
  }, [onAbort, queues]);

  const beginEdit = useCallback((item: QueuedMessage<AgentMessage>) => {
    setEditingId(item.id);
    setEditingText(textOf(item.message));
  }, []);

  const commitEdit = useCallback(() => {
    if (!editingId) return;
    const text = editingText.trim();
    const item = queues.find(editingId);
    if (item && text) queues.update(editingId, withText(item.message, text));
    else if (item) queues.remove(editingId);
    setEditingId(null);
    setEditingText("");
  }, [editingId, editingText, queues]);

  const queued = [...snapshot.steering, ...snapshot.followUps];

  return (
    <div style={styles.root} data-testid="composer">
      {queued.length > 0 && (
        <div style={styles.chips} data-testid="composer-queue">
          {queued.map((item) => (
            <div key={item.id} style={styles.chip} data-queue-kind={item.kind}>
              <span style={styles.badge}>{item.kind === "steering" ? "steer" : "follow-up"}</span>
              {editingId === item.id ? (
                <>
                  <input
                    aria-label="Edit queued message"
                    value={editingText}
                    onChange={(event) => setEditingText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitEdit();
                      }
                      if (event.key === "Escape") {
                        setEditingId(null);
                        setEditingText("");
                      }
                    }}
                    style={styles.chipText}
                    autoFocus
                  />
                  <button type="button" style={styles.button} onClick={commitEdit}>
                    Save
                  </button>
                </>
              ) : (
                <>
                  <span style={styles.chipText} title={textOf(item.message)}>
                    {textOf(item.message)}
                  </span>
                  <button type="button" style={styles.button} onClick={() => beginEdit(item)}>
                    Edit
                  </button>
                </>
              )}
              <button
                type="button"
                style={styles.danger}
                aria-label="Cancel queued message"
                onClick={() => queues.remove(item.id)}
              >
                Cancel
              </button>
            </div>
          ))}
          <div style={styles.meta}>
            <span style={styles.small}>
              {snapshot.steering.length} steering · {snapshot.followUps.length} follow-up
            </span>
            <button type="button" style={styles.button} onClick={() => queues.clearAllQueues()}>
              Clear queue
            </button>
          </div>
        </div>
      )}

      <div style={styles.row}>
        <textarea
          ref={textareaRef}
          id={inputId}
          aria-label="Message"
          value={value}
          disabled={disabled}
          placeholder={placeholder ?? (isRunning ? "追加指令，Enter 发送…" : "输入任务或提问，Enter 发送…")}
          style={styles.textarea}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <button type="button" style={styles.primary} onClick={submit} disabled={disabled || value.trim().length === 0}>
          {isRunning ? (mode === "steer" ? "追加" : "排队") : "发送"}
        </button>
      </div>

      {isRunning && (
        <div style={styles.meta}>
          <label style={styles.small}>
            <input
              type="radio"
              name="composer-queue-mode"
              checked={mode === "steer"}
              onChange={() => setMode("steer")}
            />{" "}
            Steer now
          </label>
          <label style={styles.small}>
            <input
              type="radio"
              name="composer-queue-mode"
              checked={mode === "follow-up"}
              onChange={() => setMode("follow-up")}
            />{" "}
            Follow-up after finish
          </label>
          <button type="button" style={styles.danger} onClick={abort} data-testid="composer-abort">
            Stop
          </button>
        </div>
      )}
    </div>
  );
}

export default Composer;