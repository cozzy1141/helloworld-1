/**
 * ⑤ session history — the *entry points* the shell uses, on real persistence.
 *
 * `session_history.test.ts` already covers the durable store in isolation. This
 * file covers the seam that lane OA-HISTORY-SLICE exists for: on a machine where
 * the IndexedDB layer and the localStorage mirror disagree, the sidebar list, the
 * restore click and the delete action must all tell the truth.
 *
 * Every test drives the real `SessionHistoryStore` + real `SessionStore` through
 * an injected backend/storage, so the assertions are made against persisted
 * bytes and against the real `SessionManager` parser — not against mocks of the
 * thing under test.
 *
 * Secret surface: the last block pins the two boundaries this lane must not
 * move — the `CREDENTIAL_SHAPES` regex block (byte hash) and the 128-value
 * ever-seen cap (byte hash) — and re-asserts that nothing the gateway lists or
 * restores contains a plaintext secret.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { SessionHistoryStore, HISTORY_KEY_PREFIX, createMemoryBackend, type HistoryBackend, type HistoryRecord } from "../src/app/session-history.ts";
import { SessionStore, SESSION_STORE_KEY, type SessionStorageLike } from "../src/app/sessionStore.ts";
import {
  SessionHistoryGateway,
  createSessionHistoryGateway,
  jsonlHeader,
  restoreSessionManager,
  type HistoryDecoder,
} from "../src/app/session-history-wiring.ts";
import { SessionManager } from "../src/session/manager.ts";
import {
  MemorySecretSink,
  MAX_EVER_SEEN_VALUES,
  configureSecretSink,
  mcpAuthHeaderSecretKey,
  resetSecretSink,
  SETTINGS_CREDENTIAL_KEY,
} from "../src/execution/secret-sink.ts";
import { activeSecretValues, redactCredentialShapes } from "../src/execution/secret-redaction.ts";

/* ------------------------------------------------------------------ helpers */

class FakeStorage implements SessionStorageLike {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

/** Real SessionManager JSONL, so restore fidelity is measured on the real parser. */
function realJsonl(id: string, texts: string[]): string {
  const manager = SessionManager.inMemory({ systemPrompt: "", header: { opencodeSessionId: id } });
  manager.append({
    type: "custom",
    id: `${id}-c0`,
    parentId: null,
    customType: "session.created",
    data: { sessionId: id },
    timestamp: "2026-12-03T00:00:00.000Z",
  } as never);
  texts.forEach((text, index) => {
    manager.append({
      type: "message",
      id: `${id}-m${index}`,
      parentId: null,
      timestamp: "2026-12-03T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    } as never);
  });
  return manager.toJsonl();
}

const recordFor = (id: string, updatedAt: number, texts: string[] = [`hello ${id}`]): HistoryRecord => ({
  id,
  opencodeSessionId: id,
  title: `会话 ${id}`,
  updatedAt,
  jsonl: realJsonl(id, texts),
});

const realDecode: HistoryDecoder = (jsonl) => {
  const manager = SessionManager.fromJsonl(jsonl, "");
  const header = manager.header as { opencodeSessionId?: unknown } | undefined;
  const sessionId = typeof header?.opencodeSessionId === "string" ? header.opencodeSessionId : undefined;
  return { entries: manager.entries.length, ...(sessionId ? { sessionId } : {}) };
};

interface Harness {
  backend: HistoryBackend;
  history: SessionHistoryStore;
  storage: FakeStorage;
  sessions: SessionStore;
  gateway: SessionHistoryGateway;
}

function harness(options: { durable?: boolean } = {}): Harness {
  resetSecretSink();
  const backend = createMemoryBackend();
  const history = options.durable === false ? new SessionHistoryStore() : new SessionHistoryStore({ backend });
  const storage = new FakeStorage();
  const sessions = new SessionStore(storage, () => []);
  const gateway = createSessionHistoryGateway({
    history,
    sessions,
    decode: realDecode,
  });
  return { backend, history, storage, sessions, gateway };
}

/* -------------------------------------------------------- list (real read) */

test("list: a durable-only record (mirror evicted) is listed and hydrated into the mirror", async () => {
  const h = harness();
  const record = recordFor("durable-only", 2_000, ["只在 IndexedDB 里"]);
  assert.equal((await h.history.save(record)).stored, true);
  // Mirror does not have it at all — exactly the localStorage-cleared case.
  assert.equal(h.sessions.get(record.id), undefined);

  const snapshot = await h.gateway.list();
  assert.deepEqual(snapshot.summaries.map((row) => row.id), ["durable-only"]);
  assert.equal(snapshot.source, "durable+mirror");
  assert.equal(snapshot.hydrated, 1);
  assert.equal(h.sessions.get(record.id)?.jsonl, record.jsonl, "hydrated, so synchronous readers agree");
});

test("list: newest-per-id wins and mirror-only rows survive the durable merge", async () => {
  const h = harness();
  await h.history.save(recordFor("both", 100, ["durable 旧"]));
  h.sessions.merge([{ ...recordFor("both", 500, ["mirror 新"]), opencodeSessionId: "both" }]);
  h.sessions.merge([{ ...recordFor("mirror-only", 300), opencodeSessionId: "mirror-only" }]);

  const snapshot = await h.gateway.list();
  assert.deepEqual(snapshot.summaries.map((row) => row.id), ["both", "mirror-only"]);
  assert.equal(
    h.sessions.get("both")?.jsonl,
    realJsonl("both", ["mirror 新"]),
    "the fresher mirror bytes are not overwritten by the older durable copy",
  );
});

test("list: durable read failure degrades to mirror and says so (never throws, never empties)", async () => {
  const h = harness();
  h.sessions.merge([{ ...recordFor("local", 10), opencodeSessionId: "local" }]);
  // The store already swallows a backend read error into an empty result; the
  // gateway must also survive a history seam that throws outright (older host,
  // IDB connection closed mid-flight) instead of presenting "no history".
  const throwingHistory = {
    kind: "indexeddb",
    durable: true,
    async list(): Promise<never> {
      throw new Error("IDB closed");
    },
    async get(): Promise<never> {
      throw new Error("IDB closed");
    },
    async remove(): Promise<never> {
      throw new Error("IDB closed");
    },
  };
  const gateway = createSessionHistoryGateway({
    history: throwingHistory as never,
    sessions: h.sessions,
    decode: realDecode,
  });
  const snapshot = await gateway.list();
  assert.equal(snapshot.source, "mirror");
  assert.deepEqual(snapshot.summaries.map((row) => row.id), ["local"]);
});

/* ------------------------------------------------------ restore (fidelity) */

test("restore: durable-only session restores with byte-identical JSONL and real entry count", async () => {
  const h = harness();
  const record = recordFor("d1", 1_000, ["第一问", "第二问", "第三问"]);
  await h.history.save(record);
  assert.equal(h.sessions.get("d1"), undefined, "precondition: mirror has no copy");

  const result = await h.gateway.restore("d1");
  assert.equal(result.ok, true);
  assert.equal(result.source, "durable");
  assert.equal(result.entries, SessionManager.fromJsonl(record.jsonl, "").entries.length);
  assert.equal(result.record?.jsonl, record.jsonl);
  assert.equal(result.record?.opencodeSessionId, "d1");
  // Fidelity: the real parser rebuilds exactly the entries that were saved
  // (entries are the invariant; the header round-trips separately below).
  const reparsed = SessionManager.fromJsonl(result.record!.jsonl, "");
  const original = SessionManager.fromJsonl(record.jsonl, "");
  assert.deepEqual(reparsed.entries, original.entries);
  // OA-GAP-Q6 behaviour change: `fromJsonl` now retains the typeless header
  // line (it is the export channel for leafId/title; the low-level
  // `parseSessionJsonl` still skips typeless lines). The restore helper the
  // shell uses still re-attaches the header explicitly and supplies the
  // record-id fallback, so a header-less file keeps its opencodeSessionId
  // on the next save.
  assert.deepEqual(reparsed.header, { opencodeSessionId: "d1" }, "fromJsonl retains the typeless header (OA-GAP-Q6)");
  const rebuilt = restoreSessionManager(result.record!.jsonl, "", result.record!.opencodeSessionId);
  assert.deepEqual(rebuilt.header, { opencodeSessionId: "d1" });
  assert.deepEqual(rebuilt.entries, original.entries);
  assert.ok(rebuilt.toJsonl().startsWith('{"opencodeSessionId":"d1"}'), "header survives the restore round-trip");
  // The mirror now holds the record, so the same-page synchronous path agrees.
  assert.equal(h.sessions.get("d1")?.jsonl, record.jsonl);
});

test("restore: mirror hit works without a durable read; missing id reports NOT_FOUND", async () => {
  const h = harness();
  h.sessions.merge([{ ...recordFor("m1", 50), opencodeSessionId: "m1" }]);
  const mirrored = await h.gateway.restore("m1");
  assert.equal(mirrored.ok, true);
  assert.equal(mirrored.source, "mirror");

  let durableReads = 0;
  const counting = createSessionHistoryGateway({
    history: {
      ...h.history,
      async get(id: string) {
        durableReads += 1;
        return h.history.get(id);
      },
    } as never,
    sessions: h.sessions,
    decode: realDecode,
  });
  const missing = await counting.restore("nope");
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "NOT_FOUND");
  assert.equal(durableReads, 1, "durable is consulted only after the mirror misses");
  const empty = await counting.restore("");
  assert.equal(empty.reason, "NOT_FOUND", "empty id resolves instead of throwing");
});

test("restore: corrupt durable bytes fail loudly as PARSE_FAILED and do not reach the manager", async () => {
  const h = harness();
  await h.backend.set(`${HISTORY_KEY_PREFIX}broken`, JSON.stringify({ id: "broken", title: "t", updatedAt: 1, opencodeSessionId: "broken", jsonl: "{not jsonl" }));
  // The store's index must know the key, otherwise list() would quarantine it first.
  await h.backend.set("oa.history.index.v1", JSON.stringify([{ id: "broken", updatedAt: 1, bytes: 90 }]));

  const result = await h.gateway.restore("broken");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "PARSE_FAILED");
  assert.equal(result.record, undefined, "a corrupt record is never handed to the shell to open");
  assert.equal(result.detail, "NO_ENTRIES", "the real parser drops the bad line, leaving zero entries");
});

/* -------------------------------------------------------- delete semantics */

test("delete: removes the mirror row and the durable record as one operation", async () => {
  const h = harness();
  const record = recordFor("gone", 900);
  await h.history.save(record);
  h.sessions.merge([record]);

  const result = await h.gateway.delete("gone");
  assert.equal(result.ok, true);
  assert.equal(result.removedFromMirror, true);
  assert.equal(result.removedFromDurable, true);
  assert.deepEqual(result.summaries, []);
  assert.equal(h.sessions.get("gone"), undefined);
  assert.equal(await h.history.get("gone"), undefined);
  assert.deepEqual((await h.history.list()).records, [], "no resurrection on the next durable read");
  const keys = await h.backend.keys();
  assert.ok(!keys.includes(`${HISTORY_KEY_PREFIX}gone`));
  assert.ok(!(h.storage.getItem(SESSION_STORE_KEY) ?? "").includes("gone"));
});

test("delete: a durable delete failure rolls the row back and reports DELETE_FAILED (no silent resurrection)", async () => {
  const h = harness();
  const record = recordFor("sticky", 700);
  await h.history.save(record);
  h.sessions.merge([record]);
  const stubborn = new SessionHistoryStore({
    backend: {
      ...h.backend,
      async delete() {
        throw new Error("IDB delete blocked");
      },
    } as never,
  });
  const gateway = createSessionHistoryGateway({ history: stubborn, sessions: h.sessions, decode: realDecode });

  const result = await gateway.delete("sticky");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "DELETE_FAILED");
  assert.equal(result.removedFromDurable, false);
  assert.equal(result.removedFromMirror, false, "the optimistic mirror delete was rolled back");
  assert.deepEqual(result.summaries.map((row) => row.id), ["sticky"]);
  assert.ok(h.sessions.get("sticky"), "row is visible again, matching what a reload would show");
  assert.ok(await h.history.get("sticky"), "durable record is still there, as reported");
  assert.equal(jsonlHeader('{"opencodeSessionId":"x"}\n{"type":"message"}')?.opencodeSessionId, "x");
  assert.equal(jsonlHeader('{"type":"message"}'), undefined, "header-less JSONL has no header");
});

test("delete: unknown id is an idempotent no-op and concurrent deletes of one id coalesce", async () => {
  const h = harness();
  const unknown = await h.gateway.delete("never-existed");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.existed, false);
  assert.equal(unknown.reason, "NOT_FOUND");
  assert.equal(unknown.removedFromDurable, false);

  const record = recordFor("once", 400);
  await h.history.save(record);
  h.sessions.merge([record]);
  let deletes = 0;
  const counting = new SessionHistoryStore({
    backend: {
      ...h.backend,
      async delete(key: string) {
        deletes += 1;
        return h.backend.delete(key);
      },
    } as never,
  });
  const gateway = createSessionHistoryGateway({ history: counting, sessions: h.sessions, decode: realDecode });
  const [a, b] = await Promise.all([gateway.delete("once"), gateway.delete("once")]);
  assert.equal(a, b, "the second click joins the in-flight delete instead of racing it");
  assert.equal(a.ok, true);
  assert.ok(deletes <= 2, `payload+index deletes only, got ${deletes}`);
});

test("delete: no durable layer → mirror delete is final and honest about it", async () => {
  const h = harness({ durable: false });
  h.sessions.merge([{ ...recordFor("mem", 5), opencodeSessionId: "mem" }]);
  const result = await h.gateway.delete("mem");
  assert.equal(result.ok, true);
  assert.equal(result.removedFromMirror, true);
  assert.equal(result.removedFromDurable, false);
  assert.deepEqual(result.summaries, []);
});

/* ------------------------------------------------------- secret surface */

const HERE = dirname(fileURLToPath(import.meta.url));
// The suite is compiled to a temp dir; the source bytes live in the repo. The
// full-suite runner copies `src/` next to the build and exports OA_REPO_ROOT.
const REPO = process.env.OA_REPO_ROOT ?? join(HERE, "..");
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

test("secret surface: CREDENTIAL_SHAPES block and the 128 cap are byte-identical to the locked baseline", () => {
  const redactionSrc = readFileSync(join(REPO, "src/execution/secret-redaction.ts"), "utf8");
  const shapes = /const CREDENTIAL_SHAPES: readonly RegExp\[\] = \[[\s\S]*?\];/.exec(redactionSrc)?.[0];
  assert.ok(shapes, "CREDENTIAL_SHAPES block found");
  assert.equal(shapes.length, 240);
  assert.equal(sha256(shapes!), "a5f610cfe4c6c5fd840ecd963c621ada0ef699633df15df9b5bc4145b93bab83");

  const fragmentCap = /const MAX_FRAGMENT_SECRET_LENGTH = 128;/.exec(redactionSrc)?.[0];
  assert.ok(fragmentCap, "fragment length cap found");
  assert.equal(sha256(fragmentCap!), "216eeadc8d2818c965df49b5f8cbfc55450cb495d935c92c36a83db25db8fc2f");

  const sinkSrc = readFileSync(join(REPO, "src/execution/secret-sink.ts"), "utf8");
  const capLine = /export const MAX_EVER_SEEN_VALUES = 128;/.exec(sinkSrc)?.[0];
  assert.ok(capLine, "ever-seen cap found");
  assert.equal(sha256(capLine!), "341522bfde58aa5554478a82226f60af355a729c53682b15dfe3f489e09585c1");
  assert.equal(MAX_EVER_SEEN_VALUES, 128, "runtime cap matches the locked bytes");
});

test("secret surface: 128-value cap holds for the gateway's whitelist and shape redaction is unchanged", () => {
  resetSecretSink();
  const sink = new MemorySecretSink();
  const restore = configureSecretSink(sink);
  try {
    for (let index = 0; index < 200; index += 1) sink.put(`k${index}`, `value-${index}-${"x".repeat(20)}`);
    assert.equal(MAX_EVER_SEEN_VALUES, 128);
    // The documented ceiling is the ever-seen FIFO (the A4 R-c residual is that
    // a value past 128 rotations drops out of the whitelist). Live values are
    // the sink's own business; the boundary this lane must not move is the FIFO
    // size, asserted above from both runtime and file bytes.
    const seen = [...sink.everSeenValues!()];
    assert.equal(seen.length, 128, "ever-seen FIFO is exactly the 128 cap");
    assert.ok(seen.includes(`value-199-${"x".repeat(20)}`), "newest value is remembered");
    assert.equal(seen.includes(`value-0-${"x".repeat(20)}`), false, "value evicted from the 128 FIFO is out");
    assert.ok(activeSecretValues().includes(`value-199-${"x".repeat(20)}`));
  } finally {
    restore();
  }

  // Byte-level behaviour of the locked pattern set (not just its source hash).
  const cases: Array<[string, string]> = [
    ["key sk-abcdefgh12345678 end", "key [REDACTED] end"],
    ["token ghp_ABCDEFGHIJKLMNOPQRST end", "token [REDACTED] end"],
    ["slack xoxb-1234567890-abcd end", "slack [REDACTED] end"],
    ["aws AKIAIOSFODNN7EXAMPLE end", "aws [REDACTED] end"],
    ["auth Bearer abcdefghijklmnop.qrst end", "auth [REDACTED] end"],
    ["普通文本 sn-短 不动", "普通文本 sn-短 不动"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactCredentialShapes(input).text, expected, `shape redaction: ${input}`);
  }
});

test("secret surface: nothing the gateway lists or restores carries a plaintext secret", async () => {
  const h = harness();
  resetSecretSink();
  const sink = new MemorySecretSink();
  const restoreSink = configureSecretSink(sink);
  const apiKey = "sk-live-4f9c1a7b2e6d8c0f3a5b";
  const mcpHeader = "Bearer mcp-live-9d2c4e6f8a0b1c3d5e7f";
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, apiKey);
    sink.put(mcpAuthHeaderSecretKey("srv1", "authorization"), mcpHeader);
    const secretValues = activeSecretValues();

    const leaky = recordFor("leaky", 1_234, [`key=${apiKey}`, `hdr=${mcpHeader}`]);
    // Save through the real store with the same whitelist the shell passes.
    const saved = await h.history.save(leaky, { secrets: secretValues });
    assert.equal(saved.stored, true);
    assert.equal(saved.redacted, true);

    // Raw backend bytes: no plaintext, only the marker.
    const raw = await h.backend.get(`${HISTORY_KEY_PREFIX}leaky`);
    assert.ok(raw, "record is persisted");
    for (const secret of [apiKey, mcpHeader]) {
      assert.equal(raw!.includes(secret), false, `backend bytes leak ${secret.slice(0, 6)}…`);
    }
    assert.ok(raw!.includes("[REDACTED]"));

    // Gateway list + restore surfaces also stay clean (no re-introduction).
    const snapshot = await h.gateway.list();
    const restored = await h.gateway.restore("leaky");
    assert.equal(restored.ok, true);
    const surfaces = [
      JSON.stringify(snapshot),
      restored.record?.jsonl ?? "",
      restored.record?.title ?? "",
      h.storage.getItem(SESSION_STORE_KEY) ?? "",
    ];
    for (const secret of [apiKey, mcpHeader]) {
      for (const surface of surfaces) {
        assert.equal(surface.includes(secret), false, "gateway surface leaks plaintext");
      }
    }
  } finally {
    restoreSink();
    resetSecretSink();
  }
});
