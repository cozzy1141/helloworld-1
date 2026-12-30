// newapi · GAP-033: bundled vendor task plugins
//
// The eight vendor plugins the gap report (§6, row #33) found missing next to
// upstream's `plugins/tasks/` tree. Each one is a plain plugin object for the
// existing engine (src/tasks/service.js) and adds no new core contract: the
// optional `parseSubmit` / `parsePoll` / `pollRequest` / async `buildSubmit`
// hooks are additive and ignored by the three pre-existing plugins.
//
// `TASK_PLUGIN_CATALOG` is the operator-facing table (admin configuration and
// tests): plugin key -> channel type, models, actions, price unit. It is data
// only; no secrets, no network.

import { ALIBABA_TASK_PLUGIN, ALIBABA_PLUGIN_KEY, ALIBABA_CHANNEL_TYPE, ALIBABA_MODELS, ALIBABA_ACTIONS } from './alibaba.js';
import { DOUBAO_TASK_PLUGIN, DOUBAO_PLUGIN_KEY, DOUBAO_CHANNEL_TYPE, DOUBAO_MODELS, DOUBAO_ACTIONS } from './doubao.js';
import { HAILUO_TASK_PLUGIN, HAILUO_PLUGIN_KEY, HAILUO_CHANNEL_TYPE, HAILUO_MODELS, HAILUO_ACTIONS } from './hailuo.js';
import { JIMENG_TASK_PLUGIN, JIMENG_PLUGIN_KEY, JIMENG_CHANNEL_TYPE, JIMENG_MODELS, JIMENG_ACTIONS } from './jimeng.js';
import { KLING_TASK_PLUGIN, KLING_PLUGIN_KEY, KLING_CHANNEL_TYPE, KLING_MODELS, KLING_ACTIONS } from './kling.js';
import { SUNOAPI_TASK_PLUGIN, SUNOAPI_PLUGIN_KEY, SUNOAPI_CHANNEL_TYPE, SUNOAPI_MODELS, SUNOAPI_ACTIONS } from './sunoapi.js';
import { VIDU_TASK_PLUGIN, VIDU_PLUGIN_KEY, VIDU_CHANNEL_TYPE, VIDU_MODELS, VIDU_ACTIONS } from './vidu.js';
import { XAI_TASK_PLUGIN, XAI_PLUGIN_KEY, XAI_CHANNEL_TYPE, XAI_MODELS, XAI_ACTIONS } from './xai.js';

export const VENDOR_TASK_PLUGINS = Object.freeze([
  ALIBABA_TASK_PLUGIN,
  DOUBAO_TASK_PLUGIN,
  HAILUO_TASK_PLUGIN,
  JIMENG_TASK_PLUGIN,
  KLING_TASK_PLUGIN,
  SUNOAPI_TASK_PLUGIN,
  VIDU_TASK_PLUGIN,
  XAI_TASK_PLUGIN,
]);

export const VENDOR_ALIASES = Object.freeze({
  ali: ALIBABA_PLUGIN_KEY,
  dashscope: ALIBABA_PLUGIN_KEY,
  wan: ALIBABA_PLUGIN_KEY,
  seedance: DOUBAO_PLUGIN_KEY,
  ark: DOUBAO_PLUGIN_KEY,
  minimax: HAILUO_PLUGIN_KEY,
  'minimax-hailuo': HAILUO_PLUGIN_KEY,
  jimeng: JIMENG_PLUGIN_KEY,
  dreamina: JIMENG_PLUGIN_KEY,
  kling: KLING_PLUGIN_KEY,
  kuaishou: KLING_PLUGIN_KEY,
  suno: SUNOAPI_PLUGIN_KEY,
  'suno-api': SUNOAPI_PLUGIN_KEY,
  vidu: VIDU_PLUGIN_KEY,
  shengshu: VIDU_PLUGIN_KEY,
  xai: XAI_PLUGIN_KEY,
  grok: XAI_PLUGIN_KEY,
});

// Operator-facing catalog: what a channel of each type can serve and how the
// plugin bills. Kept next to the plugins so `/v1/tasks` 404 messages and the
// report evidence come from the same source.
export const TASK_PLUGIN_CATALOG = Object.freeze([
  {
    key: ALIBABA_PLUGIN_KEY, label: '阿里云百炼 DashScope（Wan）',
    channel_type: ALIBABA_CHANNEL_TYPE, models: ALIBABA_MODELS, actions: ALIBABA_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /api/v1/services/aigc/video-generation/video-synthesis',
  },
  {
    key: DOUBAO_PLUGIN_KEY, label: '火山方舟 Doubao Seedance',
    channel_type: DOUBAO_CHANNEL_TYPE, models: DOUBAO_MODELS, actions: DOUBAO_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /api/v3/contents/generations/tasks',
  },
  {
    key: HAILUO_PLUGIN_KEY, label: 'MiniMax Hailuo',
    channel_type: HAILUO_CHANNEL_TYPE, models: HAILUO_MODELS, actions: HAILUO_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /v1/video_generation',
  },
  {
    key: JIMENG_PLUGIN_KEY, label: '火山引擎即梦 Jimeng',
    channel_type: JIMENG_CHANNEL_TYPE, models: JIMENG_MODELS, actions: JIMENG_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /?Action=CVSync2AsyncSubmitTask（直连 V4 签名）/ /jimeng/api/common/v3/submit_task_v2（网关）',
  },
  {
    key: KLING_PLUGIN_KEY, label: '快手可灵 Kling',
    channel_type: KLING_CHANNEL_TYPE, models: KLING_MODELS, actions: KLING_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /v1/videos/text2video|image2video（JWT ak|sk）',
  },
  {
    key: SUNOAPI_PLUGIN_KEY, label: 'SunoAPI 音乐/歌词',
    channel_type: SUNOAPI_CHANNEL_TYPE, models: SUNOAPI_MODELS, actions: SUNOAPI_ACTIONS,
    price_unit: 'USD/次', wire: 'POST /suno/submit/MUSIC|LYRICS',
  },
  {
    key: VIDU_PLUGIN_KEY, label: '生数 Vidu',
    channel_type: VIDU_CHANNEL_TYPE, models: VIDU_MODELS, actions: VIDU_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /ent/v2/text2video|img2video|start-end2video|reference2video',
  },
  {
    key: XAI_PLUGIN_KEY, label: 'xAI Grok Imagine',
    channel_type: XAI_CHANNEL_TYPE, models: XAI_MODELS, actions: XAI_ACTIONS,
    price_unit: 'USD/秒', wire: 'POST /v1/videos/generations',
  },
]);

export function taskPluginCatalog() {
  return TASK_PLUGIN_CATALOG;
}
