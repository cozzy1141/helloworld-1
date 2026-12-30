// 管理控制台 · 系统设置纯逻辑（P0-3）
//
// 只做不依赖 DOM / 网络的换算与校验，规则逐条对照后端：
//   * 键白名单 / bool / num / json 的取值规则 —— src/option_registry.js
//     validateOptionWrite；
//   * 请求策略（含渠道亲和）的取值枚举 —— src/option_request_policy.js
//     validateRequestPolicyPatch。
// 前端校验只为提前提示，落库仍以后端为准。
(function (root) {
    'use strict';

    const Logic = root.AdminLogic;
    const Schema = root.AdminSettingsSchema;
    if (!Logic || !Schema) throw new Error('admin-settings-logic requires admin-logic.js and admin-settings-schema.js');

    const ERR = {
        number: { zh: '必须是数字', en: 'Must be a number' },
        integer: { zh: '必须是整数', en: 'Must be an integer' },
        min: { zh: '不能小于 ', en: 'Must be at least ' },
        max: { zh: '不能大于 ', en: 'Must be at most ' },
        json: { zh: '不是合法的 JSON', en: 'Invalid JSON' },
        jsonArray: { zh: '必须是 JSON 数组', en: 'Must be a JSON array' },
        jsonObject: { zh: '必须是 JSON 对象', en: 'Must be a JSON object' },
        statusCodes: { zh: '状态码须形如 429,500-503', en: 'Use codes like 429,500-503' },
        select: { zh: '取值不在允许范围内', en: 'Value is not allowed' },
    };

    function inputId(key) { return 'set-' + String(key); }

    // src/option_request_policy.js parseStatusCodeRanges 的前端镜像：
    // 逗号（含全角）分隔，每段 3 位码或 3 位-3 位区间，范围 100-599。
    function validStatusCodeList(raw) {
        const text = String(raw === undefined || raw === null ? '' : raw).trim().replace(/，/g, ',');
        if (!text) return true;
        for (const seg of text.split(',')) {
            const token = seg.replace(/\s/g, '');
            if (!token) continue;
            const m = /^(\d{3})(?:-(\d{3}))?$/.exec(token);
            if (!m) return false;
            const start = Number(m[1]);
            const end = m[2] === undefined ? start : Number(m[2]);
            if (start < 100 || start > 599 || end < 100 || end > 599 || end < start) return false;
        }
        return true;
    }

    // 服务器值 -> 输入框值。私密键服务器不回传，输入框留空（留空即不修改）。
    function displayValue(field, stored) {
        const raw = stored === undefined || stored === null ? '' : String(stored);
        if (field.type === 'json' || field.type === 'jsonArray') return Logic.prettyJson(raw || (field.type === 'jsonArray' ? '[]' : '{}'));
        if (field.type === 'bool') return Logic.parseBoolOption(raw);
        // 空字符串在请求策略里按 Go 口径落库成 `""`（两个引号），回显时还原。
        if (field.type === 'select' && raw === '""') return '';
        return raw;
    }

    // 输入框值 -> 后端接受的字符串。与 validateOptionWrite 的落库形式一致。
    function coerce(field, raw) {
        const type = field.type;
        if (type === 'bool') return { ok: true, value: raw ? 'true' : 'false' };
        if (type === 'int' || type === 'num') {
            const text = String(raw === undefined || raw === null ? '' : raw).trim();
            if (text === '' || !Number.isFinite(Number(text))) return { ok: false, error: ERR.number };
            const n = Number(text);
            if (type === 'int' && !Number.isInteger(n)) return { ok: false, error: ERR.integer };
            if (field.min !== undefined && n < field.min) {
                return { ok: false, error: { zh: ERR.min.zh + field.min, en: ERR.min.en + field.min } };
            }
            if (field.max !== undefined && n > field.max) {
                return { ok: false, error: { zh: ERR.max.zh + field.max, en: ERR.max.en + field.max } };
            }
            return { ok: true, value: String(n) };
        }
        if (type === 'json' || type === 'jsonArray') {
            const text = String(raw === undefined || raw === null ? '' : raw).trim();
            let parsed;
            try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: ERR.json }; }
            if (type === 'jsonArray') {
                if (!Array.isArray(parsed)) return { ok: false, error: ERR.jsonArray };
            } else if (!Logic.isPlainObject(parsed)) {
                return { ok: false, error: ERR.jsonObject };
            }
            return { ok: true, value: JSON.stringify(parsed) };
        }
        // text / secret / textarea / select：后端按字符串原样保存。
        const value = String(raw === undefined || raw === null ? '' : raw);
        if (field.format === 'statusCodes' && !validStatusCodeList(value)) {
            return { ok: false, error: ERR.statusCodes };
        }
        if (type === 'select' && Array.isArray(field.options)) {
            const allowed = field.options.map(function (o) { return String(o[0]); });
            if (allowed.indexOf(value) < 0) return { ok: false, error: ERR.select };
        }
        return { ok: true, value: value };
    }

    // 只提交与服务器值不同的键；私密键留空表示"不修改"。
    function buildPatch(section, nextValues, loaded) {
        const errors = [];
        const patch = {};
        const changed = [];
        const base = loaded || {};
        const next = nextValues || {};
        (section.fields || []).forEach(function (field) {
            const key = field.key;
            let input;
            if (Object.prototype.hasOwnProperty.call(next, key)) input = next[key];
            else if (field.type === 'bool') input = false;
            else input = base[key] === undefined ? '' : displayValue(field, base[key]);
            const r = coerce(field, input);
            if (!r.ok) { errors.push({ key: key, error: r.error }); return; }
            if (field.type === 'secret' && r.value === '' && (base[key] === undefined || base[key] === '')) return;
            // 与已有改动判定共用同一套归一化（admin-logic.js changedOptionKeys）。
            const before = {};
            const after = {};
            // 回显口径比较：请求策略的空串在服务端是 `""`，不能当成未保存改动。
            before[key] = displayValue(field, base[key]);
            after[key] = r.value;
            if (Logic.changedOptionKeys(before, after).length === 0) return;
            patch[key] = r.value;
            changed.push(key);
        });
        return { ok: errors.length === 0, errors: errors, patch: patch, changed: changed };
    }

    // 保存口径：请求策略走 PATCH /api/option/request_policy（枚举 / 亲和规则按整份
    // 快照校验）；其余键走通用 PUT /api/option/，一次一个 {key, value}。
    function saveRequests(section, patch) {
        const keys = Object.keys(patch || {});
        if (section.save === 'request_policy') {
            return [{ method: 'PATCH', path: '/api/option/request_policy', body: { options: patch }, keys: keys }];
        }
        return keys.map(function (key) {
            return { method: 'PUT', path: '/api/option/', body: { key: key, value: patch[key] }, keys: [key] };
        });
    }

    // Passkey 域名改动的影响描述（服务端 change 结构见 src/auth/passkey_domains.js）。
    function describePasskeyChange(change) {
        const c = change || {};
        const known = Number(c.affected_credentials || 0);
        const unknown = Number(c.unknown_credentials || 0);
        const removed = Array.isArray(c.removed_rp_ids) ? c.removed_rp_ids : [];
        return {
            required: !!c.confirmation_required,
            removed: removed,
            known: known,
            unknown: unknown,
            zh: '将移除 RP ID：' + (removed.join('、') || '无')
                + '；受影响 Passkey ' + known + ' 个，未知 ' + unknown + ' 个。',
            en: 'Removing RP IDs: ' + (removed.join(', ') || 'none')
                + '; affected passkeys: ' + known + ', unknown: ' + unknown + '.',
        };
    }

    root.AdminSettingsLogic = {
        SECTIONS: Schema.SECTIONS,
        FIELDS: Schema.FIELDS,
        inputId: inputId,
        displayValue: displayValue,
        coerce: coerce,
        buildPatch: buildPatch,
        saveRequests: saveRequests,
        describePasskeyChange: describePasskeyChange,
        validStatusCodeList: validStatusCodeList,
        ERR: ERR,
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
