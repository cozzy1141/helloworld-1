// GAP-026 (批次 1) · 渠道运维 API
//
// 对齐上游 QuantumNous/new-api @185e1e5 `router/channel-router.go` 的
// channelPermissionRoutes（全部挂 `middleware.AdminAuth()`）：
//
//   GET  /api/channel/ops                       controller.GetChannelOps
//   GET  /api/channel/models                    controller.ChannelListModels
//   GET  /api/channel/models_enabled            controller.EnabledListModels
//   GET  /api/channel/default_base_urls         controller.GetChannelDefaultBaseURLs
//   GET  /api/channel/tag/models                controller.GetTagModels
//   GET  /api/channel/update_balance/task/:id   controller.GetChannelBalanceTask
//
// priority/order 与 priority/reorder 已在 iteration 41 落地，本批次只补齐
// GET 侧的 admin_audit（见 index.js）。
//
// 本模块只做纯逻辑 + D1 读取/写入，不含 HTTP/鉴权；路由、鉴权（role>=10）和
// admin_audit 都在 index.js 的 handleChannel 内完成，与既有渠道端点同一口径。
//
// 与上游的必要差异（本移植没有对应结构，写入 reports/iteration-026-p1-*.md）：
//   * 上游 `abilities` 表枚举每个渠道 × 每个模型的组合；本移植没有 abilities，
//     models_enabled 直接以“启用渠道 channels.models 的并集”为准；空 models
//     表示“通配所有模型”，无法枚举，故不参与。
//   * 上游渠道有独立的 `tag` 列；本移植渠道只有 `group_name`。tag/models 以
//     group_name 作为标签等价物（与渠道表单的“标签=分组”用法一致）。
//   * get_tag_models 只返回“最长的一个 models 串”，上游即如此（前端拿它做
//     新建渠道时的模型预填）。
//   * 上游 openAIModels 是从全部 adaptor 的 GetModelList() 汇总的静态大表；本
//     移植以本地定价目录（src/catalog.js PRICING + 已配置的 ModelRatio/
//     ModelPrice 非通配项）作为“已知模型”静态目录，字段口径保持一致
//     （id/object/created/owned_by）。

import { VENDORS, PRICING } from './catalog.js';
import { effectiveModelNames } from './model_pricing.js';
import * as systemOps from './system_ops.js';

// 上游 controller/model.go 里 openAIModels 每条记录的 Created 常量。
export const MODEL_CREATED_AT = 1626777600;

// 上游 service/system_task.go 的 SystemTaskTypeChannelBalance。
export const CHANNEL_BALANCE_TASK_TYPE = 'channel_balance';

// 上游 constant/channel.go `ChannelBaseURLs`，逐位照搬（索引=渠道类型，
// 空串表示内置无默认值）。保持数组形态以保留索引语义，便于对照上游。
export const CHANNEL_BASE_URLS = Object.freeze([
  '',                                        // 0
  'https://api.openai.com',                  // 1 OpenAI
  'https://oa.api2d.net',                    // 2 Midjourney
  '',                                        // 3 Azure
  'http://localhost:11434',                  // 4 Ollama
  'https://api.openai-sb.com',               // 5 MidjourneyPlus
  'https://api.openaimax.com',               // 6 OpenAIMax
  'https://api.ohmygpt.com',                 // 7 OhMyGPT
  '',                                        // 8 Custom
  'https://api.caipacity.com',               // 9 AILS
  'https://api.aiproxy.io',                  // 10 AIProxy
  '',                                        // 11 PaLM
  'https://api.api2gpt.com',                 // 12 API2GPT
  'https://api.aigc2d.com',                  // 13 AIGC2D
  'https://api.anthropic.com',               // 14 Anthropic
  'https://aip.baidubce.com',                // 15 Baidu
  'https://open.bigmodel.cn',                // 16 Zhipu
  'https://dashscope.aliyuncs.com',          // 17 Ali
  '',                                        // 18 Xunfei
  'https://api.360.cn',                      // 19 360
  'https://openrouter.ai/api',               // 20 OpenRouter
  'https://api.aiproxy.io',                  // 21 AIProxyLibrary
  'https://fastgpt.run/api/openapi',         // 22 FastGPT
  'https://hunyuan.tencentcloudapi.com',     // 23 Tencent
  'https://generativelanguage.googleapis.com', // 24 Gemini
  'https://api.moonshot.cn',                 // 25 Moonshot
  'https://open.bigmodel.cn',                // 26 Zhipu_v4
  'https://api.perplexity.ai',               // 27 Perplexity
  '',                                        // 28
  '',                                        // 29
  '',                                        // 30
  'https://api.lingyiwanwu.com',             // 31 LingYiWanWu
  '',                                        // 32
  '',                                        // 33 Aws
  'https://api.cohere.ai',                   // 34 Cohere
  'https://api.minimax.chat',                // 35 MiniMax
  '',                                        // 36 SunoAPI
  'https://api.dify.ai',                     // 37 Dify
  'https://api.jina.ai',                     // 38 Jina
  'https://api.cloudflare.com',              // 39 Cloudflare
  'https://api.siliconflow.cn',              // 40 SiliconFlow
  '',                                        // 41 VertexAi
  'https://api.mistral.ai',                  // 42 Mistral
  'https://api.deepseek.com',                // 43 DeepSeek
  'https://api.moka.ai',                     // 44 MokaAI
  'https://ark.cn-beijing.volces.com',       // 45 VolcEngine
  'https://qianfan.baidubce.com',            // 46 BaiduV2
  '',                                        // 47 Xinference
  'https://api.x.ai',                        // 48 Xai
  'https://api.coze.cn',                     // 49 Coze
  'https://api.klingai.com',                 // 50 Kling
  'https://visual.volcengineapi.com',        // 51 Jimeng
  'https://api.vidu.cn',                     // 52 Vidu
  'https://llm.submodel.ai',                 // 53 Submodel
  'https://ark.cn-beijing.volces.com',       // 54 DoubaoVideo
  'https://api.openai.com',                  // 55 Sora
  'https://api.replicate.com',               // 56 Replicate
  'https://chatgpt.com',                     // 57 Codex
  '',                                        // 58 AdvancedCustom
  '',                                        // 59 Sub2API
  '',                                        // 60 NewAPI
  '',                                        // 61 TaskPlugin
  '',                                        // 62 VLLM
  '',                                        // 63 SGLang
]);

// 上游 GetChannelDefaultBaseURLs：map[int]string，仅下发非空项。
export function defaultBaseUrls() {
  const out = {};
  CHANNEL_BASE_URLS.forEach((url, type) => {
    if (url) out[type] = url;
  });
  return out;
}

const VENDOR_NAME_BY_ID = new Map(VENDORS.map((v) => [v.id, v.name]));
const CATALOG_BY_NAME = new Map(PRICING.map((p) => [p.model_name, p]));

// 上游 ChannelListModels：openAIModels 静态目录，字段
// {id, object:"model", created, owned_by}。owned_by 上游取 adaptor 的渠道名，
// 这里取定价目录的厂商标识（OpenAI/Anthropic/Google…），无目录项的配置模型
// 回退 "openai"（OpenAI 兼容）。
export function buildModelList(cfg) {
  const names = effectiveModelNames(cfg);
  return names.map((id) => {
    const entry = CATALOG_BY_NAME.get(id);
    const owned = entry ? (VENDOR_NAME_BY_ID.get(entry.vendor_id) || 'openai') : 'openai';
    return { id, object: 'model', created: MODEL_CREATED_AT, owned_by: owned };
  });
}

// 上游 EnabledListModels -> model.GetEnabledModels()：abilities 里 enabled 的
// distinct model。本移植的等价物是“启用渠道(channels.status=1) 的 models 并集”。
// 空 models 表示通配，无法枚举，跳过。
export function enabledModelsFromRows(rows) {
  const set = new Set();
  for (const row of rows || []) {
    for (const piece of String(row?.models ?? '').split(',')) {
      const model = piece.trim();
      if (model) set.add(model);
    }
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function loadEnabledModels(DB) {
  const res = await DB.prepare('SELECT models FROM channels WHERE status = 1 ORDER BY id ASC').all();
  return enabledModelsFromRows(res.results || []);
}

// 上游 GetTagModels：在所有同 tag 的渠道里挑“models 段数最多”的那一个，原样
// 返回该 models 字符串（前端拿来做新建渠道的预填）。比较严格大于，故并列时
// 取 id 最小的那个。
export function pickTagModels(rows, tag) {
  const t = String(tag ?? '').trim();
  if (!t) return { error: 'EMPTY_TAG' };
  let best = '';
  let bestLen = 0;
  for (const row of rows || []) {
    const models = String(row?.models ?? '');
    if (!models) continue;
    const len = models.split(',').length;
    if (len > bestLen) {
      bestLen = len;
      best = models;
    }
  }
  return { models: best };
}

export async function loadTagModels(DB, tag) {
  const t = String(tag ?? '').trim();
  if (!t) return { error: 'EMPTY_TAG' };
  // 本移植没有独立 tag 列，group_name 作为标签等价物。
  const res = await DB.prepare(
    'SELECT models FROM channels WHERE group_name = ? ORDER BY id ASC'
  ).bind(t).all();
  return pickTagModels(res.results || [], t);
}

// 上游 controller.GetChannelOps：把全局 request policy 快照与 ?auto_ban 组合成
// { retry_times, request_policy:{ automatic_disable, source } }。
export function parseGoBool(value) {
  const s = String(value);
  if (s === '1' || s === 't' || s === 'T' || s === 'TRUE' || s === 'true' || s === 'True') return true;
  if (s === '0' || s === 'f' || s === 'F' || s === 'FALSE' || s === 'false' || s === 'False') return false;
  return undefined;
}

// snapshot: { automaticDisable, retryTimes }（来自已编译的请求策略）。
// autoBanRaw: URL 中 ?auto_ban 的原始值；未携带时为 null/undefined。
export function buildChannelOpsPayload(snapshot, autoBanRaw) {
  const globalDisable = !!(snapshot && snapshot.automaticDisable);
  const retryTimes = Math.trunc(Number(snapshot && snapshot.retryTimes) || 0);
  let automaticDisable = globalDisable;
  let source = 'global';
  if (autoBanRaw !== null && autoBanRaw !== undefined) {
    const autoBan = parseGoBool(autoBanRaw);
    if (autoBan === undefined) return { error: 'INVALID_AUTO_BAN' };
    automaticDisable = globalDisable && autoBan;
    if (globalDisable) source = autoBan ? 'global_and_channel' : 'channel';
  }
  return {
    data: {
      retry_times: retryTimes,
      request_policy: { automatic_disable: automaticDisable, source },
    },
  };
}

// 上游 GetChannelBalanceTask：只读取 type=channel_balance 的 system task，返回
// { task_id, status, state, error }。别的类型或不存在都视为“任务不存在”。
export function balanceTaskPayload(task) {
  if (!task || task.type !== CHANNEL_BALANCE_TASK_TYPE) return null;
  return {
    task_id: task.task_id,
    status: task.status,
    state: task.state,
    error: task.error || '',
  };
}

export async function loadBalanceTask(DB, taskId) {
  const id = String(taskId ?? '').trim();
  if (!id) return null;
  await systemOps.ensureSystemSchema(DB);
  const task = await systemOps.getTask(DB, id);
  return balanceTaskPayload(task);
}

// 本移植的 update_balance 是同步批量刷新；一次请求即一次“任务”。把它落成一条
// 已完成的 channel_balance 系统任务，任务查询端点即可按 task_id 回读，语义与
// 上游异步任务对齐（status/state/error）。
export async function recordBalanceTask(DB, summary, now = Math.floor(Date.now() / 1000)) {
  await systemOps.ensureSystemSchema(DB);
  const s = summary || {};
  const updated = Math.max(0, Math.trunc(Number(s.updated) || 0));
  const succeeded = Math.max(0, Math.trunc(Number(s.succeeded) || 0));
  const failed = Math.max(0, Math.trunc(Number(s.failed) || 0));
  const status = updated > 0 && succeeded === 0
    ? systemOps.TASK_STATUS_FAILED
    : systemOps.TASK_STATUS_SUCCEEDED;
  const state = JSON.stringify({
    updated,
    succeeded,
    failed,
    truncated: !!s.truncated,
    limit: Math.max(0, Math.trunc(Number(s.limit) || 0)),
  });
  const result = JSON.stringify((Array.isArray(s.results) ? s.results : []).map((r) => ({
    id: Number(r?.id) || 0,
    ok: !!r?.ok,
  })));
  const error = status === systemOps.TASK_STATUS_FAILED ? 'all channel balance updates failed' : '';
  const taskId = systemOps.newTaskId();
  await DB.prepare(
    `INSERT INTO system_tasks
       (task_id, type, status, active_key, payload, state, result, error, locked_by, created_at, updated_at)
     VALUES (?, ?, ?, NULL, '', ?, ?, ?, '', ?, ?)`
  ).bind(taskId, CHANNEL_BALANCE_TASK_TYPE, status, state, result, error, now, now).run();
  return taskId;
}