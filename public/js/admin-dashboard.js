// 管理控制台 · 数据看板（GAP-055 + follow-up）
// 只读端点：GET /api/data、/api/data/users、/api/data/flow、/api/user/self、
// GET /api/channel/。轮询适配器把这些响应规范化为 snapshot 事件，页面不再整页刷新。
(function () {
    'use strict';

    const Admin = window.Admin;
    const Stream = window.DashboardStream;
    const L = Admin.L;
    const esc = Admin.esc;
    const $ = function (id) { return document.getElementById(id); };

    let stream = null;
    let lastSnapshot = null;
    let status = { status: 'connecting', retryInMs: 0, lastError: '', lastUpdated: null };

    function rangeQuery() {
        const daysRaw = Number($('dashboard-days').value);
        // 后端 DATA_MAX_RANGE_DAYS 默认 31 天；超出会返回“时间范围不能超过 31 天”。
        const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(31, Math.floor(daysRaw)) : 30;
        const end = Math.floor(Date.now() / 1000);
        return {
            start_timestamp: end - days * 86400,
            end_timestamp: end,
            username: ($('dashboard-username').value || '').trim(),
        };
    }

    function usd(quota) {
        const n = Number(quota) || 0;
        return '$' + (n / Admin.perUsd).toFixed(2);
    }

    function rows(res) {
        return res && res.success && res.data && Array.isArray(res.data) ? res.data : [];
    }

    function renderSummary(snapshot) {
        const el = $('dashboard-summary');
        if (!el) return;
        const data = (snapshot && snapshot.data) || {};
        const usage = data.usage || {};
        const balance = data.balance || {};
        const channels = data.channels || {};
        const cards = [
            [L('余额', 'Balance'), usd(balance.quota)],
            [L('总请求数', 'Total requests'), Number(usage.requests || 0).toLocaleString()],
            [L('总 Token', 'Total tokens'), Number(usage.tokens || 0).toLocaleString()],
            [L('总消费', 'Total spend'), usd(usage.quota || 0)],
            [L('启用渠道', 'Enabled channels'), Number(channels.enabled || 0).toLocaleString()],
            [L('禁用渠道', 'Disabled channels'), Number(channels.disabled || 0).toLocaleString()],
        ];
        el.innerHTML = cards.map(function (card) {
            return '<div class="summary-card"><div class="summary-label">' + esc(card[0]) +
                '</div><div class="summary-value">' + esc(card[1]) + '</div></div>';
        }).join('');
    }

    function renderModels(items) {
        const body = $('dashboard-model-body');
        if (!body) return;
        if (!items.length) {
            body.innerHTML = Admin.emptyRow(5, L('所选时间范围没有用量数据', 'No usage in the selected range'));
            return;
        }
        body.innerHTML = items.map(function (r) {
            return '<tr><td>' + esc(L('模型', 'Model')) + '</td><td>' + esc(r.model_name || '') + '</td>' +
                '<td>' + Number(r.count || 0).toLocaleString() + '</td>' +
                '<td>' + Number(r.token_used || 0).toLocaleString() + '</td>' +
                '<td>' + usd(r.quota) + '</td></tr>';
        }).join('');
    }

    function renderUsers(items) {
        const body = $('dashboard-user-body');
        if (!body) return;
        if (!items.length) {
            body.innerHTML = Admin.emptyRow(4, L('所选时间范围没有用量数据', 'No usage in the selected range'));
            return;
        }
        body.innerHTML = items.map(function (r) {
            return '<tr><td>' + esc(r.username || ('#' + (r.user_id || 0))) + '</td>' +
                '<td>' + Number(r.count || 0).toLocaleString() + '</td>' +
                '<td>' + Number(r.token_used || 0).toLocaleString() + '</td>' +
                '<td>' + usd(r.quota) + '</td></tr>';
        }).join('');
    }

    function renderFlow(items) {
        const body = $('dashboard-flow-body');
        if (!body) return;
        if (!items.length) {
            body.innerHTML = Admin.emptyRow(7, L('所选时间范围没有用量数据', 'No usage in the selected range'));
            return;
        }
        body.innerHTML = items.map(function (r) {
            return '<tr>' +
                '<td>' + esc(r.username || ('#' + (r.user_id || 0))) + '</td>' +
                '<td>' + esc(r.token_name || ('#' + (r.token_id || 0))) + '</td>' +
                '<td>' + esc(r.channel_name || ('#' + (r.channel_id || 0))) + '</td>' +
                '<td>' + esc(r.model_name || '') + '</td>' +
                '<td>' + Number(r.count || 0).toLocaleString() + '</td>' +
                '<td>' + Number(r.token_used || 0).toLocaleString() + '</td>' +
                '<td>' + usd(r.quota) + '</td></tr>';
        }).join('');
    }

    function renderStatus() {
        const el = $('dashboard-stream-status');
        if (!el) return;
        const message = el.querySelector('.stream-message');
        const button = el.querySelector('[data-action="dashboard-stream-refresh"]');
        el.classList.toggle('is-live', status.status === 'live');
        el.classList.toggle('is-degraded', status.status === 'degraded');
        if (message) {
            if (status.status === 'degraded') {
                const retry = Number(status.retryInMs || 0);
                message.textContent = L('连接已断开，显示最近一次数据。', 'Connection lost — showing last known data.')
                    + (status.lastError ? ' ' + status.lastError : '')
                    + (retry > 0 ? ' ' + (window.I18n && window.I18n.t
                        ? window.I18n.t('Reconnecting in {{seconds}}s', { seconds: Math.ceil(retry / 1000) })
                        : L('{{seconds}} 秒后重连', 'Reconnecting in {{seconds}}s')) : '');
            } else if (status.status === 'live' && status.lastUpdated) {
                // 轮询等价实现、非流式：文案明确显示这是轮询而不是 SSE。
                message.textContent = L('轮询中', 'Polling updates') + ' · '
                    + L('最后更新', 'Last updated') + ' ' + Admin.fmtTime(status.lastUpdated);
            } else if (status.status === 'stopped') {
                message.textContent = L('轮询已暂停', 'Polling paused');
            } else {
                message.textContent = L('轮询更新中', 'Polling updates');
            }
        }
        if (button) button.textContent = L('立即刷新', 'Refresh now');
    }

    function onEvent(event) {
        if (event && event.type === 'snapshot') {
            lastSnapshot = event;
            renderSummary(event);
            // 表格一次性加载：轮询只刷新摘要/余额/渠道状态，不重建整张表。
            if (!$('dashboard-model-body').childNodes.length) {
                Admin.api('/api/data', { query: rangeQuery() }).then(function (res) { renderModels(rows(res)); });
            }
        }
        renderStatus();
    }

    function onStatus(next) {
        status = next;
        renderStatus();
    }

    function request(path) {
        if (path.indexOf('/api/data') === 0) return Admin.api(path, { query: rangeQuery() });
        const parts = path.split('?');
        const query = {};
        if (parts[1]) {
            new URLSearchParams(parts[1]).forEach(function (value, key) { query[key] = value; });
        }
        return Admin.api(parts[0], { query: query });
    }

    function startStream() {
        if (!Stream) return Promise.resolve();
        if (stream && stream.state.status !== 'stopped') return Promise.resolve();
        if (!stream) {
            stream = Stream.createStream({
                request: request,
                onEvent: onEvent,
                onStatus: onStatus,
                perUsd: Admin.perUsd,
            });
        }
        return stream.start();
    }

    Admin.actions['dashboard-stream-refresh'] = function () {
        if (stream) return stream.refresh();
        return startStream();
    };

    function loadTables() {
        const query = rangeQuery();
        return Promise.all([
            Admin.api('/api/data', { query }),
            Admin.api('/api/data/users', { query }),
            Admin.api('/api/data/flow', { query }),
        ]).then(function (results) {
            renderModels(rows(results[0]));
            renderUsers(rows(results[1]));
            renderFlow(rows(results[2]));
        });
    }

    Admin.views.dashboard = {
        show: function () {
            renderStatus();
            if (!lastSnapshot) loadTables();
            return startStream();
        },
        render: function () {
            // 语言切换后重画缓存数据，不重新发请求。
            if (lastSnapshot) renderSummary(lastSnapshot);
            renderStatus();
        },
    };

    Admin.submits['dashboard-search'] = function () {
        lastSnapshot = null;
        loadTables();
        if (stream) return stream.refresh();
        return startStream();
    };
})();
