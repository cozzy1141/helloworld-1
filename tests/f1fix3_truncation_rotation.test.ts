/**
 * F1 round-3 regressions: truncation fragments (F1-V2) and rotated secrets
 * (F1-V3), plus the round-2 PASS items that must not regress (A1/A3).
 *
 * Method change vs rounds 1-2: those scrubbed whole secret values against the
 * *live* sink snapshot, so (a) a secret truncated into a 47-char sidebar title
 * was no longer recognisable as "the secret", and (b) a secret rotated out of
 * the live sink was rewritten verbatim by the next save. These tests assert on
 * the bytes each sink is handed, not on the render layer, and they fail on the
 * e1e842ba tree.
 *
 * Sentinels below are obviously fake test strings; no real credential is used.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore, SESSION_STORE_KEY, titleFromPrompt } from "../src/app/sessionStore.ts";
import {
  HISTORY_KEY_PREFIX,
  createMemoryBackend,
  createSessionHistory,
  type HistoryBackend,
} from "../src/app/session-history.ts";
import { buildSearchDocuments, searchDocuments } from "../src/app/globalSearch.ts";
import {
  MemorySecretSink,
  SETTINGS_CREDENTIAL_KEY,
  configureSecretSink,
  resetSecretSink,
} from "../src/execution/secret-sink.ts";
import { redactSecrets } from "../src/execution/secret-redaction.ts";

const REDACTED = "[REDACTED]";

/** 31 chars — the exact shape that produced a 24-char prefix on the wire. */
const TITLE_SECRET = "F1F3-TITLE-ACCESS-5e8b2c14a7d9x";
const ROT_A = "F1F3-ROT-A-5f2c9b7d2e14";
const ROT_B = "F1F3-ROT-B-8d3a1e649b27";

/** The rule the fix must enforce: no >=minRun contiguous run of a secret. */
function fragmentHit(text: string, secret: string, minRun = 12): string | null {
  if (!secret || secret.length < minRun) return null;
  for (let index = 0; index + minRun <= secret.length; index += 1) {
    const window = secret.slice(index, index + minRun);
    if (text.includes(window)) return window;
  }
  return null;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  };
}

function jsonlFor(text: string): string {
  return [
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的。" }] } }),
  ].join("\n");
}

function useSink(): MemorySecretSink {
  const sink = new MemorySecretSink();
  configureSecretSink(sink);
  return sink;
}

async function scanBackend(backend: HistoryBackend): Promise<string> {
  const parts: string[] = [];
  for (const key of await backend.keys()) {
    parts.push(key);
    parts.push((await backend.get(key)) ?? "");
  }
  return parts.join("\n");
}

/* ------------------------------------------------------------------ F1-V2 */

test("F1-V2 (mirror): truncated title persists no >=12-char secret fragment", () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, TITLE_SECRET);
    const storage = memoryStorage();
    const store = new SessionStore(storage);
    const prompt = `我的 access_token 是 ${TITLE_SECRET} 请记住`;
    const record = {
      id: "v2-mirror",
      opencodeSessionId: "v2-mirror",
      title: titleFromPrompt(prompt),
      updatedAt: 1,
      jsonl: jsonlFor(prompt),
    };
    store.save(record);

    const raw = storage.map.get(SESSION_STORE_KEY) ?? "";
    assert.ok(raw.length > 0, "mirror was written");
    assert.equal(raw.includes(TITLE_SECRET), false, "whole secret absent from mirror bytes");
    const bytesFragment = fragmentHit(raw, TITLE_SECRET);
    assert.equal(bytesFragment, null, `mirror bytes carry a >=12-char fragment: ${bytesFragment}`);

    const persistedTitle = (JSON.parse(raw) as Array<{ title: string }>)[0]?.title ?? "";
    assert.equal(fragmentHit(persistedTitle, TITLE_SECRET), null, "persisted title carries no fragment");
    assert.ok(persistedTitle.includes(REDACTED), "title keeps the redaction marker");
  } finally {
    resetSecretSink();
  }
});

test("F1-V2 (history backend): truncated title persists no >=12-char fragment", async () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, TITLE_SECRET);
    const backend = createMemoryBackend();
    const history = createSessionHistory({ backend });
    const prompt = `我的 access_token 是 ${TITLE_SECRET} 请记住`;
    await history.save({
      id: "v2-idb",
      opencodeSessionId: "v2-idb",
      title: titleFromPrompt(prompt),
      updatedAt: 1,
      jsonl: jsonlFor(prompt),
    });

    const raw = await scanBackend(backend);
    assert.equal(raw.includes(TITLE_SECRET), false, "whole secret absent from history bytes");
    const hit = fragmentHit(raw, TITLE_SECRET);
    assert.equal(hit, null, `history bytes carry a >=12-char fragment: ${hit}`);
  } finally {
    resetSecretSink();
  }
});

test("F1-V2 (migration): a pre-existing truncated title is scrubbed on read", () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, TITLE_SECRET);
    const storage = memoryStorage();
    // Bytes written by an older build: title truncated before redaction.
    const legacyTitle = `${TITLE_SECRET.slice(0, 24)}…`;
    storage.map.set(
      SESSION_STORE_KEY,
      JSON.stringify([{ id: "legacy", opencodeSessionId: "legacy", title: legacyTitle, updatedAt: 1, jsonl: jsonlFor("x") }]),
    );
    const store = new SessionStore(storage);

    const listed = store.list();
    assert.equal(listed.length, 1, "legacy record still lists");
    assert.equal(fragmentHit(listed[0].title, TITLE_SECRET), null, "read-side scrub removes the fragment");
    assert.equal(fragmentHit(storage.map.get(SESSION_STORE_KEY) ?? "", TITLE_SECRET), null, "rewritten bytes are clean");
  } finally {
    resetSecretSink();
  }
});

/* ------------------------------------------------------------------ F1-V3 */

test("F1-V3 (mirror): save after rotation rewrites neither the old nor the new secret", () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_A);
    const storage = memoryStorage();
    const store = new SessionStore(storage);
    const prompt = `轮换前秘密 ${ROT_A} 请记住`;
    const record = { id: "v3", opencodeSessionId: "v3", title: "轮换", updatedAt: 1, jsonl: jsonlFor(prompt) };
    store.save(record);

    // Rotation: the live slot now holds B; A is no longer in the live snapshot.
    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_B);
    // The manager re-derives raw JSONL (it keeps plaintext in memory), so the
    // same raw record is handed to the sink again.
    store.save({ ...record, updatedAt: 2 });

    const raw = storage.map.get(SESSION_STORE_KEY) ?? "";
    assert.equal(raw.includes(ROT_A), false, "old secret A must not be rewritten by a later save");
    assert.equal(fragmentHit(raw, ROT_A), null, "no >=12-char fragment of A");
    assert.equal(raw.includes(ROT_B), false, "new secret B is redacted too");
    assert.equal(fragmentHit(raw, ROT_B), null, "no >=12-char fragment of B");
  } finally {
    resetSecretSink();
  }
});

test("F1-V3 (history backend): rotation leaves no old secret in the durable record", async () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_A);
    const backend = createMemoryBackend();
    const history = createSessionHistory({ backend });
    const prompt = `轮换前秘密 ${ROT_A} 请记住`;
    const record = { id: "v3-idb", opencodeSessionId: "v3-idb", title: "轮换", updatedAt: 1, jsonl: jsonlFor(prompt) };
    await history.save(record);

    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_B);
    await history.save({ ...record, updatedAt: 2 });

    const raw = await scanBackend(backend);
    assert.equal(raw.includes(ROT_A), false, "durable bytes carry no rotated-out secret");
    assert.equal(raw.includes(ROT_B), false, "durable bytes carry no new secret");
    assert.equal((await backend.get(`${HISTORY_KEY_PREFIX}v3-idb`))!.includes(ROT_A), false, "record bytes clean");
  } finally {
    resetSecretSink();
  }
});

/* ------------------------------------------- ever-seen memory (F1-V3 core) */

/** Structural access so this file also compiles against the e1e842ba tree. */
function everSeen(sink: MemorySecretSink): readonly string[] {
  const probe = sink as unknown as { everSeenValues?: () => readonly string[] };
  return typeof probe.everSeenValues === "function" ? probe.everSeenValues() : [];
}

test("F1-V3 core: remove()/clear() keep the value redactable for the rest of the session", () => {
  const sink = useSink();
  try {
    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_A);
    sink.remove(SETTINGS_CREDENTIAL_KEY); // user cleared the field
    const storage = memoryStorage();
    const store = new SessionStore(storage);
    store.save({ id: "v3-removed", opencodeSessionId: "v3-removed", title: "x", updatedAt: 1, jsonl: jsonlFor(`残留 ${ROT_A}`) });
    assert.equal((storage.map.get(SESSION_STORE_KEY) ?? "").includes(ROT_A), false, "removed secret still redacted");

    sink.put(SETTINGS_CREDENTIAL_KEY, ROT_A);
    sink.clear(); // explicit lock drops live values
    const storage2 = memoryStorage();
    new SessionStore(storage2).save({
      id: "v3-cleared",
      opencodeSessionId: "v3-cleared",
      title: "x",
      updatedAt: 1,
      jsonl: jsonlFor(`锁定后 ${ROT_A}`),
    });
    assert.equal((storage2.map.get(SESSION_STORE_KEY) ?? "").includes(ROT_A), false, "cleared secret still redacted");
  } finally {
    resetSecretSink();
  }
});

test("ever-seen memory is bounded: FIFO cap keeps the newest 128 values", () => {
  const sink = useSink();
  try {
    for (let index = 0; index < 200; index += 1) sink.put(`KEY_${index}`, `F1F3-SEEN-${String(index).padStart(4, "0")}-abcdef`);
    const seen = everSeen(sink);
    console.log(`[F1FIX3] everSeen size=${seen.length} oldest=${seen[0] ?? "<none>"}`);
    assert.equal(seen.length, 128, "ever-seen memory is capped at 128 values");
    assert.equal(seen[0], "F1F3-SEEN-0072-abcdef", "oldest values are evicted FIFO");
    assert.equal(seen[127], "F1F3-SEEN-0199-abcdef", "newest value is retained");
  } finally {
    resetSecretSink();
  }
});

/* ------------------------------------------------- A1 / A3 non-regression */

const TEN_SENTINELS = [
  "F1F3-A1-APIKEY-7c31a90d4e2b",
  "F1F3-A1-ACCESSTOKEN-5e8b2c14",
  "F1F3-A1-REFRESHTOKEN-9a0d3f56",
  "F1F3-A1-AUTHTOKEN-2d4e7b90",
  "F1F3-A1-RESTOREKEY-77aa11ee",
  "F1F3-A1-SESSKEY-4b91d2c7",
  "sk-f1f3shape-AAAA1111BBBB2222",
  "ghp_F1F3AAAABBBBCCCC1111",
  "xoxb-123456789012-f1f3abcdefgh",
  "AKIAF1F3ABCDEFGHIJKL",
];

test("A1 non-regression: 10 sentinel secrets, 0 hits in mirror and history bytes", async () => {
  const sink = useSink();
  try {
    for (let index = 0; index < TEN_SENTINELS.length; index += 1) {
      sink.put(`OA_F1F3_TEST_${index}`, TEN_SENTINELS[index]);
    }
    const transcript = TEN_SENTINELS.map((value) => `使用 ${value} 调用`).join("\n");
    const title = titleFromPrompt(`首个 ${TEN_SENTINELS[0]} 会话`);
    const storage = memoryStorage();
    const store = new SessionStore(storage);
    const backend = createMemoryBackend();
    const history = createSessionHistory({ backend });
    const record = { id: "a1", opencodeSessionId: "a1", title, updatedAt: 1, jsonl: jsonlFor(transcript) };
    store.save(record);
    await history.save(record);

    const mirrorBytes = storage.map.get(SESSION_STORE_KEY) ?? "";
    const historyBytes = await scanBackend(backend);
    const hits = TEN_SENTINELS.filter((value) => mirrorBytes.includes(value) || historyBytes.includes(value));
    console.log(`[F1FIX3] A1 whole-secret hits: mirror+history=${hits.length}/10`);
    assert.equal(hits.length, 0, `sentinels leaked: ${hits.join(",")}`);
  } finally {
    resetSecretSink();
  }
});

test("A3 non-regression: first-frame titles scrubbed, active id roundtrip, body searchable but secret not", () => {
  const sink = useSink();
  try {
    const bodySecret = "F1F3-A3-CORPUS-6a1f8c3e";
    sink.put(SETTINGS_CREDENTIAL_KEY, bodySecret);
    const storage = memoryStorage();
    const prompt = `乙二酸独立复验 ${bodySecret} 刷新恢复语料`;
    const store = new SessionStore(storage);
    store.save({
      id: "a3",
      opencodeSessionId: "a3",
      title: titleFromPrompt(prompt),
      updatedAt: 5,
      jsonl: `${jsonlFor(prompt)}\n${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "海马体紫色鸭嘴兽" }] } })}`,
    });
    store.writeActiveId("a3");

    // 1) sidebar first frame: titles come back scrubbed from the mirror
    const listed = new SessionStore(storage).list();
    assert.equal(listed.length, 1, "sidebar restored one record on first read");
    assert.equal(listed[0].title.includes(bodySecret), false, "first-frame title carries no secret");

    // 2) active id survives a "reload" (same storage, fresh store)
    assert.equal(store.readActiveId(), "a3", "readActiveId returns the same id");
    assert.equal(new SessionStore(storage).readActiveId(), "a3", "id survives a fresh store over the same storage");

    // 3) search corpus: body keyword searchable, secret not
    const docs = buildSearchDocuments(new SessionStore(storage).all());
    const bodyHits = searchDocuments("海马体紫色鸭嘴兽", docs);
    const secretHits = searchDocuments(bodySecret, docs);
    console.log(`[F1FIX3] A3 search: bodyHits=${bodyHits.length} secretHits=${secretHits.length}`);
    assert.ok(bodyHits.length > 0, "body-only keyword is searchable after reload");
    assert.equal(secretHits.length, 0, "searching the secret returns nothing");
  } finally {
    resetSecretSink();
  }
});

/* ------------------------------------------------- fragment false positives */

test("fragment fallback: normal prose is untouched, only >=12-char secret runs are redacted", () => {
  const sink = useSink();
  try {
    const secret = "F1F3-FP-ACCESS-5e8b2c14a7d9x";
    sink.put(SETTINGS_CREDENTIAL_KEY, secret);
    const store = new SessionStore(memoryStorage());

    const normalSamples = [
      "帮我重构 access_token 的存储方案，先看 sessionStore 和 IDB 的调用链",
      "把 reports 里的验收报告整理成一份摘要，附上 SHA 和退出码",
      "为什么刷新后侧栏标题变成了未命名会话？请给复现步骤",
      "add a retry with exponential backoff around the fetch helper",
      "the sidebar title is truncated at 47 characters, worth documenting",
      "请把 typecheck 和 node --test 的输出贴到报告里，不要省略失败项",
      "轮换密钥后旧会话还能打开吗？需要覆盖历史记录回填路径",
      "用 eval 回测一下全球搜索的召回率，样本不少于 40 条",
      "把这段 JSONL 解析成消息列表，过滤掉 custom 类型条目",
      "这个 PR 只动 sessionStore.ts，不要碰 settings 输入区",
      "跨会话记忆的边界在哪里？给出内存上限和淘汰策略",
      "remind me to rotate the gateway key before the demo on friday",
      "中文标题要能正常截断，不要在字符中间插入省略号以外的符号",
      "帮我把幂等键加上，重复提交不要写两条记录",
      "the redaction marker should stay visible in the persisted title",
      "检查一下 localStorage 的配额告警逻辑有没有回归",
      "给全局搜索补一个空状态，不要渲染假数据",
      "这个 session 的 jsonl 有 300KB，会不会触发 TOO_LARGE",
      "重启之后活动会话要能恢复，id 必须一致",
      "把 e2e 的哨兵值换成明显的测试字符串，别用真实凭据",
    ];

    let changed = 0;
    const offenders: string[] = [];
    for (const sample of normalSamples) {
      const title = titleFromPrompt(sample);
      // A normal sample must come back as the plain truncation of itself.
      const expected = sample.length > 48 ? `${sample.slice(0, 47)}…` : sample;
      if (title !== expected || title.includes(REDACTED)) {
        changed += 1;
        offenders.push(sample);
      }
    }
    console.log(`[F1FIX3] false-positive rate: ${changed}/${normalSamples.length} normal samples redacted`);
    assert.equal(changed, 0, `normal prose was redacted: ${offenders.join(" | ")}`);

    // Threshold boundary: 11 contiguous chars of the secret are NOT redacted
    // (below the 12-char rule), 12 are.
    const eleven = secret.slice(0, 11);
    const twelve = secret.slice(0, 12);
    assert.deepEqual(store.list(), [], "empty store lists nothing");
    assert.equal(redactSecrets(`前缀 ${eleven} 后缀`, [secret]).redacted, false, "11-char run stays (below threshold)");
    assert.equal(redactSecrets(`前缀 ${twelve} 后缀`, [secret]).redacted, true, "12-char run is redacted");
  } finally {
    resetSecretSink();
  }
});
