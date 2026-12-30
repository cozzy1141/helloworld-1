// 管理控制台 · 兑换码管理（迭代 F）
//
// 对接的后端端点（src/index.js handleRedemption，全部要求 role>=10）：
//   GET    /api/redemption/?page&page_size&keyword&status   列表 / 搜索（status: ''|1|2|3|expired）
//   POST   /api/redemption/   {name, count, quota, expired_time}  批量生成，返回兑换码数组
//   PUT    /api/redemption/   {id, name, quota, expired_time}     编辑
//   PUT    /api/redemption/?status_only=true {id, status:1|2}     仅切换启用 / 禁用
//   POST   /api/redemption/batch   {ids}                    批量删除
//   DELETE /api/redemption/invalid                          清除已使用 / 已禁用 / 已过期
//   DELETE /api/redemption/:id                              删除单个
(function () {
    'use strict';

    const Admin = window.Admin;
    const Logic = window.AdminLogic;
    const L = Admin.L;
    const esc = Admin.esc;

    const COLS = 10;

    const state = {
        page: 1, page_size: 10, total: 0, items: [],
        keyword: '', status: '',
        selected: {},        // id -> 兑换码明文，跨页保留，供"复制所选"使用
        editing: null,
        createdKeys: [],
        loaded: false,
    };

    function $(id) { return document.getElementById(id); }

    function nowSec() { return Math.floor(Date.now() / 1000); }

    function findItem(id) {
        for (let i = 0; i < state.items.length; i++) {
            if (Number(state.items[i].id) === Number(id)) return state.items[i];
        }
        return null;
    }

    function selectedIds() {
        return Object.keys(state.selected).map(Number).filter(function (n) { return n > 0; });
    }

    // ---------- 列表 ----------

    async function load(retried) {
        const body = $('redemption-list-body');
        if (!state.items.length) body.innerHTML = Admin.emptyRow(COLS, L('加载中...', 'Loading...'));
        const res = await Admin.api('/api/redemption/', {
            query: {
                page: state.page, page_size: state.page_size,
                keyword: state.keyword, status: state.status,
            },
        });
        if (!res.success || !res.data) {
            state.items = [];
            state.total = 0;
            body.innerHTML = Admin.emptyRow(COLS, res.message || L('加载失败', 'Load failed'));
            Admin.renderPager($('redemption-pagination'), state, 'redemptions');
            return;
        }
        state.items = Array.isArray(res.data.items) ? res.data.items : [];
        state.total = Number(res.data.total) || 0;
        state.page = Number(res.data.page) || state.page;
        state.page_size = Number(res.data.page_size) || state.page_size;
        if (!state.items.length && state.total > 0 && state.page > 1 && !retried) {
            state.page = Logic.pageCount(state.total, state.page_size);
            await load(true);
            return;
        }
        state.loaded = true;
        render();
    }

    function statusBadge(item) {
        const kind = Logic.redemptionStatus(item, nowSec());
        if (kind === 'used') return Admin.statusBadge('muted', L('已使用', 'Used'));
        if (kind === 'disabled') return Admin.statusBadge('disabled', L('已禁用', 'Disabled'));
        if (kind === 'expired') return Admin.statusBadge('warning', L('已过期', 'Expired'));
        return Admin.statusBadge('enabled', L('未使用', 'Unused'));
    }

    function maskCode(code) {
        const s = String(code || '');
        return s.length > 12 ? s.slice(0, 8) + '…' + s.slice(-4) : s;
    }

    function rowHtml(r) {
        const id = Number(r.id);
        const status = Number(r.status);
        const used = status === 3;
        const btn = function (action, label, cls) {
            return '<button type="button" class="btn-text' + (cls ? ' ' + cls : '') + '" data-action="' + action
                + '" data-id="' + id + '">' + esc(label) + '</button>';
        };
        let actions = btn('redemption-copy', L('复制', 'Copy'));
        // 已使用的兑换码只读：启用 / 禁用与编辑都没有意义。
        if (!used) {
            actions += status === 1
                ? btn('redemption-disable', L('禁用', 'Disable'), 'danger')
                : btn('redemption-enable', L('启用', 'Enable'));
            actions += btn('redemption-edit', L('编辑', 'Edit'));
        }
        actions += btn('redemption-delete', L('删除', 'Delete'), 'danger');

        return '<tr' + (Logic.redemptionStatus(r, nowSec()) === 'enabled' ? '' : ' class="row-muted"') + '>'
            + '<td class="col-check"><input type="checkbox" data-change="redemptions-check" data-id="' + id + '"'
            + (Object.prototype.hasOwnProperty.call(state.selected, id) ? ' checked' : '') + '></td>'
            + '<td>' + id + '</td>'
            + '<td class="cell-wrap">' + esc(r.name) + '</td>'
            + '<td class="admin-mono" title="' + esc(L('点击"复制"获取完整兑换码', 'Use "Copy" for the full code')) + '">' + esc(maskCode(r.key)) + '</td>'
            + '<td>' + statusBadge(r) + '</td>'
            + '<td>' + esc(Admin.fmtUsd(r.quota)) + '</td>'
            + '<td>' + esc(Admin.fmtTime(r.created_time)) + '</td>'
            + '<td>' + esc(Number(r.expired_time) > 0 ? Admin.fmtTime(r.expired_time) : L('永不过期', 'Never')) + '</td>'
            + '<td>' + esc(Number(r.used_user_id) > 0 ? r.used_user_id : '--') + '</td>'
            + '<td class="cell-actions">' + actions + '</td>'
            + '</tr>';
    }

    function allChecked() {
        return state.items.length > 0 && state.items.every(function (r) {
            return Object.prototype.hasOwnProperty.call(state.selected, r.id);
        });
    }

    function render() {
        const body = $('redemption-list-body');
        if (!body || !state.loaded) return;
        body.innerHTML = state.items.length
            ? state.items.map(rowHtml).join('')
            : Admin.emptyRow(COLS, L('暂无兑换码', 'No redemption codes'));
        const all = $('redemption-check-all');
        if (all) all.checked = allChecked();
        Admin.renderPager($('redemption-pagination'), state, 'redemptions');
    }

    // ---------- 新建 / 编辑 ----------

    function previewQuota() {
        const el = $('redemption-quota-hint');
        const raw = $('redemption-quota-usd').value;
        if (raw === '') { el.textContent = ''; return; }
        const quota = Logic.usdToQuota(raw, Admin.perUsd);
        el.textContent = Number.isFinite(quota) && quota > 0
            ? L('等于 ' + quota.toLocaleString() + ' 额度单位（1 USD = ' + Admin.perUsd.toLocaleString() + '）',
                'Equals ' + quota.toLocaleString() + ' quota units (1 USD = ' + Admin.perUsd.toLocaleString() + ')')
            : L('兑换额度必须为正数', 'Quota must be a positive number');
    }

    function openForm(item) {
        const editing = !!item;
        state.editing = editing ? item : null;
        $('redemption-modal-title').textContent = editing
            ? L('编辑兑换码', 'Edit redemption code') + ' #' + item.id
            : L('添加兑换码', 'Add redemption codes');
        $('redemption-name').value = editing ? (item.name || '') : '';
        // 额度单位是整数，换算成美元最多 6 位小数（1/500000 = 0.000002）。
        $('redemption-quota-usd').value = editing
            ? String(Number(Logic.quotaToUsd(item.quota, Admin.perUsd).toFixed(6)))
            : '';
        $('redemption-expired-at').value = editing ? Logic.unixToDatetimeLocal(item.expired_time) : '';
        $('redemption-count').value = '1';
        $('redemption-count-group').classList.toggle('is-hidden', editing);
        previewQuota();
        Admin.openModal('redemption-modal');
    }

    function showCreated(keys) {
        state.createdKeys = keys.slice();
        const html = '<div class="admin-summary"><span>'
            + esc(L('已生成 ' + keys.length + ' 个兑换码，请立即保存。', keys.length + ' codes generated. Save them now.'))
            + '</span></div>'
            + '<pre class="admin-code-list">' + esc(keys.join('\n')) + '</pre>'
            + '<div class="admin-card-actions">'
            + '<button type="button" class="btn-action" data-action="redemption-copy-created">' + esc(L('复制全部', 'Copy all')) + '</button>'
            + '<button type="button" class="btn-secondary" data-action="redemption-download-created">' + esc(L('下载为 TXT', 'Download as TXT')) + '</button>'
            + '</div>';
        Admin.showResult(L('兑换码已生成', 'Codes generated'), html);
    }

    async function save() {
        const editing = !!state.editing;
        const built = Logic.validateRedemption({
            id: editing ? state.editing.id : undefined,
            name: $('redemption-name').value,
            quota_usd: $('redemption-quota-usd').value,
            expired_at: $('redemption-expired-at').value,
            count: $('redemption-count').value,
        }, { editing: editing, now: nowSec(), perUsd: Admin.perUsd });
        if (!built.ok) { Admin.toast(Admin.errText(built.error), 'error'); return; }
        await Admin.withBusy($('redemption-submit'), async function () {
            const res = await Admin.api('/api/redemption/', { method: editing ? 'PUT' : 'POST', body: built.value });
            if (!res.success) {
                Admin.toast(res.message || L('保存失败', 'Save failed'), 'error');
                return;
            }
            Admin.closeModal('redemption-modal');
            if (editing) {
                Admin.toast(L('兑换码已更新', 'Redemption code updated'), 'success');
            } else {
                state.page = 1;
                if (Array.isArray(res.data) && res.data.length) showCreated(res.data.map(String));
                else Admin.toast(L('兑换码已生成', 'Codes generated'), 'success');
            }
            await load();
        }, L('保存中...', 'Saving...'));
    }

    // ---------- 单行操作 ----------

    async function setStatus(el, status) {
        const id = Number(el.dataset.id);
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/redemption/', {
                method: 'PUT', query: { status_only: 'true' }, body: { id: id, status: status },
            });
            if (!res.success) { Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error'); return; }
            Admin.toast(status === 1 ? L('兑换码已启用', 'Code enabled') : L('兑换码已禁用', 'Code disabled'), 'success');
            await load();
        });
    }

    async function deleteOne(el) {
        const id = Number(el.dataset.id);
        const item = findItem(id);
        const name = item ? item.name : '#' + id;
        const ok = await Admin.confirm(
            L('确定删除兑换码「' + name + '」(#' + id + ') 吗？此操作不可恢复。', 'Delete redemption code "' + name + '" (#' + id + ')? This cannot be undone.'),
            { danger: true, confirmText: L('删除', 'Delete') }
        );
        if (!ok) return;
        const res = await Admin.api('/api/redemption/' + id, { method: 'DELETE' });
        if (!res.success) { Admin.toast(res.message || L('删除失败', 'Delete failed'), 'error'); return; }
        delete state.selected[id];
        Admin.toast(L('兑换码已删除', 'Redemption code deleted'), 'success');
        await load();
    }

    // ---------- 批量操作 ----------

    function copySelected() {
        const ids = selectedIds();
        if (!ids.length) {
            Admin.toast(L('请先勾选兑换码', 'Select at least one code first'), 'error');
            return;
        }
        const text = ids.map(function (id) { return state.selected[id]; }).filter(Boolean).join('\n');
        Admin.copy(text, L('已复制 ' + ids.length + ' 个兑换码', ids.length + ' codes copied'));
    }

    async function deleteSelected(el) {
        const ids = selectedIds();
        if (!ids.length) {
            Admin.toast(L('请先勾选兑换码', 'Select at least one code first'), 'error');
            return;
        }
        if (ids.length > 1000) {
            Admin.toast(L('单次最多删除 1000 个兑换码', 'Delete at most 1000 codes per run'), 'error');
            return;
        }
        const ok = await Admin.confirm(
            L('确定删除选中的 ' + ids.length + ' 个兑换码吗？此操作不可恢复。', 'Delete the ' + ids.length + ' selected codes? This cannot be undone.'),
            { danger: true, confirmText: L('删除', 'Delete') }
        );
        if (!ok) return;
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/redemption/batch', { method: 'POST', body: { ids: ids } });
            if (!res.success) { Admin.toast(res.message || L('删除失败', 'Delete failed'), 'error'); return; }
            state.selected = {};
            Admin.toast(L('已删除 ' + (Number(res.data) || 0) + ' 个兑换码', (Number(res.data) || 0) + ' codes deleted'), 'success');
            await load();
        });
    }

    async function deleteInvalid(el) {
        const ok = await Admin.confirm(
            L('将删除所有已使用、已禁用和已过期的兑换码，此操作不可恢复。确定继续吗？',
                'This deletes every used, disabled and expired code and cannot be undone. Continue?'),
            { danger: true, confirmText: L('清除', 'Purge') }
        );
        if (!ok) return;
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/redemption/invalid', { method: 'DELETE' });
            if (!res.success) { Admin.toast(res.message || L('清除失败', 'Purge failed'), 'error'); return; }
            state.selected = {};
            Admin.toast(L('已清除 ' + (Number(res.data) || 0) + ' 个失效兑换码', (Number(res.data) || 0) + ' invalid codes purged'), 'success');
            await load();
        });
    }

    // ---------- 注册 ----------

    Admin.views.redemptions = {
        show: function () { return load(); },
        render: function () {
            render();
            previewQuota();
        },
    };

    Admin.submits['redemptions-search'] = function () {
        state.keyword = $('redemption-keyword').value.trim();
        state.page = 1;
        load();
    };
    Admin.submits['redemption-save'] = function () { save(); };

    Admin.changes['redemptions-filter'] = function () {
        state.status = $('redemption-status-filter').value;
        state.page = 1;
        load();
    };
    Admin.changes['redemptions-check'] = function (el) {
        const item = findItem(el.dataset.id);
        if (!item) return;
        if (el.checked) state.selected[item.id] = String(item.key || '');
        else delete state.selected[item.id];
        const all = $('redemption-check-all');
        if (all) all.checked = allChecked();
    };
    Admin.changes['redemptions-check-all'] = function (el) {
        state.items.forEach(function (r) {
            if (el.checked) state.selected[r.id] = String(r.key || '');
            else delete state.selected[r.id];
        });
        render();
    };
    Admin.changes['redemption-quota-preview'] = previewQuota;

    Admin.actions['redemption-add'] = function () { openForm(null); };
    Admin.actions['redemption-edit'] = function (el) {
        const item = findItem(el.dataset.id);
        if (item) openForm(item);
    };
    Admin.actions['redemption-copy'] = function (el) {
        const item = findItem(el.dataset.id);
        if (item) Admin.copy(item.key, L('兑换码已复制', 'Code copied'));
    };
    Admin.actions['redemption-enable'] = function (el) { setStatus(el, 1); };
    Admin.actions['redemption-disable'] = function (el) { setStatus(el, 2); };
    Admin.actions['redemption-delete'] = deleteOne;
    Admin.actions['redemption-copy-selected'] = copySelected;
    Admin.actions['redemption-delete-selected'] = deleteSelected;
    Admin.actions['redemption-delete-invalid'] = deleteInvalid;
    Admin.actions['redemption-copy-created'] = function () {
        Admin.copy(state.createdKeys.join('\n'), L('已复制 ' + state.createdKeys.length + ' 个兑换码', state.createdKeys.length + ' codes copied'));
    };
    Admin.actions['redemption-download-created'] = function () {
        Admin.download('redemption-codes-' + nowSec() + '.txt', state.createdKeys.join('\n') + '\n');
    };
    Admin.actions['redemptions-prev'] = function () { if (state.page > 1) { state.page -= 1; load(); } };
    Admin.actions['redemptions-next'] = function () { state.page += 1; load(); };

    $('redemption-quota-usd').addEventListener('input', previewQuota);
})();
