// 管理控制台 · 模型元数据与倍率（GAP-055）
// 端点：/api/models/、/api/models/search、/api/models/missing、
//       /api/models/sync_upstream/preview、/api/vendors/、/api/prefill_group、
//       /api/option/model_pricing[/{issues,preview,convert}]、/api/pricing/sync/*。
(function () {
    'use strict';

    const Admin = window.Admin;
    const L = Admin.L;
    const esc = Admin.esc;
    const $ = function (id) { return document.getElementById(id); };

    const state = {
        page: 1, page_size: 10, total: 0, keyword: '', vendor: '', items: [], loaded: false,
    };
    const pricingState = { entries: [], loaded: false };
    let vendors = [];

    function out(value, label) {
        const el = $('model-output');
        if (!el) return;
        el.textContent = (label ? label + '\n' : '') + JSON.stringify(value, null, 2);
    }

    async function request(path, opts, label, showOutput) {
        const res = await Admin.api(path, opts || {});
        if (!res.success) {
            Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error');
            return res;
        }
        if (showOutput !== false) out(res.data, label || path);
        Admin.toast(res.message || L('操作成功', 'Done'), 'success');
        return res;
    }

    // ---------- 模型元数据 ----------

    async function loadVendors() {
        const res = await Admin.api('/api/vendors/', { query: { page: 1, page_size: 200 } });
        vendors = res.success && res.data && Array.isArray(res.data.items) ? res.data.items : [];
        const select = $('model-vendor-filter');
        if (!select) return;
        const current = select.value;
        select.innerHTML = '<option value="">' + esc(L('全部厂商', 'All vendors')) + '</option>' +
            vendors.map(function (v) {
                return '<option value="' + Number(v.id) + '">' + esc(v.name || ('#' + v.id)) + '</option>';
            }).join('');
        select.value = current;
    }

    async function loadModels() {
        const body = $('model-list-body');
        if (!state.loaded && body) body.innerHTML = Admin.emptyRow(7, L('加载中...', 'Loading...'));
        const res = await Admin.api('/api/models/', {
            query: {
                page: state.page, page_size: state.page_size,
                keyword: state.keyword, vendor: state.vendor,
            },
        });
        if (!res.success || !res.data) {
            state.items = []; state.total = 0;
            if (body) body.innerHTML = Admin.emptyRow(7, res.message || L('加载失败', 'Load failed'));
            return;
        }
        state.items = Array.isArray(res.data.items) ? res.data.items : [];
        state.total = Number(res.data.total) || 0;
        state.page = Number(res.data.page) || state.page;
        state.page_size = Number(res.data.page_size) || state.page_size;
        state.loaded = true;
        renderModels();
    }

    function vendorName(id) {
        const found = vendors.find(function (v) { return Number(v.id) === Number(id); });
        return found ? found.name : (Number(id) ? '#' + id : '--');
    }

    function renderModels() {
        const body = $('model-list-body');
        if (!body) return;
        if (!state.items.length) {
            body.innerHTML = Admin.emptyRow(7, L('暂无模型元数据', 'No model metadata'));
        } else {
            body.innerHTML = state.items.map(function (m) {
                const enabled = Number(m.status) === 1;
                return '<tr>' +
                    '<td>' + Number(m.id) + '</td>' +
                    '<td>' + esc(m.model_name) + '</td>' +
                    '<td>' + esc(vendorName(m.vendor_id)) + '</td>' +
                    '<td>' + Admin.statusBadge(enabled ? 'enabled' : 'disabled',
                        enabled ? L('已上架', 'Listed') : L('已下架', 'Hidden')) + '</td>' +
                    '<td>' + esc(m.tags || '') + '</td>' +
                    '<td>' + (Number(m.sync_official) === 1 ? L('是', 'Yes') : L('否', 'No')) + '</td>' +
                    '<td>' +
                        '<button class="btn-secondary btn-compact" data-action="model-edit" data-id="' + Number(m.id) + '">' + esc(L('编辑', 'Edit')) + '</button> ' +
                        '<button class="btn-secondary btn-compact" data-action="model-toggle" data-id="' + Number(m.id) + '" data-status="' + (enabled ? 0 : 1) + '">' +
                            esc(enabled ? L('下架', 'Hide') : L('上架', 'List')) + '</button> ' +
                        '<button class="btn-modal-cancel" data-action="model-delete" data-id="' + Number(m.id) + '">' + esc(L('删除', 'Delete')) + '</button>' +
                    '</td></tr>';
            }).join('');
        }
        Admin.renderPager($('model-pagination'), state, 'models');
    }

    function openModelForm(item) {
        let modal = $('model-form-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'model-form-modal';
            modal.className = 'modal is-hidden';
            modal.innerHTML =
                '<div class="modal-backdrop" data-action="model-modal-close"></div>' +
                '<div class="modal-content modal-wide"><div class="modal-header">' +
                '<h3 id="model-form-title"></h3><button type="button" class="modal-close" data-action="model-modal-close">×</button>' +
                '</div><div class="modal-body"><form id="model-form">' +
                '<div class="form-group"><label for="mf-name">Model name</label><input id="mf-name" maxlength="100" required></div>' +
                '<div class="form-group"><label for="mf-desc">Description</label><input id="mf-desc" maxlength="500"></div>' +
                '<div class="form-group"><label for="mf-icon">Icon</label><input id="mf-icon" maxlength="500"></div>' +
                '<div class="form-group"><label for="mf-tags">Tags (comma separated)</label><input id="mf-tags" maxlength="500"></div>' +
                '<div class="form-group"><label for="mf-vendor">Vendor ID</label><input id="mf-vendor" type="number" min="0" value="0"></div>' +
                '<div class="form-group"><label for="mf-endpoints">Endpoints</label><input id="mf-endpoints" maxlength="500"></div>' +
                '<div class="form-group"><label for="mf-rule">Name rule</label><select id="mf-rule"><option value="0">0</option><option value="1">1</option></select></div>' +
                '<div class="form-group"><label for="mf-status">Status</label><select id="mf-status"><option value="1">1</option><option value="0">0</option></select></div>' +
                '<div class="form-group"><label for="mf-sync">Sync official</label><select id="mf-sync"><option value="1">1</option><option value="0">0</option></select></div>' +
                '</form></div><div class="modal-footer">' +
                '<button type="button" class="btn-modal-cancel" data-action="model-modal-close">' + esc(L('取消', 'Cancel')) + '</button>' +
                '<button type="button" class="btn-modal-primary" data-action="model-form-submit">' + esc(L('保存', 'Save')) + '</button>' +
                '</div></div></div>';
            document.body.appendChild(modal);
        }
        $('model-form-title').textContent = item ? L('编辑模型', 'Edit model') : L('新增模型', 'Add model');
        $('mf-name').value = item ? (item.model_name || '') : '';
        $('mf-desc').value = item ? (item.description || '') : '';
        $('mf-icon').value = item ? (item.icon || '') : '';
        $('mf-tags').value = item ? (item.tags || '') : '';
        $('mf-vendor').value = item ? Number(item.vendor_id || 0) : 0;
        $('mf-endpoints').value = item ? (item.endpoints || '') : '';
        $('mf-rule').value = item ? String(Number(item.name_rule || 0)) : '0';
        $('mf-status').value = item ? String(Number(item.status || 0)) : '1';
        $('mf-sync').value = item ? String(Number(item.sync_official || 0)) : '1';
        modal.dataset.editId = item ? Number(item.id) : '';
        modal.classList.remove('is-hidden');
    }

    async function submitModelForm() {
        const modal = $('model-form-modal');
        const id = Number(modal.dataset.editId) || 0;
        const body = {
            model_name: $('mf-name').value.trim(),
            description: $('mf-desc').value.trim(),
            icon: $('mf-icon').value.trim(),
            tags: $('mf-tags').value.trim(),
            vendor_id: Number($('mf-vendor').value) || 0,
            endpoints: $('mf-endpoints').value.trim(),
            name_rule: Number($('mf-rule').value),
            status: Number($('mf-status').value),
        };
        if (!id) body.sync_official = Number($('mf-sync').value);
        if (!body.model_name) {
            Admin.toast(L('模型名称不能为空', 'Model name is required'), 'error');
            return;
        }
        const res = await request('/api/models/', { method: id ? 'PUT' : 'POST', body }, null, false);
        if (!res.success) return;
        modal.classList.add('is-hidden');
        await loadModels();
    }

    async function toggleModel(el) {
        const res = await request('/api/models/?status_only=true', {
            method: 'PUT', body: { id: Number(el.dataset.id), status: Number(el.dataset.status) },
        }, null, false);
        if (res.success) await loadModels();
    }

    async function deleteModel(el) {
        const id = Number(el.dataset.id);
        if (!(await Admin.confirm(L('确定删除该模型元数据吗？', 'Delete this model metadata?'), { danger: true }))) return;
        const res = await request('/api/models/' + id, { method: 'DELETE' }, null, false);
        if (res.success) await loadModels();
    }

    // ---------- 模型倍率 ----------

    async function loadPricing() {
        const res = await Admin.api('/api/option/model_pricing');
        if (!res.success || !res.data) {
            Admin.toast(res.message || L('加载倍率失败', 'Load pricing failed'), 'error');
            return;
        }
        pricingState.entries = Array.isArray(res.data.entries) ? res.data.entries : [];
        pricingState.loaded = true;
        renderPricing();
    }

    function renderPricing() {
        const body = $('pricing-list-body');
        if (!body) return;
        if (!pricingState.entries.length) {
            body.innerHTML = Admin.emptyRow(3, L('暂无模型倍率', 'No model ratios'));
            return;
        }
        body.innerHTML = pricingState.entries.map(function (e, i) {
            const ratio = e.effective && e.effective.ModelRatio !== undefined ? e.effective.ModelRatio : '';
            return '<tr><td>' + esc(e.model_name) + '</td>' +
                '<td><input type="number" step="any" min="0" class="admin-input pricing-input" data-index="' + i + '" value="' + esc(ratio) + '"></td>' +
                '<td><code>' + esc(String(e.version || '').slice(0, 12)) + '</code></td></tr>';
        }).join('');
    }

    async function savePricing() {
        const changes = [];
        document.querySelectorAll('.pricing-input').forEach(function (input) {
            const entry = pricingState.entries[Number(input.dataset.index)];
            if (!entry) return;
            const value = Number(input.value);
            const current = entry.effective && Number(entry.effective.ModelRatio);
            if (!Number.isFinite(value) || value < 0) return;
            if (Math.abs(value - Number(current || 0)) < 1e-9) return;
            changes.push({ model_name: entry.model_name, expected_version: entry.version, pricing: { ModelRatio: value } });
        });
        if (!changes.length) {
            Admin.toast(L('没有需要保存的倍率变更', 'No ratio changes'), 'info');
            return;
        }
        const res = await request('/api/option/model_pricing', { method: 'PATCH', body: { changes } }, null, false);
        if (res.success) await loadPricing();
    }

    function parseJsonPrompt(placeholder, label) {
        const value = window.prompt(label, placeholder);
        if (value === null || !value.trim()) return null;
        try { return JSON.parse(value); } catch (e) {
            Admin.toast(L('JSON 格式错误', 'Invalid JSON'), 'error');
            return null;
        }
    }

    // ---------- 注册 ----------

    Admin.views.models = {
        show: async function () {
            await loadVendors();
            await Promise.all([loadModels(), loadPricing()]);
        },
        render: function () { renderModels(); renderPricing(); },
    };

    Admin.submits['models-search'] = function () {
        state.keyword = $('model-keyword').value.trim();
        state.page = 1;
        loadModels();
    };
    Admin.changes['models-filter'] = function () {
        state.vendor = $('model-vendor-filter').value;
        state.page = 1;
        loadModels();
    };
    Admin.actions['models-reload'] = function () { loadModels(); };
    Admin.actions['models-prev'] = function () { if (state.page > 1) { state.page -= 1; loadModels(); } };
    Admin.actions['models-next'] = function () { state.page += 1; loadModels(); };
    Admin.actions['model-add'] = function () { openModelForm(null); };
    Admin.actions['model-edit'] = function (el) {
        const item = state.items.find(function (m) { return Number(m.id) === Number(el.dataset.id); });
        if (item) openModelForm(item);
    };
    Admin.actions['model-toggle'] = toggleModel;
    Admin.actions['model-delete'] = deleteModel;
    Admin.actions['model-modal-close'] = function () { $('model-form-modal').classList.add('is-hidden'); };
    Admin.actions['model-form-submit'] = submitModelForm;

    Admin.actions['models-missing'] = function () { request('/api/models/missing', {}, L('缺失模型', 'Missing models')); };
    Admin.actions['models-vendors'] = function () { request('/api/vendors/', { query: { page: 1, page_size: 100 } }, L('厂商目录', 'Vendors')); };
    Admin.actions['models-prefill'] = function () { request('/api/prefill_group/', {}, L('预填分组', 'Prefill groups')); };
    Admin.actions['models-sync-preview'] = function () { request('/api/models/sync_upstream/preview', {}, L('官方模型检测预览', 'Upstream model preview')); };
    Admin.actions['models-pricing-issues'] = function () { request('/api/option/model_pricing/issues', {}, L('定价问题', 'Pricing issues')); };
    Admin.actions['models-pricing-config'] = function () { request('/api/pricing/sync/sources', {}, L('同步源', 'Sync sources')); };
    Admin.actions['models-pricing-preview'] = function () {
        const modelName = window.prompt(L('输入模型名称', 'Enter model name'), '');
        if (!modelName) return;
        const pricing = parseJsonPrompt('{"ModelRatio": 1}', L('输入定价 JSON（如 {"ModelRatio": 1}）', 'Enter pricing JSON'));
        if (!pricing) return;
        request('/api/option/model_pricing/preview', { method: 'POST', body: { model_name: modelName, pricing } }, L('定价预览', 'Pricing preview'));
    };
    Admin.actions['models-pricing-convert'] = function () {
        const modelName = window.prompt(L('输入模型名称', 'Enter model name'), '');
        if (!modelName) return;
        const pricing = parseJsonPrompt('{"ModelRatio": 1}', L('输入上游定价 JSON', 'Enter upstream pricing JSON'));
        if (!pricing) return;
        request('/api/option/model_pricing/convert', { method: 'POST', body: { model_name: modelName, pricing } }, L('定价转换预览', 'Pricing conversion preview'));
    };
    Admin.actions['models-pricing-fetch'] = function () {
        const ids = window.prompt(L('输入渠道 ID（逗号分隔，留空则取消）', 'Enter channel IDs (comma separated)'), '');
        if (!ids) return;
        const channelIds = ids.split(/[,\s]+/).map(Number).filter(function (n) { return Number.isInteger(n) && n > 0; });
        if (!channelIds.length) {
            Admin.toast(L('请输入有效渠道 ID', 'Enter valid channel IDs'), 'error');
            return;
        }
        request('/api/pricing/sync/fetch', { method: 'POST', body: { channel_ids: channelIds } }, L('上游定价差异', 'Upstream pricing differences'));
    };
    Admin.actions['models-pricing-apply'] = function () {
        const selections = parseJsonPrompt('{"ModelRatio": {"model-name": 1}}', L('输入定价同步 selections JSON', 'Enter pricing sync selections JSON'));
        if (!selections) return;
        request('/api/pricing/sync/apply', { method: 'POST', body: selections }, L('定价同步结果', 'Pricing sync result'));
    };
    Admin.actions['pricing-reload'] = function () { loadPricing(); };
    Admin.actions['pricing-save'] = savePricing;
})();
