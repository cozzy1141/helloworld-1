// channel_types.js — protocol/channel-type matrix for this Worker.
//
// Upstream new-api selects an Adaptor by channel type and converts the request
// into that provider's wire format (relay/channel/adapter.go). The Cloudflare
// build has no adaptor layer yet, so it must only route a request to a channel
// that already speaks the same wire protocol. Keeping the matrix in one pure
// module makes the restriction testable and prevents the historical bug where
// an OpenAI chat request was sent to an Anthropic channel.
//
// Channel type ids mirror upstream constant/channel.go.

// Wire protocol names live here (not in channel_adapter.js) so provider
// modules can import them without creating a module cycle with the adapter
// resolution chain.
export const WIRE_OPENAI = 'openai';
export const WIRE_ANTHROPIC = 'anthropic';
export const WIRE_GEMINI = 'gemini';
export const KNOWN_WIRES = Object.freeze([WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI]);

// Converter registry lives here so protocol_convert.js can register into it
// without importing channel_adapter.js (which now statically imports the
// GAP-005 registry and would otherwise form an ESM initialization cycle).
export const CONVERTERS = new Map();
export function registerConverter(fromProtocol, toProtocol, converter) {
  const from = String(fromProtocol || '').toLowerCase();
  const to = String(toProtocol || '').toLowerCase();
  if (!KNOWN_WIRES.includes(from) || !KNOWN_WIRES.includes(to)) {
    throw new Error(`unknown protocol for conversion: ${from}->${to}`);
  }
  if (from === to) throw new Error('identity conversion is not allowed');
  if (!converter || typeof converter !== 'object') throw new Error('converter must be an object');
  CONVERTERS.set(`${from}->${to}`, converter);
}

export const CHANNEL_TYPE_OPENAI = 1;
export const CHANNEL_TYPE_ANTHROPIC = 14;
export const CHANNEL_TYPE_GEMINI = 24;
export const CHANNEL_TYPE_DEEPSEEK = 43;
// GAP-006: Vertex AI is OpenAI-shaped at the relay boundary and owns the
// channel_adapter.js facade installed by channel_registry_vertex.js.
export const CHANNEL_TYPE_VERTEX = 41;

// Types whose native wire format is NOT OpenAI-compatible. Until the adaptor
// layer converts requests, OpenAI-shaped endpoints must exclude these.
//
// Notes:
//   * 16/17/25/26/27/31/35/40/42/43/44/45/47/48/53/59/60/62/63 are left out:
//     these providers expose an OpenAI-compatible endpoint that this build can
//     proxy as-is.
//   * 34 (Cohere) and 38 (Jina) are native; rerank has its own selection rule.
export const OPENAI_INCOMPATIBLE_CHANNEL_TYPES = Object.freeze([
  2,  // Midjourney
  3,  // Azure OpenAI (deployment path + api-key)
  4,  // Ollama native
  5,  // MidjourneyPlus
  11, // PaLM
  14, // Anthropic
  15, // Baidu
  18, // Xunfei
  23, // Tencent
  24, // Gemini
  33, // AWS Bedrock
  34, // Cohere
  36, // Suno
  37, // Dify
  38, // Jina
  39, // Cloudflare
  41, // Vertex AI
  46, // BaiduV2
  49, // Coze
  50, // Kling
  51, // Jimeng
  52, // Vidu
  54, // DoubaoVideo
  55, // Sora
  56, // Replicate
  57, // Codex
  58, // AdvancedCustom
  61, // TaskPlugin
]);

export function isOpenAICompatibleChannelType(type) {
  // Number(null) === 0, which would otherwise look like a valid channel type.
  if (type === null || type === undefined || type === '') return false;
  const t = Number(type);
  return Number.isInteger(t) && t >= 0 && !OPENAI_INCOMPATIBLE_CHANNEL_TYPES.includes(t);
}

// Declared endpoint sets per channel type — pure metadata, mirroring upstream
// `common/endpoint_type.go` (GetEndpointTypesByChannelType).
//
// Upstream commit `51a1ceeaec` added the DeepSeek case (present in `04dfcbb`,
// absent from the pinned `185e1e5`): DeepSeek channels declare OpenAI,
// OpenAI-Responses and Anthropic endpoints. The order is significant — the
// first entry is the default a channel probe uses when the caller does not
// pass an explicit `endpoint_type`.
//
// This table changes NO routing, billing or error shape: it only answers "which
// endpoints may this channel type speak?" for the channel test surface (and,
// later, the console). Types not listed here declare nothing (empty set).
export const ENDPOINT_TYPES_BY_CHANNEL_TYPE = Object.freeze({
  [CHANNEL_TYPE_DEEPSEEK]: Object.freeze(['openai', 'responses', 'anthropic']),
});

// Upstream endpoint ids are lowercase wire names, not the UI labels.
// Unknown / malformed types yield an empty array (no invented endpoints).
export function endpointTypesForChannelType(type) {
  // Number(null) === 0 and Number('') === 0, which would otherwise look like a
  // valid channel type; reject the empty forms explicitly (same rule as
  // isOpenAICompatibleChannelType).
  if (type === null || type === undefined || type === '') return [];
  const t = Number(type);
  if (!Number.isInteger(t)) return [];
  const declared = ENDPOINT_TYPES_BY_CHANNEL_TYPE[t];
  return declared ? [...declared] : [];
}

// First declared endpoint = the probe default for that channel type. Returns
// '' when the type declares nothing, so callers keep their legacy default.
export function defaultEndpointTypeForChannelType(type) {
  return endpointTypesForChannelType(type)[0] || '';
}

// Return the `selectChannel` options for a relay protocol.
//
//   openai     → any type that already speaks the OpenAI wire format
//   anthropic  → only native Anthropic channels (type 14)
//   gemini     → only native Gemini channels (type 24)
//   engines    → OpenAI-compatible plus native Gemini (embedding conversion)
//   rerank     → keep the legacy broad selection; the rerank body is already
//                Jina/Cohere-shaped, and excluding Gemini is enough
export function channelSelectOptions(protocol) {
  switch (String(protocol || '')) {
    case 'openai':
      return { excludeTypes: [...OPENAI_INCOMPATIBLE_CHANNEL_TYPES] };
    case 'anthropic':
      return { types: [CHANNEL_TYPE_ANTHROPIC] };
    case 'gemini':
      return { types: [CHANNEL_TYPE_GEMINI] };
    case 'engines':
      return {
        excludeTypes: OPENAI_INCOMPATIBLE_CHANNEL_TYPES.filter((t) => t !== CHANNEL_TYPE_GEMINI),
      };
    case 'rerank':
      return { excludeTypes: [CHANNEL_TYPE_GEMINI] };
    default:
      return {};
  }
}

// Ordered selection plans for a relay protocol: the first entry is the
// channel's native wire format and always wins; later entries are
// cross-protocol fallbacks served through protocol_convert.js.
//
// Fallbacks require `requireExplicitModel`: a catch-all channel with an empty
// `models` list must not silently become every protocol's upstream (that was
// the historical "wrong wire format" bug in reverse).
//
// Kept separate from channelSelectOptions so the legacy, native-only contract
// (and its unit test) is unchanged for callers that do not opt into conversion.
export function channelSelectPlan(protocol) {
  switch (String(protocol || '')) {
    case 'openai':
      return {
        native: channelSelectOptions('openai'),
        fallback: [
          { types: [CHANNEL_TYPE_ANTHROPIC], requireExplicitModel: true },
          { types: [CHANNEL_TYPE_GEMINI], requireExplicitModel: true },
        ],
      };
    case 'anthropic':
      return {
        native: channelSelectOptions('anthropic'),
        fallback: [
          {
            excludeTypes: [...OPENAI_INCOMPATIBLE_CHANNEL_TYPES],
            requireExplicitModel: true,
          },
          { types: [CHANNEL_TYPE_GEMINI], requireExplicitModel: true },
        ],
      };
    case 'gemini':
      return {
        native: channelSelectOptions('gemini'),
        fallback: [
          {
            excludeTypes: [...OPENAI_INCOMPATIBLE_CHANNEL_TYPES],
            requireExplicitModel: true,
          },
          { types: [CHANNEL_TYPE_ANTHROPIC], requireExplicitModel: true },
        ],
      };
    case 'responses':
      return {
        native: channelSelectOptions('openai'),
        fallback: [
          { types: [CHANNEL_TYPE_ANTHROPIC], requireExplicitModel: true },
          { types: [CHANNEL_TYPE_GEMINI], requireExplicitModel: true },
        ],
      };
    default:
      return { native: channelSelectOptions(protocol), fallback: [] };
  }
}
