/**
 * Local secret vault (OA-P1-14C, second slice).
 *
 * Pure TS, browser/WebCrypto only, zero runtime dependencies. Structure follows
 * `src/execution/capability-snapshot.ts`: injectable front-end storage adapter,
 * fail-closed schema validation on every read, explicit errors when storage or
 * WebCrypto is unavailable. No server, no UI, no key sync, no write rollback.
 *
 * Threat model and all format decisions are recorded in
 * `reports/oa-secret-vault-14c2-contract.md`.
 */
export const ENVELOPE_VERSION = "oa-secret-vault/1";
export const INDEX_VERSION = "oa-secret-vault-index/1";
export const KDF_ID = "PBKDF2-HMAC-SHA256";
export const HASH_ID = "SHA-256";
export const VAULT_CONTEXT = "oa-secret-vault/14c2";
export const DEFAULT_ITERATIONS = 310_000;
export const MAX_ITERATIONS = 1_000_000;
export const INITIAL_EPOCH = 1;
export const INDEX_STORAGE_KEY = "oa.secret-vault.14c2.v1.index";
export const ENTRY_PREFIX = "oa.secret-vault.14c2.v1.entry.";
/** Structured, secret-free error. Messages never contain plaintext. */
export class VaultError extends Error {
    code;
    constructor(code, message, cause) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "VaultError";
        this.code = code;
    }
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hasExactKeys(value, keys) {
    return (Object.keys(value).length === keys.length &&
        keys.every((key) => Object.prototype.hasOwnProperty.call(value, key)));
}
const ENVELOPE_KEYS = [
    "v",
    "kdf",
    "hash",
    "epoch",
    "iterations",
    "salt",
    "iv",
    "ciphertext",
    "aad",
];
function utf8(value) {
    return new TextEncoder().encode(value);
}
function toHex(bytes) {
    let out = "";
    for (const byte of bytes)
        out += byte.toString(16).padStart(2, "0");
    return out;
}
/** Strict lowercase hex decoder; returns null rather than guessing. */
function fromHex(value) {
    if (typeof value !== "string" || value.length % 2 !== 0 || !/^[0-9a-f]*$/.test(value)) {
        return null;
    }
    const out = new Uint8Array(value.length / 2);
    for (let i = 0; i < out.length; i += 1) {
        out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}
function assertPassphrase(passphrase) {
    if (typeof passphrase !== "string" || passphrase.length === 0) {
        throw new VaultError("INVALID_CONFIG", "vault passphrase must be a non-empty string");
    }
}
function assertKeyName(key) {
    if (typeof key !== "string" || key.length === 0 || key.length > 1024) {
        throw new VaultError("INVALID_CONFIG", "vault key name must be a 1..1024 character string");
    }
}
function assertIterations(iterations) {
    if (typeof iterations !== "number" ||
        !Number.isInteger(iterations) ||
        iterations < 1 ||
        iterations > MAX_ITERATIONS) {
        throw new VaultError("INVALID_CONFIG", `vault iterations must be an integer between 1 and ${MAX_ITERATIONS}`);
    }
}
function assertEpoch(epoch) {
    if (typeof epoch !== "number" ||
        !Number.isInteger(epoch) ||
        epoch < 1 ||
        epoch > Number.MAX_SAFE_INTEGER) {
        throw new VaultError("INVALID_ENVELOPE", "vault epoch is invalid");
    }
}
function resolveStorage(storage) {
    const candidate = storage ?? globalThis.localStorage;
    if (!candidate ||
        typeof candidate.getItem !== "function" ||
        typeof candidate.setItem !== "function") {
        throw new VaultError("NO_STORAGE", "vault storage unavailable; inject a VaultStorage (IndexedDB adapter in Worker)");
    }
    return candidate;
}
function subtleCrypto() {
    const candidate = globalThis.crypto;
    if (!candidate || !candidate.subtle || typeof candidate.getRandomValues !== "function") {
        throw new VaultError("WEBCRYPTO_UNAVAILABLE", "WebCrypto subtle/getRandomValues unavailable");
    }
    return candidate.subtle;
}
function randomHex(bytes) {
    const source = globalThis.crypto;
    if (!source || typeof source.getRandomValues !== "function") {
        throw new VaultError("WEBCRYPTO_UNAVAILABLE", "WebCrypto getRandomValues unavailable");
    }
    return toHex(source.getRandomValues(new Uint8Array(bytes)));
}
async function storageGet(storage, key) {
    try {
        return await storage.getItem(key);
    }
    catch (cause) {
        throw new VaultError("STORAGE_FAILURE", "vault storage read failed", cause);
    }
}
async function storageSet(storage, key, value) {
    try {
        await storage.setItem(key, value);
    }
    catch (cause) {
        throw new VaultError("STORAGE_FAILURE", "vault storage write failed", cause);
    }
}
async function storageRemove(storage, key) {
    if (typeof storage.removeItem !== "function")
        return;
    try {
        await storage.removeItem(key);
    }
    catch (cause) {
        throw new VaultError("STORAGE_FAILURE", "vault storage remove failed", cause);
    }
}
/** Exported so backtests can inspect raw envelopes without touching plaintext. */
export function entryStorageKey(name) {
    return ENTRY_PREFIX + toHex(utf8(name));
}
/** Canonical AAD: fixed key order, recomputed from parsed fields, never trusted as stored. */
function aadHex(fields) {
    return toHex(utf8(JSON.stringify({
        context: VAULT_CONTEXT,
        v: ENVELOPE_VERSION,
        kdf: KDF_ID,
        hash: HASH_ID,
        epoch: fields.epoch,
        iterations: fields.iterations,
        salt: fields.salt,
        iv: fields.iv,
        key: fields.key,
    })));
}
function parseEnvelope(raw, keyName, epoch) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope is not valid JSON");
    }
    if (!isRecord(parsed) || typeof parsed.v !== "string") {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope schema is invalid");
    }
    // Version is checked before anything else: no downgrade guessing.
    if (parsed.v !== ENVELOPE_VERSION) {
        throw new VaultError("UNKNOWN_VERSION", "vault envelope version is unknown");
    }
    if (!hasExactKeys(parsed, ENVELOPE_KEYS)) {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope fields are invalid");
    }
    if (parsed.kdf !== KDF_ID || parsed.hash !== HASH_ID) {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope KDF/hash is not allowed");
    }
    assertEpoch(parsed.epoch);
    if (parsed.epoch !== epoch) {
        throw new VaultError("STALE_ENVELOPE", "vault envelope belongs to another epoch");
    }
    if (typeof parsed.iterations !== "number" ||
        !Number.isInteger(parsed.iterations) ||
        parsed.iterations < 1 ||
        parsed.iterations > MAX_ITERATIONS) {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope iterations are out of range");
    }
    if (typeof parsed.salt !== "string" ||
        fromHex(parsed.salt)?.length !== 16 ||
        typeof parsed.iv !== "string" ||
        fromHex(parsed.iv)?.length !== 12 ||
        typeof parsed.ciphertext !== "string" ||
        (fromHex(parsed.ciphertext)?.length ?? 0) < 16 ||
        typeof parsed.aad !== "string" ||
        fromHex(parsed.aad) === null) {
        throw new VaultError("INVALID_ENVELOPE", "vault envelope binary fields are invalid");
    }
    const expected = aadHex({
        epoch: parsed.epoch,
        iterations: parsed.iterations,
        salt: parsed.salt,
        iv: parsed.iv,
        key: keyName,
    });
    if (parsed.aad !== expected) {
        throw new VaultError("AAD_MISMATCH", "vault envelope AAD does not match its metadata");
    }
    return {
        v: ENVELOPE_VERSION,
        kdf: KDF_ID,
        hash: HASH_ID,
        epoch: parsed.epoch,
        iterations: parsed.iterations,
        salt: parsed.salt,
        iv: parsed.iv,
        ciphertext: parsed.ciphertext,
        aad: parsed.aad,
    };
}
function parseIndex(raw) {
    if (raw === null) {
        throw new VaultError("INDEX_CORRUPT", "vault index is missing");
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new VaultError("INDEX_CORRUPT", "vault index is not valid JSON");
    }
    if (!isRecord(parsed) ||
        !hasExactKeys(parsed, ["v", "epoch", "keys"]) ||
        parsed.v !== INDEX_VERSION ||
        !Array.isArray(parsed.keys)) {
        throw new VaultError("INDEX_CORRUPT", "vault index schema is invalid");
    }
    assertEpoch(parsed.epoch);
    const seen = new Set();
    for (const name of parsed.keys) {
        if (typeof name !== "string" || name.length === 0 || seen.has(name)) {
            throw new VaultError("INDEX_CORRUPT", "vault index key list is invalid");
        }
        seen.add(name);
    }
    return { v: INDEX_VERSION, epoch: parsed.epoch, keys: parsed.keys };
}
async function readIndex(storage) {
    return parseIndex(await storageGet(storage, INDEX_STORAGE_KEY));
}
async function deriveKey(passphrase, salt, iterations, epoch) {
    const subtle = subtleCrypto();
    const saltBytes = fromHex(salt);
    if (!saltBytes)
        throw new VaultError("INVALID_ENVELOPE", "vault salt is not valid hex");
    try {
        // Domain-separate each generation: after rotate() the old salt no longer
        // produces the old key even if the same passphrase is supplied.
        const epochTag = utf8(`${VAULT_CONTEXT}/epoch/${epoch}`);
        const mixed = new Uint8Array(saltBytes.length + epochTag.length);
        mixed.set(saltBytes);
        mixed.set(epochTag, saltBytes.length);
        const mixedSalt = new Uint8Array(await subtle.digest("SHA-256", mixed));
        const baseKey = await subtle.importKey("raw", utf8(passphrase), "PBKDF2", false, [
            "deriveKey",
        ]);
        return await subtle.deriveKey({ name: "PBKDF2", salt: mixedSalt, iterations, hash: "SHA-256" }, baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    }
    catch (cause) {
        throw new VaultError("DECRYPT_FAILED", "vault key derivation failed", cause);
    }
}
async function encryptEntry(name, plaintext, passphrase, iterations, epoch) {
    const salt = randomHex(16);
    const iv = randomHex(12);
    const aad = aadHex({ epoch, iterations, salt, iv, key: name });
    const key = await deriveKey(passphrase, salt, iterations, epoch);
    let ciphertext;
    try {
        ciphertext = await subtleCrypto().encrypt({ name: "AES-GCM", iv: fromHex(iv), additionalData: fromHex(aad) }, key, utf8(plaintext));
    }
    catch (cause) {
        throw new VaultError("INVALID_CONFIG", "vault encryption failed", cause);
    }
    return JSON.stringify({
        v: ENVELOPE_VERSION,
        kdf: KDF_ID,
        hash: HASH_ID,
        epoch,
        iterations,
        salt,
        iv,
        ciphertext: toHex(new Uint8Array(ciphertext)),
        aad,
    });
}
async function decryptEntry(envelope, passphrase) {
    const key = await deriveKey(passphrase, envelope.salt, envelope.iterations, envelope.epoch);
    try {
        const bytes = await subtleCrypto().decrypt({
            name: "AES-GCM",
            iv: fromHex(envelope.iv),
            additionalData: fromHex(envelope.aad),
        }, key, fromHex(envelope.ciphertext));
        // Fatal decoder: malformed UTF-8 is a failure, never a replacement string.
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    catch (cause) {
        throw new VaultError("DECRYPT_FAILED", "vault decryption failed; no plaintext returned", cause);
    }
}
/** Serialize all operations inside one vault instance (no half-rotated reads). */
function serialize() {
    let tail = Promise.resolve();
    return (operation) => {
        const result = tail.then(operation, operation);
        tail = result.then(() => undefined, () => undefined);
        return result;
    };
}
/**
 * Create a vault. Storage is resolved eagerly: without an adapter and without
 * globalThis.localStorage this throws NO_STORAGE instead of silently degrading.
 */
export function createVault(config) {
    if (!config || typeof config !== "object") {
        throw new VaultError("INVALID_CONFIG", "vault config is required");
    }
    const storage = resolveStorage(config.storage);
    if (!config.kdf)
        throw new VaultError("INVALID_CONFIG", "vault kdf config is required");
    assertPassphrase(config.kdf.passphrase);
    const initialIterations = config.kdf.iterations ?? DEFAULT_ITERATIONS;
    assertIterations(initialIterations);
    let passphrase = config.kdf.passphrase;
    let iterations = initialIterations;
    const run = serialize();
    async function get(key) {
        assertKeyName(key);
        const index = await readIndex(storage);
        if (!index.keys.includes(key)) {
            throw new VaultError("ENVELOPE_NOT_FOUND", "vault key is not in the index");
        }
        const raw = await storageGet(storage, entryStorageKey(key));
        if (raw === null) {
            throw new VaultError("ENVELOPE_NOT_FOUND", "vault entry is missing");
        }
        const envelope = parseEnvelope(raw, key, index.epoch);
        return decryptEntry(envelope, passphrase);
    }
    async function putUnlocked(key, plaintext) {
        assertKeyName(key);
        if (typeof plaintext !== "string") {
            throw new VaultError("INVALID_CONFIG", "vault plaintext must be a string");
        }
        let index;
        const rawIndex = await storageGet(storage, INDEX_STORAGE_KEY);
        if (rawIndex === null) {
            // First-ever put may create an empty index; a present but corrupt index is fatal.
            index = { v: INDEX_VERSION, epoch: INITIAL_EPOCH, keys: [] };
        }
        else {
            index = parseIndex(rawIndex);
        }
        const raw = await encryptEntry(key, plaintext, passphrase, iterations, index.epoch);
        const storageKey = entryStorageKey(key);
        const previousRaw = await storageGet(storage, storageKey);
        const isNew = !index.keys.includes(key);
        await storageSet(storage, storageKey, raw);
        if (!isNew)
            return;
        const nextIndex = { ...index, keys: [...index.keys, key] };
        try {
            await storageSet(storage, INDEX_STORAGE_KEY, JSON.stringify(nextIndex));
        }
        catch (cause) {
            // Keep storage consistent: the orphan entry is never reachable via the index.
            try {
                if (previousRaw === null) {
                    await storageRemove(storage, storageKey);
                }
                else {
                    await storageSet(storage, storageKey, previousRaw);
                }
            }
            catch (rollbackCause) {
                throw new VaultError("ROLLBACK_FAILED", "vault put rollback failed", rollbackCause);
            }
            throw new VaultError("STORAGE_FAILURE", "vault index write failed", cause);
        }
    }
    async function rotateUnlocked(options = {}) {
        const nextPassphrase = options.passphrase ?? passphrase;
        assertPassphrase(nextPassphrase);
        const nextIterations = options.iterations ?? iterations;
        assertIterations(nextIterations);
        const oldIndexRaw = await storageGet(storage, INDEX_STORAGE_KEY);
        const index = parseIndex(oldIndexRaw);
        if (index.epoch >= Number.MAX_SAFE_INTEGER) {
            throw new VaultError("INVALID_ENVELOPE", "vault epoch is exhausted");
        }
        const nextEpoch = index.epoch + 1;
        const originals = [];
        const plaintexts = [];
        // Phase 1: decrypt everything. No write happens until every entry is readable.
        for (const name of index.keys) {
            const storageKey = entryStorageKey(name);
            const raw = await storageGet(storage, storageKey);
            if (raw === null) {
                throw new VaultError("ENVELOPE_NOT_FOUND", "vault entry is missing during rotate");
            }
            const envelope = parseEnvelope(raw, name, index.epoch);
            plaintexts.push(await decryptEntry(envelope, passphrase));
            originals.push({ name, storageKey, raw });
        }
        // Phase 2: stage new envelopes (fresh salt/IV and a new generation for each).
        const staged = [];
        for (let i = 0; i < originals.length; i += 1) {
            staged.push(await encryptEntry(originals[i].name, plaintexts[i], nextPassphrase, nextIterations, nextEpoch));
        }
        // Phase 3: commit entries, then the index. Any failure restores old entries
        // and the old index, and verifies byte-for-byte before reporting success.
        try {
            for (let i = 0; i < originals.length; i += 1) {
                await storageSet(storage, originals[i].storageKey, staged[i]);
            }
            await storageSet(storage, INDEX_STORAGE_KEY, JSON.stringify({ ...index, epoch: nextEpoch }));
        }
        catch (cause) {
            try {
                for (const original of originals) {
                    await storageSet(storage, original.storageKey, original.raw);
                }
                await storageSet(storage, INDEX_STORAGE_KEY, oldIndexRaw);
            }
            catch (rollbackCause) {
                throw new VaultError("ROLLBACK_FAILED", "vault rotate rollback failed; entries may be mixed", rollbackCause);
            }
            for (const original of originals) {
                if ((await storageGet(storage, original.storageKey)) !== original.raw) {
                    throw new VaultError("ROLLBACK_FAILED", "vault rotate rollback verification failed; entries may be mixed");
                }
            }
            if ((await storageGet(storage, INDEX_STORAGE_KEY)) !== oldIndexRaw) {
                throw new VaultError("ROLLBACK_FAILED", "vault rotate rollback verification failed; index not restored");
            }
            throw new VaultError("STORAGE_FAILURE", "vault rotate write failed", cause);
        }
        passphrase = nextPassphrase;
        iterations = nextIterations;
        return originals.length;
    }
    async function listKeys() {
        const index = await readIndex(storage);
        const metadata = [];
        for (const name of index.keys) {
            const raw = await storageGet(storage, entryStorageKey(name));
            if (raw === null) {
                throw new VaultError("ENVELOPE_NOT_FOUND", "vault entry is missing during listKeys");
            }
            const envelope = parseEnvelope(raw, name, index.epoch);
            metadata.push({
                name,
                v: envelope.v,
                kdf: envelope.kdf,
                hash: envelope.hash,
                iterations: envelope.iterations,
            });
        }
        return metadata;
    }
    return {
        put: (key, plaintext) => run(() => putUnlocked(key, plaintext)),
        get: (key) => run(() => get(key)),
        rotate: (options) => run(() => rotateUnlocked(options)),
        listKeys: () => run(() => listKeys()),
    };
}
