// 管理控制台 · 用户管理（迭代 F）
//
// 对接的后端端点（src/index.js handleUser 管理段，全部要求 role>=10）：
//   GET    /api/user/?page&page_size&keyword&role&status   列表 / 搜索
//   GET    /api/user/:id                                   详情
//   POST   /api/user/                                      创建
//   PUT    /api/user/        {id, username?, email?, group?}  部分更新
//   POST   /api/user/manage  {id, action, mode?, value?}   add_quota / enable / disable / promote / demote
//   DELETE /api/user/:id                                   删除
//
// 权限规则与后端一致（AdminLogic.userActions）：root 可管理所有人，普通管理员
// 只能管理角色严格低于自己的用户；超级管理员不可被修改 / 禁用 / 删除 / 降级。
(function () {
    'use strict';

    const Admin = window.Admin;
    const Logic = window.AdminLogic;
    const L = Admin.L;
    const esc = Admin.esc;

    const COLS = 11;

    const state = {
        page: 1, page_size: 10, total: 0, items: [],
        keyword: '', role: '', status: '',
        editing: null,      // 正在编辑的用户（详情接口返回值）；null 表示新建
        quotaTarget: null,  // 正在调整额度的用户
        loaded: false,
    };

    function $(id) { return document.getElementById(id); }

    // 列表接口返回数据库列名 group_name，详情接口返回 group，这里统一成 group。
    function normalize(u) {
        const out = Object.assign({}, u);
        out.group = u.group || u.group_name || 'default';
        return out;
    }

    function findItem(id) {
        for (let i = 0; i < state.items.length; i++) {
            if (Number(state.items[i].id) === Number(id)) return state.items[i];
        }
        return null;
    }

    // ---------- 列表 ----------

    async function load(retried) {
        const body = $('user-list-body');
        if (!state.items.length) body.innerHTML = Admin.emptyRow(COLS, L('加载中...', 'Loading...'));
        const res = await Admin.api('/api/user/', {
            query: {
                page: state.page, page_size: state.page_size,
                keyword: state.keyword, role: state.role, status: state.status,
            },
        });
        if (!res.success || !res.data) {
            state.items = [];
            state.total = 0;
            body.innerHTML = Admin.emptyRow(COLS, res.message || L('加载失败', 'Load failed'));
            Admin.renderPager($('user-pagination'), state, 'users');
            return;
        }
        state.items = (Array.isArray(res.data.items) ? res.data.items : []).map(normalize);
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

    function roleBadge(role) {
        const kind = Logic.roleKind(role);
        if (kind === 'root') return Admin.statusBadge('warning', L('超级管理员', 'Root admin'));
        if (kind === 'admin') return Admin.statusBadge('info', L('管理员', 'Admin'));
        return Admin.statusBadge('muted', L('普通用户', 'User'));
    }

    function rowHtml(u) {
        const id = Number(u.id);
        const enabled = Number(u.status) === 1;
        const can = Logic.userActions(Admin.me, u);
        const btn = function (action, label, cls) {
            return '<button type="button" class="btn-text' + (cls ? ' ' + cls : '') + '" data-action="' + action
                + '" data-id="' + id + '">' + esc(label) + '</button>';
        };
        let actions = '';
        if (can.edit) actions += btn('user-edit', L('编辑', 'Edit'));
        if (can.quota) actions += btn('user-quota', L('额度', 'Quota'));
        if (can.enable) actions += btn('user-enable', L('启用', 'Enable'));
        if (can.disable) actions += btn('user-disable', L('禁用', 'Disable'), 'danger');
        if (can.promote) actions += btn('user-promote', L('提升', 'Promote'));
        if (can.demote) actions += btn('user-demote', L('降级', 'Demote'));
        if (can.remove) actions += btn('user-delete', L('删除', 'Delete'), 'danger');
        if (!actions) actions = '<span class="cell-sub">' + esc(L('无权操作', 'No permission')) + '</span>';

        let nameCell = esc(u.username);
        if (Admin.me && Number(Admin.me.id) === id) {
            nameCell += ' ' + Admin.statusBadge('info', L('我', 'You'));
        }
        if (u.email) nameCell += '<span class="cell-sub">' + esc(u.email) + '</span>';

        let affCell = esc(Number(u.aff_count) || 0);
        if (u.aff_code) affCell += '<span class="cell-sub admin-mono">' + esc(u.aff_code) + '</span>';

        return '<tr' + (enabled ? '' : ' class="row-muted"') + '>'
            + '<td>' + id + '</td>'
            + '<td class="cell-wrap">' + nameCell + '</td>'
            + '<td>' + esc(u.group) + '</td>'
            + '<td>' + roleBadge(u.role) + '</td>'
            + '<td>' + (enabled ? Admin.statusBadge('enabled', L('已启用', 'Enabled')) : Admin.statusBadge('disabled', L('已禁用', 'Disabled'))) + '</td>'
            + '<td>' + esc(Admin.fmtUsd(u.quota)) + '</td>'
            + '<td>' + esc(Admin.fmtUsd(u.used_quota)) + '</td>'
            + '<td>' + esc(Number(u.request_count) || 0) + '</td>'
            + '<td>' + affCell + '</td>'
            + '<td>' + esc(Admin.fmtTime(u.created_at)) + '</td>'
            + '<td class="cell-actions">' + actions + '</td>'
            + '</tr>';
    }

    function render() {
        const body = $('user-list-body');
        if (!body || !state.loaded) return;
        body.innerHTML = state.items.length
            ? state.items.map(rowHtml).join('')
            : Admin.emptyRow(COLS, L('没有符合条件的用户', 'No matching users'));
        Admin.renderPager($('user-pagination'), state, 'users');
    }

    // ---------- 新建 / 编辑 ----------

    function fillRoleSelect() {
        const sel = $('user-role');
        let html = '<option value="' + Logic.ROLE_USER + '">' + esc(L('普通用户', 'User')) + '</option>';
        // 后端：非 root 不能创建与自己同级或更高的角色，所以只有 root 能看到"管理员"。
        if (Admin.me && Number(Admin.me.role) === Logic.ROLE_ROOT) {
            html += '<option value="' + Logic.ROLE_ADMIN + '">' + esc(L('管理员', 'Admin')) + '</option>';
        }
        sel.innerHTML = html;
        sel.value = String(Logic.ROLE_USER);
    }

    function fillGroupDatalist() {
        $('user-group-list').innerHTML = (Admin.groups || []).map(function (g) {
            return '<option value="' + esc(g) + '"></option>';
        }).join('');
    }

    function openForm(user) {
        const editing = !!user;
        state.editing = editing ? user : null;
        fillRoleSelect();
        fillGroupDatalist();
        $('user-modal-title').textContent = editing
            ? L('编辑用户', 'Edit user') + ' #' + user.id
            : L('添加用户', 'Add user');
        $('user-username').value = editing ? (user.username || '') : '';
        $('user-password').value = '';
        $('user-email').value = editing ? (user.email || '') : '';
        $('user-group').value = editing ? (user.group || 'default') : 'default';
        $('user-quota-usd').value = '0';
        // 编辑时后端不接受密码，角色 / 额度走专用动作，所以这三项只在新建时出现。
        $('user-password-group').classList.toggle('is-hidden', editing);
        $('user-role-group').classList.toggle('is-hidden', editing);
        $('user-quota-group').classList.toggle('is-hidden', editing);
        $('user-edit-hint').classList.toggle('is-hidden', !editing);
        Admin.openModal('user-modal');
    }

    async function editUser(el) {
        const id = Number(el.dataset.id);
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/user/' + id);
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('加载用户失败', 'Failed to load user'), 'error');
                return;
            }
            openForm(normalize(res.data));
        });
    }

    async function save() {
        const editing = !!state.editing;
        const form = {
            username: $('user-username').value,
            password: $('user-password').value,
            email: $('user-email').value,
            group: $('user-group').value,
            role: $('user-role').value,
            quota_usd: $('user-quota-usd').value,
        };
        const built = editing
            ? Logic.buildUserUpdatePayload(state.editing, form)
            : Logic.validateUserCreate(form, Admin.me ? Admin.me.role : 0, Admin.perUsd);
        if (!built.ok) { Admin.toast(Admin.errText(built.error), 'error'); return; }
        await Admin.withBusy($('user-submit'), async function () {
            const res = await Admin.api('/api/user/', { method: editing ? 'PUT' : 'POST', body: built.value });
            if (!res.success) {
                Admin.toast(res.message || L('保存失败', 'Save failed'), 'error');
                return;
            }
            Admin.toast(res.message || L('已保存', 'Saved'), 'success');
            Admin.closeModal('user-modal');
            if (!editing) state.page = 1;
            await load();
        }, L('保存中...', 'Saving...'));
    }

    // ---------- 额度调整 ----------

    function renderQuotaTarget() {
        const u = state.quotaTarget;
        if (!u) return;
        $('user-quota-target').innerHTML =
            '<span>' + esc(L('用户', 'User')) + ' <strong>' + esc(u.username) + ' (#' + esc(u.id) + ')</strong></span>'
            + '<span>' + esc(L('当前额度', 'Current quota')) + ' <strong>' + esc(Admin.fmtUsd(u.quota)) + '</strong></span>';
    }

    function previewQuota() {
        const u = state.quotaTarget;
        const el = $('user-quota-preview');
        if (!u || !el) return;
        const raw = $('user-quota-amount').value;
        if (raw === '') { el.textContent = ''; return; }
        const checked = Logic.validateQuotaAdjust($('user-quota-mode').value, raw, u.quota, Admin.perUsd);
        el.textContent = checked.ok
            ? L('调整后额度：', 'Quota after change: ') + Admin.fmtUsd(checked.next)
                + L('（' + checked.next + ' 额度单位）', ' (' + checked.next + ' quota units)')
            : Admin.errText(checked.error);
    }

    function openQuota(el) {
        const user = findItem(el.dataset.id);
        if (!user) return;
        state.quotaTarget = user;
        $('user-quota-mode').value = 'add';
        $('user-quota-amount').value = '';
        $('user-quota-preview').textContent = '';
        renderQuotaTarget();
        Admin.openModal('user-quota-modal');
    }

    async function saveQuota() {
        const u = state.quotaTarget;
        if (!u) return;
        const checked = Logic.validateQuotaAdjust($('user-quota-mode').value, $('user-quota-amount').value, u.quota, Admin.perUsd);
        if (!checked.ok) { Admin.toast(Admin.errText(checked.error), 'error'); return; }
        // 扣减 / 覆盖会直接减少用户可用余额，先确认。
        if (checked.value.mode !== 'add') {
            const ok = await Admin.confirm(L(
                '将把 ' + u.username + ' 的额度从 ' + Admin.fmtUsd(u.quota) + ' 调整为 ' + Admin.fmtUsd(checked.next) + '，确定吗？',
                'Change the quota of ' + u.username + ' from ' + Admin.fmtUsd(u.quota) + ' to ' + Admin.fmtUsd(checked.next) + '?'
            ));
            if (!ok) return;
        }
        await Admin.withBusy($('user-quota-submit'), async function () {
            const res = await Admin.api('/api/user/manage', {
                method: 'POST',
                body: { id: Number(u.id), action: 'add_quota', mode: checked.value.mode, value: checked.value.value },
            });
            if (!res.success) {
                Admin.toast(res.message || L('额度调整失败', 'Quota update failed'), 'error');
                return;
            }
            Admin.toast(res.message || L('额度调整成功', 'Quota updated'), 'success');
            Admin.closeModal('user-quota-modal');
            await load();
        }, L('处理中...', 'Processing...'));
    }

    // ---------- 启用 / 禁用 / 提升 / 降级 / 删除 ----------

    async function manage(el, action, confirmText, danger) {
        const id = Number(el.dataset.id);
        if (confirmText) {
            const ok = await Admin.confirm(confirmText, { danger: !!danger });
            if (!ok) return;
        }
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/user/manage', { method: 'POST', body: { id: id, action: action } });
            if (!res.success) { Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error'); return; }
            Admin.toast(res.message || L('已更新', 'Updated'), 'success');
            await load();
        });
    }

    function nameOf(el) {
        const user = findItem(el.dataset.id);
        return user ? user.username : '#' + el.dataset.id;
    }

    async function deleteUser(el) {
        const id = Number(el.dataset.id);
        const name = nameOf(el);
        const ok = await Admin.confirm(L(
            '确定删除用户「' + name + '」吗？该用户的令牌与日志会一并清理，此操作不可恢复。',
            'Delete user "' + name + '"? Their tokens and logs are removed as well. This cannot be undone.'
        ), { danger: true, confirmText: L('删除', 'Delete') });
        if (!ok) return;
        const res = await Admin.api('/api/user/' + id, { method: 'DELETE' });
        if (!res.success) { Admin.toast(res.message || L('删除失败', 'Delete failed'), 'error'); return; }
        Admin.toast(res.message || L('用户已删除', 'User deleted'), 'success');
        await load();
    }

    // ---------- 注册 ----------

    Admin.views.users = {
        show: async function () {
            await Admin.loadGroups();
            await load();
        },
        render: function () {
            render();
            renderQuotaTarget();
            previewQuota();
        },
    };

    Admin.submits['users-search'] = function () {
        state.keyword = $('user-keyword').value.trim();
        state.page = 1;
        load();
    };
    Admin.submits['user-save'] = function () { save(); };
    Admin.submits['user-quota-save'] = function () { saveQuota(); };

    Admin.changes['users-filter'] = function () {
        state.role = $('user-role-filter').value;
        state.status = $('user-status-filter').value;
        state.page = 1;
        load();
    };
    Admin.changes['user-quota-preview'] = previewQuota;

    Admin.actions['user-add'] = function () { openForm(null); };
    Admin.actions['user-edit'] = editUser;
    Admin.actions['user-quota'] = openQuota;
    Admin.actions['user-enable'] = function (el) { manage(el, 'enable'); };
    Admin.actions['user-disable'] = function (el) {
        manage(el, 'disable',
            L('确定禁用用户「' + nameOf(el) + '」吗？禁用后该用户无法登录，其令牌也无法调用接口。',
                'Disable user "' + nameOf(el) + '"? They will not be able to sign in or use their tokens.'), true);
    };
    Admin.actions['user-promote'] = function (el) {
        manage(el, 'promote',
            L('确定将「' + nameOf(el) + '」提升为管理员吗？', 'Promote "' + nameOf(el) + '" to administrator?'));
    };
    Admin.actions['user-demote'] = function (el) {
        manage(el, 'demote',
            L('确定将「' + nameOf(el) + '」降级为普通用户吗？', 'Demote "' + nameOf(el) + '" to a regular user?'));
    };
    Admin.actions['user-delete'] = deleteUser;
    Admin.actions['users-prev'] = function () { if (state.page > 1) { state.page -= 1; load(); } };
    Admin.actions['users-next'] = function () { state.page += 1; load(); };

    $('user-quota-amount').addEventListener('input', previewQuota);
})();
