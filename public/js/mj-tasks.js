// GAP-004 part 3: Midjourney task console. Plain static frontend, no framework.
// API surface (read-only):
//   GET /api/mj/self?page&page_size&status&channel_id&mj_id  -> own tasks
//   GET /api/mj/     ?page&page_size&status&channel_id&user_id&mj_id -> admin
// Both endpoints are projections of the task rows written by the part 1/2 MJ
// relay; this module never mutates quota and never calls the upstream directly.
(function () {
    'use strict';

    const PAGE_SIZE = 20;
    const state = {
        page: 1, total: 0, admin: false, ready: false,
        status: '', channelId: '', userId: '', taskId: '',
    };

    function label(zh, en) {
        return typeof t === 'function' ? t(zh) : (typeof translateText === 'function' ? translateText(zh) : (en || zh));
    }

    function text(el) { return el ? String(el.value || '').trim() : ''; }

    // Only http(s) URLs (or the local image proxy) become clickable links;
    // everything else is rendered as inert text.
    function safeUrl(value) {
        const url = String(value || '');
        if (/^https?:\/\//i.test(url) || /^\/mj\/image\//.test(url)) return url;
        return '';
    }

    function progressOf(item) {
        const raw = item && (item.progress !== undefined ? item.progress : item.progress_value);
        const match = /(\d+(?:\.\d+)?)/.exec(String(raw || '0'));
        const number = match ? Number(match[1]) : 0;
        return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 0;
    }

    function unixTime(seconds) {
        const n = Number(seconds);
        if (!Number.isFinite(n) || n <= 0) return '--';
        const d = new Date(n * 1000);
        return Number.isNaN(d.getTime()) ? '--' : d.toLocaleString();
    }

    function billingText(item) {
        const stateName = String((item && item.billing_state) || 'none');
        const quota = Number((item && item.quota) || 0);
        const refunded = Number((item && item.refunded_quota) || 0);
        return `${stateName} · ${quota - refunded}`;
    }

    function renderMjTasks(payload) {
        const tbody = document.getElementById('mj-list-body');
        const loader = document.getElementById('mj-loading');
        const pagination = document.getElementById('mj-pagination');
        const pageInfo = document.getElementById('mj-page-info');
        if (!tbody) return;
        if (loader) loader.classList.add('is-hidden');

        const data = (payload && payload.success && payload.data) ? payload.data : payload;
        const items = Array.isArray(data && data.items) ? data.items : [];
        state.total = Number(data && data.total) || items.length;
        const totalPages = Math.max(1, Math.ceil(state.total / PAGE_SIZE));

        if (!items.length) {
            tbody.innerHTML = `<tr><td colspan="9" class="table-empty-cell">${label('暂无 Midjourney 任务', 'No Midjourney tasks')}</td></tr>`;
        } else {
            tbody.innerHTML = items.map((item) => {
                const row = item || {};
                const id = row.upstream_task_id || row.task_id || row.id || '';
                const action = (row.properties && row.properties.action) || row.action || '--';
                const user = state.admin
                    ? `${row.username || row.user_id || '--'} / ${row.channel_id || '--'}`
                    : String(row.channel_id || '--');
                const status = String(row.status || '--');
                const percent = progressOf(row);
                const progress = `<div class="mj-progress"><div class="mj-progress-fill" style="width:${percent}%"></div></div><span>${percent}%</span>`;
                const links = [];
                const image = safeUrl(row.imageUrl);
                const video = safeUrl(row.videoUrl);
                if (image) links.push(`<a href="${escapeHtml(image)}" target="_blank" rel="noopener noreferrer">${label('图片', 'Image')}</a>`);
                if (video) links.push(`<a href="${escapeHtml(video)}" target="_blank" rel="noopener noreferrer">${label('视频', 'Video')}</a>`);
                if (!links.length) links.push('--');
                const reason = String(row.failReason || row.fail_reason || '--');
                return `<tr>
                    <td>${escapeHtml(unixTime(row.created_at))}</td>
                    <td title="${escapeHtml(String(id))}">${escapeHtml(String(id).slice(0, 24))}</td>
                    <td>${escapeHtml(String(action))}</td>
                    <td>${escapeHtml(String(user))}</td>
                    <td><span class="mj-status mj-status-${escapeHtml(status.toLowerCase())}">${escapeHtml(status)}</span></td>
                    <td class="mj-progress-cell">${progress}</td>
                    <td>${links.join(' ')}</td>
                    <td>${escapeHtml(billingText(row))}</td>
                    <td>${escapeHtml(reason)}</td>
                </tr>`;
            }).join('');
        }
        if (pagination) pagination.classList.toggle('is-hidden', state.total <= PAGE_SIZE);
        if (pageInfo) pageInfo.textContent = `${label('第', 'Page')} ${state.page} / ${totalPages}`;
    }

    async function loadMjTasks() {
        if (typeof fetchWithAuth !== 'function') return;
        const tbody = document.getElementById('mj-list-body');
        const loader = document.getElementById('mj-loading');
        if (loader) loader.classList.remove('is-hidden');
        if (tbody) tbody.innerHTML = '';

        state.status = text(document.getElementById('mj-status-filter'));
        state.channelId = text(document.getElementById('mj-channel-filter'));
        state.userId = text(document.getElementById('mj-user-filter'));
        state.taskId = text(document.getElementById('mj-task-filter'));
        const scope = document.getElementById('mj-scope');
        state.admin = !!(scope && scope.value === 'admin');

        const params = new URLSearchParams({ page: String(state.page), page_size: String(PAGE_SIZE) });
        if (state.status) params.set('status', state.status);
        if (state.channelId) params.set('channel_id', state.channelId);
        if (state.admin && state.userId) params.set('user_id', state.userId);
        if (state.taskId) params.set('mj_id', state.taskId);

        const path = state.admin ? '/api/mj/' : '/api/mj/self';
        try {
            const res = await fetchWithAuth(`${path}?${params.toString()}`);
            if (res.status === 403 && state.admin) {
                // A non-admin must not get an error page just because the
                // scope selector still says "all tasks".
                if (scope) scope.value = 'self';
                state.admin = false;
                if (typeof showToast === 'function') showToast(label('仅管理员可查看全部任务', 'All tasks require admin access'), 'error');
                return loadMjTasks();
            }
            const json = await res.json().catch(() => ({}));
            if (json.success === false) {
                if (typeof showToast === 'function') showToast(json.message || label('加载失败', 'Load failed'), 'error');
                renderMjTasks({ items: [], total: 0 });
                return;
            }
            renderMjTasks(json);
        } catch (e) {
            console.error('[Midjourney] load tasks failed:', e);
            renderMjTasks({ items: [], total: 0 });
        }
    }

    function changeMjPage(delta) {
        const totalPages = Math.max(1, Math.ceil(state.total / PAGE_SIZE));
        const next = state.page + delta;
        if (next < 1 || next > totalPages) return;
        state.page = next;
        loadMjTasks();
    }

    function resetMjPage() {
        state.page = 1;
        loadMjTasks();
    }

    function initMjPage() {
        if (state.ready) return;
        state.ready = true;
        document.addEventListener('change', (event) => {
            const el = event.target;
            if (!el || !el.id) return;
            if (['mj-scope', 'mj-status-filter', 'mj-channel-filter', 'mj-user-filter', 'mj-task-filter'].includes(el.id)) {
                state.page = 1;
                loadMjTasks();
            }
        });
    }

    document.addEventListener('DOMContentLoaded', initMjPage);
    globalThis.loadMjTasks = loadMjTasks;
    globalThis.renderMjTasks = renderMjTasks;
    globalThis.changeMjPage = changeMjPage;
    globalThis.resetMjPage = resetMjPage;
})();
