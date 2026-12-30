// 个人设置（GAP-055）：账户资料与通知/隐私偏好。
// 端点全部为真实后端路由：GET /api/user/self、PUT /api/user/self。
// 页面由 ui.js 动态注入，脚本不会自动执行，所以这里用 document 级事件委托 +
// page-loaded 事件初始化，而不是依赖页面内联脚本。
(function () {
    'use strict';

    function en() {
        if (typeof isEnglish === 'function') return isEnglish();
        return (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en');
    }
    function T(zh, english) {
        if (window.I18n && typeof window.I18n.t === 'function') return window.I18n.t(english || zh, zh);
        return en() ? (english || zh) : zh;
    }
    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v === null || v === undefined ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
    }

    let current = null;

    async function api(path, options) {
        const o = options || {};
        const headers = { Accept: 'application/json' };
        if (o.body !== undefined) headers['Content-Type'] = 'application/json';
        const init = {
            method: o.method || 'GET',
            headers: headers,
            credentials: 'include',
        };
        if (o.body !== undefined) init.body = JSON.stringify(o.body);
        const res = await fetchWithAuth(path, init);
        let json = null;
        try { json = await res.json(); } catch (e) { json = null; }
        if (!json || typeof json !== 'object') {
            return { success: false, message: T('服务器返回异常', 'Unexpected server response') };
        }
        return json;
    }

    function parseSetting(raw) {
        if (!raw) return {};
        if (typeof raw === 'object') return raw;
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (e) { return {}; }
    }

    function fill() {
        if (!current) return;
        const username = $('profile-username');
        const display = $('profile-display-name');
        const remark = $('profile-remark');
        if (username) username.value = current.username || '';
        if (display) display.value = current.display_name || '';
        if (remark) remark.value = current.remark || '';

        const setting = parseSetting(current.setting);
        const notify = $('pref-notify-type');
        if (notify) notify.value = setting.notify_type || '';
        const email = $('pref-notification-email');
        if (email) email.value = setting.notification_email || '';
        const webhook = $('pref-webhook-url');
        if (webhook) webhook.value = setting.webhook_url || '';
        const bark = $('pref-bark-url');
        if (bark) bark.value = setting.bark_url || '';
        const gotify = $('pref-gotify-url');
        if (gotify) gotify.value = setting.gotify_url || '';
        const threshold = $('pref-threshold');
        if (threshold) threshold.value = Number(setting.quota_warning_threshold) || 0;
        const warning = $('pref-warning-enabled');
        if (warning) warning.checked = setting.quota_warning_enabled === true;
        const ip = $('pref-record-ip');
        if (ip) ip.checked = setting.record_ip_log === true;
        updateConditionalFields();
    }

    function updateConditionalFields() {
        const notify = $('pref-notify-type');
        const value = notify ? notify.value : '';
        const pairs = {
            email: 'pref-email-group', webhook: 'pref-webhook-group',
            bark: 'pref-bark-group', gotify: 'pref-gotify-group',
        };
        Object.keys(pairs).forEach(function (key) {
            const el = $(pairs[key]);
            if (el) el.classList.toggle('is-hidden', key !== value);
        });
    }

    async function initAccountTab() {
        const res = await api('/api/user/self');
        if (!res.success || !res.data) return;
        current = res.data;
        fill();
    }
    window.initAccountTab = initAccountTab;

    async function saveProfile(form) {
        const username = ($('profile-username').value || '').trim();
        const displayName = ($('profile-display-name').value || '').trim();
        const remark = ($('profile-remark').value || '').trim();
        if (username.length < 3 || username.length > 20) {
            showToast(T('用户名长度需为 3-20 个字符', 'Username must be 3-20 characters'), 'error');
            return;
        }
        if (displayName.length > 30) {
            showToast(T('显示名称不能超过 30 个字符', 'Display name is limited to 30 characters'), 'error');
            return;
        }
        const btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
            const res = await api('/api/user/self', {
                method: 'PUT', body: { username, display_name: displayName, remark },
            });
            if (!res.success) {
                showToast(res.message || T('保存失败', 'Save failed'), 'error');
                return;
            }
            showToast(T('账户资料已保存', 'Profile saved'), 'success');
            await initAccountTab();
            if (typeof loadUserSelf === 'function') loadUserSelf();
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function savePreferences(form) {
        const notifyType = $('pref-notify-type').value;
        const thresholdRaw = $('pref-threshold').value;
        const threshold = Number(thresholdRaw);
        if (!Number.isFinite(threshold) || threshold < 0) {
            showToast(T('阈值必须是不小于 0 的数字', 'Threshold must be a number >= 0'), 'error');
            return;
        }
        const setting = {
            notify_type: notifyType,
            quota_warning_threshold: Math.floor(threshold),
            quota_warning_enabled: $('pref-warning-enabled').checked,
            record_ip_log: $('pref-record-ip').checked,
        };
        if (notifyType === 'email') setting.notification_email = ($('pref-notification-email').value || '').trim();
        if (notifyType === 'webhook') setting.webhook_url = ($('pref-webhook-url').value || '').trim();
        if (notifyType === 'bark') setting.bark_url = ($('pref-bark-url').value || '').trim();
        if (notifyType === 'gotify') setting.gotify_url = ($('pref-gotify-url').value || '').trim();
        if (notifyType && notifyType !== 'email') {
            const urlKey = { webhook: 'webhook_url', bark: 'bark_url', gotify: 'gotify_url' }[notifyType];
            if (!/^https?:\/\//i.test(setting[urlKey] || '')) {
                showToast(T('请填写合法的 http(s) 推送地址', 'Enter a valid http(s) URL'), 'error');
                return;
            }
        }
        const btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
            // PUT /api/user/self 的 setting 补丁由后端 mergeUserSetting 白名单合并，
            // 未提交的渠道配置保持原值；独立的 PUT /api/user/setting 在本分支未接线。
            const res = await api('/api/user/self', { method: 'PUT', body: { setting } });
            if (!res.success) {
                showToast(res.message || T('保存失败', 'Save failed'), 'error');
                return;
            }
            showToast(T('偏好已保存', 'Preferences saved'), 'success');
            await initAccountTab();
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    document.addEventListener('submit', function (e) {
        const form = e.target;
        if (!(form instanceof HTMLFormElement)) return;
        if (form.id === 'profile-form') { e.preventDefault(); saveProfile(form); }
        else if (form.id === 'preferences-form') { e.preventDefault(); savePreferences(form); }
    });

    const PageActions = {};
    PageActions['profile-reset'] = function () { fill(); };
    PageActions['preferences-reset'] = function () { fill(); };
    document.addEventListener('click', function (e) {
        const el = e.target instanceof Element ? e.target.closest('[data-action]') : null;
        if (!el) return;
        const handler = PageActions[el.dataset.action];
        if (handler) handler(el);
    });

    document.addEventListener('change', function (e) {
        if (e.target && e.target.id === 'pref-notify-type') updateConditionalFields();
    });
})();
