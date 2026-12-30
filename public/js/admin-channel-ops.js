// 管理控制台 · 渠道运维（GAP-055）
// 每个按钮对应 src/index.js 已接线端点：
//   GET  /api/channel/ops
//   GET  /api/channel/default_base_urls
//   POST /api/channel/upstream_updates/detect_all
//   POST /api/channel/fix
//   POST /api/channel/batch/tag           { ids, tag }
//   POST /api/channel/tag/disabled|enabled { tag }
//   GET  /api/channel/priority/order
//   POST /api/channel/priority/reorder     { revision, id, target_id, position }
(function () {
    'use strict';

    const Admin = window.Admin;
    const L = Admin.L;
    const esc = Admin.esc;
    const $ = function (id) { return document.getElementById(id); };

    let priority = { revision: '', items: [] };

    function output(value, label) {
        const el = $('channel-ops-output');
        if (!el) return;
        el.textContent = (label ? label + '\n' : '') + JSON.stringify(value, null, 2);
    }

    async function run(path, method, body, label) {
        const res = await Admin.api(path, { method: method || 'GET', body });
        if (!res.success) {
            Admin.toast(res.message || L('操作失败', 'Operation failed'), 'error');
            return res;
        }
        output(res.data, label || path);
        Admin.toast(res.message || L('操作成功', 'Done'), 'success');
        return res;
    }

    function sortedItems() {
        return [...(priority.items || [])].sort(function (a, b) {
            const av = a.priority === null || a.priority === undefined ? Number.NEGATIVE_INFINITY : Number(a.priority);
            const bv = b.priority === null || b.priority === undefined ? Number.NEGATIVE_INFINITY : Number(b.priority);
            if (av !== bv) return bv - av;
            return Number(a.id) - Number(b.id);
        });
    }

    function renderPriority() {
        const box = $('channel-priority-list');
        if (!box) return;
        const items = sortedItems();
        if (!items.length) {
            box.innerHTML = L('暂无渠道优先级快照', 'No channel priority snapshot');
            return;
        }
        box.innerHTML = items.map(function (item, i) {
            const label = '#' + Number(item.id) + ' · ' + L('优先级', 'priority') + ' ' +
                (item.priority === null || item.priority === undefined ? 'null' : Number(item.priority));
            const up = i > 0
                ? '<button type="button" class="btn-secondary btn-compact" data-action="channel-ops-priority-up" data-id="' + Number(item.id) + '" data-target="' + Number(items[i - 1].id) + '" title="' + esc(L('上移', 'Move up')) + '">↑</button> '
                : '';
            const down = i < items.length - 1
                ? '<button type="button" class="btn-secondary btn-compact" data-action="channel-ops-priority-down" data-id="' + Number(item.id) + '" data-target="' + Number(items[i + 1].id) + '" title="' + esc(L('下移', 'Move down')) + '">↓</button> '
                : '';
            return '<div style="padding:4px 0;">' + esc(label) + ' &nbsp; ' + up + down + '</div>';
        }).join('');
    }

    async function loadPriority(silent) {
        const res = await Admin.api('/api/channel/priority/order');
        if (!res.success) {
            if (!silent) Admin.toast(res.message || L('加载优先级失败', 'Load priority failed'), 'error');
            return;
        }
        priority = res.data || { revision: '', items: [] };
        renderPriority();
        if (!silent) output(priority, '/api/channel/priority/order');
    }

    async function movePriority(el, position) {
        const body = {
            revision: priority.revision,
            id: Number(el.dataset.id),
            target_id: Number(el.dataset.target),
            position: position,
        };
        const res = await Admin.api('/api/channel/priority/reorder', { method: 'POST', body });
        if (!res.success) {
            Admin.toast(res.message || L('调整失败（版本可能已变化，请刷新顺序）', 'Move failed (refresh the order and retry)'), 'error');
            return;
        }
        Admin.toast(res.message || L('优先级已更新', 'Priority updated'), 'success');
        await loadPriority(true);
    }

    function tagInput() {
        return ($('channel-tag-input').value || '').trim();
    }

    function requireTag() {
        const tag = tagInput();
        if (!tag) Admin.toast(L('请先填写标签', 'Enter a tag first'), 'error');
        return tag;
    }

    function requireIds() {
        const ids = typeof Admin.channelSelectedIds === 'function' ? Admin.channelSelectedIds() : [];
        if (!ids.length) Admin.toast(L('请先在渠道列表勾选渠道', 'Select channels in the list first'), 'error');
        return ids;
    }

    Admin.actions['channel-ops-snapshot'] = function () { run('/api/channel/ops', 'GET', undefined, '/api/channel/ops'); };
    Admin.actions['channel-ops-base-urls'] = function () { run('/api/channel/default_base_urls', 'GET', undefined, '/api/channel/default_base_urls'); };
    Admin.actions['channel-ops-detect'] = function () { run('/api/channel/upstream_updates/detect_all', 'POST', {}, L('上游更新检测结果', 'Upstream update detection')); };
    Admin.actions['channel-ops-fix'] = function () { run('/api/channel/fix', 'POST', {}, L('能力修复结果', 'Ability fix result')); };
    Admin.actions['channel-ops-priority-reload'] = function () { loadPriority(false); };
    Admin.actions['channel-ops-priority-up'] = function (el) { movePriority(el, 'before'); };
    Admin.actions['channel-ops-priority-down'] = function (el) { movePriority(el, 'after'); };

    Admin.actions['channel-ops-tag-add'] = function () {
        const tag = requireTag(); const ids = requireIds();
        if (!tag || !ids.length) return;
        run('/api/channel/batch/tag', 'POST', { ids, tag }, L('批量加标签结果', 'Batch tag result'));
    };
    Admin.actions['channel-ops-tag-remove'] = function () {
        const tag = requireTag(); const ids = requireIds();
        if (!tag || !ids.length) return;
        run('/api/channel/batch/tag', 'POST', { ids, tag: '' }, L('批量移标签结果', 'Batch untag result'));
    };
    async function setTaggedStatus(path, message, danger) {
        const tag = requireTag();
        if (!tag) return;
        if (!(await Admin.confirm(message, { danger: !!danger }))) return;
        run(path, 'POST', { tag }, L('标签渠道状态更新结果', 'Tagged channel status result'));
    }
    Admin.actions['channel-ops-tag-disable'] = function () {
        return setTaggedStatus('/api/channel/tag/disabled',
            L('确定禁用所有带有该标签的渠道吗？', 'Disable every channel with this tag?'), true);
    };
    Admin.actions['channel-ops-tag-enable'] = function () {
        return setTaggedStatus('/api/channel/tag/enabled',
            L('确定启用所有带有该标签的渠道吗？', 'Enable every channel with this tag?'), false);
    };

    Admin.views.channels.show = (function (prev) {
        return async function () {
            if (prev) await prev();
            await loadPriority(true);
        };
    })(Admin.views.channels && Admin.views.channels.show);
})();
