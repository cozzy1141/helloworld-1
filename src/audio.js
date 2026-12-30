// newapi · OpenAI-compatible audio relay (iteration 30)
//
// Mirrors upstream new-api:
//   router/relay-router.go         -> /v1/audio/{speech,transcriptions,translations}
//   relay/audio_handler.go         -> AudioHelper admission + post-consume
//   relay/channel/openai/audio.go  -> OpenaiTTSHandler / OpenaiSTTHandler usage
//   relaykit/dto/audio.go          -> AudioRequest / AudioResponse / TTS limits
//   service/quota.go               -> calculateAudioQuota
//   setting/ratio_setting/model_ratio.go -> whisper-1 / tts-1 / tts-1-hd ratios
//
// The Cloudflare build spoke only chat-shaped protocols plus embeddings and
// images. Speech clients (OpenAI SDK `audio.speech.create`, Whisper clients,
// LobeChat / Dify / Cherry Studio voice features) calling any /v1/audio/*
// endpoint fell through to the static-asset handler and received a 404. This
// module owns request validation, the deterministic charge plan and the
// offline echo used when no upstream is configured. It is dependency-light
// (only pure pricing helpers) so it can be unit tested outside the Worker.

import { nowSec } from './lib.js';
import { computeQuota, resolveModelPricing, MAX_SETTLED_QUOTA } from './model_pricing.js';

// Upstream relaykit/dto/audio.go + OpenAI documented limits. Bounding every
// string keeps a single Worker request inside its CPU/memory budget and stops a
// hostile `input` from inflating the text-token estimate (and thus the bill).
export const MAX_INPUT_CHARS = 4096;      // TTS input text
export const MAX_PROMPT_CHARS = 2000;     // STT prompt / biasing hint
export const MAX_MODEL_CHARS = 200;
export const MAX_VOICE_CHARS = 64;
// Max audio file we will buffer for an offline STT echo. Real upstream
// passthrough streams the file straight through; only the no-upstream path
// inspects it. 10MB covers ordinary voice notes well within Worker limits.
export const MAX_AUDIO_FILE_BYTES = 10 * 1024 * 1024;

export const SPEECH_RESPONSE_FORMATS = Object.freeze(['mp3', 'opus', 'wav', 'flac', 'pcm', 'aac']);
export const STT_RESPONSE_FORMATS = Object.freeze(['json', 'text', 'srt', 'verbose_json', 'vtt']);
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4.0;

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// ---------- request validation ----------

// Validate a TTS (/v1/audio/speech) JSON request upstream of the wallet and
// upstream call. Returns {ok:true, model, input, voice, responseFormat, speed}
// or {ok:false, message}. `speed` defaults to 1 (OpenAI default); a value
// outside 0.25..4 is rejected rather than silently clamped because OpenAI
// rejects it and a wrong value produces a wrong-audio response, not a cheaper
// request.
export function normalizeSpeechRequest(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };

  const model = trimString(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > MAX_MODEL_CHARS) return { ok: false, message: 'model 过长' };

  const input = typeof body.input === 'string' ? body.input : '';
  if (input.trim() === '') return { ok: false, message: '缺少必填参数 input（非空字符串）' };
  if (input.length > MAX_INPUT_CHARS) {
    return { ok: false, message: `input 过长（最多 ${MAX_INPUT_CHARS} 字符）` };
  }

  const voice = trimString(body.voice) || 'alloy'; // OpenAI default when omitted
  if (voice.length > MAX_VOICE_CHARS) return { ok: false, message: 'voice 过长' };

  let responseFormat = 'mp3';
  if (body.response_format !== undefined && body.response_format !== null) {
    if (typeof body.response_format !== 'string'
      || !SPEECH_RESPONSE_FORMATS.includes(body.response_format)) {
      return { ok: false, message: `response_format 仅支持 ${SPEECH_RESPONSE_FORMATS.join(', ')}` };
    }
    responseFormat = body.response_format;
  }

  let speed = 1;
  if (body.speed !== undefined && body.speed !== null) {
    const n = Number(body.speed);
    if (!Number.isFinite(n) || n < SPEED_MIN || n > SPEED_MAX) {
      return { ok: false, message: `speed 必须是 ${SPEED_MIN}..${SPEED_MAX} 的数值` };
    }
    speed = n;
  }

  return { ok: true, kind: 'speech', model, input, voice, responseFormat, speed };
}

// Validate a STT (/v1/audio/transcriptions or /translations) request. The
// handler passes a plain object extracted from multipart/form-data: `file`
// is { name, type, size } metadata (the bytes stay on the Request), the rest
// are string fields. `task` bounds which response_format values are legal:
// upstream Whisper accepts verbose_json on transcriptions only.
export function normalizeSttRequest(fields, task = 'transcriptions') {
  if (!isPlainObject(fields)) return { ok: false, message: '请求必须是 multipart/form-data' };

  const model = trimString(fields.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > MAX_MODEL_CHARS) return { ok: false, message: 'model 过长' };

  const file = fields.file;
  if (!isPlainObject(file)) return { ok: false, message: '缺少必填文件字段 file' };
  const fileName = trimString(file.name);
  if (!fileName) return { ok: false, message: 'file 文件名不能为空' };
  const fileSize = Number(file.size);
  if (Number.isFinite(fileSize) && fileSize > MAX_AUDIO_FILE_BYTES) {
    return { ok: false, message: `音频文件过大（最多 ${MAX_AUDIO_FILE_BYTES} 字节）` };
  }

  let prompt = '';
  if (fields.prompt !== undefined && fields.prompt !== null) {
    if (typeof fields.prompt !== 'string') return { ok: false, message: 'prompt 必须是字符串' };
    prompt = fields.prompt;
    if (prompt.length > MAX_PROMPT_CHARS) {
      return { ok: false, message: `prompt 过长（最多 ${MAX_PROMPT_CHARS} 字符）` };
    }
  }

  let language = '';
  if (fields.language !== undefined && fields.language !== null) {
    if (typeof fields.language !== 'string') return { ok: false, message: 'language 必须是字符串' };
    language = fields.language.trim().slice(0, 32);
  }

  let responseFormat = 'json';
  if (fields.response_format !== undefined && fields.response_format !== null) {
    if (typeof fields.response_format !== 'string'
      || !STT_RESPONSE_FORMATS.includes(fields.response_format)) {
      return { ok: false, message: `response_format 仅支持 ${STT_RESPONSE_FORMATS.join(', ')}` };
    }
    if (task === 'translations' && fields.response_format === 'verbose_json') {
      return { ok: false, message: 'translations 不支持 verbose_json' };
    }
    responseFormat = fields.response_format;
  }

  let temperature = 0;
  if (fields.temperature !== undefined && fields.temperature !== null) {
    const n = Number(fields.temperature);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      return { ok: false, message: 'temperature 必须是 0..1 的数值' };
    }
    temperature = n;
  }

  return {
    ok: true, kind: task, model, fileName, fileSize, prompt, language, responseFormat, temperature,
  };
}

// ---------- billing plan ----------

// Upstream GetTokenCountMeta (relaykit/dto/audio.go): TTS `input` is counted as
// tokenizer tokens for `gpt*` models and as text-number tokens (~1 per char)
// otherwise. We cannot ship a BPE tokenizer in a Worker, so gpt models use the
// standard 4-chars-per-token ceiling estimate; non-gpt models are counted per
// character, matching upstream's TokenTypeTextNumber. A billable request is
// never zero tokens.
export function audioInputTokens(model, text) {
  const name = String(model || '');
  const chars = String(text || '').length;
  if (name.includes('gpt')) return Math.max(1, Math.ceil(chars / 4));
  return Math.max(1, chars);
}

// Deterministic charge for an audio request, mirroring upstream
// calculateAudioQuota (service/quota.go):
//   ratio models: (inputText*1 + outputText*completionRatio
//                  + inputAudio*audioRatio
//                  + outputAudio*audioRatio*audioCompletionRatio)
//                 * modelRatio * groupRatio
//   price models: modelPrice * QUOTA_PER_DOLLAR * groupRatio
// The offline echo emits no model audio tokens, so outputAudio = 0 here; the
// whole cost is the text input (TTS) or the prompt hint (STT), which is exactly
// how upstream bills a request whose provider usage carries no audio tokens
// (tts-1/tts-1-hd have audioCompletionRatio 0). When a real upstream reports
// audio usage, the caller passes those tokens in and they are charged via the
// same resolveModelPricing path.
//
// Returns {ok:true, quota, prompt_tokens, pricing} or {ok:false, message}.
export function planAudioCharge({ model, kind, inputText = '', audioInputTokens: ai = 0, audioOutputTokens: ao = 0, groupRatio = 1, cfg } = {}) {
  const p = resolveModelPricing(model, cfg);
  if (!p.known) {
    return { ok: false, reason: 'unknown_model', message: `未知音频模型: ${String(model || '')}` };
  }
  const textTokens = audioInputTokens(model, inputText);
  const gr = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0 ? Number(groupRatio) : 1;
  const settled = computeQuota({
    model,
    usage: {
      prompt_tokens: textTokens,
      completion_tokens: 0,
      // Feed audio tokens through the cached-token slots only as a transport:
      // computeQuota multiplies them by cache ratios, not audio ratios, so we
      // instead compute the audio portion explicitly below for ratio models.
    },
    groupRatio: gr,
    cfg,
  });
  let quota = settled.quota;
  if (p.use_price) {
    // Fixed-price audio models: the per-call price already covers the audio,
    // no token term is added (upstream `usePrice` short-circuits).
    quota = settled.quota;
  } else {
    // Ratio models: add the audio token terms that computeQuota cannot express
    // (upstream audioRatio / audioCompletionRatio maps are not stored in D1
    // options; the catalog's model_ratio already folds the input rate).
    const ar = Number(p.catalog?.audio_ratio ?? 0);
    const acr = Number(p.catalog?.audio_completion_ratio ?? 0);
    const audioExtra = Math.round((ai * ar + ao * ar * acr) * p.model_ratio * gr);
    quota = Math.min(MAX_SETTLED_QUOTA, Math.max(1, quota) + Math.max(0, audioExtra));
  }
  return { ok: true, quota, prompt_tokens: textTokens, kind, pricing: p };
}

// ---------- offline echo ----------

// Deterministic 1-second 8kHz mono 16-bit PCM WAV (44-byte header + 16000 zero
// bytes) used by the offline speech echo. Base64 so the module stays text-only
// and needs no binary asset. This is a valid, playable silent clip.
function buildSilentWavBase64() {
  const sampleRate = 8000;
  const dataBytes = sampleRate * 2; // 1 second, 16-bit mono
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);          // PCM chunk size
  view.setUint16(20, 1, true);           // PCM format
  view.setUint16(22, 1, true);           // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true);           // block align
  view.setUint16(34, 16, true);          // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  // bytes 44.. stay zero (silence)
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  // btoa is available in Workers and Node 16+.
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
}

export const ECHO_WAV_BASE64 = buildSilentWavBase64();

// Map the requested response format to a MIME type for the offline speech echo.
export function speechContentType(responseFormat) {
  switch (responseFormat) {
    case 'wav': return 'audio/wav';
    case 'opus': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'aac': return 'audio/aac';
    case 'pcm': return 'audio/pcm';
    case 'mp3':
    default: return 'audio/mpeg';
  }
}

// Decode a base64 WAV into raw bytes for a binary Response. Workers have
// atob; Node (unit tests) may not, so fall back to Buffer.
export function echoSpeechBytes() {
  if (typeof atob === 'function') {
    const bin = atob(ECHO_WAV_BASE64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(ECHO_WAV_BASE64, 'base64'));
}

// Deterministic STT response in the requested OpenAI shape. `text` is clearly
// labelled as an offline echo so clients/tests never mistake it for a real
// transcription. verbose_json includes the upstream segment skeleton.
export function buildLocalSttResponse({ kind, responseFormat, text } = {}) {
  const echo = String(text || '[newapi cloudflare] 离线转写回显');
  if (responseFormat === 'text') return echo;
  if (responseFormat === 'verbose_json') {
    return {
      task: kind === 'translations' ? 'translate' : 'transcribe',
      language: 'zh',
      duration: 1,
      text: echo,
      segments: [{ id: 0, seek: 0, start: 0, end: 1, text: echo, tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 0, no_speech_prob: 0 }],
    };
  }
  if (responseFormat === 'srt' || responseFormat === 'vtt') {
    const ts = responseFormat === 'srt' ? '00:00:00,000 --> 00:00:01,000' : '00:00:00.000 --> 00:00:01.000';
    return (responseFormat === 'vtt' ? 'WEBVTT\n\n' : '') + `1\n${ts}\n${echo}\n\n`;
  }
  return { text: echo }; // json (default)
}

// True when a 2xx upstream body is a soft error envelope (quota/invalid key
// reported with HTTP 200). Used so a rejected request is never billed.
export function audioResponseError(parsed) {
  if (!isPlainObject(parsed)) return '';
  const err = parsed.error;
  if (typeof err === 'string') return err;
  if (isPlainObject(err) && typeof err.message === 'string') return err.message;
  return '';
}

// Extract audio token counts from a provider usage envelope when present.
// OpenAI Realtime/TTS usage may report input_tokens_details.audio_tokens and
// output_tokens_details.audio_tokens; Whisper verbose payloads do not. We read
// both naming conventions and return {audioInput, audioOutput, text}.
export function extractAudioUsage(usage) {
  const u = isPlainObject(usage) ? usage : {};
  const inDetails = isPlainObject(u.input_tokens_details) ? u.input_tokens_details
    : (isPlainObject(u.prompt_tokens_details) ? u.prompt_tokens_details : {});
  const outDetails = isPlainObject(u.output_tokens_details) ? u.output_tokens_details
    : (isPlainObject(u.completion_tokens_details) ? u.completion_tokens_details : {});
  const toInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    audioInput: toInt(inDetails.audio_tokens),
    audioOutput: toInt(outDetails.audio_tokens),
    text: toInt(u.prompt_tokens ?? u.input_tokens) + toInt(u.completion_tokens ?? u.output_tokens),
  };
}

// Timestamp for log/echo correlation, re-exported so the handler need not
// import lib.js twice.
export const audioNowSec = nowSec;
