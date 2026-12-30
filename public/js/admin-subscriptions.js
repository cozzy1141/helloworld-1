// 订阅管理（P0-2，管理端）：计划 CRUD、按计划重置、用户订阅查看/绑定/重置/失效/删除。
//
// 端点为 src/billing/index.js handleSubscriptionAdmin 已接线的 /api/subscription/admin/*：
//   GET/POST      /plans                         列表 / 新建
//   PUT|PATCH     /plans/:id                     更新 / 启停
//   POST          /plans/:id/subscriptions/reset 重置该计划全部生效订阅
//   GET           /users/:id/subscriptions       某用户的全部订阅
//   POST          /users/:id/subscriptions       绑定计划
//   POST          /users/:id/subscriptions/reset 按计划重置该用户
//   POST          /user_subscriptions/:id/invalidate
//   DELETE        /user_subscriptions/:id
(function () {
    'use strict';

    const Logic = window.AdminSubscriptionLogic;
    const Admin = window.Admin;
    if (!Admin || !Logic) return;

    const L = Admin.L;

    const state = {
        plans: [],
        planById: {},
        editing: null,
        userId: 0,
        subs: [],
    };

    function $(id) { return document.getElementById(id); }
    const fmtUsd = Admin.fmtUsd;

    const RESET_ZH = { never: '不重置', daily: '每日', weekly: '每周', monthly: '每月' };
    const RESET_EN = { never: 'Never', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
    const STATUS_KIND = { active: 'enabled', expired: 'warning', cancelled: 'muted' };
    const STATUS_ZH = { active: '生效中', expired: '已过期', cancelled: '已取消' };
    const STATUS_EN = { active: 'Active', expired: 'Expired', cancelled: 'Cancelled' };

    function resetLabel(plan) {
        const period = String(plan.quota_reset_period || 'never');
        if (period === 'custom') {
            const sec = Number(plan.quota_reset_custom_seconds) || 0;
            return L('每 ' + sec + ' 秒', 'every ' + sec + 's');
        }
        return RESET_ZH[period] ? L(RESET_ZH[period], RESET_EN[period]) : L(RESET_ZH.never, RESET_EN.never);
    }

    function statusBadge(status) {
        const key = String(status || '');
        const text = STATUS_ZH[key] ? L(STATUS_ZH[key], STATUS_EN[key]) : key;
        return Admin.statusBadge(STATUS_KIND[key] || 'muted', text);
    }

    // ---------- 计划 ----------

    function planRows() {
        const body = $('subplan-table-body');
        if (!body) return;
        if (!state.plans.length) {
            body.innerHTML = Admin.emptyRow(7, L('暂无订阅计划', 'No subscription plans yet'));
            return;
        }
        body.innerHTML = state.plans.map(function (p) {
            const duration = Logic.durationText(p);
            const reset = resetLabel(p);
            const groups = [p.upgrade_group ? '↑' + p.upgrade_group : '', p.downgrade_group ? '↓' + p.downgrade_group : '']
                .filter(Boolean).join(' ');
            return '<tr>'
                + '<td><div>' + Admin.esc(p.title) + '</div>'
                + (p.subtitle ? '<div class="field-hint">' + Admin.esc(p.subtitle) + '</div>' : '') + '</td>'
                + '<td>$' + Admin.esc((Number(p.price_amount) || 0).toFixed(2)) + '</td>'
                + '<td>' + Admin.esc(duration[Admin.lang() === 'en' ? 'en' : 'zh']) + '</td>'
                + '<td>' + Admin.esc(fmtUsd(p.total_amount)) + '</td>'
                + '<td>' + Admin.esc(reset) + '</td>'
                + '<td>' + Admin.esc(groups || '--') + '</td>'
                + '<td>' + (p.enabled
                    ? Admin.statusBadge('enabled', L('已启用', 'Enabled'))
                    : Admin.statusBadge('disabled', L('已停用', 'Disabled'))) + '</td>'
                + '<td class="cell-actions">'
                + '<button type="button" class="btn-text" data-action="subplan-edit" data-id="' + Admin.esc(p.id) + '">' + Admin.esc(L('编辑', 'Edit')) + '</button>'
                + '<button type="button" class="btn-text" data-action="subplan-toggle" data-id="' + Admin.esc(p.id) + '">'
                + Admin.esc(p.enabled ? L('停用', 'Disable') : L('启用', 'Enable')) + '</button>'
                + '<button type="button" class="btn-text" data-action="subplan-reset" data-id="' + Admin.esc(p.id) + '">' + Admin.esc(L('重置用量', 'Reset usage')) + '</button>'
                + '</td>'
                + '</tr>';
        }).join('');
    }

    function fillGroupSelect(select, value) {
        if (!select) return;
        const groups = (Admin.groups || ['default']).slice();
        select.innerHTML = '<option value="">' + Admin.esc(L('不改变分组', 'No group change')) + '</option>'
            + groups.map(function (g) {
                return '<option value="' + Admin.esc(g) + '"' + (g === value ? ' selected' : '') + '>' + Admin.esc(g) + '</option>';
            }).join('');
    }

    function syncCustomFields() {
        const unit = $('subplan-duration-unit');
        const customRow = $('subplan-custom-seconds-row');
        if (unit && customRow) customRow.classList.toggle('is-hidden', unit.value !== 'custom');
        const period = $('subplan-reset-period');
        const resetRow = $('subplan-reset-seconds-row');
        if (period && resetRow) resetRow.classList.toggle('is-hidden', period.value !== 'custom');
    }

    async function openPlanForm(plan) {
        state.editing = plan || null;
        await Admin.loadGroups();
        const form = $('subplan-form');
        if (!form) return;
        form.reset();
        const f = plan ? Logic.planToForm(plan) : {
            duration_unit: 'month', duration_value: '1', quota_reset_period: 'never', enabled: true,
        };
        const set = function (id, value) {
            const el = $(id);
            if (!el) return;
            if (el.type === 'checkbox') el.checked = !!value;
            else el.value = value === null || value === undefined ? '' : String(value);
        };
        set('subplan-title', f.title);
        set('subplan-subtitle', f.subtitle);
        set('subplan-price', f.price_amount === undefined ? '0' : f.price_amount);
        set('subplan-duration-unit', f.duration_unit);
        set('subplan-duration-value', f.duration_value);
        set('subplan-custom-seconds', f.custom_seconds);
        set('subplan-total-amount', f.total_amount);
        set('subplan-max-per-user', f.max_purchase_per_user);
        set('subplan-sort-order', f.sort_order);
        set('subplan-allow-balance', f.allow_balance_pay === undefined ? '' : f.allow_balance_pay);
        set('subplan-allow-overflow', f.allow_wallet_overflow === undefined ? '' : f.allow_wallet_overflow);
        set('subplan-reset-period', f.quota_reset_period);
        set('subplan-reset-seconds', f.quota_reset_custom_seconds);
        set('subplan-stripe-price', f.stripe_price_id);
        set('subplan-creem-product', f.creem_product_id);
        set('subplan-pancake-product', f.waffo_pancake_product_id);
        set('subplan-enabled', f.enabled !== false);
        fillGroupSelect($('subplan-upgrade-group'), f.upgrade_group || '');
        fillGroupSelect($('subplan-downgrade-group'), f.downgrade_group || '');
        const title = $('subplan-form-title');
        if (title) title.textContent = plan ? L('编辑订阅计划', 'Edit plan') : L('新建订阅计划', 'New plan');
        syncCustomFields();
        previewTotal();
        Admin.openModal('subplan-modal');
    }

    function previewTotal() {
        const hint = $('subplan-total-hint');
        const el = $('subplan-total-amount');
        if (!hint || !el) return;
        hint.textContent = L('额度 ' + fmtUsd(el.value), 'Credits ' + fmtUsd(el.value));
    }

    function readPlanForm() {
        const val = function (id) { const el = $(id); return el ? el.value : ''; };
        const checked = function (id) { const el = $(id); return !!(el && el.checked); };
        return {
            title: val('subplan-title'),
            subtitle: val('subplan-subtitle'),
            price_amount: val('subplan-price'),
            duration_unit: val('subplan-duration-unit'),
            duration_value: val('subplan-duration-value'),
            custom_seconds: val('subplan-custom-seconds'),
            total_amount: val('subplan-total-amount'),
            max_purchase_per_user: val('subplan-max-per-user'),
            sort_order: val('subplan-sort-order'),
            allow_balance_pay: val('subplan-allow-balance'),
            allow_wallet_overflow: val('subplan-allow-overflow'),
            quota_reset_period: val('subplan-reset-period'),
            quota_reset_custom_seconds: val('subplan-reset-seconds'),
            stripe_price_id: val('subplan-stripe-price'),
            creem_product_id: val('subplan-creem-product'),
            waffo_pancake_product_id: val('subplan-pancake-product'),
            upgrade_group: val('subplan-upgrade-group'),
            downgrade_group: val('subplan-downgrade-group'),
            enabled: checked('subplan-enabled'),
        };
    }

    async function savePlan(btn) {
        const result = Logic.validatePlanForm(readPlanForm(), { knownGroups: Admin.groups || null });
        if (!result.ok) {
            Admin.toast(Admin.errText(result.error), 'error');
            return;
        }
        const editing = state.editing;
        await Admin.withBusy(btn, async function () {
            const path = editing
                ? '/api/subscription/admin/plans/' + editing.id
                : '/api/subscription/admin/plans';
            const res = await Admin.api(path, { method: editing ? 'PUT' : 'POST', body: result.value });
            if (!res.success) {
                Admin.toast(res.message || L('保存失败', 'Save failed'), 'error');
                return;
            }
            Admin.toast(L('订阅计划已保存', 'Plan saved'), 'success');
            Admin.closeModal('subplan-modal');
            await loadPlans();
        }, L('保存中...', 'Saving...'));
    }

    async function togglePlan(id, btn) {
        const plan = state.planById[id];
        if (!plan) return;
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/plans/' + plan.id, {
                method: 'PATCH', body: { enabled: !plan.enabled },
            });
            if (!res.success) {
                Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error');
                return;
            }
            await loadPlans();
        });
    }

    async function resetPlan(id, btn) {
        const plan = state.planById[id];
        if (!plan) return;
        const confirmed = await Admin.confirm(
            L('重置「' + plan.title + '」全部生效订阅的已用额度？', 'Reset used quota for every active subscription of "' + plan.title + '"?'),
            { title: L('重置订阅用量', 'Reset subscription usage'), confirmText: L('重置', 'Reset'), danger: true }
        );
        if (!confirmed) return;
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/plans/' + plan.id + '/subscriptions/reset', {
                method: 'POST', body: {},
            });
            if (!res.success) {
                Admin.toast(res.message || L('重置失败', 'Reset failed'), 'error');
                return;
            }
            const d = res.data || {};
            Admin.toast(L('已重置 ' + (Number(d.reset_count) || 0) + ' 条订阅', (Number(d.reset_count) || 0) + ' subscriptions reset'), 'success');
            if (state.userId) await loadUserSubs(state.userId);
        });
    }

    async function loadPlans() {
        const res = await Admin.api('/api/subscription/admin/plans');
        state.plans = (res.success && Array.isArray(res.data))
            ? res.data.map(function (x) { return x && x.plan ? x.plan : x; }).filter(Boolean)
            : [];
        state.planById = {};
        state.plans.forEach(function (p) { state.planById[p.id] = p; });
        planRows();
        fillBindPlanSelect();
        if (!res.success && res.message) Admin.toast(res.message, 'error');
    }

    // ---------- 用户订阅 ----------

    function fillBindPlanSelect() {
        const select = $('subuser-plan');
        if (!select) return;
        const current = select.value;
        select.innerHTML = state.plans.map(function (p) {
            return '<option value="' + Admin.esc(p.id) + '">' + Admin.esc(p.title) + '</option>';
        }).join('');
        if (current) select.value = current;
    }

    function subRows() {
        const body = $('subuser-table-body');
        if (!body) return;
        if (!state.userId) {
            body.innerHTML = Admin.emptyRow(7, L('输入用户 ID 后查询', 'Enter a user ID to look up subscriptions'));
            return;
        }
        if (!state.subs.length) {
            body.innerHTML = Admin.emptyRow(7, L('该用户没有订阅', 'This user has no subscriptions'));
            return;
        }
        body.innerHTML = state.subs.map(function (s) {
            const plan = state.planById[s.plan_id];
            const total = Number(s.amount_total) || 0;
            const used = Number(s.amount_used) || 0;
            const usage = total > 0 ? fmtUsd(used) + ' / ' + fmtUsd(total) : fmtUsd(used);
            const active = s.status === 'active';
            return '<tr>'
                + '<td>' + Admin.esc(plan ? plan.title : L('计划 #' + s.plan_id, 'Plan #' + s.plan_id)) + '</td>'
                + '<td>' + statusBadge(s.status) + '</td>'
                + '<td>' + Admin.esc(usage) + '</td>'
                + '<td>' + Admin.esc(Admin.fmtTime(s.start_time)) + '</td>'
                + '<td>' + Admin.esc(Admin.fmtTime(s.end_time)) + '</td>'
                + '<td>' + Admin.esc(s.next_reset_time > 0 ? Admin.fmtTime(s.next_reset_time) : '--') + '</td>'
                + '<td class="cell-actions">'
                + (active
                    ? '<button type="button" class="btn-text" data-action="subuser-reset" data-plan-id="' + Admin.esc(s.plan_id) + '">' + Admin.esc(L('重置', 'Reset')) + '</button>'
                    + '<button type="button" class="btn-text" data-action="subuser-invalidate" data-id="' + Admin.esc(s.id) + '">' + Admin.esc(L('失效', 'Invalidate')) + '</button>'
                    : '')
                + '<button type="button" class="btn-text" data-action="subuser-delete" data-id="' + Admin.esc(s.id) + '">' + Admin.esc(L('删除', 'Delete')) + '</button>'
                + '</td>'
                + '</tr>';
        }).join('');
    }

    async function loadUserSubs(userId) {
        const id = Number(userId) || 0;
        if (id <= 0) {
            Admin.toast(L('请输入有效的用户 ID', 'Enter a valid user ID'), 'error');
            return;
        }
        const res = await Admin.api('/api/subscription/admin/users/' + id + '/subscriptions');
        if (!res.success) {
            state.userId = 0;
            state.subs = [];
            subRows();
            Admin.toast(res.message || L('查询失败', 'Lookup failed'), 'error');
            return;
        }
        state.userId = id;
        state.subs = (Array.isArray(res.data) ? res.data : [])
            .map(function (x) { return x && x.subscription ? x.subscription : x; })
            .filter(Boolean);
        subRows();
    }

    async function bindPlan(btn) {
        const select = $('subuser-plan');
        const planId = select ? Number(select.value) : 0;
        if (state.userId <= 0) {
            Admin.toast(L('请先查询用户', 'Look up a user first'), 'error');
            return;
        }
        if (planId <= 0) {
            Admin.toast(L('请选择订阅计划', 'Select a plan'), 'error');
            return;
        }
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/users/' + state.userId + '/subscriptions', {
                method: 'POST', body: { plan_id: planId },
            });
            if (!res.success) {
                Admin.toast(res.message || L('绑定失败', 'Bind failed'), 'error');
                return;
            }
            Admin.toast((res.data && res.data.message) || L('订阅已绑定', 'Subscription bound'), 'success');
            await loadUserSubs(state.userId);
        });
    }

    async function resetUserPlan(planId, btn) {
        if (state.userId <= 0) return;
        const plan = state.planById[planId];
        const confirmed = await Admin.confirm(
            L('重置该用户「' + (plan ? plan.title : '#' + planId) + '」的订阅用量？', 'Reset this user\'s usage for "' + (plan ? plan.title : '#' + planId) + '"?'),
            { title: L('重置订阅用量', 'Reset subscription usage'), confirmText: L('重置', 'Reset'), danger: true }
        );
        if (!confirmed) return;
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/users/' + state.userId + '/subscriptions/reset', {
                method: 'POST', body: { plan_id: Number(planId) },
            });
            if (!res.success) {
                Admin.toast(res.message || L('重置失败', 'Reset failed'), 'error');
                return;
            }
            const d = res.data || {};
            Admin.toast(L('已重置 ' + (Number(d.reset_count) || 0) + ' 条订阅', (Number(d.reset_count) || 0) + ' subscriptions reset'), 'success');
            await loadUserSubs(state.userId);
        });
    }

    async function invalidateSub(id, btn) {
        const confirmed = await Admin.confirm(L('使该订阅立即失效？', 'End this subscription now?'),
            { title: L('订阅失效', 'Invalidate subscription'), confirmText: L('失效', 'Invalidate'), danger: true });
        if (!confirmed) return;
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/user_subscriptions/' + Number(id) + '/invalidate', {
                method: 'POST', body: {},
            });
            if (!res.success) {
                Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error');
                return;
            }
            Admin.toast((res.data && res.data.message) || L('订阅已失效', 'Subscription invalidated'), 'success');
            await loadUserSubs(state.userId);
        });
    }

    async function deleteSub(id, btn) {
        const confirmed = await Admin.confirm(L('删除该订阅记录？此操作不可撤销。', 'Delete this subscription record? This cannot be undone.'),
            { title: L('删除订阅', 'Delete subscription'), confirmText: L('删除', 'Delete'), danger: true });
        if (!confirmed) return;
        await Admin.withBusy(btn, async function () {
            const res = await Admin.api('/api/subscription/admin/user_subscriptions/' + Number(id), { method: 'DELETE' });
            if (!res.success) {
                Admin.toast(res.message || L('删除失败', 'Delete failed'), 'error');
                return;
            }
            Admin.toast((res.data && res.data.message) || L('订阅已删除', 'Subscription deleted'), 'success');
            await loadUserSubs(state.userId);
        });
    }

    // ---------- 注册 ----------

    Admin.views.subscriptions = {
        show: function () { return loadPlans(); },
        render: function () { planRows(); subRows(); },
    };

    Admin.actions['subplan-add'] = function () { openPlanForm(null); };
    Admin.actions['subplan-reload'] = function () { return loadPlans(); };
    Admin.actions['subplan-edit'] = function (el) { openPlanForm(state.planById[el.dataset.id] || null); };
    Admin.actions['subplan-toggle'] = function (el) { togglePlan(el.dataset.id, el); };
    Admin.actions['subplan-reset'] = function (el) { resetPlan(el.dataset.id, el); };
    Admin.actions['subuser-bind'] = function (el) { bindPlan(el); };
    Admin.actions['subuser-reset'] = function (el) { resetUserPlan(el.dataset.planId, el); };
    Admin.actions['subuser-invalidate'] = function (el) { invalidateSub(el.dataset.id, el); };
    Admin.actions['subuser-delete'] = function (el) { deleteSub(el.dataset.id, el); };

    Admin.submits['subplan-save'] = function (form, e) {
        if (e) e.preventDefault();
        // 提交按钮挂在 form 属性上（在 modal-footer 里），不在 form 内部。
        const btn = $('subplan-submit') || form.querySelector('button[type="submit"]');
        savePlan(btn);
    };
    Admin.submits['subuser-load'] = function (form, e) {
        if (e) e.preventDefault();
        loadUserSubs($('subuser-id').value);
    };
    Admin.changes['subplan-duration'] = syncCustomFields;
    Admin.changes['subplan-reset'] = syncCustomFields;
    Admin.changes['subplan-total'] = previewTotal;
})();
