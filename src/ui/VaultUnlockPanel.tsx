/**
 * Vault unlock panel (OA 14C2 minimal UI, 2026-12-02).
 *
 * New file on purpose: the shipped entry (`src/app/main.tsx`) is untouched and
 * `wave3-app.tsx` only gains one import + one JSX element (pure insertion) that
 * hands the already-injected `services.credentialResolver` to this panel.
 *
 * Copy contract (ISSUES #203 / user decision 2026-12-02 13:49 CST):
 *   - The passphrase is held in this page's memory only. Refreshing/closing the
 *     page loses it and it CANNOT be recovered — that sentence is always visible
 *     in the unlock form.
 *   - There is deliberately no "remember me" / "save to browser" control and no
 *     localStorage/IndexedDB write anywhere in this file.
 *   - Validation failures (empty / too short / wrong passphrase) show visible
 *     text and perform zero network requests; the component never calls fetch.
 *   - First-time setup is offered only when the session probe proves the
 *     vault empty: set + confirm inputs validate locally (zero writes on
 *     local failure), then `session.initialize` creates the vault and enters
 *     the unlocked state. A non-empty/unavailable vault never shows it.
 *   - No vault handle → `VAULT-UNAVAILABLE`, never a silent env downgrade.
 *   - OA-VAULT-FLOW (2026-12-14): the panel is not optional furniture. Sending
 *     in `vault` source mode needs an unlocked vault, so the host can drive it
 *     open (`openRequest`) straight from the send-time failure, and the copy
 *     says "发送消息前需要先解锁" instead of a wall of explanation.
 *   - `OA_SECRET_SOURCE` is never read or written here; its default is now
 *     `vault` (deployment switch), with explicit `env` as the rollback.
 *   - The `VAULT-UNAVAILABLE` banner and the hint copy are conditioned on the
 *     *actual* secret source of this deployment (passed in / read off the
 *     resolver): the `vault` source states the fail-closed no-env-fallback
 *     posture, the explicit `env` rollback states that it is the env source.
 *     The two states never contradict each other on one screen.
 *   - OA-VAULT-ACTIONS (2026-12-14): the status line is plain human copy — no
 *     `vault:` debug prefix, and "not set up yet" reads as 未设置 instead of
 *     已锁定. Exactly one applicable action is shown at a time: 未设置 →
 *     首次设置 only, 已设置但未解锁 → 解锁 only, 已解锁 → 立即锁定 only.
 *     Vault crypto/unlock logic is untouched by this UX-only change.
 *
 * Ownership: UI group (vault unlock surface).
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import type { CredentialResolver, SecretSource } from "../execution/host-credentials.ts";
import {
  DEFAULT_VAULT_IDLE_TIMEOUT_MS,
  MAX_VAULT_PASSPHRASE_LENGTH,
  MIN_VAULT_PASSPHRASE_LENGTH,
  NO_VERIFIER_CODE,
  VAULT_UNAVAILABLE_CODE,
  VaultUnlockError,
  createVaultSession,
  type VaultInitializationState,
  type VaultSession,
  type VaultSessionSnapshot,
} from "../execution/vault-session.ts";

/** Always-visible notice. Must contain the non-recoverable loss statement. */
export const VAULT_PANEL_NOTICE =
  "口令只在本页内存中，刷新或关闭即丢失，丢失不可恢复。";

export const VAULT_UNAVAILABLE_TEXT = "本部署未接入金库";

/**
 * Machine code for the collapsed details drawer. The visible sentence is always
 * plain Chinese: the raw code belongs in `data-code` / `<details>`, never in the
 * copy a user reads.
 */
function failureCodeOf(error: unknown): string | null {
  if (error instanceof VaultUnlockError) return error.code;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

export interface VaultUnlockPanelProps {
  /** Host-injected resolver (same seam as Wave3AppOptions.credentialResolver). */
  resolver?: CredentialResolver | null;
  /** Inject a pre-built session (tests / host-owned lifecycle). */
  session?: VaultSession;
  /** Idle timeout override; defaults to 15 minutes. */
  idleTimeoutMs?: number;
  /** Key used to verify a passphrase right after unlock, when present. */
  verifyKey?: string | null;
  /**
   * Actual deployment secret source (entry-resolved by the shell). Only used
   * when no resolver is injected; a resolver always reports its own source.
   * Omitted → the safe `vault` default.
   */
  secretSource?: SecretSource | null;
  title?: string;
  /**
   * Host-driven open request (OA-VAULT-FLOW): the send-time "金库未解锁" guide
   * has to land the user *inside* the right form in one step. `seq` makes a
   * repeated click re-open the same panel; `init` falls back to unlock when the
   * vault turns out to exist already.
   */
  openRequest?: VaultOpenRequest | null;
}

export interface VaultOpenRequest {
  panel: "unlock" | "init";
  seq: number;
}

function minutesOf(ms: number): string {
  const minutes = ms / 60_000;
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1);
}

/** Code-only failure text: never includes the passphrase or a plaintext value. */
export function describeUnlockFailure(error: unknown): string {
  if (error instanceof VaultUnlockError) {
    switch (error.code) {
      case VAULT_UNAVAILABLE_CODE:
        return "本部署未接入金库";
      case "EMPTY_PASSPHRASE":
        return "口令不能为空";
      case "WEAK_PASSPHRASE":
        return `口令太短：至少 ${MIN_VAULT_PASSPHRASE_LENGTH} 个字符`;
      case "PASSPHRASE_TOO_LONG":
        return `口令过长：最多 ${MAX_VAULT_PASSPHRASE_LENGTH} 个字符`;
      case NO_VERIFIER_CODE:
        return "无法校验口令：金库里没有可校验条目（未解锁）";
      case "UNLOCK_FAILED":
        // R3: only "wrong passphrase" vs "no verifier" may be distinguishable.
        // Resolver internals (DECRYPT_FAILED / INVALID_ENVELOPE / …) stay hidden.
        if (error.resolverCode === "DECRYPT_FAILED" || error.resolverCode === "INVALID_ENVELOPE") {
          return "口令错误";
        }
        return "解锁失败";
    }
  }
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return "解锁失败";
  }
  return "解锁失败";
}

/** Code-only first-initialization failure text: never includes a passphrase. */
export function describeInitFailure(error: unknown): string {
  if (error instanceof VaultUnlockError) {
    switch (error.code) {
      case VAULT_UNAVAILABLE_CODE:
        return "本部署未接入金库";
      case "EMPTY_PASSPHRASE":
        return "口令不能为空";
      case "WEAK_PASSPHRASE":
        return `口令太短：至少 ${MIN_VAULT_PASSPHRASE_LENGTH} 个字符`;
      case "PASSPHRASE_TOO_LONG":
        return `口令过长：最多 ${MAX_VAULT_PASSPHRASE_LENGTH} 个字符`;
      case "ALREADY_INITIALIZED":
        return "金库已存在，请直接用「解锁」。";
      default:
        return "初始化失败";
    }
  }
  return "初始化失败";
}

function statusLine(
  snapshot: VaultSessionSnapshot,
  source: SecretSource,
  initState: VaultInitializationState | "unknown",
): string {
  switch (snapshot.status) {
    case "unavailable":
      // Banner and hint must agree: the env rollback states that vault is
      // disabled; the vault source states the handle is missing but the
      // credential path stays fail-closed on vault.
      return source === "env"
        ? "本部署未接入金库（env 回滚态）"
        : "本部署未接入金库（fail-closed）";
    case "unlocked":
      return `已解锁 · 空闲 ${minutesOf(snapshot.idleTimeoutMs)} 分钟自动锁定`;
    case "timed-out":
      return "已超时锁定 · 需要重新输入口令";
    case "locked":
    default:
      // No vault yet is a different thing than a locked one: the only useful
      // action is the first-time setup, and the copy says so.
      return initState === "empty" ? "未设置" : "已锁定";
  }
}

const CARD_STYLE: Record<string, string | number> = {
  display: "flex",
  flexDirection: "column",
  gap: "6px",
  padding: "8px 10px",
  borderRadius: "12px",
  border: "1px solid var(--oa-border,#d9d9d9)",
  background: "var(--oa-surface,#ffffff)",
  fontSize: "12px",
  lineHeight: "1.5",
};

const ROW_STYLE: Record<string, string | number> = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  justifyContent: "space-between",
};

const INPUT_STYLE: Record<string, string | number> = {
  flex: "1 1 auto",
  minWidth: "0",
  padding: "5px 8px",
  borderRadius: "8px",
  border: "1px solid var(--oa-border-strong,#b8b8b8)",
  background: "var(--oa-surface,#ffffff)",
  fontSize: "12px",
};

const BUTTON_STYLE: Record<string, string | number> = {
  padding: "5px 10px",
  borderRadius: "8px",
  border: "1px solid var(--oa-border,#d9d9d9)",
  background: "var(--oa-surface,#ffffff)",
  color: "var(--oa-accent,#4f6f6a)",
  fontWeight: 600,
  fontSize: "12px",
};

const NOTICE_STYLE: Record<string, string | number> = { color: "var(--oa-warning,#73613a)", fontSize: "11px" };
const ERROR_STYLE: Record<string, string | number> = { color: "var(--oa-error,#7c4a4a)", fontSize: "11px" };
const ERROR_CLOSE_STYLE: Record<string, string | number> = {
  border: 0,
  background: "transparent",
  color: "var(--oa-text-muted,#5c5c5c)",
  cursor: "pointer",
  fontSize: "11px",
  lineHeight: 1,
  padding: "0 2px",
};
const HINT_STYLE: Record<string, string | number> = { color: "var(--oa-text-muted,#5c5c5c)", fontSize: "11px" };

export function VaultUnlockPanel(props: VaultUnlockPanelProps): ReactElement {
  const {
    resolver = null,
    session: injectedSession,
    idleTimeoutMs = DEFAULT_VAULT_IDLE_TIMEOUT_MS,
    verifyKey = null,
    secretSource = null,
    title = "本机密钥",
    openRequest = null,
  } = props;

  const session = useMemo<VaultSession>(
    () =>
      injectedSession ??
      createVaultSession({
        resolver,
        idleTimeoutMs,
        ...(verifyKey === null ? {} : { verifyKey }),
      }),
    [injectedSession, resolver, idleTimeoutMs, verifyKey],
  );

  useEffect(() => {
    if (injectedSession) return;
    // Unmount = lock: leaving the surface must never keep the vault open.
    return () => session.dispose();
  }, [session, injectedSession]);

  const snapshot = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [initOpen, setInitOpen] = useState(false);
  const [initPassphrase, setInitPassphrase] = useState("");
  const [initConfirm, setInitConfirm] = useState("");
  const [initError, setInitError] = useState<string | null>(null);
  const [initErrorCode, setInitErrorCode] = useState<string | null>(null);
  const [initProbe, setInitProbe] = useState<VaultInitializationState | "unknown">("unknown");
  const rootRef = useRef<HTMLElement | null>(null);
  // Last handled request sequence: re-renders never re-open a form the user
  // closed by hand, only a new click (new seq) does.
  const handledSeqRef = useRef<number | null>(null);

  const unavailable = snapshot.status === "unavailable";
  const unlocked = snapshot.status === "unlocked";
  // The source that actually wired this deployment: an injected resolver is
  // vault-only, so it wins; otherwise the host-resolved entry source applies,
  // with the safe `vault` default when neither is present.
  const source: SecretSource = resolver?.source ?? secretSource ?? "vault";
  // O1: the relock notice belongs to the *read failure after unlock* case
  // only. `lastFailure` alone cannot tell that apart from a wrong passphrase
  // typed at unlock time (both are UNLOCK_FAILED/DECRYPT_FAILED), so the
  // session records why it locked and the surface reads that instead of
  // guessing. The two copies are mutually exclusive by construction.
  const relockedAfterReadFailure = !unlocked && snapshot.lastLockReason === "read-failed";
  // "Not set up yet" is the one state that must not offer 解锁 (there is
  // nothing to unlock) — and it must not show both buttons either.
  const vaultEmpty = initProbe === "empty";

  // First-time setup is offered only on positive proof of an empty vault.
  // The probe is a passphrase-free index read; unknown/ready/unavailable all
  // keep the entry hidden (fail-closed), and unlocking hides it too.
  useEffect(() => {
    if (unavailable) {
      setInitProbe("unavailable");
      return;
    }
    if (unlocked) {
      setInitProbe("ready");
      return;
    }
    if (typeof session.probeInitialization !== "function") {
      setInitProbe("unavailable");
      return;
    }
    let cancelled = false;
    setInitProbe("unknown");
    void session
      .probeInitialization()
      .then((state) => {
        if (!cancelled) setInitProbe(state);
      })
      .catch(() => {
        if (!cancelled) setInitProbe("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [session, unavailable, unlocked]);

  // OA-VAULT-FLOW: host-driven jump straight into the form that unblocks
  // sending. Locked vault → unlock form; empty vault → first-time setup form
  // (falling back to unlock once the probe says an entry already exists).
  useEffect(() => {
    if (!openRequest || unavailable) return;
    if (handledSeqRef.current === openRequest.seq) return;
    // A first-time-setup request waits for the empty-vault probe, so the form
    // that opens is the one the button promised.
    if (openRequest.panel === "init" && initProbe === "unknown") return;
    handledSeqRef.current = openRequest.seq;
    const wantsInit = openRequest.panel === "init" && initProbe === "empty";
    setOpen(!wantsInit);
    setInitOpen(wantsInit);
    setError(null);
    setInitError(null);
  }, [openRequest, unavailable, initProbe]);

  // Opening a form puts the caret in it: one click, then type.
  useEffect(() => {
    if (!open && !initOpen) return;
    const selector = initOpen ? '[data-testid="vault-init-input"]' : '[data-testid="vault-unlock-input"]';
    rootRef.current?.querySelector<HTMLInputElement>(selector)?.focus();
  }, [open, initOpen]);

  async function onSubmit(event: { preventDefault: () => void }): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const candidate = passphrase;
    // Clear the controlled input before the (possibly slow) KDF work; the
    // session keeps the only resident copy as a zeroizable byte buffer.
    setPassphrase("");
    try {
      await session.unlock(candidate);
      setError(null);
      setOpen(false);
    } catch (failure) {
      setError(describeUnlockFailure(failure));
      setErrorCode(failureCodeOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function onInitSubmit(event: { preventDefault: () => void }): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const candidate = initPassphrase;
    const confirm = initConfirm;
    // Clear both controlled inputs before any (possibly slow) KDF work.
    setInitPassphrase("");
    setInitConfirm("");
    // Local validation only: on failure the session (and storage) is untouched.
    if (candidate.trim().length === 0) {
      setInitError("口令不能为空");
      return;
    }
    if (candidate.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      setInitError(`口令太短：至少 ${MIN_VAULT_PASSPHRASE_LENGTH} 个字符`);
      return;
    }
    if (candidate.length > MAX_VAULT_PASSPHRASE_LENGTH) {
      setInitError(`口令过长：最多 ${MAX_VAULT_PASSPHRASE_LENGTH} 个字符`);
      return;
    }
    if (candidate !== confirm) {
      setInitError("两次口令不一致");
      return;
    }
    setBusy(true);
    try {
      await session.initialize(candidate);
      setInitError(null);
      setInitOpen(false);
      setOpen(false);
      setInitProbe("ready");
    } catch (failure) {
      setInitError(describeInitFailure(failure));
      setInitErrorCode(failureCodeOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      ref={rootRef}
      className="vault-unlock-panel"
      data-testid="vault-unlock-panel"
      data-vault-status={snapshot.status}
      data-code={unavailable ? VAULT_UNAVAILABLE_CODE : undefined}
      aria-label={`${title}：解锁与设置`}
      style={CARD_STYLE}
    >
      <div style={ROW_STYLE}>
        <span data-testid="vault-unlock-status" style={{ fontWeight: 600 }}>
          {statusLine(snapshot, source, initProbe)}
        </span>
        {unlocked ? (
          <button
            type="button"
            data-testid="vault-unlock-lock"
            style={BUTTON_STYLE}
            onClick={() => {
              session.lock("manual");
              setPassphrase("");
              setError(null);
            }}
          >
            立即锁定
          </button>
        ) : unavailable ? null : vaultEmpty ? (
          <button
            type="button"
            data-testid="vault-init-toggle"
            style={BUTTON_STYLE}
            aria-expanded={initOpen}
            onClick={() => {
              setInitOpen((current) => !current);
              setOpen(false);
              setInitPassphrase("");
              setInitConfirm("");
              setError(null);
              setInitError(null);
            }}
          >
            {initOpen ? "收起" : "首次设置"}
          </button>
        ) : (
          <button
            type="button"
            data-testid="vault-unlock-toggle"
            style={BUTTON_STYLE}
            aria-expanded={open}
            onClick={() => {
              setOpen((current) => !current);
              setInitOpen(false);
              setError(null);
              setInitError(null);
            }}
          >
            {open ? "收起" : "解锁"}
          </button>
        )}
      </div>

      {unavailable ? (
        <details className="oa-error-details" data-testid="vault-unavailable-details">
          <summary style={HINT_STYLE}>详情</summary>
          <code style={HINT_STYLE}>{VAULT_UNAVAILABLE_CODE}</code>
        </details>
      ) : null}

      {relockedAfterReadFailure ? (
        <span data-testid="vault-unlock-session-error" role="alert" style={ERROR_STYLE}>
          凭据解密失败，会话已回锁，请重新解锁
        </span>
      ) : null}

      {unavailable ? (
        <span data-testid="vault-unlock-hint" style={HINT_STYLE}>
          {source === "env"
            ? "本部署为 env 回滚态（显式 OA_SECRET_SOURCE=env）：口令面板不显示，凭据走环境变量读取，未启用 vault。未静默改写。"
            : "未拿到 vault 句柄：口令面板不显示，凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。"}
        </span>
      ) : null}

      {/* OA-VAULT-FLOW: one short line instead of a paragraph — the point is
          that sending needs this, and the buttons above are the way in. */}
      {!unavailable && !unlocked && !open && !initOpen && !vaultEmpty ? (
        <span data-testid="vault-unlock-required" style={HINT_STYLE}>
          发送消息前需要先解锁。
        </span>
      ) : null}

      {open && !unavailable && !unlocked && !vaultEmpty ? (
        <form data-testid="vault-unlock-form" onSubmit={onSubmit} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <label style={ROW_STYLE}>
            <span style={{ flex: "0 0 auto" }}>解锁口令</span>
            <input
              data-testid="vault-unlock-input"
              aria-label="解锁口令"
              type="password"
              name="oa-vault-passphrase"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={passphrase}
              disabled={busy}
              style={INPUT_STYLE}
              onChange={(event) => {
                setPassphrase(event.target.value);
                setError(null);
                setErrorCode(null);
              }}
            />
            <button type="submit" data-testid="vault-unlock-submit" style={BUTTON_STYLE} disabled={busy}>
              解锁
            </button>
          </label>
          <span data-testid="vault-unlock-notice" style={NOTICE_STYLE}>
            {VAULT_PANEL_NOTICE}
          </span>
          {error ? (
            <div className="oa-field-error-row" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span data-testid="vault-unlock-error" role="alert" data-code={errorCode ?? undefined} style={ERROR_STYLE}>
                {error}
              </span>
              <button
                type="button"
                data-testid="vault-unlock-error-close"
                aria-label="关闭解锁错误"
                style={ERROR_CLOSE_STYLE}
                onClick={() => {
                  setError(null);
                  setErrorCode(null);
                }}
              >
                ✕
              </button>
              {errorCode ? (
                <details className="oa-error-details" data-testid="vault-unlock-error-details">
                  <summary style={HINT_STYLE}>详情</summary>
                  <code style={HINT_STYLE}>{errorCode}</code>
                </details>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}

      {initOpen && !unavailable && !unlocked ? (
        <form data-testid="vault-init-form" onSubmit={onInitSubmit} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            <span>初设口令</span>
            <input
            data-testid="vault-init-input"
            aria-label="初设口令"
            type="password"
            name="oa-vault-init-passphrase"
            autoComplete="new-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={initPassphrase}
            disabled={busy}
            style={{ ...INPUT_STYLE, width: "100%", boxSizing: "border-box" }}
            onChange={(event) => {
              setInitPassphrase(event.target.value);
              setInitError(null);
              setInitErrorCode(null);
            }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            <span>确认口令</span>
            <input
            data-testid="vault-init-confirm-input"
            aria-label="确认口令"
            type="password"
            name="oa-vault-init-confirm"
            autoComplete="new-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={initConfirm}
            disabled={busy}
            style={{ ...INPUT_STYLE, width: "100%", boxSizing: "border-box" }}
            onChange={(event) => {
              setInitConfirm(event.target.value);
              setInitError(null);
              setInitErrorCode(null);
            }}
            />
          </label>
          <div>
            <button type="submit" data-testid="vault-init-submit" style={BUTTON_STYLE} disabled={busy}>
              创建 vault
            </button>
          </div>
          <span data-testid="vault-init-notice" style={NOTICE_STYLE}>
            {VAULT_PANEL_NOTICE}
          </span>
          {initError ? (
            <div className="oa-field-error-row" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span data-testid="vault-init-error" role="alert" data-code={initErrorCode ?? undefined} style={ERROR_STYLE}>
                {initError}
              </span>
              <button
                type="button"
                data-testid="vault-init-error-close"
                aria-label="关闭初始化错误"
                style={ERROR_CLOSE_STYLE}
                onClick={() => {
                  setInitError(null);
                  setInitErrorCode(null);
                }}
              >
                ✕
              </button>
              {initErrorCode ? (
                <details className="oa-error-details" data-testid="vault-init-error-details">
                  <summary style={HINT_STYLE}>详情</summary>
                  <code style={HINT_STYLE}>{initErrorCode}</code>
                </details>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}

      {unlocked ? (
        <span data-testid="vault-unlock-hint" style={HINT_STYLE}>
          {VAULT_PANEL_NOTICE}
        </span>
      ) : null}
    </section>
  );
}
