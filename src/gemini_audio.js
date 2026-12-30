// newapi · Gemini audio output length approximation (Q4)
//
// Gemini TTS models (`gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts`,
// …) answer with an `inlineData` part carrying audio, not text. Settlement bills
// completion tokens, so a response whose `usageMetadata` omits or zeroes
// `candidatesTokenCount` settles at zero unless we approximate the output.
//
// Upstream reference (QuantumNous/new-api @ 185e1e5):
//   relay/channel/gemini/relay-gemini.go:44-72  patchGeminiZeroCompletionUsage —
//       fill a zero completion from local output evidence (adopted: same hook,
//       see usageFromGeminiResponse / withGeminiEstimatedCompletion in gemini.js)
//   relay/channel/gemini/relay-gemini.go:158-170 geminiResponseInlineImageCount —
//       counts *every* inlineData part (audio included) and charges a flat
//       1400 tokens per part. NOT adopted for audio: 1400 tokens is ~56 s of
//       speech, so a 3 s clip is billed as a minute and a 5 min clip as 3 s —
//       the charge is not length-monotone. 1400 stays the image estimate only.
//   relay/channel/openai/audio.go:80-113 — the shape we reuse: derive duration
//       from PCM bytes (sampleRate*bytesPerSample*channels), convert to tokens,
//       and when the duration is unknown fall back to `ceil(sizeInKB)`.
//   common/audio.go:20-52 — per-container duration parsers (out of reach in a
//       Worker for mp3/ogg/flac without shipping decoders; those formats fall
//       through to the same KB fallback).
//
// Token rate: Google documents "Audio tokens correspond to 25 tokens per second
// of audio" on the Gemini API pricing page
// (https://ai.google.dev/gemini-api/docs/pricing, fetched 2026-12-03 UTC).
// The constant is exported so a pricing-policy change is a one-line edit.
//
// Invariants (Q4 "length monotonic approximation"):
//   * for a fixed model and audio format, tokens(duration) is non-decreasing;
//   * rounding is ceil, so a fractional second is never under-billed;
//   * a measurable payload always bills at least 1 token (0 s ≈ 0 bytes);
//   * an unmeasurable payload falls back to the byte size, which is itself
//     non-decreasing, so the ladder never steps down as audio grows;
//   * every part is capped at MAX_GEMINI_AUDIO_TOKENS so a hostile/huge
//     inlineData cannot mint unbounded quota.

export const GEMINI_AUDIO_TOKENS_PER_SECOND = 25;
// Upstream relay/channel/openai/audio.go:100-104 size fallback, kept verbatim.
export const GEMINI_AUDIO_FALLBACK_BYTES_PER_TOKEN = 1000;
// One hour of audio: beyond this the approximation is clamped instead of
// trusting a declared rate/header. 3600 s * 25 = 90000 tokens.
export const GEMINI_AUDIO_MAX_SECONDS = 3600;
export const GEMINI_AUDIO_MAX_TOKENS = GEMINI_AUDIO_MAX_SECONDS * GEMINI_AUDIO_TOKENS_PER_SECOND;
// Bytes per uncompressed sample for the PCM bit depths Gemini documents.
const PCM_BYTES_PER_SAMPLE = Object.freeze({ 8: 1, 16: 2, 24: 3, 32: 4 });
const DEFAULT_PCM_RATE = 24000; // Gemini TTS default: audio/L16;codec=pcm;rate=24000
const DEFAULT_PCM_BITS = 16;

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function toInt(value, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), max);
}

function clampTokens(tokens) {
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(1, Math.min(Math.ceil(n), GEMINI_AUDIO_MAX_TOKENS));
}

// Decoded byte count of a base64 string without materialising the bytes.
// Gemini inlineData is standard padded base64; whitespace is not expected but
// is tolerated by the length arithmetic.
export function base64ByteLength(data) {
  if (typeof data !== 'string') return 0;
  const s = data.trim();
  if (!s) return 0;
  const padding = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor((s.length * 3) / 4) - padding);
}

function decodeBase64Prefix(data, maxBytes) {
  const s = typeof data === 'string' ? data : '';
  if (!s) return null;
  // 4 base64 chars encode 3 bytes; take a little extra for chunk headers.
  const keep = Math.min(s.length, Math.ceil((maxBytes * 4) / 3) + 8);
  const slice = s.slice(0, keep - (keep % 4 || 0));
  try {
    const bin = typeof atob === 'function'
      ? atob(slice)
      : Buffer.from(slice, 'base64').toString('binary');
    const out = new Uint8Array(Math.min(bin.length, maxBytes));
    for (let i = 0; i < out.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// `audio/L16;codec=pcm;rate=24000` -> { family:'pcm', rate:24000, bits:16, channels:1 }
// `audio/wav` -> { family:'wav' }; `audio/mpeg` and friends -> { family:'unknown' }
// (no bitrate is invented: the caller falls back to the byte-size estimate).
export function parseGeminiAudioMime(mimeType) {
  const raw = String(mimeType ?? '').trim();
  if (!raw) return null;
  const [head, ...paramParts] = raw.split(';');
  const mime = head.trim().toLowerCase();
  if (!mime.startsWith('audio/')) return null;
  const params = {};
  for (const part of paramParts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim().toLowerCase();
    if (key) params[key] = value;
  }
  const subtype = mime.slice('audio/'.length);
  if (!subtype) return null;
  const codec = String(params.codec || '');
  const isPcm = /^(l16|x-l16|pcm|raw|x-pcm|l24|x-l24)$/.test(subtype)
    || /(^|[^a-z])(l16|l24|pcm)/.test(codec);
  if (isPcm) {
    const rate = toInt(params.rate ?? params.samplerate ?? params['sample-rate'], 384000)
      || DEFAULT_PCM_RATE;
    const bits = toInt(params.bits ?? params['bit-depth'], 64)
      || (subtype.includes('24') ? 24 : DEFAULT_PCM_BITS);
    const channels = toInt(params.channels, 8) || 1;
    return { family: 'pcm', rate, bits, channels };
  }
  if (/^(wav|x-wav|wave|vnd\.wave)$/.test(subtype)) return { family: 'wav' };
  return { family: 'unknown', mime };
}

// Parse the RIFF/WAVE header from the base64 prefix. Returns the audio byte
// length (payload, not file size) and the byte rate, or null when the header is
// absent/truncated. Mirrors upstream common/audio.go getWAVDuration.
export function parseWavHeader(data) {
  const totalBytes = base64ByteLength(data);
  if (totalBytes <= 0) return null;
  const head = decodeBase64Prefix(data, 128);
  if (!head || head.length < 12) return null;
  const str = (off, n) => {
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(head[off + i] || 0);
    return s;
  };
  if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;
  const u32 = (off) => (head[off] | (head[off + 1] << 8) | (head[off + 2] << 16) | (head[off + 3] << 24)) >>> 0;
  const u16 = (off) => (head[off] | (head[off + 1] << 8)) >>> 0;
  let off = 12;
  let byteRate = 0;
  let channels = 1;
  let rate = 0;
  while (off + 8 <= head.length) {
    const id = str(off, 4);
    const size = u32(off + 4);
    if (id === 'fmt ' && off + 8 + 16 <= head.length) {
      channels = u16(off + 10) || 1;
      rate = u32(off + 12);
      byteRate = u32(off + 16);
    } else if (id === 'data') {
      const dataOffset = off + 8;
      // A streamed/unknown length may be 0 or 0xFFFFFFFF; trust the bytes we have.
      const declared = size > 0x7fffffff ? 0 : size;
      const payload = declared ? Math.min(declared, Math.max(totalBytes - dataOffset, 0))
        : Math.max(totalBytes - dataOffset, 0);
      if (payload <= 0) return null;
      const rate_ = byteRate || (rate * channels * 2);
      if (!rate_) return null;
      return { bytes: payload, byteRate: rate_ };
    }
    if (size <= 0) break;
    off += 8 + size + (size % 2); // chunks are word-aligned
  }
  return null;
}

// Duration of an audio inlineData payload in seconds, or null when unknown.
// `method` is evidence for logs/tests: 'pcm' | 'wav' | null.
export function geminiAudioDuration(mimeType, data) {
  const bytes = base64ByteLength(data);
  const parsed = parseGeminiAudioMime(mimeType);
  if (!parsed || bytes <= 0) return { seconds: 0, bytes, method: null, parsed };
  if (parsed.family === 'pcm') {
    const perSample = PCM_BYTES_PER_SAMPLE[parsed.bits] || 2;
    const byteRate = parsed.rate * perSample * parsed.channels;
    if (!byteRate) return { seconds: 0, bytes, method: null, parsed };
    return { seconds: bytes / byteRate, bytes, method: 'pcm', parsed };
  }
  if (parsed.family === 'wav') {
    const wav = parseWavHeader(data);
    if (!wav) return { seconds: 0, bytes, method: null, parsed };
    return { seconds: wav.bytes / wav.byteRate, bytes, method: 'wav', parsed };
  }
  return { seconds: 0, bytes, method: null, parsed };
}

// Completion tokens for `bytes` of already-accumulated audio of one MIME type
// (streaming sums chunks before calling this, so a per-chunk ceil cannot inflate
// the bill). PCM duration comes from the declared rate; a WAV header is not
// available here, so WAV chunks use the byte-size estimate.
export function geminiAudioTokensForBytes(mimeType, bytes) {
  const size = toInt(bytes);
  const parsed = parseGeminiAudioMime(mimeType);
  // Not audio (or no MIME at all): never price it here — images/video have
  // their own estimate and an unlabelled payload must not be guessed.
  if (!parsed) return 0;
  if (size <= 0) {
    // Declared audio with no payload: still bill the 1-token minimum rather
    // than letting an empty inlineData settle the whole response at zero.
    return 1;
  }
  if (parsed.family === 'pcm') {
    const perSample = PCM_BYTES_PER_SAMPLE[parsed.bits] || 2;
    const byteRate = parsed.rate * perSample * parsed.channels;
    if (byteRate > 0) {
      const seconds = Math.min(size / byteRate, GEMINI_AUDIO_MAX_SECONDS);
      return clampTokens(Math.ceil(seconds * GEMINI_AUDIO_TOKENS_PER_SECOND));
    }
  }
  return clampTokens(Math.ceil(size / GEMINI_AUDIO_FALLBACK_BYTES_PER_TOKEN));
}

// Completion tokens for one audio inlineData payload.
//   duration known   -> ceil(seconds * 25)
//   duration unknown -> ceil(bytes / 1000)   (upstream size fallback)
// Both are non-decreasing in `bytes`; the result is clamped to [1, 90000].
export function geminiAudioPartTokens(mimeType, data) {
  const { seconds, bytes } = geminiAudioDuration(mimeType, data);
  if (seconds > 0) {
    return clampTokens(Math.ceil(Math.min(seconds, GEMINI_AUDIO_MAX_SECONDS)
      * GEMINI_AUDIO_TOKENS_PER_SECOND));
  }
  // PCM/WAV header unusable, compressed container, or empty payload: the byte
  // size is the only non-decreasing evidence left (upstream audio.go fallback).
  return geminiAudioTokensForBytes(mimeType, bytes);
}

// Sum the audio-token estimate over every candidate/part of a Gemini response.
// Text output is billed separately (estimateTokens in gemini.js); parts that are
// not audio inlineData are ignored so images/video keep their existing handling.
export function geminiAudioCompletionTokens(payload) {
  const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  let total = 0;
  for (const candidate of candidates) {
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      const inline = isPlainObject(part) && isPlainObject(part.inlineData) ? part.inlineData : null;
      if (!inline) continue;
      total += geminiAudioPartTokens(inline.mimeType, inline.data);
      if (total >= GEMINI_AUDIO_MAX_TOKENS) return GEMINI_AUDIO_MAX_TOKENS;
    }
  }
  return Math.min(total, GEMINI_AUDIO_MAX_TOKENS);
}