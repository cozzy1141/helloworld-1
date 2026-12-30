// 订阅管理 · 纯逻辑层（P0-2）
//
// 只放不依赖 DOM / 网络的函数：计划表单校验与请求载荷构建。规则逐条对照
// 后端 src/billing/subscription.js 的 normalizePlanInput，前端提前提示，
// 不替代后端校验。
//
// 浏览器里以经典脚本加载，挂到 window.AdminSubscriptionLogic；
// Node 里 import 本文件后从 globalThis.AdminSubscriptionLogic 读取
// （tests/test_subscription_frontend.mjs）。
(function (root) {
    'use strict';

    // 后端 DURATION_UNITS / RESET_PERIODS 的前端镜像。
    const DURATION_UNITS = ['year', 'month', 'day', 'hour', 'custom'];
    const RESET_PERIODS = ['never', 'daily', 'weekly', 'monthly', 'custom'];

    const ERR = {
        titleRequired: { zh: '订阅计划标题不能为空', en: 'Plan title is required' },
        price: { zh: '价格必须为 0 - 9999 之间的数字', en: 'Price must be a number between 0 and 9999' },
        durationCustom: { zh: '自定义时长必须大于 0 秒', en: 'Custom duration must be greater than 0 seconds' },
        resetCustom: { zh: '自定义重置周期必须大于 0 秒', en: 'Custom reset period must be greater than 0 seconds' },
        count: { zh: '购买次数上限必须为非负整数', en: 'Purchase limit must be a non-negative integer' },
        quota: { zh: '总额度必须为非负整数', en: 'Total quota must be a non-negative integer' },
        group: { zh: '分组不存在', en: 'Group does not exist' },
    };

    function str(v, max) {
        if (v === undefined || v === null) return '';
        return String(v).slice(0, max || 255);
    }

    function num(v) {
        const n = Number(v);
        return Number.isFinite(n) ? n : NaN;
    }

    function toInt(v) {
        const n = Math.trunc(Number(v));
        return Number.isFinite(n) ? n : 0;
    }

    // '' → null（沿用后端默认 true）；'true'/'false' → 布尔。
    function optionalBool(v) {
        if (v === true || v === 'true') return true;
        if (v === false || v === 'false') return false;
        return null;
    }

    function normalizeResetPeriod(v) {
        const p = String(v === undefined || v === null ? '' : v).trim();
        return RESET_PERIODS.indexOf(p) >= 0 && p !== 'never' ? p : 'never';
    }

    function fail(error) {
        return { ok: false, error: error };
    }

    // 表单字段（全部为字符串）→ POST/PUT /api/subscription/admin/plans 的 {plan:{...}}。
    function validatePlanForm(values, opts) {
        const v = values || {};
        const o = opts || {};
        const title = str(v.title, 128).trim();
        if (!title) return fail(ERR.titleRequired);

        const price = num(v.price_amount);
        if (!Number.isFinite(price) || price < 0 || price > 9999) return fail(ERR.price);

        let durationUnit = str(v.duration_unit || 'month', 16);
        if (DURATION_UNITS.indexOf(durationUnit) < 0) durationUnit = 'month';
        let durationValue = toInt(v.duration_value);
        if (durationValue <= 0 && durationUnit !== 'custom') durationValue = 1;
        const customSeconds = Math.max(0, toInt(v.custom_seconds));
        if (durationUnit === 'custom' && customSeconds <= 0) return fail(ERR.durationCustom);

        const maxPerUser = toInt(v.max_purchase_per_user);
        if (maxPerUser < 0) return fail(ERR.count);

        const total = toInt(v.total_amount);
        if (total < 0) return fail(ERR.quota);

        const resetPeriod = normalizeResetPeriod(v.quota_reset_period);
        const resetCustom = Math.max(0, toInt(v.quota_reset_custom_seconds));
        if (resetPeriod === 'custom' && resetCustom <= 0) return fail(ERR.resetCustom);

        const known = (function () {
            const g = o.knownGroups;
            if (!g) return null;
            if (Array.isArray(g)) return g.map(String);
            if (typeof g === 'object') return Object.keys(g);
            return null;
        })();
        const checkGroup = function (raw) {
            const name = str(raw, 64).trim();
            if (!name) return { ok: true, name: '' };
            if (known && known.indexOf(name) < 0) return { ok: false };
            return { ok: true, name: name };
        };
        const upgrade = checkGroup(v.upgrade_group);
        if (!upgrade.ok) return fail(ERR.group);
        const downgrade = checkGroup(v.downgrade_group);
        if (!downgrade.ok) return fail(ERR.group);

        return {
            ok: true,
            value: {
                plan: {
                    title: title,
                    subtitle: str(v.subtitle, 255),
                    price_amount: price,
                    currency: 'USD',
                    duration_unit: durationUnit,
                    duration_value: durationValue,
                    custom_seconds: customSeconds,
                    enabled: v.enabled === undefined ? true : !!v.enabled,
                    sort_order: toInt(v.sort_order),
                    allow_balance_pay: optionalBool(v.allow_balance_pay),
                    allow_wallet_overflow: optionalBool(v.allow_wallet_overflow),
                    stripe_price_id: str(v.stripe_price_id, 128).trim(),
                    creem_product_id: str(v.creem_product_id, 128).trim(),
                    waffo_pancake_product_id: str(v.waffo_pancake_product_id, 128).trim(),
                    max_purchase_per_user: maxPerUser,
                    upgrade_group: upgrade.name,
                    downgrade_group: downgrade.name,
                    total_amount: total,
                    quota_reset_period: resetPeriod,
                    quota_reset_custom_seconds: resetCustom,
                },
            },
        };
    }

    // 计划对象 → 表单值（编辑时回填）。null 的 allow_* 表示"沿用默认（允许）"。
    function planToForm(plan) {
        const p = plan || {};
        const boolText = function (v) {
            if (v === true) return 'true';
            if (v === false) return 'false';
            return '';
        };
        return {
            title: str(p.title),
            subtitle: str(p.subtitle),
            price_amount: String(num(p.price_amount) || 0),
            duration_unit: DURATION_UNITS.indexOf(p.duration_unit) >= 0 ? p.duration_unit : 'month',
            duration_value: String(toInt(p.duration_value) || (p.duration_unit === 'custom' ? 0 : 1)),
            custom_seconds: String(toInt(p.custom_seconds) || 0),
            total_amount: String(toInt(p.total_amount) || 0),
            max_purchase_per_user: String(toInt(p.max_purchase_per_user) || 0),
            sort_order: String(toInt(p.sort_order) || 0),
            allow_balance_pay: boolText(p.allow_balance_pay),
            allow_wallet_overflow: boolText(p.allow_wallet_overflow),
            quota_reset_period: RESET_PERIODS.indexOf(p.quota_reset_period) >= 0 ? p.quota_reset_period : 'never',
            quota_reset_custom_seconds: String(toInt(p.quota_reset_custom_seconds) || 0),
            upgrade_group: str(p.upgrade_group),
            downgrade_group: str(p.downgrade_group),
            stripe_price_id: str(p.stripe_price_id),
            creem_product_id: str(p.creem_product_id),
            waffo_pancake_product_id: str(p.waffo_pancake_product_id),
            enabled: p.enabled !== false,
        };
    }

    // 时长文案：与后端 calcPlanEndTime 的单位一致。
    function durationText(plan) {
        const p = plan || {};
        const unit = String(p.duration_unit || 'month');
        const value = toInt(p.duration_value);
        const en = { year: 'year', month: 'month', day: 'day', hour: 'hour' };
        const zh = { year: '年', month: '个月', day: '天', hour: '小时' };
        if (unit === 'custom') return { zh: toInt(p.custom_seconds) + ' 秒', en: toInt(p.custom_seconds) + 's' };
        if (!en[unit]) return { zh: '--', en: '--' };
        return {
            zh: value + ' ' + zh[unit],
            en: value + ' ' + en[unit] + (value === 1 ? '' : 's'),
        };
    }

    root.AdminSubscriptionLogic = {
        DURATION_UNITS: DURATION_UNITS,
        RESET_PERIODS: RESET_PERIODS,
        validatePlanForm: validatePlanForm,
        planToForm: planToForm,
        optionalBool: optionalBool,
        normalizeResetPeriod: normalizeResetPeriod,
        durationText: durationText,
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
