// 管理控制台 · 渠道管理（迭代 F）
//
// 对接的后端端点（src/index.js handleChannel，全部要求 role>=10）：
//   GET    /api/channel/?page&page_size&keyword&status&group   列表
//   GET    /api/channel/:id                                    详情
//   POST   /api/channel/                                       创建
//   PUT    /api/channel/:id                                    部分更新（空密钥=保持原值）
//   DELETE /api/channel/:id                                    删除
//   POST   /api/channel/:id/status        {status: bool}       启用 / 禁用
//   POST   /api/channel/status/batch      {ids, status: bool}  批量启用 / 禁用
//   GET    /api/channel/test/:id          | /test?ids=         连通性测试（批量上限 10）
//   GET    /api/channel/update_balance/:id| /update_balance?ids= 余额查询（批量上限 5）
//   POST   /api/channel/multi_key/manage  {channel_id, action} 多密钥池管理
(function () {
    'use strict';

    const Admin = window.Admin;
    const Logic = window.AdminLogic;
    const L = Admin.L;
    const esc = Admin.esc;

    const COLS = 11;
    const MAX_TEST = 10;      // src/channel_health.js MAX_TEST_CHANNELS
    const MAX_BALANCE = 5;    // src/channel_health.js MAX_BALANCE_CHANNELS

    const state = {
        page: 1, page_size: 10, total: 0, items: [],
        keyword: '', status: '', group: '',
        selected: {},          // id -> true，跨页保留
        editingId: 0,
        loaded: false,
    };

    const keysState = {
        channelId: 0, channelName: '', page: 1, page_size: 20, status: '', data: null,
    };

    function $(id) { return document.getElementById(id); }

    function selectedIds() {
        return Object.keys(state.selected).map(Number).filter(function (n) { return n > 0; });
    }
    // 供 GAP-055 渠道运维面板读取当前勾选（跨页保留）。
    Admin.channelSelectedIds = selectedIds;

    // ---------- 列表 ----------

    async function load(retried) {
        const body = $('channel-list-body');
        if (!state.items.length) body.innerHTML = Admin.emptyRow(COLS, L('加载中...', 'Loading...'));
        const res = await Admin.api('/api/channel/', {
            query: {
                page: state.page, page_size: state.page_size,
                keyword: state.keyword, status: state.status, group: state.group,
            },
        });
        if (!res.success || !res.data) {
            state.items = [];
            state.total = 0;
            body.innerHTML = Admin.emptyRow(COLS, res.message || L('加载失败', 'Load failed'));
            Admin.renderPager($('channel-pagination'), state, 'channels');
            return;
        }
        state.items = Array.isArray(res.data.items) ? res.data.items : [];
        state.total = Number(res.data.total) || 0;
        state.page = Number(res.data.page) || state.page;
        state.page_size = Number(res.data.page_size) || state.page_size;
        // 删除了当前页最后一条时，退回到最后一个有数据的页。
        if (!state.items.length && state.total > 0 && state.page > 1 && !retried) {
            state.page = Logic.pageCount(state.total, state.page_size);
            await load(true);
            return;
        }
        state.loaded = true;
        render();
    }

    function statusBadge(c) {
        const kind = Logic.channelStatusKind(c.status);
        if (kind === 'enabled') return Admin.statusBadge('enabled', L('已启用', 'Enabled'));
        if (kind === 'auto_disabled') return Admin.statusBadge('warning', L('自动禁用', 'Auto disabled'));
        return Admin.statusBadge('disabled', L('手动禁用', 'Disabled'));
    }

    function rowHtml(c) {
        const id = Number(c.id);
        const lang = Admin.lang();
        const enabled = Logic.channelStatusKind(c.status) === 'enabled';
        const models = Array.isArray(c.models) ? c.models : [];
        const modelsText = models.length
            ? models.slice(0, 3).join(', ') + (models.length > 3 ? ' +' + (models.length - 3) : '')
            : L('不限', 'Any');
        const support = Logic.channelTypeSupport(c.type);

        let nameCell = esc(c.name);
        if (c.is_multi_key) {
            nameCell += '<span class="cell-sub">' + esc(L(
                '多密钥 ' + c.multi_key_enabled + '/' + c.multi_key_size + ' 可用 · ' + (c.multi_key_mode === 'polling' ? '轮询' : '随机'),
                'Keys ' + c.multi_key_enabled + '/' + c.multi_key_size + ' enabled · ' + (c.multi_key_mode === 'polling' ? 'round robin' : 'random')
            )) + '</span>';
        }
        if (c.remark) nameCell += '<span class="cell-sub">' + esc(c.remark) + '</span>';

        let typeCell = esc(Logic.channelTypeName(c.type, lang));
        if (support === 'unsupported') {
            typeCell += ' ' + Admin.statusBadge('warning', L('未适配', 'No adapter'));
        }

        let latencyCell = '--';
        if (Number(c.tested_at) > 0) {
            latencyCell = esc((Number(c.response_time) || 0) + ' ms')
                + '<span class="cell-sub">' + esc(Admin.fmtTime(c.tested_at))
                + (c.test_model ? ' · ' + esc(c.test_model) : '') + '</span>';
        }

        let balanceCell = '--';
        if (Number(c.balance_updated_at) > 0) {
            balanceCell = c.balance_error
                ? '<span class="cell-sub field-hint hint-danger" title="' + esc(c.balance_error) + '">' + esc(L('查询失败', 'Failed')) + '</span>'
                : esc('$' + (Number(c.balance) || 0).toFixed(2));
            balanceCell += '<span class="cell-sub">' + esc(Admin.fmtTime(c.balance_updated_at)) + '</span>';
        }

        const btn = function (action, label, extraClass) {
            return '<button type="button" class="btn-text' + (extraClass ? ' ' + extraClass : '') + '" data-action="' + action
                + '" data-id="' + id + '">' + esc(label) + '</button>';
        };
        const actions = btn('channel-test', L('测试', 'Test'))
            + btn('channel-balance', L('余额', 'Balance'))
            + btn('channel-toggle', enabled ? L('禁用', 'Disable') : L('启用', 'Enable'), enabled ? 'danger' : '')
            + btn('channel-edit', L('编辑', 'Edit'))
            + (c.is_multi_key ? btn('channel-keys', L('密钥', 'Keys')) : '')
            + btn('channel-delete', L('删除', 'Delete'), 'danger');

        return '<tr' + (enabled ? '' : ' class="row-muted"') + '>'
            + '<td class="col-check"><input type="checkbox" data-change="channels-check" data-id="' + id + '"'
            + (state.selected[id] ? ' checked' : '') + '></td>'
            + '<td>' + id + '</td>'
            + '<td class="cell-wrap">' + nameCell + '</td>'
            + '<td>' + typeCell + '</td>'
            + '<td>' + esc(c.group || 'default') + '</td>'
            + '<td>' + statusBadge(c) + '</td>'
            + '<td class="cell-wrap" title="' + esc(models.join(', ')) + '">' + esc(modelsText) + '</td>'
            + '<td>' + esc((Number(c.priority) || 0) + ' / ' + (Number(c.weight) || 0)) + '</td>'
            + '<td>' + latencyCell + '</td>'
            + '<td>' + balanceCell + '</td>'
            + '<td class="cell-actions">' + actions + '</td>'
            + '</tr>';
    }

    function render() {
        const body = $('channel-list-body');
        if (!body || !state.loaded) return;
        body.innerHTML = state.items.length
            ? state.items.map(rowHtml).join('')
            : Admin.emptyRow(COLS, L('暂无渠道', 'No channels'));
        const all = $('channel-check-all');
        if (all) {
            all.checked = state.items.length > 0 && state.items.every(function (c) { return state.selected[c.id]; });
        }
        Admin.renderPager($('channel-pagination'), state, 'channels');
        fillGroupFilter();
    }

    function replaceItem(channel) {
        if (!channel || !channel.id) return;
        for (let i = 0; i < state.items.length; i++) {
            if (Number(state.items[i].id) === Number(channel.id)) { state.items[i] = channel; break; }
        }
        render();
    }

    // ---------- 分组下拉 ----------

    function fillGroupFilter() {
        const sel = $('channel-group-filter');
        if (!sel) return;
        const groups = Admin.groups || [];
        const current = state.group;
        let html = '<option value="">' + esc(L('全部分组', 'All groups')) + '</option>';
        const names = groups.slice();
        if (current && names.indexOf(current) < 0) names.push(current);
        names.forEach(function (g) {
            html += '<option value="' + esc(g) + '"' + (g === current ? ' selected' : '') + '>' + esc(g) + '</option>';
        });
        sel.innerHTML = html;
    }

    function fillGroupDatalist() {
        const list = $('channel-group-list');
        if (!list) return;
        list.innerHTML = (Admin.groups || []).map(function (g) {
            return '<option value="' + esc(g) + '"></option>';
        }).join('');
    }

    // ---------- 表单 ----------

    function fillTypeSelect() {
        const sel = $('channel-type');
        const lang = Admin.lang();
        const sections = [
            ['native', L('原生适配', 'Native adapters')],
            ['compatible', L('OpenAI 兼容（原样透传）', 'OpenAI-compatible (pass-through)')],
        ];
        let html = '';
        sections.forEach(function (section) {
            html += '<optgroup label="' + esc(section[1]) + '">';
            Logic.CHANNEL_TYPES.forEach(function (t) {
                if (t.support !== section[0]) return;
                html += '<option value="' + t.id + '">' + esc(Logic.channelTypeName(t.id, lang)) + ' (' + t.id + ')</option>';
            });
            html += '</optgroup>';
        });
        html += '<option value="custom">' + esc(L('其他类型（手动输入类型号）', 'Other (enter a type id)')) + '</option>';
        sel.innerHTML = html;
    }

    function setFormType(type) {
        const sel = $('channel-type');
        const custom = $('channel-type-custom');
        const hit = Logic.channelType(type);
        if (hit && hit.support !== 'unsupported') {
            sel.value = String(hit.id);
            custom.value = '';
        } else {
            sel.value = 'custom';
            custom.value = String(type);
        }
        updateTypeHint();
    }

    function formType() {
        const sel = $('channel-type');
        return sel.value === 'custom' ? $('channel-type-custom').value.trim() : sel.value;
    }

    function updateTypeHint() {
        const sel = $('channel-type');
        const custom = $('channel-type-custom');
        const hint = $('channel-type-hint');
        custom.classList.toggle('is-hidden', sel.value !== 'custom');
        const raw = formType();
        hint.className = 'field-hint';
        $('channel-base-url').placeholder = Logic.channelTypeDefaultBaseUrl(raw) || 'https://api.openai.com';
        if (raw === '') { hint.textContent = ''; return; }
        const support = Logic.channelTypeSupport(raw);
        let text;
        if (support === 'native') {
            text = L('该类型有原生协议适配器。', 'This type has a native protocol adapter.');
        } else if (support === 'compatible') {
            text = L('按 OpenAI 协议原样转发到 Base URL。', 'Requests are forwarded to the base URL using the OpenAI protocol.');
        } else {
            hint.classList.add('hint-warning');
            const name = Logic.channelTypeName(raw, Admin.lang());
            text = L(
                name + ' 在当前版本没有聊天适配器：渠道可以保存，但不会被聊天请求选中（视频/任务类只由任务插件端点选中）。',
                name + ' has no chat adapter in this build: the channel can be saved but chat requests never select it (video/task types are used by task-plugin endpoints only).'
            );
        }
        const cfg = configHint(Logic.channelTypeConfig(raw));
        hint.textContent = cfg ? text + ' ' + cfg : text;
    }

    // 该型真正需要填的字段，与后端适配器的 root/credentials 校验一致。
    function configHint(cfg) {
        if (!cfg) return '';
        const parts = [];
        parts.push(cfg.baseUrl === 'required' ? L('Base URL 必填。', 'Base URL required.') : L('Base URL 可留空。', 'Base URL optional.'));
        parts.push(cfg.key === 'required' ? L('密钥必填。', 'Key required.') : L('密钥可留空。', 'Key optional.'));
        if (cfg.keyFormat) parts.push(L('密钥格式：', 'Key format: ') + cfg.keyFormat + L('。', '.'));
        if (Array.isArray(cfg.settings) && cfg.settings.length) {
            parts.push(L('渠道设置必填：', 'Required settings: ') + cfg.settings.join(', ') + L('。', '.'));
        }
        return parts.join(' ');
    }

    function prettyMapping(raw) {
        if (isPlainObject(raw)) return JSON.stringify(raw, null, 2);
        const s = String(raw === null || raw === undefined ? '' : raw).trim();
        if (!s) return '';
        try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return s; }
    }

    function isPlainObject(v) {
        return v !== null && typeof v === 'object' && !Array.isArray(v);
    }

    function openForm(channel) {
        const editing = !!channel;
        state.editingId = editing ? Number(channel.id) : 0;
        fillTypeSelect();
        fillGroupDatalist();
        $('channel-modal-title').textContent = editing
            ? L('编辑渠道', 'Edit channel') + ' #' + channel.id
            : L('添加渠道', 'Add channel');
        $('channel-name').value = editing ? (channel.name || '') : '';
        setFormType(editing ? channel.type : 1);
        $('channel-base-url').value = editing ? (channel.base_url || '') : '';
        // 后端只返回脱敏后的密钥，绝不能把它回填进输入框再提交。
        $('channel-key').value = '';
        $('channel-key-mode').value = editing && channel.multi_key_mode === 'polling' ? 'polling' : 'random';
        $('channel-group').value = editing ? (channel.group || 'default') : 'default';
        $('channel-models').value = editing && Array.isArray(channel.models) ? channel.models.join(',') : '';
        $('channel-priority').value = editing ? (Number(channel.priority) || 0) : 0;
        $('channel-weight').value = editing ? (Number(channel.weight) || 0) : 0;
        $('channel-mapping').value = editing ? prettyMapping(channel.model_mapping) : '';
        $('channel-settings').value = editing ? prettyMapping(channel.settings) : '';
        $('channel-remark').value = editing ? (channel.remark || '') : '';
        $('channel-status').checked = true;
        $('channel-status-group').classList.toggle('is-hidden', editing);

        const keyHint = $('channel-key-hint');
        if (editing) {
            const current = channel.is_multi_key
                ? L('共 ' + channel.multi_key_size + ' 个密钥', channel.multi_key_size + ' keys')
                : (channel.key || L('未设置', 'not set'));
            keyHint.textContent = L(
                '留空则保持原密钥不变（当前：' + current + '）。填写后会整体替换，并重置多密钥的禁用状态与轮询位置。',
                'Leave empty to keep the current key (' + current + '). A new value replaces it entirely and resets per-key status and the round-robin cursor.'
            );
        } else {
            keyHint.textContent = L(
                '留空时该渠道回退使用 Worker 环境变量 UPSTREAM_API_KEY。',
                'When empty the channel falls back to the Worker environment variable UPSTREAM_API_KEY.'
            );
        }
        Admin.openModal('channel-modal');
    }

    function readForm() {
        return {
            name: $('channel-name').value,
            type: formType(),
            base_url: $('channel-base-url').value,
            key: $('channel-key').value,
            multi_key_mode: $('channel-key-mode').value,
            group: $('channel-group').value,
            models: $('channel-models').value,
            priority: $('channel-priority').value,
            weight: $('channel-weight').value,
            model_mapping: $('channel-mapping').value,
            settings: $('channel-settings').value,
            remark: $('channel-remark').value,
            status: $('channel-status').checked,
        };
    }

    async function save() {
        const editing = state.editingId > 0;
        const built = Logic.buildChannelPayload(readForm(), { editing: editing });
        if (!built.ok) { Admin.toast(Admin.errText(built.error), 'error'); return; }
        await Admin.withBusy($('channel-submit'), async function () {
            const res = editing
                ? await Admin.api('/api/channel/' + state.editingId, { method: 'PUT', body: built.value })
                : await Admin.api('/api/channel/', { method: 'POST', body: built.value });
            if (!res.success) {
                Admin.toast(res.message || L('保存失败', 'Save failed'), 'error');
                return;
            }
            Admin.toast(res.message || L('已保存', 'Saved'), 'success');
            Admin.closeModal('channel-modal');
            // 新分组名会进入分组列表，刷新一次缓存。
            if ((Admin.groups || []).indexOf(built.value.group) < 0) await Admin.loadGroups(true);
            if (!editing) state.page = 1;
            await load();
        }, L('保存中...', 'Saving...'));
    }

    // ---------- 单行操作 ----------

    function findItem(id) {
        for (let i = 0; i < state.items.length; i++) {
            if (Number(state.items[i].id) === Number(id)) return state.items[i];
        }
        return null;
    }

    async function editChannel(el) {
        const id = Number(el.dataset.id);
        await Admin.withBusy(el, async function () {
            // 取最新详情而不是用列表里的缓存，避免覆盖其他管理员刚做的修改。
            const res = await Admin.api('/api/channel/' + id);
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('加载渠道失败', 'Failed to load channel'), 'error');
                return;
            }
            openForm(res.data);
        });
    }

    async function toggleChannel(el) {
        const id = Number(el.dataset.id);
        const item = findItem(id);
        if (!item) return;
        const enable = Logic.channelStatusKind(item.status) !== 'enabled';
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/channel/' + id + '/status', { method: 'POST', body: { status: enable } });
            if (!res.success) { Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error'); return; }
            Admin.toast(res.message || L('已更新', 'Updated'), 'success');
            if (res.data && res.data.id) replaceItem(res.data); else await load();
        });
    }

    async function deleteChannel(el) {
        const id = Number(el.dataset.id);
        const item = findItem(id);
        const name = item ? item.name : '#' + id;
        const ok = await Admin.confirm(
            L('确定删除渠道「' + name + '」吗？此操作不可恢复。', 'Delete channel "' + name + '"? This cannot be undone.'),
            { danger: true, confirmText: L('删除', 'Delete') }
        );
        if (!ok) return;
        const res = await Admin.api('/api/channel/' + id, { method: 'DELETE' });
        if (!res.success) { Admin.toast(res.message || L('删除失败', 'Delete failed'), 'error'); return; }
        delete state.selected[id];
        Admin.toast(res.message || L('渠道已删除', 'Channel deleted'), 'success');
        await load();
    }

    function testSummary(data) {
        const ms = Number(data.response_time_ms) || 0;
        if (data.ok) {
            return L('测试通过 · ' + ms + ' ms', 'Test passed · ' + ms + ' ms')
                + (data.model ? ' · ' + data.model : '');
        }
        const http = Number(data.http_status) > 0 ? ' (HTTP ' + data.http_status + ')' : '';
        return L('测试失败', 'Test failed') + http + (data.message ? ': ' + data.message : '');
    }

    function autoActionText(action) {
        if (action === 'auto_disable') return L('渠道已被自动禁用', 'The channel was auto-disabled');
        if (action === 'auto_enable') return L('渠道已被自动启用', 'The channel was auto-enabled');
        return '';
    }

    async function testChannel(el) {
        const id = Number(el.dataset.id);
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/channel/test/' + id);
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('测试请求失败', 'Test request failed'), 'error');
                return;
            }
            const extra = autoActionText(res.data.auto_action);
            Admin.toast(testSummary(res.data) + (extra ? ' · ' + extra : ''), res.data.ok ? 'success' : 'error', 5000);
            if (res.data.channel) replaceItem(res.data.channel);
        }, L('测试中...', 'Testing...'));
    }

    async function balanceChannel(el) {
        const id = Number(el.dataset.id);
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/channel/update_balance/' + id);
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('余额查询失败', 'Balance request failed'), 'error');
                return;
            }
            if (res.data.ok) {
                Admin.toast(L('余额已更新：$', 'Balance updated: $') + (Number(res.data.balance) || 0).toFixed(2), 'success');
            } else {
                Admin.toast(L('余额查询失败：', 'Balance check failed: ') + (res.data.error || ''), 'error', 5000);
            }
            if (res.data.channel) replaceItem(res.data.channel);
        }, L('查询中...', 'Checking...'));
    }

    // ---------- 批量操作 ----------

    function requireSelection(max) {
        const ids = selectedIds();
        if (!ids.length) {
            Admin.toast(L('请先勾选渠道', 'Select at least one channel first'), 'error');
            return null;
        }
        if (max && ids.length > max) {
            Admin.toast(L('单次最多选择 ' + max + ' 个渠道，请分批操作', 'Select at most ' + max + ' channels per run'), 'error');
            return null;
        }
        return ids;
    }

    function resultTable(headers, rows) {
        return '<div class="table-scroll"><table class="data-table admin-table"><thead><tr>'
            + headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('')
            + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>';
    }

    async function testBatch(el) {
        const ids = requireSelection(MAX_TEST);
        if (!ids) return;
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/channel/test', { query: { ids: ids.join(',') } });
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('批量测试失败', 'Batch test failed'), 'error');
                return;
            }
            const d = res.data;
            const rows = (d.results || []).map(function (r) {
                const extra = autoActionText(r.auto_action);
                return '<tr><td>' + esc(r.id) + '</td><td class="cell-wrap">' + esc(r.name) + '</td><td>'
                    + (r.ok ? Admin.statusBadge('enabled', L('通过', 'Passed')) : Admin.statusBadge('disabled', L('失败', 'Failed')))
                    + '</td><td>' + esc((Number(r.response_time_ms) || 0) + ' ms') + '</td><td class="cell-wrap">'
                    + esc((r.ok ? '' : (r.message || '')) + (extra ? (r.ok || !r.message ? '' : ' · ') + extra : '')) + '</td></tr>';
            });
            const summary = '<div class="admin-summary"><span>' + esc(L('已测试', 'Tested')) + ' <strong>' + esc(d.tested) + '</strong></span>'
                + '<span>' + esc(L('通过', 'Passed')) + ' <strong>' + esc(d.succeeded) + '</strong></span>'
                + '<span>' + esc(L('失败', 'Failed')) + ' <strong>' + esc(d.failed) + '</strong></span></div>';
            Admin.showResult(L('批量测试结果', 'Batch test result'),
                summary + resultTable(['ID', L('名称', 'Name'), L('结果', 'Result'), L('响应时间', 'Latency'), L('说明', 'Detail')], rows));
            await load();
        }, L('测试中...', 'Testing...'));
    }

    async function balanceBatch(el) {
        const ids = requireSelection(MAX_BALANCE);
        if (!ids) return;
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/channel/update_balance', { query: { ids: ids.join(',') } });
            if (!res.success || !res.data) {
                Admin.toast(res.message || L('批量余额查询失败', 'Batch balance check failed'), 'error');
                return;
            }
            const d = res.data;
            const rows = (d.results || []).map(function (r) {
                return '<tr><td>' + esc(r.id) + '</td><td class="cell-wrap">' + esc(r.name) + '</td><td>'
                    + (r.ok ? esc('$' + (Number(r.balance) || 0).toFixed(2)) : Admin.statusBadge('disabled', L('失败', 'Failed')))
                    + '</td><td class="cell-wrap">' + esc(r.ok ? '' : (r.error || '')) + '</td></tr>';
            });
            const summary = '<div class="admin-summary"><span>' + esc(L('已查询', 'Checked')) + ' <strong>' + esc(d.updated) + '</strong></span>'
                + '<span>' + esc(L('成功', 'Succeeded')) + ' <strong>' + esc(d.succeeded) + '</strong></span>'
                + '<span>' + esc(L('失败', 'Failed')) + ' <strong>' + esc(d.failed) + '</strong></span></div>';
            Admin.showResult(L('余额查询结果', 'Balance check result'),
                summary + resultTable(['ID', L('名称', 'Name'), L('余额', 'Balance'), L('说明', 'Detail')], rows));
            await load();
        }, L('查询中...', 'Checking...'));
    }

    async function statusBatch(el, enable) {
        const ids = requireSelection(0);
        if (!ids) return;
        if (!enable) {
            const ok = await Admin.confirm(
                L('确定禁用选中的 ' + ids.length + ' 个渠道吗？', 'Disable the ' + ids.length + ' selected channels?'),
                { danger: true, confirmText: L('禁用', 'Disable') }
            );
            if (!ok) return;
        }
        await Admin.withBusy(el, async function () {
            // 后端是 `body.status ? 1 : 2`，必须传布尔值。
            const res = await Admin.api('/api/channel/status/batch', { method: 'POST', body: { ids: ids, status: !!enable } });
            if (!res.success) { Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error'); return; }
            Admin.toast(res.message || L('已更新', 'Updated'), 'success');
            state.selected = {};
            await load();
        });
    }

    // ---------- 多密钥管理 ----------

    async function keysRequest(action, extra) {
        const body = Object.assign({ channel_id: keysState.channelId, action: action }, extra || {});
        return Admin.api('/api/channel/multi_key/manage', { method: 'POST', body: body });
    }

    function keyStatusBadge(status) {
        const s = Number(status);
        if (s === 1) return Admin.statusBadge('enabled', L('已启用', 'Enabled'));
        if (s === 3) return Admin.statusBadge('warning', L('自动禁用', 'Auto disabled'));
        return Admin.statusBadge('disabled', L('手动禁用', 'Disabled'));
    }

    function renderKeys() {
        const d = keysState.data;
        const body = $('channel-keys-body');
        if (!body) return;
        $('channel-keys-title').textContent = L('多密钥管理', 'Key pool') + ' · ' + keysState.channelName;
        if (!d) { body.innerHTML = Admin.emptyRow(6, L('加载中...', 'Loading...')); return; }
        $('channel-keys-summary').innerHTML =
            '<span>' + esc(L('总数', 'Total')) + ' <strong>' + esc(d.size) + '</strong></span>'
            + '<span>' + esc(L('已启用', 'Enabled')) + ' <strong>' + esc(d.enabled_count) + '</strong></span>'
            + '<span>' + esc(L('手动禁用', 'Manually disabled')) + ' <strong>' + esc(d.manual_disabled_count) + '</strong></span>'
            + '<span>' + esc(L('自动禁用', 'Auto disabled')) + ' <strong>' + esc(d.auto_disabled_count) + '</strong></span>'
            + '<span>' + esc(L('选取方式', 'Selection')) + ' <strong>'
            + esc(d.mode === 'polling' ? L('轮询', 'Round robin') : L('随机', 'Random')) + '</strong></span>';
        const keys = Array.isArray(d.keys) ? d.keys : [];
        body.innerHTML = keys.length ? keys.map(function (k) {
            const enabled = Number(k.status) === 1;
            const btn = function (action, label, cls) {
                return '<button type="button" class="btn-text' + (cls ? ' ' + cls : '') + '" data-action="' + action
                    + '" data-index="' + esc(k.index) + '">' + esc(label) + '</button>';
            };
            return '<tr><td>#' + esc(k.index) + '</td>'
                + '<td class="admin-mono">' + esc(k.key_preview) + '</td>'
                + '<td>' + keyStatusBadge(k.status) + '</td>'
                + '<td class="cell-wrap">' + esc(k.reason || '') + '</td>'
                + '<td>' + esc(Admin.fmtTime(k.disabled_time)) + '</td>'
                + '<td class="cell-actions">'
                + (enabled ? btn('channel-key-disable', L('禁用', 'Disable'), 'danger') : btn('channel-key-enable', L('启用', 'Enable')))
                + btn('channel-key-delete', L('删除', 'Delete'), 'danger')
                + '</td></tr>';
        }).join('') : Admin.emptyRow(6, L('没有符合条件的密钥', 'No matching keys'));
        Admin.renderPager($('channel-keys-pagination'), { total: d.total, page: d.page, page_size: d.page_size }, 'channel-keys');
    }

    async function loadKeys() {
        const res = await keysRequest('get_key_status', {
            page: keysState.page, page_size: keysState.page_size,
            status: keysState.status === '' ? undefined : Number(keysState.status),
        });
        if (!res.success || !res.data) {
            keysState.data = null;
            $('channel-keys-body').innerHTML = Admin.emptyRow(6, res.message || L('加载失败', 'Load failed'));
            return;
        }
        keysState.data = res.data;
        keysState.page = Number(res.data.page) || 1;
        renderKeys();
    }

    async function openKeys(el) {
        const id = Number(el.dataset.id);
        const item = findItem(id);
        keysState.channelId = id;
        keysState.channelName = item ? item.name : '#' + id;
        keysState.page = 1;
        keysState.status = '';
        keysState.data = null;
        $('channel-keys-filter').value = '';
        $('channel-keys-summary').innerHTML = '';
        renderKeys();
        Admin.openModal('channel-keys-modal');
        await loadKeys();
    }

    // 所有会改动密钥池的动作：成功后刷新密钥列表，并用返回的 channel 更新主表那一行。
    async function mutateKeys(el, action, extra, confirmText) {
        if (confirmText) {
            const ok = await Admin.confirm(confirmText, { danger: true });
            if (!ok) return;
        }
        await Admin.withBusy(el, async function () {
            const res = await keysRequest(action, extra);
            if (!res.success) { Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error'); return; }
            Admin.toast(res.message || L('已更新', 'Updated'), 'success');
            const channel = res.data && res.data.channel;
            if (channel) replaceItem(channel);
            // 删到只剩一个密钥后渠道不再是多密钥模式，管理接口会拒绝后续请求。
            if (channel && !channel.is_multi_key) {
                Admin.closeModal('channel-keys-modal');
                return;
            }
            await loadKeys();
        });
    }

    // ---------- 注册 ----------

    Admin.views.channels = {
        show: async function () {
            await Admin.loadGroups();
            await load();
        },
        render: function () {
            render();
            if (!$('channel-keys-modal').classList.contains('is-hidden')) renderKeys();
        },
    };

    Admin.submits['channels-search'] = function () {
        state.keyword = $('channel-keyword').value.trim();
        state.page = 1;
        load();
    };
    Admin.submits['channel-save'] = function () { save(); };

    Admin.changes['channels-filter'] = function () {
        state.status = $('channel-status-filter').value;
        state.group = $('channel-group-filter').value;
        state.page = 1;
        load();
    };
    Admin.changes['channels-check'] = function (el) {
        const id = Number(el.dataset.id);
        if (el.checked) state.selected[id] = true; else delete state.selected[id];
        const all = $('channel-check-all');
        if (all) all.checked = state.items.length > 0 && state.items.every(function (c) { return state.selected[c.id]; });
    };
    Admin.changes['channels-check-all'] = function (el) {
        state.items.forEach(function (c) {
            if (el.checked) state.selected[c.id] = true; else delete state.selected[c.id];
        });
        render();
    };
    Admin.changes['channel-type-change'] = updateTypeHint;
    Admin.changes['channel-keys-filter'] = function (el) {
        keysState.status = el.value;
        keysState.page = 1;
        loadKeys();
    };

    Admin.actions['channel-add'] = function () { openForm(null); };
    Admin.actions['channel-edit'] = editChannel;
    Admin.actions['channel-toggle'] = toggleChannel;
    Admin.actions['channel-delete'] = deleteChannel;
    Admin.actions['channel-test'] = testChannel;
    Admin.actions['channel-balance'] = balanceChannel;
    Admin.actions['channel-keys'] = openKeys;
    Admin.actions['channel-test-batch'] = testBatch;
    Admin.actions['channel-balance-batch'] = balanceBatch;
    Admin.actions['channel-enable-batch'] = function (el) { statusBatch(el, true); };
    Admin.actions['channel-disable-batch'] = function (el) { statusBatch(el, false); };
    Admin.actions['channels-prev'] = function () { if (state.page > 1) { state.page -= 1; load(); } };
    Admin.actions['channels-next'] = function () { state.page += 1; load(); };

    Admin.actions['channel-key-enable'] = function (el) {
        mutateKeys(el, 'enable_key', { key_index: Number(el.dataset.index) });
    };
    Admin.actions['channel-key-disable'] = function (el) {
        mutateKeys(el, 'disable_key', { key_index: Number(el.dataset.index) });
    };
    Admin.actions['channel-key-delete'] = function (el) {
        mutateKeys(el, 'delete_key', { key_index: Number(el.dataset.index) },
            L('确定删除密钥 #' + el.dataset.index + ' 吗？此操作不可恢复。', 'Delete key #' + el.dataset.index + '? This cannot be undone.'));
    };
    Admin.actions['channel-keys-enable-all'] = function (el) { mutateKeys(el, 'enable_all_keys'); };
    Admin.actions['channel-keys-disable-all'] = function (el) {
        mutateKeys(el, 'disable_all_keys', null,
            L('确定禁用该渠道的全部密钥吗？禁用后该渠道的请求会失败。', 'Disable every key of this channel? Requests routed to it will fail.'));
    };
    Admin.actions['channel-keys-delete-disabled'] = function (el) {
        mutateKeys(el, 'delete_disabled_keys', null,
            L('确定删除所有被自动禁用的密钥吗？此操作不可恢复。', 'Delete every auto-disabled key? This cannot be undone.'));
    };
    Admin.actions['channel-keys-prev'] = function () { if (keysState.page > 1) { keysState.page -= 1; loadKeys(); } };
    Admin.actions['channel-keys-next'] = function () { keysState.page += 1; loadKeys(); };

    $('channel-type-custom').addEventListener('input', updateTypeHint);
})();
