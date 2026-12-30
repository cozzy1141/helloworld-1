// newapi · GAP-001: signed task-artifact content URLs.
//
// Upstream 185e1e5 splits artifact downloads into two authentication paths:
//   service/task_artifact_access.go  — HMAC capability bound to (task, key)
//   middleware/task_artifact_access.go — Bearer token OR ?access=<capability>
// A client that can already list a task's artifacts gets a stable, long-lived
// `content_url`; the download endpoint verifies the capability *before* any
// database read, and refuses without requiring an sk- key.
//
// WebCrypto is used instead of node:crypto so the same module runs in Workers
// and in Node unit tests. The HMAC key is the deployment's JWT_SECRET, matching
// src/index.js::secret() (upstream common.CryptoSecret).

const VERSION = 'v1';
import { jwtSecret } from '../jwt_secret.js';
export const ARTIFACT_ACCESS_PARAM = 'access';
const MAX_TASK_ID_LENGTH = 191;
const MAX_ARTIFACT_KEY_LENGTH = 128;
const MAX_ENCODED_ACCESS_LENGTH = 128;
const SIGNATURE_LENGTH = 43; // base64url of 32 raw SHA-256 bytes
const encoder = new TextEncoder();

const artifactKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

export function artifactSecret(env) {
  return jwtSecret(env);
}

function validTarget(taskId, artifactKey) {
  const task = String(taskId || '').trim();
  const key = String(artifactKey || '').trim();
  return task.length > 0 && task.length <= MAX_TASK_ID_LENGTH
    && key.length > 0 && key.length <= MAX_ARTIFACT_KEY_LENGTH
    && artifactKeyPattern.test(key);
}

function messageFor(taskId, artifactKey) {
  return encoder.encode(`${VERSION}\u0000${String(taskId).trim()}\u0000${String(artifactKey).trim()}`);
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(text) {
  if (typeof text !== 'string' || text.length !== SIGNATURE_LENGTH
    || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let raw;
  try { raw = atob(`${text.replace(/-/g, '+').replace(/_/g, '/')}=`); } catch { return null; }
  if (raw.length !== 32) return null;
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  // Reject non-canonical encodings (different strings decoding to same bytes).
  if (base64Url(bytes) !== text) return null;
  return bytes;
}

async function sign(message, secret) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
}

// Stable capability: no user data, no expiry (upstream also issues long-lived
// URLs) and bound to exactly one public task id + artifact key.
export async function issueArtifactAccess(taskId, artifactKey, secret) {
  if (!validTarget(taskId, artifactKey) || !secret) return '';
  return base64Url(await sign(messageFor(taskId, artifactKey), secret));
}

// Constant-time verification; no DB or user state is consulted here.
export async function verifyArtifactAccess(access, taskId, artifactKey, secret) {
  if (!validTarget(taskId, artifactKey) || !secret) return false;
  const supplied = decodeBase64Url(access);
  if (!supplied) return false;
  const expected = await sign(messageFor(taskId, artifactKey), secret);
  let diff = supplied.length ^ expected.length;
  for (let i = 0; i < expected.length; i += 1) diff |= supplied[i] ^ expected[i];
  return diff === 0;
}

// The query parameter is consumed and removed by the router: exactly one,
// bounded-length value is accepted. Anything else is an invalid capability.
export function readArtifactAccess(request) {
  let values = [];
  try { values = new URL(request.url).searchParams.getAll(ARTIFACT_ACCESS_PARAM); } catch { /* invalid below */ }
  if (!values.length) return { present: false, value: '', invalid: false };
  const invalid = values.length !== 1 || values[0].length > MAX_ENCODED_ACCESS_LENGTH;
  return { present: true, value: invalid ? '' : values[0], invalid };
}

// Absolute URL in the shape upstream service.BuildTaskArtifactContentURL emits.
// `origin` is the request origin (never a Host header supplied by the caller in
// the capability itself); the signature contains neither host nor user id.
export async function signedContentUrl(origin, taskId, artifactKey, secret) {
  if (!validTarget(taskId, artifactKey)) return '';
  const access = await issueArtifactAccess(taskId, artifactKey, secret);
  if (!access) return '';
  const base = String(origin || '').replace(/\/+$/, '');
  const path = `/v1/tasks/${encodeURIComponent(String(taskId).trim())}`
    + `/artifacts/${encodeURIComponent(String(artifactKey).trim())}/content`;
  return `${base}${path}?${ARTIFACT_ACCESS_PARAM}=${encodeURIComponent(access)}`;
}

// Add the upstream `content_url` field to already-projected artifact views.
export async function withSignedContentUrls(views, { origin, taskId, secret }) {
  return Promise.all((views || []).map(async (view) => ({
    ...view,
    content_url: await signedContentUrl(origin, taskId, view.id || view.artifact_id || view.key, secret),
  })));
}
