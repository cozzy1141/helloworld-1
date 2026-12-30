// P1-5：前端渠道类型表 ↔ 后端渠道类型清单的一致性锁。
//
//   node tests/test_channel_type_frontend_lock.mjs
//
// 背景：public/js/admin-logic.js 的 CHANNEL_TYPES 是静态表（浏览器经典脚本，
// 不能 import src/ 的 ESM），历史上漏标 12 个已有原生适配器的类型为
// unsupported（reports/newapi-gap-frontend-backend-20261214.md §4）。本测试
// 以 src/ 为准，逐型核对 support 标记、默认 Base URL、密钥格式与渠道设置
// 必填项，后端再变而前端没跟就会失败。
//
// 后端事实来源：
//   * src/channel_types.js        OPENAI_INCOMPATIBLE_CHANNEL_TYPES / isOpenAICompatibleChannelType
//   * src/channel_adapter.js      1/14/24 三个内置协议适配器
//   * src/channels/native_adapters.js NATIVE_ADAPTERS（3/4/15/17/18/23/33/34/37/39/44/46/47/49）
//   * src/channel_registry_vertex.js / channel_registry_gap008.js（41 / 58）
//   * src/channel_ops_gap026.js   CHANNEL_BASE_URLS（GET /api/channel/default_base_urls）
//   * 各 src/channels/*.js 的 *Credentials / parse*Key 解析器（密钥格式）
//   * src/index.js                生产解析链（GAP-005/006/007/008 包装器）
//   * src/relay/mjproxy.js         MJ_CHANNEL_TYPES（2/5 走 /mj 端点，不进聊天选路）
//
// 本文件不只比对「适配器对象是否存在」，还比对「生产解析链能不能真的选到它」：
// 历史上 12 型（3/4/15/18/23/33/34/37/39/41/46/49）就属于对象存在但前端标
// unsupported 的一类，而反方向的漂移（对象存在、注册表没注册、relay 选不到）
// 同样会让管理员看到假的 native，因此两侧一起锁。
import assert from 'node:assert/strict';

import {
  CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI,
  OPENAI_INCOMPATIBLE_CHANNEL_TYPES, isOpenAICompatibleChannelType,
} from '../src/channel_types.js';
import { NATIVE_ADAPTERS } from '../src/channels/native_adapters.js';
import { NATIVE_CHANNEL_TYPES } from '../src/channels/registry.js';
import {
  GAP007_CHANNEL_TYPES, GAP007_VIDEO_TASK_CHANNEL_TYPES,
} from '../src/channels/gap007_registry.js';
import { MJ_CHANNEL_TYPES } from '../src/relay/mjproxy.js';
import {
  adapterForChannelType as productionAdapterForChannelType,
  adapterForRelay as productionAdapterForRelay,
} from '../src/index.js';
import {
  REGISTRY as ADVANCEDCUSTOM_REGISTRY, CHANNEL_TYPE_ADVANCEDCUSTOM,
} from '../src/channel_registry_gap008.js';
import { CHANNEL_BASE_URLS } from '../src/channel_ops_gap026.js';
import { normalizeChannelExtras } from '../src/channel_gap025.js';
import { baiduCredentials } from '../src/channels/baidu.js';
import { baiduV2Credentials } from '../src/channels/baidu_v2.js';
import { tencentCredentials } from '../src/channels/tencent.js';
import { xunfeiCredentials } from '../src/channels/xunfei.js';
import { parseAwsKey } from '../src/channels/bedrock.js';
import { parseVertexKey } from '../src/channels/vertex.js';
import { cloudflareAccountId, cloudflareAuthHeaders, CLOUDFLARE_DEFAULT_BASE_URL } from '../src/channels/cloudflare.js';
import { cozeBotId, cozeAuthHeaders, COZE_DEFAULT_BASE_URL } from '../src/channels/coze.js';
import { ollamaAuthHeaders } from '../src/channels/ollama.js';
import { xinferenceAuthHeaders, XINFERENCE_DEFAULT_BASE_URL } from '../src/channels/xinference.js';
import { cohereAuthHeaders, COHERE_DEFAULT_BASE_URL } from '../src/channels/cohere.js';
import { azureResourceRoot, AZURE_DEFAULT_API_VERSION } from '../src/channels/azure.js';
import { ALI_DEFAULT_BASE_URL } from '../src/channels/ali.js';
import { BAIDU_DEFAULT_BASE_URL } from '../src/channels/baidu.js';
import { BAIDU_V2_DEFAULT_BASE_URL } from '../src/channels/baidu_v2.js';
import { DIFY_DEFAULT_BASE_URL } from '../src/channels/dify.js';
import { MOKAAI_DEFAULT_BASE_URL } from '../src/channels/mokaai.js';
import { TENCENT_DEFAULT_BASE_URL } from '../src/channels/tencent.js';

await import('../public/js/admin-logic.js');
const L = globalThis.AdminLogic;

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// ---------- 后端真相 ----------

const NATIVE = new Set([
  CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI,
  ...Object.keys(NATIVE_ADAPTERS).map(Number),
  ...Object.keys(ADVANCEDCUSTOM_REGISTRY).map(Number),
]);
const INCOMPATIBLE = new Set(OPENAI_INCOMPATIBLE_CHANNEL_TYPES);

// 后端对该类型号的选路结论：native > unsupported > compatible。
function backendSupport(id) {
  if (NATIVE.has(id)) return 'native';
  return INCOMPATIBLE.has(id) ? 'unsupported' : 'compatible';
}

const FE = new Map(L.CHANNEL_TYPES.map((entry) => [entry.id, entry]));
const feEntry = (id) => {
  const hit = FE.get(Number(id));
  assert.ok(hit, `前端渠道类型表缺少类型 ${id}`);
  return hit;
};

// ---------- 清单一致性 ----------

t('前端原生类型集合 == 后端原生适配器集合', () => {
  const feNative = [...FE.values()].filter((e) => e.support === 'native').map((e) => e.id).sort((a, b) => a - b);
  assert.deepEqual(feNative, [...NATIVE].sort((a, b) => a - b));
  // 报告点名的 12 个错标必须都在 native 里。
  for (const id of [3, 4, 15, 18, 23, 33, 34, 37, 39, 41, 46, 49]) {
    assert.equal(feEntry(id).support, 'native', `type ${id} must be native`);
    assert.equal(backendSupport(id), 'native', `backend type ${id} must be native`);
  }
  // GAP-005 / GAP-007 / Vertex / AdvancedCustom 注册表都覆盖到。
  for (const id of [...NATIVE_CHANNEL_TYPES, ...GAP007_CHANNEL_TYPES, 41, CHANNEL_TYPE_ADVANCEDCUSTOM]) {
    assert.ok(feEntry(id).support === 'native', `registered adapter type ${id} is not native in the FE table`);
  }
});

t('每个前端条目的 support 与后端逐型一致', () => {
  for (const entry of FE.values()) {
    assert.equal(entry.support, backendSupport(entry.id), `type ${entry.id} support drifted`);
  }
});

t('后端不可按 OpenAI 透传/不可用的类型没有被前端漏表', () => {
  // compatible 之外的结论（native / unsupported）必须显式列在前端表里，
  // 否则下拉框会把它们塞进“其他类型”，管理员看不到真实可用性。
  for (let id = 0; id <= 63; id++) {
    const expected = backendSupport(id);
    if (expected === 'compatible') continue;
    assert.ok(FE.has(id), `type ${id} (${expected}) missing from the FE table`);
  }
});

t('未知类型号两侧都按 OpenAI 兼容处理', () => {
  assert.equal(L.channelTypeSupport(999), 'compatible');
  assert.equal(isOpenAICompatibleChannelType(999), true);
  assert.equal(L.channelTypeConfig(999), null);
});

t('类型号唯一，名称/可选英文名非空', () => {
  const ids = L.CHANNEL_TYPES.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate channel type id');
  for (const entry of L.CHANNEL_TYPES) {
    assert.equal(typeof entry.name, 'string');
    assert.ok(entry.name.trim().length > 0, `type ${entry.id} has no name`);
    if (entry.nameEn !== undefined) assert.ok(entry.nameEn.trim().length > 0);
    assert.ok(['native', 'compatible', 'unsupported'].includes(entry.support));
  }
});

// ---------- 配置字段 ----------

t('原生类型都带 config，且必填项与适配器一致', () => {
  // 只有 Azure / Ollama 拒绝空 base_url；只有 Ollama / Xinference /
  // AdvancedCustom 允许空 key（无鉴权或按 routes 配置）。
  const baseUrlRequired = new Set([3, 4]);
  const keyOptional = new Set([4, 47, 58]);
  for (const id of NATIVE) {
    const cfg = feEntry(id).config;
    assert.ok(cfg && typeof cfg === 'object', `type ${id} has no config metadata`);
    assert.ok(['required', 'optional'].includes(cfg.baseUrl), `type ${id} baseUrl flag`);
    assert.ok(['required', 'optional'].includes(cfg.key), `type ${id} key flag`);
    assert.equal(cfg.baseUrl === 'required', baseUrlRequired.has(id), `type ${id} baseUrl requirement drifted`);
    assert.equal(cfg.key === 'optional', keyOptional.has(id), `type ${id} key requirement drifted`);
  }
  // Azure 允许 api_version 留空（后端有默认值），不该被标成必填设置。
  assert.equal(AZURE_DEFAULT_API_VERSION.length > 0, true);
  assert.equal(azureResourceRoot('https://res.openai.azure.com'), 'https://res.openai.azure.com');
});

t('默认 Base URL 与后端 /api/channel/default_base_urls 或适配器内置值一致', () => {
  const adapterDefaults = {
    15: BAIDU_DEFAULT_BASE_URL,
    17: ALI_DEFAULT_BASE_URL,
    23: TENCENT_DEFAULT_BASE_URL,
    34: COHERE_DEFAULT_BASE_URL,
    37: DIFY_DEFAULT_BASE_URL,
    39: CLOUDFLARE_DEFAULT_BASE_URL,
    44: MOKAAI_DEFAULT_BASE_URL,
    46: BAIDU_V2_DEFAULT_BASE_URL,
    47: XINFERENCE_DEFAULT_BASE_URL,
    49: COZE_DEFAULT_BASE_URL,
  };
  for (const id of NATIVE) {
    const feDefault = L.channelTypeDefaultBaseUrl(id);
    if (adapterDefaults[id]) {
      // 适配器自带默认值时以适配器为准（44/34 与 CHANNEL_BASE_URLS 的历史
      // 取值不同，见结算报告“未覆盖项”）。
      assert.equal(feDefault, adapterDefaults[id], `type ${id} default base URL drifted`);
      continue;
    }
    const tableValue = CHANNEL_BASE_URLS[id] || '';
    assert.ok(feDefault === tableValue || feDefault === '',
      `type ${id} default base URL ${JSON.stringify(feDefault)} not in ${JSON.stringify([tableValue])}`);
  }
});

t('密钥格式提示能被后端解析器接受', () => {
  assert.equal(feEntry(15).config.keyFormat, 'client_id|client_secret');
  assert.equal(baiduCredentials('client_id|client_secret').clientId, 'client_id');

  assert.equal(feEntry(18).config.keyFormat, 'appId|apiSecret|apiKey');
  assert.equal(xunfeiCredentials('appId|apiSecret|apiKey').appId, 'appId');

  assert.equal(feEntry(23).config.keyFormat, 'appId|secretId|secretKey');
  assert.equal(tencentCredentials('123|secretId|secretKey').appId, '123');

  assert.equal(feEntry(33).config.keyFormat, 'AccessKeyId|SecretAccessKey|Region');
  assert.equal(parseAwsKey('AKIAIOSFODNN7EXAMPLE|secret|us-east-1').mode, 'sigv4');

  assert.equal(feEntry(46).config.keyFormat, 'token|appid');
  assert.equal(baiduV2Credentials('token|appid').token, 'token');

  // 41：服务账号 JSON 与 API key 两种模式都要被接受。
  assert.equal(feEntry(41).config.keyFormat, 'service-account JSON | API key');
  assert.equal(parseVertexKey('sk-test').mode, 'api_key');
  assert.equal(parseVertexKey(JSON.stringify({
    client_email: 'sa@project.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY-----',
    project_id: 'project',
  })).mode, 'service_account');

  // 3 / 39 / 49：密钥是纯 token，格式提示保持语言中性。
  for (const id of [3, 39, 49]) assert.ok(feEntry(id).config.keyFormat.trim().length > 0);
});

t('渠道设置必填项与适配器读取的键一致', () => {
  assert.deepEqual(feEntry(39).config.settings, ['account_id']);
  assert.equal(cloudflareAccountId({ account_id: 'acc-1' }), 'acc-1');
  assert.equal('authorization' in cloudflareAuthHeaders({ apiKey: 'token' }), true);

  assert.deepEqual(feEntry(58).config.settings, ['routes']);
  assert.equal(Number(CHANNEL_TYPE_ADVANCEDCUSTOM), 58);

  // bot_id 可省略（回退模型名），所以不进必填设置。
  assert.equal(cozeBotId('bot-model', {}), 'bot-model');
  assert.equal(cozeBotId('m', { bot_id: 'bot-id' }), 'bot-id');
  assert.equal('authorization' in cozeAuthHeaders({ apiKey: 'token' }), true);

  // 允许空 key 的型必须真的能无鉴权发请求。
  assert.equal('authorization' in ollamaAuthHeaders({}), false);
  assert.equal('authorization' in xinferenceAuthHeaders({}), false);
  assert.equal('authorization' in cohereAuthHeaders({ apiKey: 'k' }), true);
});

// ---------- 前端载荷 → 后端校验 ----------

t('settings 只在填写时下发，且后端校验接受', () => {
  const base = { name: 'cf', type: '39', key: 'token', base_url: '', models: '', group: '', priority: '', weight: '', model_mapping: '', remark: '' };

  const empty = L.buildChannelPayload({ ...base, settings: '' }, { editing: false });
  assert.equal(empty.ok, true);
  assert.equal('settings' in empty.value, false, 'empty settings must not be sent');

  const filled = L.buildChannelPayload({ ...base, settings: '{"account_id":"acc-1"}' }, { editing: false });
  assert.equal(filled.ok, true);
  assert.equal(filled.value.settings, '{"account_id":"acc-1"}');
  // 后端 normalizeChannelExtras 必须原样接受前端序列化后的值。
  const backend = normalizeChannelExtras(filled.value, { partial: true });
  assert.equal(backend.error, undefined, backend.error);
  assert.equal(backend.value.settings, '{"account_id":"acc-1"}');

  const objectForm = L.buildChannelPayload({ ...base, settings: { account_id: 'acc-2' } }, { editing: false });
  assert.equal(objectForm.ok, true);
  assert.equal(objectForm.value.settings, '{"account_id":"acc-2"}');

  const bad = L.buildChannelPayload({ ...base, settings: '[1,2]' }, { editing: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.zh.length > 0, true);
  assert.equal(bad.error.en.length > 0, true);

  const broken = L.buildChannelPayload({ ...base, settings: '{oops' }, { editing: false });
  assert.equal(broken.ok, false);

  // 编辑时留空同样不下发，避免把已有渠道设置清空。
  const edit = L.buildChannelPayload({ ...base, settings: '' }, { editing: true });
  assert.equal(edit.ok, true);
  assert.equal('settings' in edit.value, false);
});

t('渠道列表渲染用到的名称/支持标记可解析', () => {
  for (const id of [1, 3, 4, 14, 15, 17, 18, 23, 24, 33, 34, 37, 39, 41, 44, 46, 47, 49, 58]) {
    assert.notEqual(L.channelTypeName(id, 'zh'), `类型 ${id}`);
    assert.notEqual(L.channelTypeName(id, 'en'), `Type ${id}`);
    assert.equal(L.channelTypeSupport(id), 'native');
  }
  assert.equal(L.channelTypeName(33, 'zh'), 'AWS Bedrock');
  assert.equal(L.channelTypeName(39, 'zh'), 'Cloudflare AI');
  assert.equal(L.channelTypeName(46, 'zh'), '百度千帆 V2');
  assert.equal(L.channelTypeName(15, 'en'), 'Baidu ERNIE');
  assert.equal(L.channelTypeName(18, 'en'), 'Xunfei Spark');
  assert.equal(L.channelTypeName(23, 'en'), 'Tencent Hunyuan');
});

// ---------- 生产解析链（src/index.js 包装器）----------

t('前端 native 标记 == 生产解析链能选到适配器（双向）', () => {
  for (const entry of FE.values()) {
    const adapter = productionAdapterForChannelType(entry.id);
    if (entry.support === 'native') {
      assert.ok(adapter, `type ${entry.id} 前端标 native，但 index.js 解析不到适配器`);
      // 1/14/24 是线格式基座（endpoint/authHeaders/buildChatRequest），
      // 其余原生型是 channels/*.js 适配器（prepareRequest/parseChatResponse）。
      const baseWire = ['openai', 'anthropic', 'gemini'].includes(adapter.id);
      const methods = baseWire ? ['endpoint', 'authHeaders', 'buildChatRequest'] : ['prepareRequest'];
      for (const m of methods) {
        assert.equal(typeof adapter[m], 'function', `type ${entry.id} 适配器缺少 ${m}`);
      }
      // 适配器自称 OpenAI 线格式时，OpenAI 流量必须真的能选到它（无转换器也能直连）。
      if (adapter.protocol === 'openai') {
        assert.ok(productionAdapterForRelay('openai', entry.id),
          `type ${entry.id} native 适配器对 OpenAI 流量不可选`);
      }
      continue;
    }
    if (entry.support === 'unsupported') {
      assert.equal(adapter, null, `type ${entry.id} 前端标 unsupported，但 index.js 仍解析出适配器 ${adapter?.id}`);
      assert.equal(productionAdapterForRelay('openai', entry.id), null,
        `type ${entry.id} 前端标 unsupported，但 OpenAI 流量仍可选路`);
      continue;
    }
    // compatible：只能落到 OpenAI 透传适配器，不能偷偷变成原生。
    assert.equal(adapter?.id, 'openai', `type ${entry.id} 前端标 compatible，后端却是 ${adapter?.id}`);
    assert.equal(productionAdapterForRelay('openai', entry.id)?.id, 'openai');
  }
});

t('报告点名的 12 型逐型经生产解析链复核', () => {
  // 报告 §4 的错标清单；修复后每一型都必须是 native 且 relay 可选。
  const reported = [3, 4, 15, 18, 23, 33, 34, 37, 39, 41, 46, 49];
  for (const id of reported) {
    const entry = feEntry(id);
    assert.equal(entry.support, 'native', `type ${id} 不是 native`);
    const adapter = productionAdapterForChannelType(id);
    assert.ok(adapter, `type ${id} 生产解析链解析不到适配器`);
    assert.equal(adapter.protocol, 'openai', `type ${id} 适配器线格式应为 OpenAI`);
    assert.equal(productionAdapterForRelay('openai', id)?.id, adapter.id,
      `type ${id} OpenAI relay 选到的适配器与 channelType 解析不一致`);
    assert.ok(entry.config, `type ${id} 缺少表单必填项元数据`);
  }
});

t('unsupported 的 MJ / 视频任务类型：聊天不可用但各有自己的端点', () => {
  // 2/5 只在 /mj 端点被选中（src/relay/mjproxy.js selectChannel），不进 OpenAI 聊天选路。
  assert.deepEqual([...MJ_CHANNEL_TYPES], [2, 5]);
  for (const id of MJ_CHANNEL_TYPES) {
    assert.equal(feEntry(id).support, 'unsupported', `type ${id} 不应进聊天下拉的可用组`);
    assert.equal(productionAdapterForChannelType(id), null);
    assert.equal(productionAdapterForRelay('openai', id), null);
  }
  // 50/51/52/54/55/56 由任务插件路由选中（GAP-007 视频/任务类型）。
  assert.deepEqual([...GAP007_VIDEO_TASK_CHANNEL_TYPES], [50, 51, 52, 54, 55, 56]);
  for (const id of GAP007_VIDEO_TASK_CHANNEL_TYPES) {
    assert.equal(feEntry(id).support, 'unsupported', `type ${id} 不应进聊天下拉的可用组`);
    assert.equal(productionAdapterForChannelType(id), null);
  }
  // 36/57/61：既无聊天适配器也无视频任务选路，标 unsupported 是事实而非遗漏。
  for (const id of [36, 57, 61]) {
    assert.equal(feEntry(id).support, 'unsupported');
    assert.equal(productionAdapterForChannelType(id), null);
    assert.equal(isOpenAICompatibleChannelType(id), false, `type ${id} 不该被当成 OpenAI 透传`);
  }
});

t('11 PaLM / 38 Jina：有基础 URL 但无聊天适配器，保持 unsupported', () => {
  for (const id of [11, 38]) {
    assert.equal(feEntry(id).support, 'unsupported');
    assert.equal(productionAdapterForChannelType(id), null);
    assert.equal(isOpenAICompatibleChannelType(id), false);
  }
  // 38 的 base URL 在后端表里存在（重排/兼容面用），不代表聊天已适配。
  assert.equal(CHANNEL_BASE_URLS[38], 'https://api.jina.ai');
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
