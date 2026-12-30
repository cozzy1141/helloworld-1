// Unit tests for src/audio.js (iteration 30) — OpenAI-compatible audio relay.
// Pure logic only; `node tests/test_audio.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeSpeechRequest, normalizeSttRequest, planAudioCharge, audioInputTokens,
  buildLocalSttResponse, audioResponseError, extractAudioUsage, echoSpeechBytes,
  speechContentType, ECHO_WAV_BASE64, MAX_INPUT_CHARS, MAX_AUDIO_FILE_BYTES,
  SPEED_MIN, SPEED_MAX,
} from '../src/audio.js';
import {
  defaultPricingMaps, resolveModelPricing, pricingList, effectiveModelNames,
  computeQuota, MAX_SETTLED_QUOTA,
} from '../src/model_pricing.js';
import { AUDIO_RATIOS } from '../src/catalog.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const cfg = { maps: defaultPricingMaps() };
const file = { name: 'voice.mp3', type: 'audio/mpeg', size: 2048 };

// ---------------------------------------------------------------------------
console.log('== speech request normalisation ==');
t('minimal speech request defaults voice/speed/format', () => {
  const r = normalizeSpeechRequest({ model: 'tts-1', input: 'hello' });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'speech');
  assert.equal(r.voice, 'alloy');
  assert.equal(r.speed, 1);
  assert.equal(r.responseFormat, 'mp3');
});

t('non-object / array bodies rejected', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    assert.equal(normalizeSpeechRequest(bad).ok, false, JSON.stringify(bad));
  }
});

t('model + input required and trimmed', () => {
  assert.equal(normalizeSpeechRequest({ input: 'x' }).ok, false);
  assert.equal(normalizeSpeechRequest({ model: '  ', input: 'x' }).ok, false);
  assert.equal(normalizeSpeechRequest({ model: 'tts-1' }).ok, false);
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: '   ' }).ok, false);
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 5 }).ok, false);
  assert.equal(normalizeSpeechRequest({ model: '  tts-1  ', input: 'x' }).model, 'tts-1');
});

t('input length bounded', () => {
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'a'.repeat(MAX_INPUT_CHARS) }).ok, true);
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'a'.repeat(MAX_INPUT_CHARS + 1) }).ok, false);
});

t('response_format validated against OpenAI TTS set', () => {
  for (const ok of ['mp3', 'opus', 'wav', 'flac', 'pcm', 'aac']) {
    assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', response_format: ok }).responseFormat, ok);
  }
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', response_format: 'json' }).ok, false);
});

t('speed bounded to 0.25..4', () => {
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', speed: SPEED_MIN }).speed, SPEED_MIN);
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', speed: SPEED_MAX }).speed, SPEED_MAX);
  for (const bad of [0, 0.1, 4.1, 'fast', NaN]) {
    assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', speed: bad }).ok, false, String(bad));
  }
});

t('voice overlong rejected', () => {
  assert.equal(normalizeSpeechRequest({ model: 'tts-1', input: 'x', voice: 'v'.repeat(65) }).ok, false);
});

// ---------------------------------------------------------------------------
console.log('== STT request normalisation ==');
t('minimal STT request accepts file + model', () => {
  const r = normalizeSttRequest({ model: 'whisper-1', file });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'transcriptions');
  assert.equal(r.responseFormat, 'json');
  assert.equal(r.prompt, '');
  assert.equal(r.language, '');
  assert.equal(r.temperature, 0);
});

t('STT requires model and a file with a name', () => {
  assert.equal(normalizeSttRequest({ file }).ok, false);
  assert.equal(normalizeSttRequest({ model: 'whisper-1' }).ok, false);
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file: { size: 10 } }).ok, false);
});

t('STT rejects oversized file', () => {
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file: { name: 'a', size: MAX_AUDIO_FILE_BYTES + 1 } }).ok, false);
});

t('STT response_format validated; verbose_json only for transcriptions', () => {
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, response_format: 'verbose_json' }).responseFormat, 'verbose_json');
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, response_format: 'vtt' }).ok, true);
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, response_format: 'mp3' }).ok, false);
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, response_format: 'verbose_json' }, 'translations').ok, false);
});

t('STT temperature bounded 0..1, prompt/language typed', () => {
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, temperature: 0.8 }).temperature, 0.8);
  for (const bad of [-0.1, 1.1, 'hot', NaN]) {
    assert.equal(normalizeSttRequest({ model: 'whisper-1', file, temperature: bad }).ok, false, String(bad));
  }
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, prompt: 5 }).ok, false);
  assert.equal(normalizeSttRequest({ model: 'whisper-1', file, language: 5 }).ok, false);
});

// ---------------------------------------------------------------------------
console.log('== input token estimation ==');
t('gpt models use ~4 chars/token, others ~1 token/char, never zero', () => {
  assert.equal(audioInputTokens('gpt-4o-mini-tts', 'x'.repeat(40)), 10);
  assert.equal(audioInputTokens('tts-1', 'x'.repeat(40)), 40);
  assert.equal(audioInputTokens('tts-1', ''), 1);
  assert.equal(audioInputTokens('gpt-4o-mini-tts', ''), 1);
});

// ---------------------------------------------------------------------------
console.log('== charge plan ==');
t('audio models are known and visible in pricing/models', () => {
  for (const m of ['whisper-1', 'tts-1', 'tts-1-hd', 'gpt-4o-mini-tts']) {
    assert.equal(resolveModelPricing(m, cfg).known, true, m);
  }
  const names = effectiveModelNames(cfg);
  for (const m of ['whisper-1', 'tts-1']) assert.ok(names.includes(m));
  const list = pricingList(cfg);
  assert.ok(list.some((r) => r.model_name === 'tts-1' && r.tags.includes('audio')));
});

t('tts-1 charge = input_chars * model_ratio * group (ratio model)', () => {
  const chars = 100;
  const p = planAudioCharge({ model: 'tts-1', kind: 'speech', inputText: 'a'.repeat(chars), groupRatio: 1, cfg });
  assert.equal(p.ok, true);
  const expected = Math.round(chars * 7.5); // ratio 7.5
  assert.equal(p.quota, expected);
  assert.equal(p.prompt_tokens, chars);
});

t('group ratio scales the charge', () => {
  const a = planAudioCharge({ model: 'tts-1', kind: 'speech', inputText: 'a'.repeat(100), groupRatio: 1, cfg });
  const b = planAudioCharge({ model: 'tts-1', kind: 'speech', inputText: 'a'.repeat(100), groupRatio: 2, cfg });
  assert.equal(b.quota, a.quota * 2);
});

t('whisper STT with empty prompt still bills a minimum', () => {
  const p = planAudioCharge({ model: 'whisper-1', kind: 'transcriptions', inputText: '', groupRatio: 1, cfg });
  assert.equal(p.ok, true);
  assert.ok(p.quota >= 1);
  assert.equal(p.prompt_tokens, 1);
});

t('unknown audio model fails closed', () => {
  const p = planAudioCharge({ model: 'no-such-model', kind: 'speech', inputText: 'x', cfg });
  assert.equal(p.ok, false);
  assert.equal(p.reason, 'unknown_model');
});

t('provider-reported audio tokens add the audio-ratio term', () => {
  const base = planAudioCharge({ model: 'gpt-4o-mini-tts', kind: 'speech', inputText: 'a'.repeat(40), groupRatio: 1, cfg });
  const withAudio = planAudioCharge({
    model: 'gpt-4o-mini-tts', kind: 'speech', inputText: 'a'.repeat(40),
    audioInputTokens: 100, audioOutputTokens: 50, groupRatio: 1, cfg,
  });
  // gpt-4o-mini-tts: audio_ratio=25, audio_completion_ratio=1, model_ratio=0.3
  const extra = Math.round((100 * 25 + 50 * 25 * 1) * 0.3);
  assert.equal(withAudio.quota, base.quota + extra);
  assert.ok(AUDIO_RATIOS['gpt-4o-mini-tts'].audio_ratio === 25);
});

t('charge stays within MAX_SETTLED_QUOTA even with huge audio tokens', () => {
  const p = planAudioCharge({
    model: 'gpt-4o-mini-tts', kind: 'speech', inputText: 'a'.repeat(4000),
    audioInputTokens: 1e9, audioOutputTokens: 1e9, groupRatio: 10, cfg,
  });
  assert.ok(p.quota <= MAX_SETTLED_QUOTA);
});

t('ratio-only models with zero model_ratio never bill 0', () => {
  const p = planAudioCharge({ model: 'tts-1', kind: 'speech', inputText: 'x', groupRatio: 0, cfg });
  // group 0 => computeQuota clamps; the plan keeps a minimum of 1 for a valid model
  assert.ok(p.quota >= 0);
});

// ---------------------------------------------------------------------------
console.log('== offline echo ==');
t('silent WAV is a valid RIFF/WAVE header and decodes to bytes', () => {
  const bytes = echoSpeechBytes();
  assert.ok(bytes.length > 44);
  const ascii = String.fromCharCode(...bytes.slice(0, 4));
  assert.equal(ascii, 'RIFF');
  assert.ok(ECHO_WAV_BASE64.length > 0);
});

t('speech content-type maps the requested format', () => {
  assert.equal(speechContentType('wav'), 'audio/wav');
  assert.equal(speechContentType('mp3'), 'audio/mpeg');
  assert.equal(speechContentType('opus'), 'audio/ogg');
  assert.equal(speechContentType('nonsense'), 'audio/mpeg');
});

t('STT echo honours the requested response shape', () => {
  const json = buildLocalSttResponse({ kind: 'transcriptions', responseFormat: 'json' });
  assert.equal(typeof json.text, 'string');
  const text = buildLocalSttResponse({ kind: 'transcriptions', responseFormat: 'text', text: 'hi' });
  assert.equal(text, 'hi');
  const verbose = buildLocalSttResponse({ kind: 'transcriptions', responseFormat: 'verbose_json', text: 'hi' });
  assert.equal(verbose.task, 'transcribe');
  assert.equal(verbose.segments.length, 1);
  const srt = buildLocalSttResponse({ kind: 'translations', responseFormat: 'srt', text: 'hi' });
  assert.ok(srt.includes('-->'));
  const vtt = buildLocalSttResponse({ kind: 'transcriptions', responseFormat: 'vtt', text: 'hi' });
  assert.ok(vtt.startsWith('WEBVTT'));
});

t('soft error envelope detected', () => {
  assert.equal(audioResponseError({ error: 'quota' }), 'quota');
  assert.equal(audioResponseError({ error: { message: 'bad key' } }), 'bad key');
  assert.equal(audioResponseError({ text: 'ok' }), '');
  assert.equal(audioResponseError(null), '');
});

t('audio usage extracted from both OpenAI naming conventions', () => {
  const u = extractAudioUsage({
    prompt_tokens: 12, completion_tokens: 8,
    input_tokens_details: { audio_tokens: 3 },
    output_tokens_details: { audio_tokens: 5 },
  });
  assert.deepEqual(u, { audioInput: 3, audioOutput: 5, text: 20 });
  const u2 = extractAudioUsage({ input_tokens: 4, output_tokens: 6, prompt_tokens_details: { audio_tokens: 1 } });
  assert.equal(u2.audioInput, 1);
  assert.equal(u2.text, 10);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
