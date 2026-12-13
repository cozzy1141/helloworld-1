/**
 * OA-VAULT-FLOW (2026-12-14) — vault flow UX regression guard.
 *
 * The live site said "本机密钥（可选）" while sending in `vault` source mode is
 * impossible without an unlocked vault, claimed a failed key save "still works
 * from memory", and surfaced `credential resolution failed: VAULT_LOCKED` twice
 * in raw English with no way out.
 *
 * These assertions pin the three copies that must never come back, and the
 * routing that makes the guidance actionable (unlock vs first-time setup).
 * No vault is created, no passphrase is used, no network is touched.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { renderToStaticMarkup } from "react-dom/server";

import { CredentialResolutionError } from "../src/execution/host-credentials.ts";
import {
  describeCredentialFailure,
  VAULT_ACTION_LABEL,
} from "../src/app/credential-guide.ts";
import { VAULT_KEY_WRITE_FAILED_MESSAGE } from "../src/providers/settings.ts";
import { VaultUnlockPanel } from "../src/ui/VaultUnlockPanel.tsx";

test("G1 every credential code is reported in Chinese with a next step", () => {
  const codes = [
    "VAULT_LOCKED",
    "UNKNOWN_KEY",
    "DECRYPT_FAILED",
    "STALE_ENVELOPE",
    "INVALID_ENVELOPE",
    "STORAGE_FAILURE",
    "INVALID_SECRET_SOURCE",
    "INVALID_CONFIG",
  ] as const;
  for (const code of codes) {
    const guide = describeCredentialFailure(new CredentialResolutionError(code));
    assert.ok(guide, `${code} must map to a guide`);
    assert.equal(guide.code, code);
    assert.ok(guide.text.length > 0, `${code} needs a sentence`);
    // No raw engine text and no machine code leaks into the visible sentence.
    assert.equal(/credential resolution failed/i.test(guide.text), false, `${code}: raw English leaked`);
    assert.equal(guide.text.includes(code), false, `${code}: machine code leaked into the copy`);
  }
});

test("G2 the locked vault routes to the vault panel (unlock, init for an empty vault)", () => {
  const locked = describeCredentialFailure(new CredentialResolutionError("VAULT_LOCKED"));
  assert.equal(locked?.action, "unlock");
  assert.equal(VAULT_ACTION_LABEL.unlock, "解锁金库");
  assert.equal(VAULT_ACTION_LABEL.init, "设置金库");
  // Nothing to open for a broken deployment switch — the message stays honest.
  assert.equal(describeCredentialFailure(new CredentialResolutionError("INVALID_SECRET_SOURCE"))?.action, null);
  // Non-credential failures keep their existing path.
  assert.equal(describeCredentialFailure(new Error("boom")), null);
  assert.equal(describeCredentialFailure(undefined), null);
});

test("G3 the key-save failure no longer promises a working in-memory key", () => {
  assert.equal(/内存/.test(VAULT_KEY_WRITE_FAILED_MESSAGE), false, "memory claim must be gone");
  assert.ok(VAULT_KEY_WRITE_FAILED_MESSAGE.includes("金库未解锁"));
  assert.ok(VAULT_KEY_WRITE_FAILED_MESSAGE.includes("发送会失败"));
});

test("G4 the panel states the requirement instead of hiding it, and keeps the no-recovery notice", () => {
  const html = renderToStaticMarkup(<VaultUnlockPanel resolver={null} secretSource="vault" />);
  // Unavailable deployments keep the fail-closed banner (no env fallback).
  assert.ok(html.includes("VAULT-UNAVAILABLE"));
  assert.ok(html.includes("fail-closed"));
  // The panel is never advertised as optional furniture.
  assert.equal(html.includes("（可选）"), false);
});
