// 管理控制台 · 系统设置（迭代 F）
//
// 后端的 /api/option/ 是白名单制（src/index.js handleOption），只接受下面这些
// 配置项，所以本页也只呈现这些，不提供"任意键值"编辑器：
//   ModelRatio / CompletionRatio / ModelPrice / CacheRatio / CreateCacheRatio  （JSON 映射）
//   ModelRequestRateLimitEnabled / DurationMinutes / Count / SuccessCount / Group
//   AutomaticDisableKeyEnabled
// 另外对接：
//   GET  /api/option/model_pricing     当前生效的模型定价
//   POST /api/option/rest_model_ratio  模型倍率恢复默认
//   GET/PUT /api/group/ratio           分组倍率与分组特例倍率
//   GET  /api/status                   版本等系统信息
//   GET  /api/audit/                   管理操作审计日志
(function () {
    'use strict';

    const Admin = window.Admin;
    const Logic = window.AdminLogic;
    const L = Admin.L;
    const esc = Admin.esc;

    const TABS = ['pricing', 'groups', 'ratelimit', 'ops', 'audit'];
    const RL = Logic.RATE_LIMIT_KEYS;

    const state = {
        tab: 'pricing',
        options: {},            // 最近一次从后端读到的 {key: 字符串值}
        groupRatio: {},
        groupGroupRatio: {},
        pricingRows: [],
        status: null,
        loaded: false,
        audit: { page: 1, page_size: 20, total: 0, items: [], loaded: false },
    };

    function $(id) { return document.getElementById(id); }

    function pricingMeta(key) {
        switch (key) {
            case 'ModelRatio':
                return {
                    title: L('模型倍率', 'Model ratio'),
                    desc: L('{"模型名": 倍率}。按 token 计费模型的基础倍率；模型名支持结尾 * 通配。',
                        '{"model": ratio}. Base ratio for token-billed models; a trailing * wildcard is supported.'),
                };
            case 'CompletionRatio':
                return {
                    title: L('补全倍率', 'Completion ratio'),
                    desc: L('{"模型名": 倍率}。输出 token 相对输入 token 的价格倍数。',
                        '{"model": ratio}. Price multiplier of output tokens relative to input tokens.'),
                };
            case 'ModelPrice':
                return {
                    title: L('模型固定价格', 'Fixed model price'),
                    desc: L('{"模型名": 每次调用的美元价格}。出现在这里的模型改为按次计费，优先于模型倍率。',
                        '{"model": USD per call}. Models listed here are billed per call, taking precedence over the model ratio.'),
                };
            case 'CacheRatio':
                return {
                    title: L('缓存倍率', 'Cache ratio'),
                    desc: L('{"模型名": 倍率}。命中缓存的输入 token 的价格倍数。',
                        '{"model": ratio}. Price multiplier for cached input tokens.'),
                };
            default:
                return {
                    title: L('缓存创建倍率', 'Cache write ratio'),
                    desc: L('{"模型名": 倍率}。写入缓存的 token 的价格倍数。',
                        '{"model": ratio}. Price multiplier for tokens written to the cache.'),
                };
        }
    }

    // ---------- 加载 ----------

    async function loadAll() {
        const results = await Promise.all([
            Admin.api('/api/option/'),
            Admin.api('/api/group/ratio'),
            Admin.api('/api/option/model_pricing'),
            Admin.api('/api/status'),
        ]);
        const opt = results[0];
        const grp = results[1];
        const pricing = results[2];
        const status = results[3];

        if (opt.success) state.options = Logic.optionRowsToMap(opt.data);
        else Admin.toast(opt.message || L('加载系统设置失败', 'Failed to load settings'), 'error');

        if (grp.success && grp.data) {
            state.groupRatio = Logic.isPlainObject(grp.data.group_ratio) ? grp.data.group_ratio : {};
            state.groupGroupRatio = Logic.isPlainObject(grp.data.group_group_ratio) ? grp.data.group_group_ratio : {};
        } else {
            Admin.toast(grp.message || L('加载分组倍率失败', 'Failed to load group ratios'), 'error');
        }

        if (pricing.success && pricing.data && Array.isArray(pricing.data.data)) state.pricingRows = pricing.data.data;
        if (status.success && status.data) state.status = status.data;

        state.loaded = opt.success;
        fillForms(true);
    }

    async function loadPricingRows() {
        const res = await Admin.api('/api/option/model_pricing');
        if (res.success && res.data && Array.isArray(res.data.data)) {
            state.pricingRows = res.data.data;
            renderPricingTable();
        }
    }

    // ---------- 渲染 ----------

    // force=false 时保留输入框里尚未保存的内容（切换语言会触发重画）。
    function renderPricingCards(force) {
        const host = $('options-pricing-cards');
        if (!host) return;
        const drafts = {};
        Logic.PRICING_OPTION_KEYS.forEach(function (key) {
            const el = $('option-' + key);
            drafts[key] = (!force && el) ? el.value : Logic.prettyJson(state.options[key]);
        });
        host.innerHTML = Logic.PRICING_OPTION_KEYS.map(function (key) {
            const meta = pricingMeta(key);
            return '<div class="settings-card">'
                + '<h3 class="card-title">' + esc(meta.title) + ' <span class="card-key">' + esc(key) + '</span></h3>'
                + '<div class="form-group">'
                + '<textarea id="option-' + key + '" class="admin-textarea-tall" spellcheck="false"></textarea>'
                + '<div class="field-hint">' + esc(meta.desc) + '</div>'
                + '</div>'
                + '<div class="admin-card-actions">'
                + '<button type="button" class="btn-action" data-action="option-save-pricing" data-key="' + key + '">' + esc(L('保存', 'Save')) + '</button>'
                + '<button type="button" class="btn-secondary" data-action="option-format" data-key="' + key + '">' + esc(L('格式化', 'Format')) + '</button>'
                + '<button type="button" class="btn-secondary" data-action="option-revert-pricing" data-key="' + key + '">' + esc(L('还原为已保存的值', 'Revert to saved')) + '</button>'
                + (key === 'ModelRatio'
                    ? '<button type="button" class="btn-secondary danger" data-action="option-reset-model-ratio">' + esc(L('恢复默认模型倍率', 'Reset to default ratios')) + '</button>'
                    : '')
                + '</div></div>';
        }).join('');
        // textarea 的内容用 .value 写入，避免 HTML 转义问题。
        Logic.PRICING_OPTION_KEYS.forEach(function (key) {
            const el = $('option-' + key);
            if (el) el.value = drafts[key];
        });
    }

    function num(value) {
        const n = Number(value);
        return Number.isFinite(n) ? String(n) : '--';
    }

    function renderPricingTable() {
        const body = $('options-pricing-table-body');
        if (!body) return;
        body.innerHTML = state.pricingRows.length ? state.pricingRows.map(function (p) {
            const perCall = Number(p.quota_type) === 1;
            return '<tr><td class="admin-mono">' + esc(p.model_name) + '</td>'
                + '<td>' + (perCall ? Admin.statusBadge('info', L('按次', 'Per call')) : Admin.statusBadge('muted', L('按量', 'Per token'))) + '</td>'
                + '<td>' + esc(perCall ? '--' : num(p.model_ratio)) + '</td>'
                + '<td>' + esc(perCall ? '--' : num(p.completion_ratio)) + '</td>'
                + '<td>' + esc(perCall ? '--' : num(p.cache_ratio)) + '</td>'
                + '<td>' + esc(perCall ? '--' : num(p.create_cache_ratio)) + '</td>'
                + '<td>' + esc(perCall ? '$' + num(p.model_price) : '--') + '</td></tr>';
        }).join('') : Admin.emptyRow(7, L('暂无定价数据', 'No pricing data'));
    }

    function fillGroupForms() {
        $('option-group-ratio').value = Logic.prettyJson(state.groupRatio);
        $('option-group-group-ratio').value = Logic.prettyJson(state.groupGroupRatio);
    }

    function fillRateLimitForm() {
        const o = state.options;
        $('ratelimit-enabled').checked = Logic.parseBoolOption(o[RL.enabled]);
        $('ratelimit-duration').value = o[RL.duration] === undefined ? '' : o[RL.duration];
        $('ratelimit-count').value = o[RL.count] === undefined ? '' : o[RL.count];
        $('ratelimit-success').value = o[RL.success] === undefined ? '' : o[RL.success];
        $('ratelimit-group').value = Logic.prettyJson(o[RL.group]);
    }

    function fillOpsForm() {
        $('option-key-auto-disable').checked = Logic.parseBoolOption(state.options[Logic.KEY_AUTO_DISABLE_OPTION]);
    }

    function renderStatus() {
        const s = state.status || {};
        $('status-version').textContent = s.version || '--';
        $('status-engine').textContent = s.engine || '--';
        $('status-users').textContent = s.users === undefined ? '--' : String(s.users);
        $('status-models').textContent = s.models === undefined ? '--' : String(s.models);
    }

    function fillForms(force) {
        renderPricingCards(force);
        renderPricingTable();
        renderStatus();
        if (force) {
            fillGroupForms();
            fillRateLimitForm();
            fillOpsForm();
        }
    }

    function showTab(name) {
        state.tab = TABS.indexOf(name) >= 0 ? name : 'pricing';
        document.querySelectorAll('#view-options .topup-tab-btn').forEach(function (btn) {
            btn.classList.toggle('active', btn.dataset.tab === state.tab);
        });
        TABS.forEach(function (tab) {
            const panel = $('options-panel-' + tab);
            if (panel) panel.classList.toggle('active', tab === state.tab);
        });
        if (state.tab === 'audit') loadAudit();
    }

    // ---------- 保存：单个配置项 ----------

    async function putOption(key, value) {
        return Admin.api('/api/option/', { method: 'PUT', body: { key: key, value: value } });
    }

    async function savePricing(el) {
        const key = el.dataset.key;
        const input = $('option-' + key);
        if (!input) return;
        const parsed = Logic.parsePricingMapText(key, input.value);
        if (!parsed.ok) { Admin.toast(Admin.errText(parsed.error), 'error', 5000); return; }
        if (parsed.count === 0) {
            const ok = await Admin.confirm(
                L('将清空 ' + key + ' 的全部条目，这会直接影响计费。确定继续吗？',
                    'This clears every entry of ' + key + ' and directly affects billing. Continue?'),
                { danger: true }
            );
            if (!ok) return;
        }
        await Admin.withBusy(el, async function () {
            // 与上游一致：配置值以 JSON 字符串提交。
            const res = await putOption(key, JSON.stringify(parsed.value));
            if (!res.success) { Admin.toast(res.message || L('保存失败', 'Save failed'), 'error', 5000); return; }
            state.options[key] = JSON.stringify(parsed.value);
            input.value = Logic.prettyJson(parsed.value);
            Admin.toast(res.message || L('已保存', 'Saved'), 'success');
            await loadPricingRows();
        }, L('保存中...', 'Saving...'));
    }

    function formatPricing(el) {
        const input = $('option-' + el.dataset.key);
        if (!input) return;
        try {
            input.value = JSON.stringify(JSON.parse(input.value), null, 2);
        } catch (e) {
            Admin.toast(L('不是合法 JSON，无法格式化', 'Not valid JSON; cannot format'), 'error');
        }
    }

    function revertPricing(el) {
        const input = $('option-' + el.dataset.key);
        if (input) input.value = Logic.prettyJson(state.options[el.dataset.key]);
    }

    async function resetModelRatio(el) {
        const ok = await Admin.confirm(
            L('将把模型倍率恢复为内置默认值，已自定义的倍率会丢失。确定继续吗？',
                'This restores the built-in default model ratios and discards your custom values. Continue?'),
            { danger: true, confirmText: L('恢复默认', 'Reset') }
        );
        if (!ok) return;
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/option/rest_model_ratio', { method: 'POST' });
            if (!res.success) { Admin.toast(res.message || L('重置失败', 'Reset failed'), 'error'); return; }
            Admin.toast(res.message || L('模型倍率已重置', 'Model ratios reset'), 'success');
            const map = res.data && res.data.ModelRatio;
            if (Logic.isPlainObject(map)) {
                state.options.ModelRatio = JSON.stringify(map);
                const input = $('option-ModelRatio');
                if (input) input.value = Logic.prettyJson(map);
            }
            await loadPricingRows();
        });
    }

    // ---------- 保存：分组倍率 ----------

    async function saveGroups(el) {
        const ratio = Logic.parseGroupRatioText($('option-group-ratio').value);
        if (!ratio.ok) { Admin.toast(Admin.errText(ratio.error), 'error', 5000); return; }
        const special = Logic.parseGroupGroupRatioText($('option-group-group-ratio').value);
        if (!special.ok) { Admin.toast(Admin.errText(special.error), 'error', 5000); return; }

        const body = {};
        if (JSON.stringify(ratio.value) !== JSON.stringify(state.groupRatio)) body.group_ratio = ratio.value;
        if (JSON.stringify(special.value) !== JSON.stringify(state.groupGroupRatio)) body.group_group_ratio = special.value;
        if (!Object.keys(body).length) {
            Admin.toast(L('没有需要保存的修改', 'Nothing to save'), 'info');
            return;
        }
        if (body.group_ratio && ratio.count === 0) {
            Admin.toast(L('分组倍率至少需要保留一个分组', 'Keep at least one group in the group ratio map'), 'error');
            return;
        }
        await Admin.withBusy(el, async function () {
            const res = await Admin.api('/api/group/ratio', { method: 'PUT', body: body });
            if (!res.success || !res.data) { Admin.toast(res.message || L('保存失败', 'Save failed'), 'error', 5000); return; }
            state.groupRatio = Logic.isPlainObject(res.data.group_ratio) ? res.data.group_ratio : ratio.value;
            state.groupGroupRatio = Logic.isPlainObject(res.data.group_group_ratio) ? res.data.group_group_ratio : special.value;
            fillGroupForms();
            Admin.toast(res.message || L('分组倍率已更新', 'Group ratios updated'), 'success');
            // 分组列表来自 group_ratio 的键，渠道 / 用户页的下拉需要同步。
            await Admin.loadGroups(true);
        }, L('保存中...', 'Saving...'));
    }

    // ---------- 保存：速率限制 ----------

    async function saveRateLimit() {
        const checked = Logic.validateRateLimitForm({
            enabled: $('ratelimit-enabled').checked,
            duration: $('ratelimit-duration').value,
            count: $('ratelimit-count').value,
            success: $('ratelimit-success').value,
            group: $('ratelimit-group').value,
        });
        if (!checked.ok) { Admin.toast(Admin.errText(checked.error), 'error', 5000); return; }
        let keys = Logic.changedOptionKeys(state.options, checked.value);
        if (!keys.length) {
            Admin.toast(L('没有需要保存的修改', 'Nothing to save'), 'info');
            return;
        }
        // 开启限流时最后写开关（先让阈值就位），关闭时最先写开关。
        const enabling = checked.value[RL.enabled] === true;
        keys = keys.filter(function (k) { return k !== RL.enabled; });
        if (Logic.changedOptionKeys(state.options, checked.value).indexOf(RL.enabled) >= 0) {
            if (enabling) keys.push(RL.enabled); else keys.unshift(RL.enabled);
        }
        await Admin.withBusy($('ratelimit-submit'), async function () {
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const res = await putOption(key, checked.value[key]);
                if (!res.success) {
                    Admin.toast(key + ': ' + (res.message || L('保存失败', 'Save failed')), 'error', 6000);
                    // 前面的键可能已经写入，重新读取以显示真实状态。
                    await reloadOptionsOnly();
                    return;
                }
                state.options[key] = Logic.serializeOptionValue(checked.value[key]);
            }
            fillRateLimitForm();
            Admin.toast(L('请求限流配置已更新', 'Rate limit settings updated'), 'success');
        }, L('保存中...', 'Saving...'));
    }

    async function reloadOptionsOnly() {
        const res = await Admin.api('/api/option/');
        if (!res.success) return;
        state.options = Logic.optionRowsToMap(res.data);
        fillRateLimitForm();
        fillOpsForm();
    }

    // ---------- 保存：运维开关 ----------

    async function saveOps(el) {
        const key = Logic.KEY_AUTO_DISABLE_OPTION;
        const value = $('option-key-auto-disable').checked;
        if (Logic.parseBoolOption(state.options[key]) === value) {
            Admin.toast(L('没有需要保存的修改', 'Nothing to save'), 'info');
            return;
        }
        await Admin.withBusy(el, async function () {
            const res = await putOption(key, value);
            if (!res.success) {
                Admin.toast(res.message || L('保存失败', 'Save failed'), 'error');
                fillOpsForm();
                return;
            }
            state.options[key] = value ? 'true' : 'false';
            Admin.toast(res.message || L('已保存', 'Saved'), 'success');
        }, L('保存中...', 'Saving...'));
    }

    // ---------- 审计日志 ----------

    function renderAudit() {
        const body = $('audit-list-body');
        if (!body) return;
        const a = state.audit;
        if (!a.loaded) { body.innerHTML = Admin.emptyRow(6, L('加载中...', 'Loading...')); return; }
        body.innerHTML = a.items.length ? a.items.map(function (row) {
            return '<tr><td>' + esc(row.id) + '</td>'
                + '<td>' + esc(Admin.fmtTime(row.created_at)) + '</td>'
                + '<td>' + esc(row.operator_id) + '</td>'
                + '<td class="admin-mono">' + esc(row.action) + '</td>'
                + '<td>' + esc(row.target_id === null || row.target_id === undefined ? '--' : row.target_id) + '</td>'
                + '<td class="cell-wrap">' + esc(row.detail || '') + '</td></tr>';
        }).join('') : Admin.emptyRow(6, L('暂无审计记录', 'No audit records'));
        Admin.renderPager($('audit-pagination'), a, 'audit');
    }

    async function loadAudit() {
        const a = state.audit;
        if (!a.loaded) renderAudit();
        const res = await Admin.api('/api/audit/', { query: { page: a.page, page_size: a.page_size } });
        if (!res.success || !res.data) {
            $('audit-list-body').innerHTML = Admin.emptyRow(6, res.message || L('加载失败', 'Load failed'));
            return;
        }
        a.items = Array.isArray(res.data.items) ? res.data.items : [];
        a.total = Number(res.data.total) || 0;
        a.page = Number(res.data.page) || a.page;
        a.page_size = Number(res.data.page_size) || a.page_size;
        a.loaded = true;
        renderAudit();
    }

    // ---------- 注册 ----------

    Admin.views.options = {
        // 只在首次进入时加载：再次进入不自动刷新，避免冲掉输入框里未保存的修改。
        show: async function () {
            showTab(state.tab);
            if (!state.loaded) await loadAll();
        },
        render: function () {
            if (!state.loaded) return;
            fillForms(false);
            if (state.audit.loaded) renderAudit();
        },
    };

    Admin.submits['option-save-ratelimit'] = function () { saveRateLimit(); };

    Admin.actions['options-tab'] = function (el) { showTab(el.dataset.tab); };
    Admin.actions['option-save-pricing'] = savePricing;
    Admin.actions['option-format'] = formatPricing;
    Admin.actions['option-revert-pricing'] = revertPricing;
    Admin.actions['option-reset-model-ratio'] = resetModelRatio;
    Admin.actions['option-save-groups'] = saveGroups;
    Admin.actions['option-save-ops'] = saveOps;
    Admin.actions['option-reload'] = async function (el) {
        const ok = await Admin.confirm(
            L('将丢弃本页所有未保存的修改并重新读取服务器上的设置，确定吗？',
                'Discard every unsaved change on this page and reload the settings from the server?')
        );
        if (!ok) return;
        await Admin.withBusy(el, loadAll);
    };
    Admin.actions['audit-prev'] = function () {
        if (state.audit.page > 1) { state.audit.page -= 1; loadAudit(); }
    };
    Admin.actions['audit-next'] = function () { state.audit.page += 1; loadAudit(); };
})();
