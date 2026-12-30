// newapi · model catalog & pricing (baseline defaults)
// Iteration 18: values now match upstream new-api's effective ratio settings.
//
// Billing units (upstream setting/ratio_setting/model_ratio.go):
//   1 model_ratio unit = $2 / 1M input tokens
//   completion_price = input_price * completion_ratio
//   cached input     = input_price * cache_ratio
//   cache write      = input_price * create_cache_ratio
// With QUOTA_PER_DOLLAR=500000 one ratio unit therefore settles as
// `tokens * model_ratio` quota. The dashboard displays USD/1M as `ratio * 2`.

export const VENDORS = [
  { id: 1, name: 'OpenAI' },
  { id: 2, name: 'Anthropic' },
  { id: 3, name: 'Google' },
  { id: 4, name: 'DeepSeek' },
  { id: 5, name: 'Zhipu' },
  { id: 6, name: 'Alibaba' },
  { id: 7, name: 'xAI' },
  { id: 8, name: 'Meta' },
  { id: 9, name: 'Mistral AI' },
  // Iteration 29: Black Forest Labs (FLUX image models).
  { id: 10, name: 'Black Forest Labs' },
  // Iteration 31: rerank providers (upstream relayFormatRerank channels).
  { id: 11, name: 'Jina AI' },
  { id: 12, name: 'BAAI' },
];

// completion_ratio is output/input price multiple (upstream semantics), not an
// absolute USD/1M value. cache defaults follow upstream cache_ratio.go.
const P = (model_name, vendor_id, model_ratio, completion_ratio, cache_ratio, create_cache_ratio, description, tags) => ({
  model_name, vendor_id, quota_type: 0, model_ratio, completion_ratio,
  cache_ratio, create_cache_ratio, model_price: 0, description, tags, icon: '',
});

// Iteration 29: image models are billed per image (quota_type=1); the default
// prices live in model_pricing.DEFAULT_MODEL_PRICES, mirroring upstream
// setting/ratio_setting/model_ratio.go `defaultModelPrice`. model_ratio stays 0
// because these models have no token price, so a ratio-only fallback can never
// silently bill an image request by prompt tokens.
const PM = (model_name, vendor_id, description, tags) => ({
  model_name, vendor_id, quota_type: 1, model_ratio: 0, completion_ratio: 1,
  cache_ratio: 1, create_cache_ratio: 1.25, model_price: 0, description, tags, icon: '',
});

export const PRICING = [
  P('gpt-4o', 1, 1.25, 4, 0.5, 1.25, 'OpenAI GPT-4o', ['chat', 'vision']),
  P('gpt-4o-mini', 1, 0.075, 4, 0.5, 1.25, 'OpenAI GPT-4o mini', ['chat', 'cheap']),
  // Iteration 33: legacy text-completion models served by /v1/completions.
  // Ratios mirror upstream setting/ratio_setting/model_ratio.go.
  P('gpt-3.5-turbo-instruct', 1, 0.75, 1, 1, 1.25, 'OpenAI GPT-3.5 Turbo Instruct', ['completion']),
  P('davinci', 1, 10, 1, 1, 1.25, 'OpenAI Davinci', ['completion']),
  P('text-curie-001', 1, 1, 1, 1, 1.25, 'OpenAI Text Curie 001', ['completion']),
  P('text-babbage-001', 1, 0.25, 1, 1, 1.25, 'OpenAI Text Babbage 001', ['completion']),
  // Iteration 35: moderation models served by /v1/moderations. Ratios mirror
  // upstream setting/ratio_setting/model_ratio.go (text-moderation-* = 0.1);
  // omni-* has no explicit ratio upstream so it falls back to the same value.
  // Prompt-token billing, completion_ratio 1 (no output tokens).
  P('text-moderation-stable', 1, 0.1, 1, 1, 1.25, 'OpenAI Text Moderation Stable', ['moderation']),
  P('text-moderation-latest', 1, 0.1, 1, 1, 1.25, 'OpenAI Text Moderation Latest', ['moderation']),
  P('omni-moderation-latest', 1, 0.1, 1, 1, 1.25, 'OpenAI Omni Moderation Latest', ['moderation']),
  P('omni-moderation-2024-09-26', 1, 0.1, 1, 1, 1.25, 'OpenAI Omni Moderation 2024-09-26', ['moderation']),
  P('text-embedding-3-small', 1, 0.01, 1, 1, 1.25, 'OpenAI Text Embedding 3 Small', ['embedding', 'cheap']),
  P('text-embedding-3-large', 1, 0.065, 1, 1, 1.25, 'OpenAI Text Embedding 3 Large', ['embedding']),
  P('text-embedding-ada-002', 1, 0.05, 1, 1, 1.25, 'OpenAI Text Embedding Ada 002', ['embedding']),
  P('gpt-4.1', 1, 1.0, 2, 0.25, 1.25, 'OpenAI GPT-4.1', ['chat', 'long-context']),
  P('o3-mini', 1, 0.55, 4, 0.5, 1.25, 'OpenAI o3-mini', ['reasoning']),
  P('claude-sonnet-4-20250514', 2, 1.5, 5, 0.1, 1.25, 'Anthropic Claude Sonnet 4', ['chat', 'long-context']),
  P('claude-3-5-haiku-20241022', 2, 0.5, 5, 0.1, 1.25, 'Anthropic Claude 3.5 Haiku', ['chat', 'cheap']),
  P('gemini-2.5-pro', 3, 0.625, 8, 1, 1.25, 'Google Gemini 2.5 Pro', ['chat', 'reasoning']),
  P('gemini-2.5-flash', 3, 0.15, 8.333333, 1, 1.25, 'Google Gemini 2.5 Flash', ['chat', 'cheap']),
  P('text-embedding-004', 3, 0.001, 1, 1, 1.25, 'Google Text Embedding 004', ['embedding']),
  P('gemini-embedding-001', 3, 0.075, 1, 1, 1.25, 'Google Gemini Embedding 001', ['embedding']),
  P('deepseek-chat', 4, 0.135, 1, 0.25, 1.25, 'DeepSeek V3 Chat', ['chat', 'cheap']),
  P('deepseek-reasoner', 4, 0.275, 1, 0.25, 1.25, 'DeepSeek R1', ['reasoning']),
  P('glm-4.6', 5, 0.3, 1, 1, 1.25, 'Zhipu GLM-4.6', ['chat']),
  P('qwen-plus', 6, 10, 1, 1, 1.25, 'Alibaba Qwen Plus', ['chat']),
  P('text-embedding-v1', 6, 0.05, 1, 1, 1.25, 'Alibaba Text Embedding V1', ['embedding']),
  P('grok-3', 7, 1.5, 1, 1, 1.25, 'xAI Grok 3', ['chat']),
  P('llama-3.3-70b', 8, 0.2, 1, 1, 1.25, 'Meta Llama 3.3 70B', ['chat']),
  P('mistral-large', 9, 1.0, 3, 1, 1.25, 'Mistral Large', ['chat']),
  PM('dall-e-3', 1, 'OpenAI DALL·E 3', ['image']),
  PM('imagen-3.0-generate-002', 3, 'Google Imagen 3', ['image']),
  PM('black-forest-labs/flux-1.1-pro', 10, 'FLUX 1.1 Pro', ['image']),
  // Iteration 30: audio models (upstream setting/ratio_setting/model_ratio.go).
  // model_ratio folds the *text* input rate: whisper-1=15 ($0.03/1k input
  // tokens), tts-1=7.5 / tts-1-hd=15 (per 1k characters of TTS input). The
  // audio output ratio (audioRatio/audioCompletionRatio) is kept separately so
  // src/audio.js can charge provider-reported audio tokens when present.
  P('whisper-1', 1, 15, 1, 1, 1.25, 'OpenAI Whisper 1 (STT)', ['audio', 'stt']),
  P('tts-1', 1, 7.5, 1, 1, 1.25, 'OpenAI TTS 1', ['audio', 'tts']),
  P('tts-1-hd', 1, 15, 1, 1, 1.25, 'OpenAI TTS 1 HD', ['audio', 'tts']),
  P('gpt-4o-mini-tts', 1, 0.3, 1, 1, 1.25, 'OpenAI GPT-4o mini TTS', ['audio', 'tts']),
  // Iteration 31: rerank models (upstream relayFormatRerank / Jina-compatible).
  // Rerank is prompt-token-only billed (query + documents), completion_ratio is
  // irrelevant. Ratios mirror upstream channels: jina-reranker and gte-rerank
  // are near-free; bge-reranker-v2-m3 stays a low token price.
  P('jina-reranker-v2-base-multilingual', 11, 0.02, 1, 1, 1.25, 'Jina Reranker v2 Base Multilingual', ['rerank']),
  P('jina-reranker-m0', 11, 0.02, 1, 1, 1.25, 'Jina Reranker m0', ['rerank']),
  P('gte-rerank-v2', 6, 0.02, 1, 1, 1.25, 'Alibaba GTE Rerank v2', ['rerank']),
  P('bge-reranker-v2-m3', 12, 0.02, 1, 1, 1.25, 'BAAI bge-reranker-v2-m3', ['rerank']),
];

// Audio output token ratios (upstream defaultAudioRatio / defaultAudioCompletionRatio).
// Stored on the catalog entry rather than the D1 pricing maps because upstream
// keeps them in a separate hard-coded map (GetAudioRatio / GetAudioCompletionRatio),
// not in ModelRatio. src/audio.js reads these for the audio-token term.
export const AUDIO_RATIOS = Object.freeze({
  'whisper-1': { audio_ratio: 0, audio_completion_ratio: 0 },
  'tts-1': { audio_ratio: 0, audio_completion_ratio: 0 },
  'tts-1-hd': { audio_ratio: 0, audio_completion_ratio: 0 },
  'gpt-4o-mini-tts': { audio_ratio: 25, audio_completion_ratio: 1 },
});
// Attach the ratios onto PRICING entries so resolveModelPricing().catalog carries them.
for (const p of PRICING) {
  const a = AUDIO_RATIOS[p.model_name];
  if (a) { p.audio_ratio = a.audio_ratio; p.audio_completion_ratio = a.audio_completion_ratio; }
}

export function modelNames() {
  return PRICING.map((p) => p.model_name);
}
export function findPricing(name) {
  return PRICING.find((p) => p.model_name === name) || null;
}
