// 订阅（用户端）：浏览计划、余额/在线支付购买、我的订阅用量与到期。
//
// 端点全部来自 src/billing/index.js 的 /api/subscription/* 已接线路由：
//   GET  /api/subscription/plans                  → [{plan}]
//   GET  /api/subscription/self                   → {billing_preference, subscriptions, all_subscriptions}
//   POST /api/subscription/balance/pay            → {plan_id, order_trade_no, charged_quota, subscription_id}
//   POST /api/subscription/{epay,stripe,creem,waffo-pancake}/pay
// 支付跳转完全按后端返回值处理（epay: {url, data}；stripe: pay_link；creem/waffo: checkout_url），
// 前端不自建支付流程。可用支付方式取自 /api/user/topup/info。
(function () {
    'use strict';

    const state = {
        plans: [],
        plansById: {},
        subscriptions: [],
        allSubscriptions: [],
        topupInfo: null,
        plan: null,
        method: '',
    };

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
    function perUsd() {
        return (typeof QUOTA_PER_DOLLAR === 'number' && QUOTA_PER_DOLLAR > 0) ? QUOTA_PER_DOLLAR : 500000;
    }
    function fmtUsd(credits) {
        const n = Number(credits) || 0;
        return '$' + (n / perUsd()).toFixed(2);
    }
    function fmtTime(ts) {
        const n = Number(ts) || 0;
        if (!n) return '--';
        try {
            if (typeof formatDate === 'function') return formatDate(n);
            return new Date(n * 1000).toLocaleString();
        } catch (e) { return String(ts); }
    }

    async function api(path, options) {
        const o = options || {};
        const headers = { Accept: 'application/json' };
        if (o.body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetchWithAuth(path, {
            method: o.method || 'GET', headers,
            credentials: 'include',
            body: o.body === undefined ? undefined : JSON.stringify(o.body),
        });
        let json = null;
        try { json = await res.json(); } catch (e) { json = null; }
        if (!json || typeof json !== 'object') {
            return { success: false, message: T('服务器返回异常', 'Unexpected server response') };
        }
        return json;
    }

    // ---------- 文案 ----------

    const DURATION_ZH = { year: '年', month: '个月', day: '天', hour: '小时' };
    const DURATION_EN = { year: 'year', month: 'month', day: 'day', hour: 'hour' };
    const RESET_ZH = { never: '不重置', daily: '每日', weekly: '每周', monthly: '每月' };
    const RESET_EN = { never: 'never', daily: 'daily', weekly: 'weekly', monthly: 'monthly' };
    const STATUS_ZH = { active: '生效中', expired: '已过期', cancelled: '已取消' };
    const STATUS_EN = { active: 'Active', expired: 'Expired', cancelled: 'Cancelled' };

    function durationLabel(plan) {
        const unit = String(plan.duration_unit || 'month');
        const value = Number(plan.duration_value) || 0;
        if (unit === 'custom') {
            const sec = Number(plan.custom_seconds) || 0;
            return T(sec + ' 秒', sec + 's');
        }
        const zhName = DURATION_ZH[unit];
        const enName = DURATION_EN[unit];
        if (!zhName) return '--';
        const english = enName + (value === 1 ? '' : 's');
        return T(value + ' ' + zhName, value + ' ' + english);
    }

    function resetLabel(plan) {
        const period = String(plan.quota_reset_period || 'never');
        if (period === 'custom') {
            const sec = Number(plan.quota_reset_custom_seconds) || 0;
            return T('每 ' + sec + ' 秒', 'every ' + sec + 's');
        }
        return RESET_ZH[period] ? T(RESET_ZH[period], RESET_EN[period]) : T(RESET_ZH.never, RESET_EN.never);
    }

    function statusLabel(status) {
        return STATUS_ZH[status] ? T(STATUS_ZH[status], STATUS_EN[status]) : esc(status);
    }

    // ---------- 我的订阅 ----------

    function usageHtml(sub) {
        const total = Number(sub.amount_total) || 0;
        const used = Number(sub.amount_used) || 0;
        if (total <= 0) {
            return '<div class="sub-row"><span>' + esc(T('已用额度', 'Used')) + '</span><span>'
                + esc(fmtUsd(used)) + '</span></div>';
        }
        const pct = Math.max(0, Math.min(100, Math.round((used / total) * 100)));
        return '<div class="sub-row"><span>' + esc(T('已用额度', 'Used')) + '</span><span>'
            + esc(fmtUsd(used) + ' / ' + fmtUsd(total)) + '</span></div>'
            + '<div class="sub-usage-bar" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100">'
            + '<i style="width:' + pct + '%"></i></div>';
    }

    function subscriptionCard(sub) {
        const plan = state.plansById[sub.plan_id];
        const title = plan ? plan.title
            : T('计划 #' + sub.plan_id, 'Plan #' + sub.plan_id);
        const active = sub.status === 'active';
        return '<div class="sub-card">'
            + '<div class="sub-card-head"><span class="sub-card-title">' + esc(title) + '</span>'
            + '<span class="sub-badge' + (active ? ' is-active' : '') + '">' + esc(statusLabel(sub.status)) + '</span></div>'
            + usageHtml(sub)
            + '<div class="sub-row"><span>' + esc(T('到期时间', 'Expires')) + '</span><span>' + esc(fmtTime(sub.end_time)) + '</span></div>'
            + (Number(sub.next_reset_time) > 0
                ? '<div class="sub-row"><span>' + esc(T('下次重置', 'Next reset')) + '</span><span>' + esc(fmtTime(sub.next_reset_time)) + '</span></div>'
                : '')
            + '</div>';
    }

    // all_subscriptions 含 active，先去重再排序：生效中优先，其次按到期时间倒序。
    function sortSubscriptions(rows) {
        const seen = {};
        const out = [];
        rows.forEach(function (sub) {
            if (!sub || seen[sub.id]) return;
            seen[sub.id] = true;
            out.push(sub);
        });
        out.sort(function (a, b) {
            const av = a.status === 'active' ? 0 : 1;
            const bv = b.status === 'active' ? 0 : 1;
            if (av !== bv) return av - bv;
            return (Number(b.end_time) || 0) - (Number(a.end_time) || 0);
        });
        return out;
    }

    function renderMine() {
        const box = $('sub-mine');
        if (!box) return;
        const list = sortSubscriptions(
            state.allSubscriptions.length ? state.allSubscriptions : state.subscriptions);
        if (!list.length) {
            box.innerHTML = '<div class="empty-state">' + esc(T('暂无订阅', 'No subscriptions yet')) + '</div>';
            return;
        }
        box.innerHTML = list.map(subscriptionCard).join('');
    }

    // ---------- 计划 ----------

    function planCard(plan) {
        const meta = [];
        if (Number(plan.total_amount) > 0) {
            meta.push(esc(T('额度 ', 'Credits ') + fmtUsd(plan.total_amount)));
        }
        meta.push(esc(T('重置：', 'Reset: ') + resetLabel(plan)));
        if (Number(plan.max_purchase_per_user) > 0) {
            meta.push(esc(T('限购 ', 'Limit ') + plan.max_purchase_per_user));
        }
        return '<div class="sub-card">'
            + '<div class="sub-card-head"><span class="sub-card-title">' + esc(plan.title) + '</span></div>'
            + (plan.subtitle ? '<div class="sub-card-sub">' + esc(plan.subtitle) + '</div>' : '')
            + '<div class="sub-price">$' + esc((Number(plan.price_amount) || 0).toFixed(2))
            + ' <small>/ ' + esc(durationLabel(plan)) + '</small></div>'
            + '<div class="sub-meta">' + meta.map(function (m) { return '<span>' + m + '</span>'; }).join('') + '</div>'
            + '<div class="form-actions"><button type="button" class="btn-action" data-action="sub-buy" data-plan-id="'
            + esc(plan.id) + '">' + esc(T('购买', 'Buy')) + '</button></div>'
            + '</div>';
    }

    function renderPlans() {
        const box = $('sub-plans');
        const empty = $('sub-plans-empty');
        if (!box) return;
        box.innerHTML = state.plans.map(planCard).join('');
        if (empty) {
            empty.classList.toggle('is-hidden', state.plans.length > 0);
            // 后端在管理员确认合规条款前对用户隐藏计划：此时说明原因，而不是“暂无计划”。
            empty.textContent = state.topupInfo && state.topupInfo.payment_compliance_confirmed === false
                ? T('订阅购买尚未开放', 'Subscriptions are not open yet')
                : T('暂无可购买的订阅计划', 'No plans are available');
        }
    }

    // ---------- 数据加载 ----------

    async function loadTopupInfo() {
        if (state.topupInfo) return state.topupInfo;
        const res = await api('/api/user/topup/info');
        state.topupInfo = (res && res.success && res.data) ? res.data : {};
        return state.topupInfo;
    }

    async function load() {
        const box = $('sub-mine');
        if (box && !state.subscriptions.length) {
            box.innerHTML = '<div class="empty-state">' + esc(T('加载中...', 'Loading...')) + '</div>';
        }
        const [plansRes, selfRes] = await Promise.all([
            api('/api/subscription/plans'),
            api('/api/subscription/self'),
            loadTopupInfo(),
        ]);

        state.plans = (plansRes && plansRes.success && Array.isArray(plansRes.data))
            ? plansRes.data.map(function (x) { return x && x.plan ? x.plan : x; }).filter(Boolean)
            : [];
        state.plansById = {};
        state.plans.forEach(function (p) { state.plansById[p.id] = p; });

        if (!selfRes || !selfRes.success || !selfRes.data) {
            renderPlans();
            if (box) {
                box.innerHTML = '<div class="empty-state">'
                    + esc((selfRes && selfRes.message) || T('无法读取订阅信息', 'Unable to load subscriptions')) + '</div>';
            }
            return;
        }
        const pick = function (rows) {
            return (Array.isArray(rows) ? rows : [])
                .map(function (x) { return x && x.subscription ? x.subscription : x; })
                .filter(Boolean);
        };
        state.subscriptions = pick(selfRes.data.subscriptions);
        state.allSubscriptions = pick(selfRes.data.all_subscriptions);
        renderMine();
        renderPlans();
    }

    // ---------- 购买 ----------

    const NATIVE_METHODS = ['stripe', 'creem', 'waffo', 'waffo_pancake'];

    function availableMethods(plan, info) {
        const out = [];
        if (plan.allow_balance_pay !== false) {
            out.push({ id: 'balance', label: T('余额支付', 'Wallet balance') });
        }
        if (!info || !info.payment_compliance_confirmed) return out;
        (Array.isArray(info.pay_methods) ? info.pay_methods : []).forEach(function (m) {
            const type = String(m && m.type || '');
            if (!type || NATIVE_METHODS.indexOf(type) >= 0) return;
            out.push({ id: 'epay:' + type, label: String(m.name || type) });
        });
        if (plan.stripe_price_id && info.enable_stripe_topup) out.push({ id: 'stripe', label: 'Stripe' });
        if (plan.creem_product_id && info.enable_creem_topup) out.push({ id: 'creem', label: 'Creem' });
        if (plan.waffo_pancake_product_id && info.enable_waffo_pancake_topup) out.push({ id: 'waffo_pancake', label: 'Waffo Pancake' });
        return out;
    }

    function renderMethods(methods) {
        const box = $('sub-pay-methods');
        const submit = $('sub-pay-submit');
        if (!box) return;
        box.innerHTML = methods.map(function (m) {
            return '<button type="button" class="topup-method-btn' + (m.id === state.method ? ' is-selected' : '')
                + '" data-action="sub-pay-method" data-method="' + esc(m.id) + '">' + esc(m.label) + '</button>';
        }).join('');
        if (submit) submit.disabled = methods.length === 0;
    }

    function selectMethod(id) {
        state.method = id;
        const buttons = document.querySelectorAll('#sub-pay-methods [data-method]');
        for (let i = 0; i < buttons.length; i += 1) {
            buttons[i].classList.toggle('is-selected', buttons[i].dataset.method === id);
        }
        const hint = $('sub-pay-hint');
        if (hint) hint.textContent = id === 'balance'
            ? T('将从账户余额中扣除计划价格。', 'The plan price is deducted from your balance.')
            : '';
    }

    async function openPay(planId) {
        const plan = state.plansById[planId];
        if (!plan) return;
        state.plan = plan;
        const summary = $('sub-pay-summary');
        if (summary) {
            summary.innerHTML = '<strong>' + esc(plan.title) + '</strong><br>'
                + '$' + esc((Number(plan.price_amount) || 0).toFixed(2)) + ' / ' + esc(durationLabel(plan));
        }
        const info = await loadTopupInfo();
        const methods = availableMethods(plan, info);
        state.method = methods.length ? methods[0].id : '';
        renderMethods(methods);
        if (!methods.length) {
            const hint = $('sub-pay-hint');
            if (hint) hint.textContent = T('支付方式尚未配置，请联系管理员。', 'No payment method is configured. Contact the administrator.');
        } else {
            selectMethod(state.method);
        }
        const modal = $('sub-pay-modal');
        if (modal) modal.classList.remove('is-hidden');
    }

    function closePay() {
        const modal = $('sub-pay-modal');
        if (modal) modal.classList.add('is-hidden');
        state.plan = null;
        state.method = '';
    }

    // 后端支付响应：epay → {message:'success', url, data:{...params}}；
    // stripe → data.pay_link；creem / waffo-pancake → data.checkout_url。
    function payUrl(res) {
        const d = res && res.data;
        if (!d || typeof d !== 'object') return null;
        if (d.pay_link) return String(d.pay_link);
        if (d.checkout_url) return String(d.checkout_url);
        if (res.url) {
            const qs = new URLSearchParams(d).toString();
            return qs ? String(res.url) + (String(res.url).indexOf('?') >= 0 ? '&' : '?') + qs : String(res.url);
        }
        return null;
    }

    function openUrl(url) {
        const win = window.open(url, '_blank', 'noopener');
        if (!win) window.location.href = url;
    }

    function methodRequest(method, plan) {
        const body = { plan_id: plan.id };
        if (method === 'balance') return { path: '/api/subscription/balance/pay', body: body };
        if (method.indexOf('epay:') === 0) {
            return { path: '/api/subscription/epay/pay', body: Object.assign({ payment_method: method.slice(5) }, body) };
        }
        if (method === 'stripe') return { path: '/api/subscription/stripe/pay', body: body };
        if (method === 'creem') return { path: '/api/subscription/creem/pay', body: body };
        if (method === 'waffo_pancake') return { path: '/api/subscription/waffo-pancake/pay', body: body };
        return null;
    }

    async function submitPay(btn) {
        const plan = state.plan;
        const method = state.method;
        if (!plan) return;
        const req = methodRequest(method, plan);
        if (!req) {
            showToast(T('请选择支付方式', 'Select a payment method'), 'error');
            return;
        }
        if (btn) btn.disabled = true;
        try {
            const res = await api(req.path, { method: 'POST', body: req.body });
            if (method === 'balance') {
                if (res && res.success) {
                    showToast(T('订阅已开通', 'Subscription activated'), 'success');
                    closePay();
                    state.subscriptions = [];
                    state.allSubscriptions = [];
                    await load();
                    if (typeof loadUserSelf === 'function') loadUserSelf();
                } else {
                    showToast((res && res.message) || T('购买失败', 'Purchase failed'), 'error');
                }
                return;
            }
            const url = (res && res.message === 'success') ? payUrl(res) : null;
            if (!url) {
                const msg = (res && (res.data || res.message)) || T('发起支付失败', 'Unable to start payment');
                showToast(typeof msg === 'string' ? msg : T('发起支付失败', 'Unable to start payment'), 'error');
                return;
            }
            openUrl(url);
            closePay();
            showToast(T('已打开支付页面，完成后点击刷新', 'Payment page opened; refresh when finished'), 'success');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    // ---------- 注册 ----------

    const PageActions = {};
    PageActions['sub-refresh'] = function () {
        state.subscriptions = [];
        state.allSubscriptions = [];
        load();
    };
    PageActions['sub-buy'] = function (el) { openPay(el.dataset.planId); };
    PageActions['sub-pay-cancel'] = function () { closePay(); };
    PageActions['sub-pay-method'] = function (el) { selectMethod(el.dataset.method); };
    PageActions['sub-pay-submit'] = function (el) { submitPay(el); };

    document.addEventListener('click', function (e) {
        const el = e.target instanceof Element ? e.target.closest('[data-action]') : null;
        if (!el) return;
        const handler = PageActions[el.dataset.action];
        if (handler) handler(el, e);
    });

    window.loadSubscriptionPage = function () { return load(); };
})();
