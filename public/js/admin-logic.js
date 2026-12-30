// 管理控制台 · 纯逻辑层（迭代 F）
//
// 这里只放不依赖 DOM / 网络的函数：额度换算、表单校验、请求载荷构建、
// 权限判定。校验规则逐条对照后端 src/index.js 的 normalizeChannel /
// adminCreateUser / adminManageUser / handleRedemption / handleOption，
// 目的是在请求发出前给出明确提示，而不是替代后端校验。
//
// 浏览器里以经典脚本加载，挂到 window.AdminLogic；Node 里 import 本文件后
// 从 globalThis.AdminLogic 读取（tests/test_admin_frontend.mjs）。
(function (root) {
    'use strict';

    const QUOTA_PER_USD = 500000;            // 与 public/js/utils.js 的 QUOTA_PER_DOLLAR 一致
    const MAX_SAFE = 9007199254740991;       // 后端 REDEMPTION_MAX_QUOTA = 2^53-1

    const ROLE_USER = 1;
    const ROLE_ADMIN = 10;
    const ROLE_ROOT = 100;

    // 后端 src/channel_keys.js 的上限
    const MAX_CHANNEL_KEYS = 100;
    const MAX_KEY_LENGTH = 2048;
    const MAX_KEY_TEXT_LENGTH = 20000;

    // 后端 src/model_rate_limit.js 的上限
    const MAX_DURATION_MINUTES = 1440;
    const MAX_RATE_LIMIT_COUNT = 1000000000;
    const MAX_RATE_LIMIT_GROUPS = 100;

    // 后端 src/model_pricing.js 的上限
    const MAX_RATIO = 1e9;
    const MAX_MODEL_PRICE = 1e6;
    const MAX_MODELS_PER_MAP = 2000;

    const PRICING_OPTION_KEYS = ['ModelRatio', 'CompletionRatio', 'ModelPrice', 'CacheRatio', 'CreateCacheRatio'];
    const RATE_LIMIT_KEYS = {
        enabled: 'ModelRequestRateLimitEnabled',
        duration: 'ModelRequestRateLimitDurationMinutes',
        count: 'ModelRequestRateLimitCount',
        success: 'ModelRequestRateLimitSuccessCount',
        group: 'ModelRequestRateLimitGroup',
    };
    const KEY_AUTO_DISABLE_OPTION = 'AutomaticDisableKeyEnabled';

    // 渠道类型号沿用上游 constant/channel_type.go。support 表示当前 Workers 版本
    // 的实际可用性，逐型对照后端（tests/test_channel_type_frontend_lock.mjs
    // 会锁死这三张清单，后端再变而前端没跟就会失败）：
    //   native     — 有原生适配器
    //                OpenAI/Anthropic/Gemini（src/channel_adapter.js）
    //                + src/channels/native_adapters.js NATIVE_ADAPTERS
    //                + 41 Vertex（src/channel_registry_vertex.js）
    //                + 58 AdvancedCustom（src/channel_registry_gap008.js）
    //                native 的含义是「index.js 的生产解析链真的能选到它」：
    //                GAP-005（3/4/33/34/41）、GAP-007（15/17/18/23/37/39/44/46/47/49）、
    //                GAP-008（58）都必须在 src/index.js 里 install 并被包装器委派。
    //   compatible — 无原生适配器，按 OpenAI 协议原样透传
    //   unsupported— 不在聊天选路计划里；视频/任务类只能由任务插件端点选中
    //
    // support 只描述「聊天选路是否可用」，不等于「渠道填了完全无效」：
    //   2/5   Midjourney，由 src/relay/mjproxy.js 的 MJ_CHANNEL_TYPES 在 /mj 端点选中；
    //   50/51/52/54/55/56  视频任务，由任务插件路由选中（GAP-007 VIDEO_TASK_TYPES）；
    //   11/38  PaLM/Jina 只有基础 URL（38 有重排面的 Jina 线格式），没有聊天适配器。
    // 因此这几种在聊天下拉里不进可用组，但仍可在「其他类型（手动输入类型号）」里填。
    //
    // 报告 reports/newapi-gap-frontend-backend-20261214.md §4 曾点名 3/4/15/18/23/33/
    // 34/37/39/41/46/49 这 12 型被错标 unsupported（修复见 7bec748）；本表已与后端对齐，
    // 锁测试同时校验双向：前端 native ⇒ 生产解析链可达，未标 native ⇒ 后端不得有适配器。
    //
    // config 描述该型真正需要填的字段（对照各适配器的 root/credentials 校验）：
    //   baseUrl  'required' | 'optional'   留空是否可用
    //   key      'required' | 'optional'
    //   keyFormat 密钥文本格式；多密钥池时每行一个
    //   settings  渠道设置（settings JSON）中该型必需的字段
    // defaultBaseUrl 与后端 GET /api/channel/default_base_urls（
    // src/channel_ops_gap026.js CHANNEL_BASE_URLS）或适配器内置默认值一致。
    const CHANNEL_TYPES = [
        { id: 1, name: 'OpenAI', support: 'native', defaultBaseUrl: 'https://api.openai.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 3, name: 'Azure OpenAI', support: 'native', defaultBaseUrl: '',
            config: { baseUrl: 'required', key: 'required', keyFormat: 'api-key' } },
        { id: 4, name: 'Ollama', support: 'native', defaultBaseUrl: 'http://localhost:11434',
            config: { baseUrl: 'required', key: 'optional' } },
        { id: 14, name: 'Anthropic Claude', support: 'native', defaultBaseUrl: 'https://api.anthropic.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 15, name: '百度文心千帆', nameEn: 'Baidu ERNIE', support: 'native', defaultBaseUrl: 'https://aip.baidubce.com',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'client_id|client_secret' } },
        { id: 17, name: '阿里通义千问', nameEn: 'Alibaba Qwen', support: 'native', defaultBaseUrl: 'https://dashscope.aliyuncs.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 18, name: '讯飞星火', nameEn: 'Xunfei Spark', support: 'native', defaultBaseUrl: '',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'appId|apiSecret|apiKey' } },
        { id: 23, name: '腾讯混元', nameEn: 'Tencent Hunyuan', support: 'native', defaultBaseUrl: 'https://hunyuan.tencentcloudapi.com',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'appId|secretId|secretKey' } },
        { id: 24, name: 'Google Gemini', support: 'native', defaultBaseUrl: 'https://generativelanguage.googleapis.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 33, name: 'AWS Bedrock', support: 'native', defaultBaseUrl: '',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'AccessKeyId|SecretAccessKey|Region' } },
        { id: 34, name: 'Cohere', support: 'native', defaultBaseUrl: 'https://api.cohere.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 37, name: 'Dify', support: 'native', defaultBaseUrl: 'https://api.dify.ai',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 39, name: 'Cloudflare AI', support: 'native', defaultBaseUrl: 'https://api.cloudflare.com',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'API token', settings: ['account_id'] } },
        { id: 41, name: 'Vertex AI', support: 'native', defaultBaseUrl: '',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'service-account JSON | API key' } },
        { id: 44, name: 'MokaAI', support: 'native', defaultBaseUrl: 'https://api.mokaai.com',
            config: { baseUrl: 'optional', key: 'required' } },
        { id: 46, name: '百度千帆 V2', nameEn: 'Baidu Qianfan V2', support: 'native', defaultBaseUrl: 'https://qianfan.baidubce.com',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'token|appid' } },
        { id: 47, name: 'Xinference', support: 'native', defaultBaseUrl: 'http://127.0.0.1:9997',
            config: { baseUrl: 'optional', key: 'optional' } },
        { id: 49, name: 'Coze', support: 'native', defaultBaseUrl: 'https://api.coze.cn',
            config: { baseUrl: 'optional', key: 'required', keyFormat: 'API token' } },
        { id: 58, name: 'AdvancedCustom', support: 'native', defaultBaseUrl: '',
            config: { baseUrl: 'optional', key: 'optional', settings: ['routes'] } },
        { id: 8, name: '自定义（OpenAI 兼容）', nameEn: 'Custom (OpenAI-compatible)', support: 'compatible' },
        { id: 20, name: 'OpenRouter', support: 'compatible' },
        { id: 43, name: 'DeepSeek', support: 'compatible' },
        { id: 25, name: 'Moonshot', support: 'compatible' },
        { id: 26, name: '智谱 GLM-4V', nameEn: 'Zhipu V4', support: 'compatible' },
        { id: 16, name: '智谱 ChatGLM', nameEn: 'Zhipu', support: 'compatible' },
        { id: 27, name: 'Perplexity', support: 'compatible' },
        { id: 31, name: '零一万物', nameEn: 'LingYiWanWu', support: 'compatible' },
        { id: 35, name: 'MiniMax', support: 'compatible' },
        { id: 40, name: 'SiliconFlow', support: 'compatible' },
        { id: 42, name: 'Mistral AI', support: 'compatible' },
        { id: 45, name: '火山引擎', nameEn: 'VolcEngine', support: 'compatible' },
        { id: 48, name: 'xAI', support: 'compatible' },
        { id: 2, name: 'Midjourney Proxy', support: 'unsupported' },   // /mj 端点（MJ_CHANNEL_TYPES）
        { id: 5, name: 'Midjourney Proxy Plus', support: 'unsupported' },   // /mj 端点（MJ_CHANNEL_TYPES）
        { id: 11, name: 'Google PaLM2', support: 'unsupported' },   // 无适配器（channel_types.js 不兼容表）
        { id: 36, name: 'Suno API', support: 'unsupported' },   // 无适配器也无任务路由
        { id: 38, name: 'Jina', support: 'unsupported' },   // 只有重排面的 Jina 线格式，无聊天适配器
        { id: 50, name: '可灵 Kling', nameEn: 'Kling', support: 'unsupported' },   // 任务插件
        { id: 51, name: '即梦 Jimeng', nameEn: 'Jimeng', support: 'unsupported' },   // 任务插件
        { id: 52, name: 'Vidu', support: 'unsupported' },   // 任务插件
        { id: 54, name: '豆包视频', nameEn: 'Doubao Video', support: 'unsupported' },   // 任务插件
        { id: 55, name: 'Sora', support: 'unsupported' },   // 任务插件
        { id: 56, name: 'Replicate', support: 'unsupported' },   // 任务插件
        { id: 57, name: 'Codex', support: 'unsupported' },   // 无适配器也无任务路由
        { id: 61, name: 'TaskPlugin', support: 'unsupported' },   // 由插件注册接口管理，不进聊天选路
    ];

    // ---------- 通用 ----------

    function isPlainObject(v) {
        return v !== null && typeof v === 'object' && !Array.isArray(v);
    }

    // 双语错误：UI 层按当前语言取 zh / en。
    function bad(zh, en) {
        return { ok: false, error: { zh: zh, en: en || zh } };
    }

    function runeLength(s) {
        return Array.from(String(s === null || s === undefined ? '' : s)).length;
    }

    function hasControlChar(s) {
        return /[\u0000-\u001f\u007f]/.test(String(s));
    }

    function pageCount(total, pageSize) {
        const t = Number(total) || 0;
        const s = Number(pageSize) || 1;
        return Math.max(1, Math.ceil(t / s));
    }

    // ---------- 额度换算 ----------

    function quotaToUsd(quota, perUsd) {
        const q = Number(quota);
        const d = Number(perUsd) || QUOTA_PER_USD;
        return Number.isFinite(q) ? q / d : 0;
    }

    // 返回整数额度；输入不是有限数时返回 NaN，由调用方报错。
    function usdToQuota(usd, perUsd) {
        if (usd === '' || usd === null || usd === undefined) return NaN;
        const n = Number(usd);
        const d = Number(perUsd) || QUOTA_PER_USD;
        if (!Number.isFinite(n)) return NaN;
        return Math.round(n * d);
    }

    function formatUsd(quota, perUsd) {
        const usd = quotaToUsd(quota, perUsd);
        const abs = Math.abs(usd);
        // 小于 1 美分的非零金额保留 4 位，避免把真实余额显示成 $0.00。
        const digits = abs !== 0 && abs < 0.01 ? 4 : 2;
        return (usd < 0 ? '-$' : '$') + abs.toFixed(digits);
    }

    // ---------- 时间 ----------

    // <input type="datetime-local"> 的值（本地时区）→ Unix 秒；'' → 0（永不过期）；非法 → null。
    function datetimeLocalToUnix(value) {
        const s = String(value === null || value === undefined ? '' : value).trim();
        if (!s) return 0;
        const ms = new Date(s).getTime();
        if (!Number.isFinite(ms)) return null;
        return Math.floor(ms / 1000);
    }

    function unixToDatetimeLocal(ts) {
        const n = Number(ts);
        if (!Number.isFinite(n) || n <= 0) return '';
        const d = new Date(n * 1000);
        const p = function (x) { return String(x).padStart(2, '0'); };
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
            + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    // ---------- 渠道 ----------

    function channelType(id) {
        const n = Number(id);
        for (let i = 0; i < CHANNEL_TYPES.length; i++) {
            if (CHANNEL_TYPES[i].id === n) return CHANNEL_TYPES[i];
        }
        return null;
    }

    function channelTypeName(id, lang) {
        const hit = channelType(id);
        if (!hit) return (lang === 'en' ? 'Type ' : '类型 ') + id;
        return lang === 'en' && hit.nameEn ? hit.nameEn : hit.name;
    }

    // 未登记的类型号后端按 OpenAI 兼容处理（isOpenAICompatibleChannelType）。
    function channelTypeSupport(id) {
        const hit = channelType(id);
        return hit ? hit.support : 'compatible';
    }

    // 该型必填配置；未登记的型返回 null。
    function channelTypeConfig(id) {
        const hit = channelType(id);
        return hit && hit.config ? hit.config : null;
    }

    // 该型的内置 Base URL；没有默认值时返回 ''。
    function channelTypeDefaultBaseUrl(id) {
        const hit = channelType(id);
        return hit && hit.defaultBaseUrl ? hit.defaultBaseUrl : '';
    }

    // 渠道设置（settings JSON）：留空不下发，由后端补 '{}'。
    function parseChannelSettings(raw) {
        if (raw === undefined || raw === null) return { ok: true, value: null };
        if (isPlainObject(raw)) return { ok: true, value: JSON.stringify(raw) };
        const text = String(raw).trim();
        if (!text) return { ok: true, value: null };
        let parsed;
        try { parsed = JSON.parse(text); } catch (e) {
            return bad('渠道设置必须是 JSON 对象', 'Channel settings must be a JSON object');
        }
        if (!isPlainObject(parsed)) return bad('渠道设置必须是 JSON 对象', 'Channel settings must be a JSON object');
        return { ok: true, value: JSON.stringify(parsed) };
    }

    // 1 启用 / 2 手动禁用 / 3 自动禁用（src/channel_health.js）
    function channelStatusKind(status) {
        const s = Number(status);
        if (s === 1) return 'enabled';
        if (s === 3) return 'auto_disabled';
        return 'disabled';
    }

    // 模型列表：逗号或换行分隔，去空、去重、单项截断到 100 字符（同后端）。
    function parseModels(text) {
        const seen = {};
        const out = [];
        String(text === null || text === undefined ? '' : text).split(/[,\n]/).forEach(function (raw) {
            const m = raw.trim().slice(0, 100);
            if (!m || seen[m]) return;
            seen[m] = true;
            out.push(m);
        });
        return out;
    }

    // 一行一个密钥（同 src/channel_keys.js parseKeyText）。
    function parseKeyLines(text) {
        return String(text === null || text === undefined ? '' : text)
            .split(/\r?\n/)
            .map(function (k) { return k.trim(); })
            .filter(Boolean);
    }

    function validateKeyText(text) {
        const raw = String(text === null || text === undefined ? '' : text);
        if (raw.length > MAX_KEY_TEXT_LENGTH) {
            return bad('密钥文本过长（上限 ' + MAX_KEY_TEXT_LENGTH + ' 字符）',
                'Key text is too long (max ' + MAX_KEY_TEXT_LENGTH + ' characters)');
        }
        const keys = parseKeyLines(raw);
        if (keys.length > MAX_CHANNEL_KEYS) {
            return bad('单渠道最多 ' + MAX_CHANNEL_KEYS + ' 个密钥',
                'A channel can hold at most ' + MAX_CHANNEL_KEYS + ' keys');
        }
        for (let i = 0; i < keys.length; i++) {
            if (keys[i].length > MAX_KEY_LENGTH) {
                return bad('第 ' + (i + 1) + ' 个密钥过长（上限 ' + MAX_KEY_LENGTH + ' 字符）',
                    'Key #' + (i + 1) + ' is too long (max ' + MAX_KEY_LENGTH + ' characters)');
            }
            if (hasControlChar(keys[i])) {
                return bad('第 ' + (i + 1) + ' 个密钥包含非法控制字符',
                    'Key #' + (i + 1) + ' contains control characters');
            }
        }
        return { ok: true, keys: keys, count: keys.length };
    }

    // 模型重定向：空，或 {"请求模型":"上游模型"} 的 JSON 对象。
    function parseModelMapping(text) {
        const s = String(text === null || text === undefined ? '' : text).trim();
        if (!s) return { ok: true, value: '' };
        let obj;
        try { obj = JSON.parse(s); } catch (e) {
            return bad('模型重定向不是合法 JSON', 'Model mapping is not valid JSON');
        }
        if (!isPlainObject(obj)) {
            return bad('模型重定向必须是 {"请求模型":"上游模型"} 对象',
                'Model mapping must be an object like {"requested":"upstream"}');
        }
        const names = Object.keys(obj);
        for (let i = 0; i < names.length; i++) {
            const v = obj[names[i]];
            if (typeof v !== 'string' || !v.trim()) {
                return bad('模型重定向 ' + names[i] + ' 的目标必须是非空字符串',
                    'Model mapping target for ' + names[i] + ' must be a non-empty string');
            }
        }
        const compact = JSON.stringify(obj);
        if (compact.length > 4000) {
            return bad('模型重定向过长（上限 4000 字符）', 'Model mapping is too long (max 4000 characters)');
        }
        return { ok: true, value: compact };
    }

    // 构建渠道写入载荷。editing=true 时：
    //   * 密钥留空 = 保持原密钥（后端不会用空值覆盖），因此不带 key 字段；
    //   * 不带 status —— 启用/禁用走专用的 POST /api/channel/:id/status，
    //     否则保存表单会把"自动禁用(3)"悄悄改写成 1 或 2。
    function buildChannelPayload(form, opts) {
        const editing = !!(opts && opts.editing);
        const f = form || {};
        const out = {};

        const name = String(f.name === undefined || f.name === null ? '' : f.name).trim();
        if (!name) return bad('渠道名称不能为空', 'Channel name is required');
        if (name.length > 100) return bad('渠道名称最长 100 个字符', 'Channel name is limited to 100 characters');
        out.name = name;

        const typeRaw = String(f.type === undefined || f.type === null ? '' : f.type).trim();
        const type = Number(typeRaw);
        if (!typeRaw || !Number.isInteger(type) || type < 0 || type > 1000) {
            return bad('无效的渠道类型', 'Invalid channel type');
        }
        out.type = type;

        const baseUrl = String(f.base_url === undefined || f.base_url === null ? '' : f.base_url)
            .trim().replace(/\/+$/, '');
        if (baseUrl) {
            if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) {
                return bad('Base URL 必须以 http:// 或 https:// 开头', 'Base URL must start with http:// or https://');
            }
            if (baseUrl.length > 1000) return bad('Base URL 过长', 'Base URL is too long');
        }
        out.base_url = baseUrl;

        const keyText = String(f.key === undefined || f.key === null ? '' : f.key);
        const keyCheck = validateKeyText(keyText);
        if (!keyCheck.ok) return keyCheck;
        if (keyCheck.count > 0) out.key = keyCheck.keys.join('\n');
        else if (!editing) out.key = '';

        const mode = String(f.multi_key_mode || 'random').trim().toLowerCase();
        if (mode !== 'random' && mode !== 'polling') {
            return bad('无效的多密钥模式', 'Invalid multi-key mode');
        }
        out.multi_key_mode = mode;

        out.models = parseModels(f.models);

        const group = String(f.group === undefined || f.group === null ? '' : f.group).trim() || 'default';
        if (group.length > 64) return bad('分组名最长 64 个字符', 'Group name is limited to 64 characters');
        out.group = group;

        const weightRaw = String(f.weight === undefined || f.weight === null ? '' : f.weight).trim();
        const weight = weightRaw === '' ? 0 : Number(weightRaw);
        if (!Number.isFinite(weight) || weight < 0 || weight > 1000000) {
            return bad('权重需为 0 - 1000000 的数字', 'Weight must be between 0 and 1000000');
        }
        out.weight = Math.trunc(weight);

        const priorityRaw = String(f.priority === undefined || f.priority === null ? '' : f.priority).trim();
        const priority = priorityRaw === '' ? 0 : Number(priorityRaw);
        if (!Number.isFinite(priority) || priority < -1000000 || priority > 1000000) {
            return bad('优先级需为 -1000000 - 1000000 的数字', 'Priority must be between -1000000 and 1000000');
        }
        out.priority = Math.trunc(priority);

        const mapping = parseModelMapping(f.model_mapping);
        if (!mapping.ok) return mapping;
        out.model_mapping = mapping.value;

        const remark = String(f.remark === undefined || f.remark === null ? '' : f.remark).trim();
        if (remark.length > 255) return bad('备注最长 255 个字符', 'Remark is limited to 255 characters');
        out.remark = remark;

        const settings = parseChannelSettings(f.settings);
        if (!settings.ok) return settings;
        if (settings.value) out.settings = settings.value;

        // 后端是 `body.status ? 1 : 2`，必须传布尔值（传 2 会被当成"启用"）。
        if (!editing) out.status = f.status === undefined ? true : !!f.status;

        return { ok: true, value: out, keyCount: keyCheck.count };
    }

    // ---------- 用户 ----------

    function roleKind(role) {
        const r = Number(role);
        if (r >= ROLE_ROOT) return 'root';
        if (r >= ROLE_ADMIN) return 'admin';
        return 'user';
    }

    // 上游 canManageTargetRole：root 可管理所有人，其余必须严格高于目标。
    function canManage(operatorRole, targetRole) {
        const mine = Number(operatorRole);
        return mine === ROLE_ROOT || mine > Number(targetRole);
    }

    // 某一行可以出现哪些操作按钮；与 adminUpdateUser / adminManageUser 的拒绝条件一一对应。
    function userActions(operator, target) {
        const op = operator || {};
        const tg = target || {};
        const manage = canManage(op.role, tg.role);
        const targetIsRoot = Number(tg.role) === ROLE_ROOT;
        const enabled = Number(tg.status) === 1;
        return {
            edit: manage && !targetIsRoot,
            quota: manage,
            enable: manage && !enabled,
            disable: manage && enabled && !targetIsRoot && Number(tg.id) !== Number(op.id),
            promote: Number(op.role) === ROLE_ROOT && Number(tg.role) < ROLE_ADMIN,
            demote: manage && Number(tg.role) >= ROLE_ADMIN && !targetIsRoot,
            remove: manage && !targetIsRoot,
        };
    }

    function checkUsername(username) {
        const name = String(username === undefined || username === null ? '' : username).trim();
        if (name.length < 3 || name.length > 20) {
            return bad('用户名长度需为 3-20 个字符', 'Username must be 3-20 characters');
        }
        return { ok: true, value: name };
    }

    function checkGroup(group) {
        const g = String(group === undefined || group === null ? '' : group).trim();
        if (!g) return bad('分组不能为空', 'Group is required');
        if (g.length > 64) return bad('分组名最长 64 个字符', 'Group name is limited to 64 characters');
        return { ok: true, value: g };
    }

    function validateUserCreate(form, operatorRole, perUsd) {
        const f = form || {};
        const name = checkUsername(f.username);
        if (!name.ok) return name;
        const password = String(f.password === undefined || f.password === null ? '' : f.password);
        if (password.length < 8 || password.length > 20) {
            return bad('密码长度需为 8-20 个字符', 'Password must be 8-20 characters');
        }
        const role = Number(f.role === undefined || f.role === '' ? ROLE_USER : f.role);
        if ([ROLE_USER, ROLE_ADMIN, ROLE_ROOT].indexOf(role) < 0) return bad('无效的角色', 'Invalid role');
        if (Number(operatorRole) !== ROLE_ROOT && role >= Number(operatorRole)) {
            return bad('不能创建与自己同级或更高权限的用户', 'You cannot create a user at or above your own role');
        }
        const group = checkGroup(f.group === undefined || f.group === '' ? 'default' : f.group);
        if (!group.ok) return group;
        const usdRaw = f.quota_usd === undefined || f.quota_usd === null || f.quota_usd === '' ? 0 : f.quota_usd;
        const quota = usdToQuota(usdRaw, perUsd);
        if (!Number.isSafeInteger(quota) || quota < 0) {
            return bad('初始额度需为不小于 0 的数字', 'Initial quota must be a number >= 0');
        }
        const email = String(f.email === undefined || f.email === null ? '' : f.email).trim();
        if (email.length > 200) return bad('邮箱过长', 'Email is too long');
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return bad('邮箱格式不正确', 'Invalid email format');
        }
        return {
            ok: true,
            value: {
                username: name.value, password: password, role: role,
                quota: quota, group: group.value, email: email,
            },
        };
    }

    // 只提交有变化的字段（后端 PUT /api/user/ 是部分更新，并按字段记审计）。
    // 额度 / 角色 / 状态各有专用的 /api/user/manage 动作，这里不处理。
    function buildUserUpdatePayload(original, form) {
        const o = original || {};
        const f = form || {};
        const value = { id: Number(o.id) };
        if (!Number.isInteger(value.id) || value.id <= 0) return bad('无效的用户 id', 'Invalid user id');
        const changed = [];

        const name = checkUsername(f.username);
        if (!name.ok) return name;
        if (name.value !== String(o.username || '')) { value.username = name.value; changed.push('username'); }

        const email = String(f.email === undefined || f.email === null ? '' : f.email).trim();
        if (email.length > 200) return bad('邮箱过长', 'Email is too long');
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return bad('邮箱格式不正确', 'Invalid email format');
        }
        if (email !== String(o.email || '')) { value.email = email; changed.push('email'); }

        const group = checkGroup(f.group);
        if (!group.ok) return group;
        if (group.value !== String(o.group || 'default')) { value.group = group.value; changed.push('group'); }

        if (!changed.length) return bad('没有需要保存的修改', 'Nothing to save');
        return { ok: true, value: value, changed: changed };
    }

    // POST /api/user/manage {action:'add_quota', mode, value}
    function validateQuotaAdjust(mode, usd, currentQuota, perUsd) {
        const m = String(mode || 'add');
        if (['add', 'subtract', 'override'].indexOf(m) < 0) {
            return bad('无效的额度调整模式', 'Invalid quota mode');
        }
        const v = usdToQuota(usd, perUsd);
        if (!Number.isFinite(v)) return bad('请输入有效的金额', 'Please enter a valid amount');
        if (m !== 'override' && v <= 0) return bad('额度变动值必须大于 0', 'Amount must be greater than 0');
        if (m === 'override' && v < 0) return bad('覆盖后的额度不能为负数', 'Quota cannot be negative');
        const current = Number(currentQuota) || 0;
        const next = m === 'add' ? current + v : (m === 'subtract' ? current - v : v);
        if (!Number.isSafeInteger(next)) return bad('调整后额度超出上限', 'Resulting quota is out of range');
        return { ok: true, value: { mode: m, value: v }, next: next };
    }

    // ---------- 兑换码 ----------

    // 与上游一致的四态：已使用 / 已禁用 / 已过期（启用但过了有效期）/ 未使用。
    function redemptionStatus(item, nowSec) {
        const it = item || {};
        const s = Number(it.status);
        if (s === 3) return 'used';
        if (s === 2) return 'disabled';
        const exp = Number(it.expired_time) || 0;
        if (exp !== 0 && exp < Number(nowSec)) return 'expired';
        return 'enabled';
    }

    function validateRedemption(form, opts) {
        const f = form || {};
        const editing = !!(opts && opts.editing);
        const now = opts && Number.isFinite(Number(opts.now)) ? Number(opts.now) : Math.floor(Date.now() / 1000);
        const perUsd = opts && opts.perUsd;

        const name = String(f.name === undefined || f.name === null ? '' : f.name).trim();
        const len = runeLength(name);
        if (len < 1 || len > 20) {
            return bad('兑换码名称长度需为 1-20 个字符', 'Name must be 1-20 characters');
        }

        const quota = usdToQuota(f.quota_usd, perUsd);
        if (!Number.isFinite(quota) || quota <= 0) {
            return bad('兑换额度必须为正数', 'Quota must be a positive number');
        }
        if (quota > MAX_SAFE) return bad('兑换额度超出上限', 'Quota is out of range');

        const exp = datetimeLocalToUnix(f.expired_at);
        if (exp === null) return bad('过期时间格式不正确', 'Invalid expiration time');
        if (exp !== 0 && exp < now) {
            return bad('过期时间不能早于当前时间', 'Expiration time cannot be in the past');
        }

        if (editing) {
            const id = Number(f.id);
            if (!Number.isInteger(id) || id <= 0) return bad('无效的 ID', 'Invalid id');
            return { ok: true, value: { id: id, name: name, quota: quota, expired_time: exp } };
        }

        const countRaw = String(f.count === undefined || f.count === null ? '' : f.count).trim();
        const count = Number(countRaw);
        if (!countRaw || !Number.isInteger(count) || count <= 0) {
            return bad('生成数量必须大于 0', 'Count must be greater than 0');
        }
        if (count > 100) return bad('一次最多生成 100 个兑换码', 'At most 100 codes per batch');
        return { ok: true, value: { name: name, count: count, quota: quota, expired_time: exp } };
    }

    // ---------- 系统设置 ----------

    function parseJsonObject(text, label) {
        const s = String(text === null || text === undefined ? '' : text).trim();
        if (!s) return bad(label + ' 不能为空（没有条目请填 {}）', label + ' cannot be empty (use {} for none)');
        let obj;
        try { obj = JSON.parse(s); } catch (e) {
            return bad(label + ' 不是合法 JSON', label + ' is not valid JSON');
        }
        if (!isPlainObject(obj)) return bad(label + ' 必须是 JSON 对象', label + ' must be a JSON object');
        return { ok: true, value: obj };
    }

    function checkRatioValue(raw, max) {
        if (typeof raw === 'boolean' || raw === null || raw === undefined
            || (typeof raw === 'string' && raw.trim() === '')) return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > max) return null;
        return n;
    }

    // ModelRatio / CompletionRatio / ModelPrice / CacheRatio / CreateCacheRatio：{模型名: 非负数}
    function parsePricingMapText(key, text) {
        if (PRICING_OPTION_KEYS.indexOf(key) < 0) {
            return bad('不支持的配置项: ' + key, 'Unsupported option: ' + key);
        }
        const parsed = parseJsonObject(text, key);
        if (!parsed.ok) return parsed;
        const names = Object.keys(parsed.value);
        if (names.length > MAX_MODELS_PER_MAP) {
            return bad(key + ' 条目过多（最多 ' + MAX_MODELS_PER_MAP + ' 个）',
                key + ' has too many entries (max ' + MAX_MODELS_PER_MAP + ')');
        }
        const limit = key === 'ModelPrice' ? MAX_MODEL_PRICE : MAX_RATIO;
        const out = {};
        for (let i = 0; i < names.length; i++) {
            const name = names[i].trim();
            if (!name) return bad('模型名不能为空', 'Model name cannot be empty');
            if (hasControlChar(name)) return bad('模型名不能包含控制字符', 'Model name contains control characters');
            if (name.indexOf('*') >= 0 && name.indexOf('*') !== name.length - 1) {
                return bad('模型名通配符只支持结尾 *: ' + name, 'Only a trailing * wildcard is supported: ' + name);
            }
            const n = checkRatioValue(parsed.value[names[i]], limit);
            if (n === null) {
                return bad('模型 ' + name + ' 的数值必须是 0 - ' + limit + ' 的数字',
                    'Value for ' + name + ' must be a number between 0 and ' + limit);
            }
            out[name] = n;
        }
        return { ok: true, value: out, count: names.length };
    }

    // group_ratio：{分组名: 非负倍率}
    function parseGroupRatioText(text) {
        const parsed = parseJsonObject(text, '分组倍率');
        if (!parsed.ok) return parsed;
        const names = Object.keys(parsed.value);
        const out = {};
        for (let i = 0; i < names.length; i++) {
            const name = names[i].trim();
            if (!name) return bad('分组名不能为空', 'Group name cannot be empty');
            if (name.length > 64) return bad('分组名最长 64 个字符', 'Group name is limited to 64 characters');
            const n = checkRatioValue(parsed.value[names[i]], Number.MAX_VALUE);
            if (n === null) {
                return bad('分组 ' + name + ' 的倍率必须为非负数', 'Ratio for group ' + name + ' must be >= 0');
            }
            out[name] = n;
        }
        return { ok: true, value: out, count: names.length };
    }

    // group_group_ratio：{用户分组: {令牌分组: 非负倍率}}
    function parseGroupGroupRatioText(text) {
        const parsed = parseJsonObject(text, '分组特例倍率');
        if (!parsed.ok) return parsed;
        const out = {};
        const outer = Object.keys(parsed.value);
        for (let i = 0; i < outer.length; i++) {
            const inner = parsed.value[outer[i]];
            if (!isPlainObject(inner)) {
                return bad('分组 ' + outer[i] + ' 的特例配置必须是对象', 'Override for group ' + outer[i] + ' must be an object');
            }
            const checked = parseGroupRatioText(JSON.stringify(inner));
            if (!checked.ok) return checked;
            out[outer[i]] = checked.value;
        }
        return { ok: true, value: out, count: outer.length };
    }

    function toInt(raw, min, max) {
        const s = String(raw === null || raw === undefined ? '' : raw).trim();
        if (!/^-?\d+$/.test(s)) return null;
        const n = Number(s);
        if (!Number.isInteger(n) || n < min || n > max) return null;
        return n;
    }

    // ModelRequestRateLimitGroup：{分组: [请求数(>=0), 成功数(>=1)]}
    function parseRateLimitGroupText(text) {
        const s = String(text === null || text === undefined ? '' : text).trim();
        const parsed = parseJsonObject(s || '{}', '分组速率限制');
        if (!parsed.ok) return parsed;
        const names = Object.keys(parsed.value);
        if (names.length > MAX_RATE_LIMIT_GROUPS) {
            return bad('分组速率限制最多 ' + MAX_RATE_LIMIT_GROUPS + ' 项',
                'At most ' + MAX_RATE_LIMIT_GROUPS + ' group rate limits');
        }
        const out = {};
        for (let i = 0; i < names.length; i++) {
            const name = names[i].trim();
            if (!name || name.length > 64 || hasControlChar(name)) {
                return bad('分组名长度需为 1-64 个字符且不含控制字符', 'Group name must be 1-64 printable characters');
            }
            const pair = parsed.value[names[i]];
            if (!Array.isArray(pair) || pair.length !== 2) {
                return bad('分组 ' + name + ' 的限流配置必须是 [请求数, 成功数]',
                    'Limit for group ' + name + ' must be [requests, successes]');
            }
            const total = typeof pair[0] === 'number' || typeof pair[0] === 'string' ? toInt(pair[0], 0, MAX_RATE_LIMIT_COUNT) : null;
            const success = typeof pair[1] === 'number' || typeof pair[1] === 'string' ? toInt(pair[1], 1, MAX_RATE_LIMIT_COUNT) : null;
            if (total === null) {
                return bad('分组 ' + name + ' 的请求数必须是 0-' + MAX_RATE_LIMIT_COUNT + ' 的整数',
                    'Requests for group ' + name + ' must be an integer 0-' + MAX_RATE_LIMIT_COUNT);
            }
            if (success === null) {
                return bad('分组 ' + name + ' 的成功数必须是 1-' + MAX_RATE_LIMIT_COUNT + ' 的整数',
                    'Successes for group ' + name + ' must be an integer 1-' + MAX_RATE_LIMIT_COUNT);
            }
            out[name] = [total, success];
        }
        return { ok: true, value: out, count: names.length };
    }

    // 返回 {选项键: 值}，值的类型与后端 parseModelRateLimitOption 接受的一致。
    function validateRateLimitForm(form) {
        const f = form || {};
        const duration = toInt(f.duration, 1, MAX_DURATION_MINUTES);
        if (duration === null) {
            return bad('限制周期必须是 1-' + MAX_DURATION_MINUTES + ' 分钟的整数',
                'Window must be an integer between 1 and ' + MAX_DURATION_MINUTES + ' minutes');
        }
        const count = toInt(f.count, 0, MAX_RATE_LIMIT_COUNT);
        if (count === null) {
            return bad('请求数限制必须是 0-' + MAX_RATE_LIMIT_COUNT + ' 的整数',
                'Request limit must be an integer 0-' + MAX_RATE_LIMIT_COUNT);
        }
        const success = toInt(f.success, 0, MAX_RATE_LIMIT_COUNT);
        if (success === null) {
            return bad('成功数限制必须是 0-' + MAX_RATE_LIMIT_COUNT + ' 的整数',
                'Success limit must be an integer 0-' + MAX_RATE_LIMIT_COUNT);
        }
        const group = parseRateLimitGroupText(f.group);
        if (!group.ok) return group;
        const value = {};
        value[RATE_LIMIT_KEYS.enabled] = !!f.enabled;
        value[RATE_LIMIT_KEYS.duration] = duration;
        value[RATE_LIMIT_KEYS.count] = count;
        value[RATE_LIMIT_KEYS.success] = success;
        value[RATE_LIMIT_KEYS.group] = group.value;
        return { ok: true, value: value };
    }

    // GET /api/option/ 返回 [{key, value:string}]；转成 {key: string} 便于取值。
    function optionRowsToMap(rows) {
        const out = {};
        (Array.isArray(rows) ? rows : []).forEach(function (row) {
            if (row && typeof row.key === 'string') out[row.key] = row.value === undefined || row.value === null ? '' : String(row.value);
        });
        return out;
    }

    function parseBoolOption(raw) {
        const s = String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
        return s === 'true' || s === '1' || s === 'on' || s === 'yes';
    }

    // 统一成选项字符串再比较，用于"只提交改动过的配置项"。
    function serializeOptionValue(value) {
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        if (isPlainObject(value) || Array.isArray(value)) return JSON.stringify(value);
        return String(value);
    }

    function normalizeOptionString(raw) {
        const s = String(raw === null || raw === undefined ? '' : raw).trim();
        if (s && (s.charAt(0) === '{' || s.charAt(0) === '[')) {
            try { return JSON.stringify(JSON.parse(s)); } catch (e) { return s; }
        }
        return s;
    }

    function changedOptionKeys(originalMap, nextValues) {
        const o = originalMap || {};
        const n = nextValues || {};
        return Object.keys(n).filter(function (key) {
            return normalizeOptionString(o[key]) !== normalizeOptionString(serializeOptionValue(n[key]));
        });
    }

    function prettyJson(raw) {
        if (isPlainObject(raw) || Array.isArray(raw)) return JSON.stringify(raw, null, 2);
        const s = String(raw === null || raw === undefined ? '' : raw).trim();
        if (!s) return '{}';
        try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return s; }
    }

    root.AdminLogic = {
        QUOTA_PER_USD: QUOTA_PER_USD,
        ROLE_USER: ROLE_USER,
        ROLE_ADMIN: ROLE_ADMIN,
        ROLE_ROOT: ROLE_ROOT,
        CHANNEL_TYPES: CHANNEL_TYPES,
        channelTypeConfig: channelTypeConfig,
        channelTypeDefaultBaseUrl: channelTypeDefaultBaseUrl,
        parseChannelSettings: parseChannelSettings,
        PRICING_OPTION_KEYS: PRICING_OPTION_KEYS,
        RATE_LIMIT_KEYS: RATE_LIMIT_KEYS,
        KEY_AUTO_DISABLE_OPTION: KEY_AUTO_DISABLE_OPTION,
        isPlainObject: isPlainObject,
        runeLength: runeLength,
        pageCount: pageCount,
        quotaToUsd: quotaToUsd,
        usdToQuota: usdToQuota,
        formatUsd: formatUsd,
        datetimeLocalToUnix: datetimeLocalToUnix,
        unixToDatetimeLocal: unixToDatetimeLocal,
        channelType: channelType,
        channelTypeName: channelTypeName,
        channelTypeSupport: channelTypeSupport,
        channelStatusKind: channelStatusKind,
        parseModels: parseModels,
        parseKeyLines: parseKeyLines,
        validateKeyText: validateKeyText,
        parseModelMapping: parseModelMapping,
        buildChannelPayload: buildChannelPayload,
        roleKind: roleKind,
        canManage: canManage,
        userActions: userActions,
        validateUserCreate: validateUserCreate,
        buildUserUpdatePayload: buildUserUpdatePayload,
        validateQuotaAdjust: validateQuotaAdjust,
        redemptionStatus: redemptionStatus,
        validateRedemption: validateRedemption,
        parsePricingMapText: parsePricingMapText,
        parseGroupRatioText: parseGroupRatioText,
        parseGroupGroupRatioText: parseGroupGroupRatioText,
        parseRateLimitGroupText: parseRateLimitGroupText,
        validateRateLimitForm: validateRateLimitForm,
        optionRowsToMap: optionRowsToMap,
        parseBoolOption: parseBoolOption,
        serializeOptionValue: serializeOptionValue,
        changedOptionKeys: changedOptionKeys,
        prettyJson: prettyJson,
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
