// Q4 — Gemini audio billing: length-monotonic approximation + billing matrix.
//
// Covers src/gemini_audio.js (duration/token estimation) and its wiring in
// src/gemini.js (usageFromGeminiResponse / withGeminiEstimatedCompletion).
// Pure logic only; `node tests/test_q4_gemini_audio_billing.mjs`.
//
// Matrix = duration tier × model tier × boundary:
//   duration tiers: 0 s, 1 sample, 0.01 s, 0.05 s, 0.5 s, 1 s, 2.5 s, 10 s, cap
//   model tiers:    gemini-2.5-flash-preview-tts, gemini-2.5-pro-preview-tts
//   boundaries:     empty payload, ceil direction, rate/bit/cannel params,
//                   WAV header, compressed fallback, missing duration, cap,
//                   provider-reported usage, missing usageMetadata.
import assert from 'node:assert/strict';
import {
  GEMINI_AUDIO_MAX_TOKENS, GEMINI_AUDIO_TOKENS_PER_SECOND, base64ByteLength,
  parseGeminiAudioMime, parseWavHeader, geminiAudioDuration,
  geminiAudioPartTokens, geminiAudioTokensForBytes, geminiAudioCompletionTokens,
} from '../src/gemini_audio.js';
import {
  usageFromGeminiResponse, withGeminiEstimatedCompletion, usageFromGeminiMetadata,
  passthroughGeminiStream,
} from '../src/gemini.js';
import {
  computeQuota, defaultPricingMaps, OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO,
} from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const pcm = (bytes, { rate = 24000, bits = 16, channels = 1, codec = 'pcm' } = {}) => {
  const mime = `audio/L16;codec=${codec};rate=${rate}`
    + (bits === 16 ? '' : `;bits=${bits}`) + (channels === 1 ? '' : `;channels=${channels}`);
  const b64 = Buffer.alloc(bytes).toString('base64');
  return { part: { inlineData: { mimeType: mime, data: b64 } }, mime, bytes };
};
const payloadOf = (...parts) => ({
  candidates: [{ content: { role: 'model', parts } }],
});
const wavBase64 = (samples, { rate = 8000, channels = 1, bits = 16, declared } = {}) => {
  const blockAlign = channels * (bits / 8);
  const dataBytes = samples * blockAlign;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(declared === undefined ? dataBytes : declared, 40);
  return buf.toString('base64');
};

// Audio prices fetched 2026-12-03 from https://ai.google.dev/gemini-api/docs/pricing
// (Standard tier, per 1M tokens): flash-tts input $0.50 / audio $10.00,
// pro-tts input $1.00 / audio $20.00 → completion ratio 20 for both.
// Gemini `model_ratio` in this repo is USD/1M (see src/catalog.js).
function ttsCfg() {
  const maps = defaultPricingMaps();
  maps[OPTION_MODEL_RATIO] = { ...maps[OPTION_MODEL_RATIO],
    'gemini-2.5-flash-preview-tts': 0.5,
    'gemini-2.5-pro-preview-tts': 1,
  };
  maps[OPTION_COMPLETION_RATIO] = { ...maps[OPTION_COMPLETION_RATIO],
    'gemini-2.5-flash-preview-tts': 20,
    'gemini-2.5-pro-preview-tts': 20,
  };
  return { maps };
}

console.log('== base64 length (no decode) ==');
t('byte length from base64 chars, padding aware', () => {
  assert.equal(base64ByteLength(''), 0);
  assert.equal(base64ByteLength('AA=='), 1);
  assert.equal(base64ByteLength('AAA='), 2);
  assert.equal(base64ByteLength('AAAA'), 3);
  assert.equal(base64ByteLength(Buffer.alloc(48000).toString('base64')), 48000);
  assert.equal(base64ByteLength(undefined), 0);
});

console.log('== MIME parsing (Gemini TTS audio/L16;codec=pcm;rate=24000) ==');
t('L16 defaults to 24 kHz / 16-bit / mono', () => {
  assert.deepEqual(parseGeminiAudioMime('audio/L16;codec=pcm;rate=24000'),
    { family: 'pcm', rate: 24000, bits: 16, channels: 1 });
  assert.deepEqual(parseGeminiAudioMime('audio/L16'), { family: 'pcm', rate: 24000, bits: 16, channels: 1 });
});
t('rate / bits / channels params are honoured', () => {
  assert.deepEqual(parseGeminiAudioMime('audio/L16;rate=48000;channels=2'),
    { family: 'pcm', rate: 48000, bits: 16, channels: 2 });
  assert.deepEqual(parseGeminiAudioMime('audio/L24;rate=8000'),
    { family: 'pcm', rate: 8000, bits: 24, channels: 1 });
  assert.deepEqual(parseGeminiAudioMime('audio/pcm;samplerate=16000;bits=8'),
    { family: 'pcm', rate: 16000, bits: 8, channels: 1 });
});
t('wav / compressed / non-audio classification', () => {
  assert.equal(parseGeminiAudioMime('audio/wav').family, 'wav');
  assert.equal(parseGeminiAudioMime('audio/x-wav').family, 'wav');
  assert.equal(parseGeminiAudioMime('audio/mpeg').family, 'unknown');
  assert.equal(parseGeminiAudioMime('audio/mp3').family, 'unknown');
  assert.equal(parseGeminiAudioMime('image/png'), null);
  assert.equal(parseGeminiAudioMime('audio/'), null);
  assert.equal(parseGeminiAudioMime(undefined), null);
});

console.log('== duration boundaries ==');
t('0 duration (empty payload) still bills the 1-token minimum', () => {
  const { part, mime } = pcm(0);
  assert.equal(geminiAudioPartTokens(mime, part.inlineData.data), 1);
  assert.equal(geminiAudioTokensForBytes(mime, 0), 1);
});
t('one sample and 0.01 s stay at 1 token (ceil, never 0)', () => {
  const one = pcm(1);
  assert.equal(geminiAudioPartTokens(one.mime, one.part.inlineData.data), 1);
  const tenMs = pcm(480);
  assert.equal(geminiAudioPartTokens(tenMs.mime, tenMs.part.inlineData.data), 1);
});
t('rounding is ceil: 0.05 s = 1.25 tokens -> 2', () => {
  const p = pcm(2400);
  const { seconds } = geminiAudioDuration(p.mime, p.part.inlineData.data);
  assert.ok(Math.abs(seconds - 0.05) < 1e-12, String(seconds));
  assert.equal(geminiAudioPartTokens(p.mime, p.part.inlineData.data), 2);
});
t('1 s = 25 tokens; 2.5 s = 62.5 -> 63', () => {
  const one = pcm(48000);
  assert.equal(geminiAudioPartTokens(one.mime, one.part.inlineData.data), 25);
  const twoHalf = pcm(120000);
  assert.equal(geminiAudioPartTokens(twoHalf.mime, twoHalf.part.inlineData.data), 63);
});
t('48 kHz stereo 16-bit: byte rate doubles, tokens halve per byte', () => {
  const { mime, part } = pcm(192000, { rate: 48000, channels: 2 });
  assert.equal(geminiAudioPartTokens(mime, part.inlineData.data), 25); // 1 s
});
t('unknown rate param falls back to the 24 kHz default, not zero', () => {
  const data = Buffer.alloc(48000).toString('base64');
  assert.equal(geminiAudioPartTokens('audio/L16;rate=abc', data), 25);
});

console.log('== WAV header path ==');
t('RIFF/WAVE 8 kHz mono 16-bit, 1 s -> 25 tokens', () => {
  const b64 = wavBase64(8000);
  assert.equal(geminiAudioPartTokens('audio/wav', b64), 25);
  const wav = parseWavHeader(b64);
  assert.equal(wav.byteRate, 16000);
  assert.equal(wav.bytes, 16000);
});
t('streamed WAV with 0xFFFFFFFF data size uses the bytes present', () => {
  const b64 = wavBase64(8000, { declared: 0xffffffff });
  assert.equal(geminiAudioPartTokens('audio/wav', b64), 25);
});
t('non-RIFF bytes under audio/wav fall back to the KB estimate', () => {
  const b64 = Buffer.alloc(2500, 7).toString('base64');
  assert.equal(geminiAudioPartTokens('audio/wav', b64), 3); // ceil(2.5)
});

console.log('== missing-duration fallback (upstream audio.go size rule) ==');
t('compressed formats use ceil(bytes / 1000)', () => {
  assert.equal(geminiAudioPartTokens('audio/mpeg', Buffer.alloc(1000).toString('base64')), 1);
  assert.equal(geminiAudioPartTokens('audio/mpeg', Buffer.alloc(1001).toString('base64')), 2);
  assert.equal(geminiAudioPartTokens('audio/aac', Buffer.alloc(96000).toString('base64')), 96);
});
t('unknown audio subtype never bills zero when a payload exists', () => {
  assert.equal(geminiAudioPartTokens('audio/x-unknown', Buffer.alloc(1).toString('base64')), 1);
});
t('non-audio payloads are not priced as audio', () => {
  assert.equal(geminiAudioPartTokens('image/png', Buffer.alloc(4096).toString('base64')), 0);
  assert.equal(geminiAudioPartTokens(undefined, Buffer.alloc(4096).toString('base64')), 0);
});

console.log('== caps (very long audio) ==');
t('duration is clamped to 1 h -> 90000 tokens', () => {
  // rate=1 -> 2 bytes/s (16-bit mono), so 8000 bytes last 4000 s: past the clamp.
  const { mime } = pcm(8000, { rate: 1 });
  assert.equal(geminiAudioTokensForBytes(mime, 8000), GEMINI_AUDIO_MAX_TOKENS);
});
t('byte fallback is clamped too, and totals never exceed the cap', () => {
  assert.equal(geminiAudioTokensForBytes('audio/mpeg', 100 * 1024 * 1024), GEMINI_AUDIO_MAX_TOKENS);
  const big = Buffer.alloc(2 * 1024 * 1024).toString('base64');
  const huge = Array.from({ length: 60 }, () => ({ inlineData: { mimeType: 'audio/mpeg', data: big } }));
  assert.equal(geminiAudioCompletionTokens(payloadOf(...huge)), GEMINI_AUDIO_MAX_TOKENS);
});

console.log('== payload aggregation ==');
t('parts and candidates are summed; text parts ignored', () => {
  const a = pcm(48000, { rate: 24000 });
  const b = pcm(96000, { rate: 24000 });
  const payload = {
    candidates: [
      { content: { parts: [{ text: 'hello' }, a.part] } },
      { content: { parts: [b.part] } },
    ],
  };
  assert.equal(geminiAudioCompletionTokens(payload), 25 + 50);
});
t('no audio part -> 0', () => {
  assert.equal(geminiAudioCompletionTokens({ candidates: [{ content: { parts: [{ text: 'x' }] } }] }), 0);
  assert.equal(geminiAudioCompletionTokens(null), 0);
  assert.equal(geminiAudioCompletionTokens({}), 0);
});
t('inlineData without mimeType is not guessed', () => {
  const payload = payloadOf({ inlineData: { data: Buffer.alloc(48000).toString('base64') } });
  assert.equal(geminiAudioCompletionTokens(payload), 0);
});

console.log('== monotonicity (duration up => tokens never down) ==');
t('PCM 24 kHz: byte sweep is non-decreasing, strictly grows past a second', () => {
  const mime = 'audio/L16;codec=pcm;rate=24000';
  const sizes = [0, 1, 100, 479, 480, 2399, 2400, 24000, 47999, 48000,
    96000, 120000, 480000, 2880000];
  let prev = 0;
  for (const n of sizes) {
    const tokens = geminiAudioTokensForBytes(mime, n);
    assert.ok(tokens >= prev, `${n} B -> ${tokens} < ${prev}`);
    assert.ok(tokens >= 1);
    prev = tokens;
  }
  assert.ok(geminiAudioTokensForBytes(mime, 2880000) > geminiAudioTokensForBytes(mime, 480000));
});
t('compressed fallback sweep is non-decreasing', () => {
  let prev = 0;
  for (const n of [0, 1, 999, 1000, 1001, 5000, 100000]) {
    const tokens = geminiAudioPartTokens('audio/mpeg', Buffer.alloc(n).toString('base64'));
    assert.ok(tokens >= prev, `${n} B`);
    prev = tokens;
  }
});

console.log('== usage wiring ==');
t('zero-completion usageMetadata + audio is patched (not settled at zero)', () => {
  const a = pcm(48000);
  const u = usageFromGeminiResponse(
    { ...payloadOf(a.part), usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0, totalTokenCount: 12 } },
    { fallbackPrompt: 12 },
  );
  assert.equal(u.prompt_tokens, 12);
  assert.equal(u.completion_tokens, 25);
  assert.equal(u.total_tokens, 37);
  assert.equal(u.completion_tokens_details.audio_tokens, 25);
});
t('provider-reported completion is trusted (no double count)', () => {
  const a = pcm(48000);
  const meta = { promptTokenCount: 12, candidatesTokenCount: 40, totalTokenCount: 52 };
  const u = usageFromGeminiResponse({ ...payloadOf(a.part), usageMetadata: meta }, { fallbackPrompt: 12 });
  assert.equal(u.completion_tokens, 40);
  assert.equal(u.completion_tokens_details.audio_tokens, undefined);
  // withGeminiEstimatedCompletion is a no-op on an already-billed completion.
  assert.equal(withGeminiEstimatedCompletion(usageFromGeminiMetadata(meta), { text: 'x', audioTokens: 25 })
    .completion_tokens, 40);
});
t('missing usageMetadata: audio only bills the estimate, text is added', () => {
  const a = pcm(96000); // 2 s -> 50
  const audioOnly = usageFromGeminiResponse(payloadOf(a.part), { fallbackPrompt: 3 });
  assert.equal(audioOnly.prompt_tokens, 3);
  assert.equal(audioOnly.completion_tokens, 50);
  assert.equal(audioOnly.total_tokens, 53);
  assert.equal(audioOnly.completion_tokens_details.audio_tokens, 50);

  const mixed = usageFromGeminiResponse(payloadOf({ text: '12345678' }, a.part), { fallbackPrompt: 3 });
  assert.equal(mixed.completion_tokens, 2 + 50);
});
t('image-only inlineData keeps the previous zero-completion behaviour', () => {
  const payload = payloadOf({ inlineData: { mimeType: 'image/png', data: Buffer.alloc(2048).toString('base64') } });
  const u = usageFromGeminiResponse(payload, { fallbackPrompt: 5 });
  assert.equal(u.completion_tokens, 0);
  assert.equal(u.prompt_tokens, 5);
});
t('withGeminiEstimatedCompletion keeps totals consistent', () => {
  const u = withGeminiEstimatedCompletion({ prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
    { text: '12345678', audioTokens: 25 });
  assert.equal(u.completion_tokens, 27);
  assert.equal(u.total_tokens, 34);
  assert.equal(u.completion_tokens_details.audio_tokens, 25);
});

console.log('== billing matrix: duration tier x model tier ==');
const MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
const TIERS = [
  { label: '0s', bytes: 0 },
  { label: '1sample', bytes: 1 },
  { label: '0.01s', bytes: 480 },
  { label: '0.05s', bytes: 2400 },
  { label: '0.5s', bytes: 24000 },
  { label: '1s', bytes: 48000 },
  { label: '2.5s', bytes: 120000 },
  { label: '10s', bytes: 480000 },
];
t('quota is positive and non-decreasing across duration tiers, per model', () => {
  const cfg = ttsCfg();
  for (const model of MODELS) {
    let prevQuota = 0;
    let prevTokens = 0;
    for (const tier of TIERS) {
      const { part, mime } = pcm(tier.bytes);
      const usage = usageFromGeminiResponse(payloadOf(part), { fallbackPrompt: 1 });
      const tokens = geminiAudioPartTokens(mime, part.inlineData.data);
      assert.equal(usage.completion_tokens, tokens, `${model} ${tier.label}`);
      const q = computeQuota({ model, usage, groupRatio: 1, cfg });
      assert.ok(q.quota >= prevQuota, `${model} ${tier.label}: ${q.quota} < ${prevQuota}`);
      assert.ok(q.quota > 0, `${model} ${tier.label}: zero quota`);
      assert.ok(usage.completion_tokens >= prevTokens, `${model} ${tier.label}: tokens dropped`);
      prevQuota = q.quota;
      prevTokens = usage.completion_tokens;
    }
    assert.ok(prevQuota > 0);
  }
});
t('model tier ordering: pro-tts (audio $20/1M) bills 2x flash-tts ($10/1M)', () => {
  const cfg = ttsCfg();
  const { part } = pcm(480000); // 10 s -> 250 tokens
  const usage = usageFromGeminiResponse(payloadOf(part), { fallbackPrompt: 1 });
  const flash = computeQuota({ model: 'gemini-2.5-flash-preview-tts', usage, groupRatio: 1, cfg });
  const pro = computeQuota({ model: 'gemini-2.5-pro-preview-tts', usage, groupRatio: 1, cfg });
  assert.equal(usage.completion_tokens, 250);
  // 1 prompt token at the input price + 250 audio tokens * audio price:
  // flash 1*0.5 + 250*0.5*20 = 2500.5 -> 2501; pro 1*1 + 250*1*20 = 5001.
  assert.equal(flash.quota, 2501);
  assert.equal(pro.quota, 5001);
  assert.ok(pro.quota > flash.quota);
});
t('groupRatio scales audio quota without breaking monotonicity', () => {
  const cfg = ttsCfg();
  const small = usageFromGeminiResponse(payloadOf(pcm(48000).part), { fallbackPrompt: 1 });
  const large = usageFromGeminiResponse(payloadOf(pcm(480000).part), { fallbackPrompt: 1 });
  for (const groupRatio of [0.5, 1, 2]) {
    const a = computeQuota({ model: MODELS[1], usage: small, groupRatio, cfg }).quota;
    const b = computeQuota({ model: MODELS[1], usage: large, groupRatio, cfg }).quota;
    assert.ok(b >= a && a > 0, `groupRatio ${groupRatio}: ${a} -> ${b}`);
  }
});
t('tokens-per-second constant matches the documented Gemini conversion', () => {
  assert.equal(GEMINI_AUDIO_TOKENS_PER_SECOND, 25);
  assert.equal(geminiAudioTokensForBytes('audio/L16;rate=24000', 48000), 25);
});

console.log('== streaming (truncated usageMetadata) ==');
await ta('stream: audio chunks are summed before the ceil, then patched into usage', async () => {
  const mime = 'audio/L16;codec=pcm;rate=24000';
  const half = Buffer.alloc(24000).toString('base64'); // 0.5 s per frame
  const frames = [
    { candidates: [{ content: { parts: [{ inlineData: { mimeType: mime, data: half } }] } }] },
    { candidates: [{ content: { parts: [{ inlineData: { mimeType: mime, data: half } }] } }] },
    {
      candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 4, totalTokenCount: 4 },
    },
  ];
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  const upstream = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  let info = null;
  const out = passthroughGeminiStream(upstream, {}, (final) => { info = final; });
  await out.text();
  assert.equal(info.audioTokens, 25); // 1.0 s total, not 2 x ceil(0.5 s)
  const usage = withGeminiEstimatedCompletion(
    usageFromGeminiMetadata(info.metadata), { text: info.text, audioTokens: info.audioTokens });
  assert.equal(usage.completion_tokens, 25);
  assert.equal(usage.total_tokens, 29);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);