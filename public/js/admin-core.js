// 管理控制台 · 公共层（迭代 F）
//
// 提供四个管理页共用的基础设施：带会话的 fetch、管理员门禁、hash 路由、
// 事件委托、模态框 / 确认框、分页条、复制与下载。各页面模块（admin-channels.js
// 等）通过 Admin.views / Admin.actions 注册自己，不直接互相依赖。
//
// 依赖已有的 preferences.js（语言 / 主题）与 utils.js（showToast、formatDate、
// QUOTA_PER_DOLLAR）；不加载 api.js / ui.js / app.js —— 它们在 DOMContentLoaded
// 时会直接操作 dashboard.html 的 DOM。
(function () {
    'use strict';

    const Logic = window.AdminLogic;
    const ROUTES = ['channels', 'users', 'redemptions', 'models', 'subscriptions', 'dashboard', 'options', 'settings'];

    const Admin = {
        me: null,
        views: {},
        actions: {},
        changes: {},
        submits: {},
        current: '',
        groups: null,
        perUsd: (typeof QUOTA_PER_DOLLAR === 'number' && QUOTA_PER_DOLLAR > 0) ? QUOTA_PER_DOLLAR : Logic.QUOTA_PER_USD,
    };

    // ---------- 语言 / 文本 ----------

    Admin.lang = function () {
        if (window.I18n && typeof window.I18n.isEnglish === 'function') {
            return window.I18n.isEnglish() ? 'en' : 'zh';
        }
        return (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') ? 'en' : 'zh';
    };

    // Keys are the English source strings from the language packs. The second
    // (legacy Chinese) argument is kept as a fallback for dynamic messages that
    // have no pack entry; I18n.t never returns an empty string.
    Admin.L = function (zh, en) {
        if (window.I18n && typeof window.I18n.t === 'function') return window.I18n.t(en || zh, zh);
        return Admin.lang() === 'en' ? (en || zh) : zh;
    };

    // AdminLogic 的校验错误是 {zh, en}；后端错误是字符串。
    Admin.errText = function (error) {
        if (!error) return '';
        if (typeof error === 'string') return error;
        return Admin.L(error.zh, error.en);
    };

    // utils.js 的 escapeHtml 会把 0 当成空串，这里单独实现。
    Admin.esc = function (value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    };

    Admin.toast = function (message, type, duration) {
        if (typeof showToast === 'function') showToast(message, type || 'info', duration || 3000);
    };

    Admin.fmtTime = function (ts) {
        const n = Number(ts);
        if (!Number.isFinite(n) || n <= 0) return '--';
        return typeof formatDate === 'function' ? formatDate(n) : new Date(n * 1000).toLocaleString();
    };

    Admin.fmtUsd = function (quota) {
        return Logic.formatUsd(quota, Admin.perUsd);
    };

    // ---------- 网络 ----------

    function storedUserId() {
        try { return localStorage.getItem('userId'); } catch (e) { return null; }
    }

    Admin.toLogin = function () {
        try { localStorage.removeItem('userId'); } catch (e) { /* ignore */ }
        window.location.href = 'login.html';
    };

    // 统一返回后端信封 {success, message, data} 并附带 http_status。
    // 管理端接口对业务错误多数返回 HTTP 200 + success:false，少数返回 403/404，
    // 所以无论状态码如何都尝试解析 JSON；只有 401 视为会话失效。
    Admin.api = async function (path, opts) {
        const o = opts || {};
        const headers = { Accept: 'application/json' };
        const uid = storedUserId();
        if (uid) headers['New-Api-User'] = uid;
        const init = { method: o.method || 'GET', headers: headers, credentials: 'include' };
        if (o.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(o.body);
        }
        let url = path;
        if (o.query) {
            const qs = new URLSearchParams();
            Object.keys(o.query).forEach(function (key) {
                const v = o.query[key];
                if (v !== undefined && v !== null && v !== '') qs.set(key, String(v));
            });
            const s = qs.toString();
            if (s) url += (url.indexOf('?') >= 0 ? '&' : '?') + s;
        }
        let res;
        try {
            res = await fetch(url, init);
        } catch (e) {
            return {
                success: false, http_status: 0,
                message: Admin.L('网络错误，请稍后重试', 'Network error, please try again.'),
            };
        }
        if (res.status === 401 && !o.keepOn401) {
            Admin.toLogin();
            return { success: false, http_status: 401, message: 'unauthorized' };
        }
        let json = null;
        try { json = await res.json(); } catch (e) { json = null; }
        if (!json || typeof json !== 'object' || Array.isArray(json)) {
            return {
                success: false, http_status: res.status,
                message: Admin.L('服务器返回异常（HTTP ' + res.status + '）', 'Unexpected server response (HTTP ' + res.status + ')'),
            };
        }
        json.http_status = res.status;
        if (json.success !== true && !json.message) {
            json.message = Admin.L('请求失败（HTTP ' + res.status + '）', 'Request failed (HTTP ' + res.status + ')');
        }
        return json;
    };

    // GET /api/group/ → 分组名数组；渠道筛选、渠道表单、用户表单共用，缓存一次。
    Admin.loadGroups = async function (force) {
        if (Admin.groups && !force) return Admin.groups;
        const res = await Admin.api('/api/group/');
        Admin.groups = (res.success && Array.isArray(res.data)) ? res.data.map(String) : ['default'];
        return Admin.groups;
    };

    // ---------- 交互小工具 ----------

    // 异步操作期间禁用按钮，防止重复提交；busyText 为空则保留原文案。
    Admin.withBusy = async function (btn, fn, busyText) {
        if (!btn) return fn();
        if (btn.disabled) return undefined;
        const original = btn.textContent;
        btn.disabled = true;
        if (busyText) btn.textContent = busyText;
        try {
            return await fn();
        } finally {
            btn.disabled = false;
            if (busyText) btn.textContent = original;
        }
    };

    Admin.copy = async function (text, okMessage) {
        const value = String(text === null || text === undefined ? '' : text);
        let done = false;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(value);
                done = true;
            }
        } catch (e) { done = false; }
        if (!done) {
            // 非安全上下文（http）下 Clipboard API 不可用，退回 execCommand。
            const ta = document.createElement('textarea');
            ta.value = value;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { done = document.execCommand('copy'); } catch (e) { done = false; }
            ta.remove();
        }
        Admin.toast(done ? (okMessage || Admin.L('已复制', 'Copied')) : Admin.L('复制失败，请重试', 'Copy failed, please try again.'),
            done ? 'success' : 'error');
        return done;
    };

    Admin.download = function (filename, text) {
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    };

    // ---------- 模态框 ----------

    Admin.openModal = function (id) {
        const modal = document.getElementById(id);
        if (!modal) return null;
        modal.classList.remove('is-hidden');
        const focusable = modal.querySelector('input:not([type="hidden"]):not([disabled]), select, textarea');
        if (focusable) setTimeout(function () { focusable.focus(); }, 30);
        return modal;
    };

    Admin.closeModal = function (id) {
        const modal = document.getElementById(id);
        if (modal) modal.classList.add('is-hidden');
    };

    // 确认框：resolve(true|false)，不 reject，调用方用 `if (!(await Admin.confirm(...))) return;`
    let confirmResolve = null;
    function settleConfirm(result) {
        const modal = document.getElementById('confirm-modal');
        if (modal) modal.classList.add('is-hidden');
        const resolve = confirmResolve;
        confirmResolve = null;
        if (resolve) resolve(result);
    }

    Admin.confirm = function (message, opts) {
        const o = opts || {};
        const modal = document.getElementById('confirm-modal');
        if (!modal) return Promise.resolve(window.confirm(message));
        if (confirmResolve) settleConfirm(false);
        document.getElementById('confirm-modal-title').textContent = o.title || Admin.L('请确认', 'Please confirm');
        document.getElementById('confirm-modal-message').textContent = message;
        const okBtn = document.getElementById('confirm-modal-ok');
        okBtn.textContent = o.confirmText || Admin.L('确认', 'Confirm');
        okBtn.classList.toggle('btn-danger', !!o.danger);
        document.getElementById('confirm-modal-cancel').textContent = o.cancelText || Admin.L('取消', 'Cancel');
        modal.classList.remove('is-hidden');
        setTimeout(function () { okBtn.focus(); }, 30);
        return new Promise(function (resolve) { confirmResolve = resolve; });
    };

    // 通用结果框（批量测试结果、新生成的兑换码等）。bodyHtml 必须由调用方转义。
    Admin.showResult = function (title, bodyHtml) {
        document.getElementById('result-modal-title').textContent = title;
        document.getElementById('result-modal-body').innerHTML = bodyHtml;
        Admin.openModal('result-modal');
    };

    // ---------- 分页条 ----------

    Admin.renderPager = function (el, state, prefix) {
        if (!el) return;
        const total = Number(state.total) || 0;
        const pages = Logic.pageCount(total, state.page_size);
        const page = Math.min(Math.max(Number(state.page) || 1, 1), pages);
        el.classList.toggle('is-hidden', total === 0);
        el.innerHTML =
            '<span class="page-info">' + Admin.esc(Admin.L('共 ' + total + ' 条', total + ' total')) + '</span>'
            + '<button type="button" class="btn-page" data-action="' + prefix + '-prev"' + (page <= 1 ? ' disabled' : '') + '>'
            + Admin.esc(Admin.L('上一页', 'Prev')) + '</button>'
            + '<span class="page-info">' + Admin.esc(Admin.L('第 ' + page + ' / ' + pages + ' 页', 'Page ' + page + ' / ' + pages)) + '</span>'
            + '<button type="button" class="btn-page" data-action="' + prefix + '-next"' + (page >= pages ? ' disabled' : '') + '>'
            + Admin.esc(Admin.L('下一页', 'Next')) + '</button>';
    };

    Admin.statusBadge = function (kind, text) {
        return '<span class="status-badge status-' + kind + '">' + Admin.esc(text) + '</span>';
    };

    Admin.emptyRow = function (colspan, text) {
        return '<tr><td colspan="' + colspan + '" class="table-empty-cell">' + Admin.esc(text) + '</td></tr>';
    };

    // ---------- 侧边栏 / 路由 ----------

    function closeSidebar() {
        const sidebar = document.getElementById('sidebar');
        const toggle = document.getElementById('mobile-menu-toggle');
        if (sidebar) sidebar.classList.remove('open');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }

    function toggleSidebar() {
        const sidebar = document.getElementById('sidebar');
        const toggle = document.getElementById('mobile-menu-toggle');
        if (!sidebar) return;
        const open = sidebar.classList.toggle('open');
        if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    function routeFromHash() {
        const raw = window.location.hash.replace(/^#\/?/, '');
        return ROUTES.indexOf(raw) >= 0 ? raw : ROUTES[0];
    }

    function showView(name) {
        // 看板轮询只在看板可见时运行；离开页面立即停止，避免后台刷新。
        if (name !== 'dashboard' && window.DashboardStream && typeof window.DashboardStream.stopAll === 'function') {
            window.DashboardStream.stopAll();
        }
        Admin.current = name;
        document.querySelectorAll('.nav-item[data-nav]').forEach(function (el) {
            el.classList.toggle('active', el.dataset.nav === name);
        });
        document.querySelectorAll('.view-section').forEach(function (el) {
            el.classList.toggle('active', el.id === 'view-' + name);
        });
        const view = Admin.views[name];
        if (view && typeof view.show === 'function') view.show();
        closeSidebar();
    }

    Admin.navigate = function (name) {
        const target = '#/' + name;
        if (window.location.hash === target) showView(name);
        else window.location.hash = target;
    };

    // ---------- 门禁 ----------

    function showGate(message, withDashboardLink) {
        const gate = document.getElementById('admin-gate');
        if (!gate) return;
        gate.classList.remove('is-hidden');
        // 去掉静态 i18n 标记，否则切换语言时 preferences.js 会把提示改回"正在验证..."。
        gate.removeAttribute('data-i18n-zh');
        gate.removeAttribute('data-i18n-en');
        gate.innerHTML = '<div>' + Admin.esc(message) + '</div>'
            + (withDashboardLink
                ? '<div class="admin-gate-actions"><a class="btn-action" href="dashboard.html">'
                    + Admin.esc(Admin.L('返回控制台', 'Back to console')) + '</a></div>'
                : '');
        document.querySelectorAll('.view-section').forEach(function (el) { el.classList.remove('active'); });
        const nav = document.getElementById('admin-nav');
        if (nav) nav.classList.add('is-hidden');
    }

    function renderProfile() {
        const me = Admin.me;
        if (!me) return;
        const nameEl = document.getElementById('display-username');
        const roleEl = document.getElementById('display-quota');
        if (nameEl) nameEl.textContent = me.username || '--';
        if (roleEl) {
            const kind = Logic.roleKind(me.role);
            roleEl.textContent = kind === 'root' ? Admin.L('超级管理员', 'Root admin')
                : (kind === 'admin' ? Admin.L('管理员', 'Admin') : Admin.L('普通用户', 'User'));
        }
    }

    async function loadBrand() {
        let brand = '';
        try {
            const res = await fetch('/config');
            const json = await res.json();
            brand = (json && (json.apiName || json.defaultName)) || '';
        } catch (e) { brand = ''; }
        if (!brand) return;
        const el = document.querySelector('.logo-area h1');
        if (el) el.textContent = brand;
        Admin.brand = brand;
        document.title = brand + ' - ' + Admin.L('管理控制台', 'Admin Console');
    }

    async function boot() {
        loadBrand();
        const res = await Admin.api('/api/user/self', { keepOn401: true });
        if (res.http_status === 401 || (res.http_status === 403 && !res.success)) {
            Admin.toLogin();
            return;
        }
        if (!res.success || !res.data) {
            showGate(res.message || Admin.L('无法获取当前用户信息', 'Unable to load the current user'), true);
            return;
        }
        Admin.me = res.data;
        renderProfile();
        if (Number(res.data.role) < Logic.ROLE_ADMIN) {
            showGate(Admin.L('需要管理员权限才能访问管理控制台', 'Administrator permission is required to open the admin console'), true);
            return;
        }
        const gate = document.getElementById('admin-gate');
        if (gate) gate.classList.add('is-hidden');
        window.addEventListener('hashchange', function () { showView(routeFromHash()); });
        showView(routeFromHash());
    }

    // ---------- 事件委托 ----------

    Admin.actions['toggle-sidebar'] = toggleSidebar;
    Admin.actions['logout'] = function () {
        Admin.api('/api/user/logout', { keepOn401: true }).finally(Admin.toLogin);
    };
    Admin.actions['close-modal'] = function (el) {
        const modal = el.closest('.modal');
        if (!modal) return;
        if (modal.id === 'confirm-modal') settleConfirm(false);
        else modal.classList.add('is-hidden');
    };
    Admin.actions['confirm-ok'] = function () { settleConfirm(true); };

    document.addEventListener('click', function (e) {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        const navEl = target.closest('[data-nav]');
        if (navEl) {
            e.preventDefault();
            Admin.navigate(navEl.dataset.nav);
            return;
        }
        const el = target.closest('[data-action]');
        if (!el || el.disabled) return;
        const handler = Admin.actions[el.dataset.action];
        if (!handler) return;
        e.preventDefault();
        handler(el, e);
    });

    document.addEventListener('change', function (e) {
        const target = e.target instanceof Element ? e.target : null;
        const el = target ? target.closest('[data-change]') : null;
        if (!el) return;
        const handler = Admin.changes[el.dataset.change];
        if (handler) handler(el, e);
    });

    document.addEventListener('submit', function (e) {
        const form = e.target instanceof Element ? e.target.closest('form[data-submit]') : null;
        if (!form) return;
        e.preventDefault();
        const handler = Admin.submits[form.dataset.submit];
        if (handler) handler(form, e);
    });

    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        const open = Array.prototype.slice.call(document.querySelectorAll('.modal:not(.is-hidden)'));
        if (!open.length) return;
        const top = open[open.length - 1];
        if (top.id === 'confirm-modal') settleConfirm(false);
        else top.classList.add('is-hidden');
    });

    // 切换语言后，动态渲染的表格 / 徽章需要重画（静态文案由 preferences.js 处理）。
    document.addEventListener('languageChanged', function () {
        renderProfile();
        if (Admin.brand) document.title = Admin.brand + ' - ' + Admin.L('管理控制台', 'Admin Console');
        const view = Admin.views[Admin.current];
        if (view && typeof view.render === 'function') view.render();
    });

    window.Admin = Admin;

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
