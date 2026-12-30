// 管理控制台 · 系统设置字段声明（P0-3）
//
// 只声明后端运行时真正读取的 option 键（src/**/*.js 里出现字面量）；注册表里
// 存在但没人读取的键不在这里暴露，否则界面能改、行为不变，属于假开关。
// 键名与 src/option_registry.js 的 OPTION_KEYS 一致，写入口径也照它
// （bool / num / json 的校验见 validateOptionWrite）。
//
// 浏览器里以经典脚本加载，挂到 window.AdminSettingsSchema；Node 里 import 本
// 文件后从 globalThis.AdminSettingsSchema 读取（tests/test_admin_settings_frontend.mjs）。
(function (root) {
    'use strict';

    function field(key, zh, en, type, extra) {
        const out = { key: key, zh: zh, en: en, type: type };
        if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
        return out;
    }

    // 布尔：后端 BOOL_KEYS，写 "true" / "false"。
    const bool = function (key, zh, en, hintZh, hintEn) {
        return field(key, zh, en, 'bool', hintZh ? { hintZh: hintZh, hintEn: hintEn || hintZh } : null);
    };
    // 整数 / 数值：后端 NUM_KEYS，写 String(Number(...))。
    const int = function (key, zh, en, extra) {
        return field(key, zh, en, 'int', extra);
    };
    const num = function (key, zh, en, extra) {
        return field(key, zh, en, 'num', extra);
    };
    // 单行 / 多行文本；secret 走同一路径，只是 input type=password。
    const text = function (key, zh, en, extra) {
        return field(key, zh, en, 'text', extra);
    };
    const secret = function (key, zh, en) {
        return field(key, zh, en, 'secret');
    };
    const area = function (key, zh, en, hintZh, hintEn) {
        return field(key, zh, en, 'textarea', hintZh ? { hintZh: hintZh, hintEn: hintEn || hintZh } : null);
    };
    // 后端 JSON_KEYS：json 存对象，jsonArray 存数组（按 OPTION_DEFAULTS 首字符判定）。
    const json = function (key, zh, en, hintZh, hintEn) {
        return field(key, zh, en, 'json', hintZh ? { hintZh: hintZh, hintEn: hintEn || hintZh } : null);
    };
    const jsonArray = function (key, zh, en, hintZh, hintEn) {
        return field(key, zh, en, 'jsonArray', hintZh ? { hintZh: hintZh, hintEn: hintEn || hintZh } : null);
    };
    // 自由字符串但取值有限：仍按后端口径原样提交，界面只做下拉提示。
    const select = function (key, zh, en, options) {
        return field(key, zh, en, 'select', { options: options });
    };

    // options: [value, zh, en]
    const SECTIONS = [
        {
            id: 'auth',
            zh: '认证与安全',
            en: 'Authentication & security',
            fields: [
                bool('TurnstileCheckEnabled', '启用 Turnstile 人机验证', 'Turnstile verification'),
                secret('TurnstileSiteKey', 'Turnstile Site Key', 'Turnstile site key'),
                secret('TurnstileSecretKey', 'Turnstile Secret Key', 'Turnstile secret key'),
                bool('passkey.enabled', '启用 Passkey 登录', 'Passkey sign-in'),
                text('passkey.rp_display_name', 'Passkey 显示名称', 'Passkey display name'),
                select('passkey.attachment_preference', 'Passkey 设备偏好', 'Passkey attachment', [
                    ['', '默认', 'Default'],
                    ['platform', '本机设备', 'This device'],
                    ['cross-platform', '跨设备', 'Cross-device'],
                ]),
                select('passkey.user_verification', 'Passkey 用户验证', 'Passkey user verification', [
                    ['', '默认', 'Default'],
                    ['required', '必须', 'Required'],
                    ['preferred', '优先', 'Preferred'],
                    ['discouraged', '不要求', 'Discouraged'],
                ]),
                bool('passkey.allow_insecure_origin', '允许非 HTTPS 地址', 'Allow insecure origins',
                    '仅供本地开发；生产环境不要打开。', 'Local development only; keep it off in production.'),
            ],
            // 三个域名键必须一起校验（预览 + 删除确认），走独立端点。
            special: 'passkey_domains',
        },
        {
            id: 'payment',
            zh: '支付渠道',
            en: 'Payment channels',
            fields: [
                jsonArray('PayMethods', '支付方式', 'Payment methods',
                    'JSON 数组：[{"name":"支付宝","type":"alipay","color":"#1677ff"}]。',
                    'JSON array: [{"name":"Alipay","type":"alipay","color":"#1677ff"}].'),
                text('PayAddress', '易支付网关地址', 'Epay gateway URL'),
                text('EpayId', '易支付商户 ID', 'Epay merchant ID'),
                secret('EpayKey', '易支付密钥', 'Epay key'),
                num('MinTopUp', '最低充值金额（USD）', 'Minimum top-up (USD)'),
                num('Price', '充值价格系数', 'Top-up price factor'),
                text('StripePriceId', 'Stripe Price ID', 'Stripe price ID'),
                num('StripeUnitPrice', 'Stripe 单价（USD）', 'Stripe unit price (USD)'),
                num('StripeMinTopUp', 'Stripe 最低充值（USD）', 'Stripe minimum top-up (USD)'),
                bool('StripePromotionCodesEnabled', '允许 Stripe 优惠码', 'Stripe promotion codes'),
                secret('CreemApiKey', 'Creem API Key', 'Creem API key'),
                jsonArray('CreemProducts', 'Creem 商品', 'Creem products',
                    'JSON 数组：[{"product_id":"prod_x","name":"$5","price":5,"quota":2500000}]。',
                    'JSON array: [{"product_id":"prod_x","name":"$5","price":5,"quota":2500000}].'),
                bool('CreemTestMode', 'Creem 测试模式', 'Creem test mode'),
                bool('WaffoEnabled', '启用 Waffo', 'Waffo enabled'),
                bool('WaffoSandbox', 'Waffo 沙箱', 'Waffo sandbox'),
                jsonArray('WaffoPayMethods', 'Waffo 支付方式', 'Waffo payment methods',
                    'JSON 数组：[{"name":"Card","type":"card"}]。',
                    'JSON array: [{"name":"Card","type":"card"}].'),
                text('WaffoPancakeMerchantID', 'WaffoPancake 商户 ID', 'WaffoPancake merchant ID'),
                text('WaffoPancakeStoreID', 'WaffoPancake 店铺 ID', 'WaffoPancake store ID'),
                text('WaffoPancakeProductID', 'WaffoPancake 商品 ID', 'WaffoPancake product ID'),
                num('WaffoPancakeMinTopUp', 'WaffoPancake 最低充值（USD）', 'WaffoPancake minimum top-up (USD)'),
                secret('WaffoPancakePrivateKey', 'WaffoPancake 私钥', 'WaffoPancake private key'),
            ],
        },
        {
            id: 'quota',
            zh: '额度与计费',
            en: 'Quota & billing',
            fields: [
                int('QuotaPerUnit', '每美元额度', 'Quota per USD'),
                bool('ExposeRatioEnabled', '公开模型倍率', 'Expose model ratios'),
                jsonArray('AutoGroups', '自动分组', 'Auto groups',
                    'JSON 数组：["default","vip"]。', 'JSON array: ["default","vip"].'),
                int('MaxTokenAutoGroups', '自动分组上限', 'Auto group limit'),
                bool('DefaultUseAutoGroup', '默认使用自动分组', 'Use auto group by default'),
            ],
        },
        {
            id: 'site',
            zh: '站点',
            en: 'Site',
            fields: [
                text('ServerAddress', '服务地址', 'Server address'),
            ],
        },
        {
            id: 'content',
            zh: '内容与通知',
            en: 'Content & notifications',
            fields: [
                area('Notice', '公告', 'Notice'),
                area('About', '关于', 'About'),
                area('HomePageContent', '首页内容', 'Home page content'),
                area('legal.user_agreement', '用户协议', 'User agreement'),
                area('legal.privacy_policy', '隐私政策', 'Privacy policy'),
                json('console_setting.uptime_kuma_groups', '运行状态分组', 'Uptime groups',
                    'JSON 对象：{"分组":[{"url":"https://status.example.com","name":"API"}]}。',
                    'JSON object: {"group":[{"url":"https://status.example.com","name":"API"}]}.'),
            ],
        },
        {
            id: 'ops',
            zh: '日志与运维',
            en: 'Logs & operations',
            fields: [
                bool('performance_setting.monitor_enabled', '系统资源监控', 'Resource monitoring'),
                num('performance_setting.monitor_cpu_threshold', 'CPU 告警阈值（%）', 'CPU alert threshold (%)'),
                num('performance_setting.monitor_memory_threshold', '内存告警阈值（%）', 'Memory alert threshold (%)'),
                num('performance_setting.monitor_disk_threshold', '磁盘告警阈值（%）', 'Disk alert threshold (%)'),
                bool('model_deployment.ionet.enabled', '启用 io.net 部署', 'io.net deployments'),
                secret('model_deployment.ionet.api_key', 'io.net API Key', 'io.net API key'),
            ],
        },
        {
            id: 'policy',
            zh: '请求策略',
            en: 'Request policy',
            fields: [
                int('RetryTimes', '失败重试次数', 'Retry attempts'),
                text('AutomaticRetryStatusCodes', '自动重试状态码', 'Retry status codes',
                    { placeholder: '429,500-503', format: 'statusCodes' }),
                text('AutomaticDisableStatusCodes', '自动禁用状态码', 'Disable status codes',
                    { placeholder: '401,403', format: 'statusCodes' }),
                area('AutomaticDisableKeywords', '自动禁用关键词', 'Disable keywords',
                    '每行一个关键词。', 'One keyword per line.'),
                bool('AutomaticDisableChannelEnabled', '自动禁用渠道', 'Auto-disable channels'),
                bool('AutomaticEnableChannelEnabled', '自动启用渠道', 'Auto-enable channels'),
                num('ChannelDisableThreshold', '渠道禁用阈值（分钟）', 'Channel disable threshold (min)'),
                bool('monitor_setting.auto_test_channel_enabled', '定时测试渠道', 'Scheduled channel tests'),
                int('monitor_setting.auto_test_channel_minutes', '测试间隔（分钟）', 'Test interval (min)'),
                select('monitor_setting.channel_test_mode', '测试模式', 'Test mode', [
                    ['scheduled_all', '定时测试全部', 'Scheduled, all channels'],
                    ['auto_ban_only', '仅测试已禁用', 'Auto-banned only'],
                    ['passive_recovery', '被动恢复', 'Passive recovery'],
                ]),
                int('monitor_setting.channel_test_concurrency', '测试并发', 'Test concurrency', { min: 1, max: 32 }),
                bool('channel_affinity_setting.enabled', '渠道亲和', 'Channel affinity'),
                select('channel_affinity_setting.session_mode', '会话模式', 'Session mode', [
                    ['', '默认', 'Default'],
                    ['off', '关闭', 'Off'],
                    ['prefer', '优先保持', 'Prefer'],
                    ['strict', '严格保持', 'Strict'],
                ]),
                bool('channel_affinity_setting.switch_on_success', '成功后切换渠道', 'Switch on success'),
                bool('channel_affinity_setting.keep_on_channel_disabled', '渠道禁用时保留会话', 'Keep on channel disable'),
                int('channel_affinity_setting.max_entries', '最大条目数', 'Max entries', { min: 1 }),
                int('channel_affinity_setting.default_ttl_seconds', '默认 TTL（秒）', 'Default TTL (seconds)', { min: 1 }),
                jsonArray('channel_affinity_setting.rules', '亲和规则', 'Affinity rules',
                    'JSON 数组：[{"rule_name":"cli-session","source":"response_header","header_name":"session_id"}]。',
                    'JSON array: [{"rule_name":"cli-session","source":"response_header","header_name":"session_id"}].'),
            ],
            // 全部键都由 PATCH /api/option/request_policy 校验并落库。
            save: 'request_policy',
        },
    ];

    const FIELDS = [];
    const BY_KEY = Object.create(null);
    SECTIONS.forEach(function (section) {
        section.keys = section.fields.map(function (f) { return f.key; });
        section.fields.forEach(function (f) {
            if (BY_KEY[f.key]) throw new Error('duplicate settings key: ' + f.key);
            BY_KEY[f.key] = f;
            FIELDS.push(f);
        });
    });

    root.AdminSettingsSchema = {
        SECTIONS: SECTIONS,
        FIELDS: FIELDS,
        field: function (key) { return BY_KEY[String(key || '')] || null; },
        section: function (id) {
            for (let i = 0; i < SECTIONS.length; i++) if (SECTIONS[i].id === id) return SECTIONS[i];
            return null;
        },
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
