// 管理控制台 · 系统设置（P0-3）
//
// 字段声明在 admin-settings-schema.js（只含后端运行时真正读取的 option 键），
// 取值校验在 admin-settings-logic.js。这里只负责渲染与提交：
//   * 通用配置：GET /api/option/ 读取，PUT /api/option/ 保存（按小节只提交改动键）；
//   * 请求策略小节：GET/PATCH /api/option/request_policy（枚举与亲和规则由后端校验）；
//   * Passkey 域名：PUT /api/option/passkey/domains，先预览再按删除影响二次确认。
(function () {
    'use strict';

    const Schema = window.AdminSettingsSchema;
    const Settings = window.AdminSettingsLogic;
    if (!Schema || !Settings || !window.Admin) throw new Error('admin-settings.js requires admin-core.js');

    const Admin = window.Admin;

    const state = {
        loaded: false,
        active: Schema.SECTIONS[0].id,
        base: {},          // 服务器值（option 字符串）
        values: {},        // 输入框当前值（bool 为布尔，其余为字符串）
        dirty: {},         // sectionId -> true
    };

    // Passkey 三个域名键走独立端点，不在 Schema.FIELDS 里，需要单独接住输入值，
    // 否则切换小节重绘表单会丢掉未保存的编辑。
    const PASSKEY_FIELDS = ['rp_id', 'legacy_rp_ids', 'origins'];

    function capture() {
        Schema.FIELDS.forEach(function (field) {
            const el = document.getElementById(Settings.inputId(field.key));
            if (!el) return;
            state.values[field.key] = field.type === 'bool' ? !!el.checked : el.value;
        });
        PASSKEY_FIELDS.forEach(function (name) {
            const el = document.querySelector('[data-passkey-field="' + name + '"]');
            if (el) state.values['passkey.' + name] = el.value;
        });
    }

    function resetValues() {
        Schema.FIELDS.forEach(function (field) {
            state.values[field.key] = Settings.displayValue(field, state.base[field.key]);
        });
        PASSKEY_FIELDS.forEach(function (name) {
            const raw = state.base['passkey.' + name];
            state.values['passkey.' + name] = raw === undefined || raw === null ? '' : String(raw);
        });
        state.dirty = {};
    }

    // ---------- 渲染 ----------

    function optionHtml(field) {
        return (field.options || []).map(function (o) {
            return '<option value="' + Admin.esc(o[0]) + '">' + Admin.esc(Admin.L(o[1], o[2])) + '</option>';
        }).join('');
    }

    function hintHtml(field) {
        if (!field.hintZh) return '';
        return '<div class="field-hint">' + Admin.esc(Admin.L(field.hintZh, field.hintEn)) + '</div>';
    }

    function fieldHtml(field) {
        const id = Admin.esc(Settings.inputId(field.key));
        const key = Admin.esc(field.key);
        const label = Admin.esc(Admin.L(field.zh, field.en));
        if (field.type === 'bool') {
            return '<div class="form-group checkbox-inline">'
                + '<label for="' + id + '">'
                + '<input type="checkbox" id="' + id + '" data-setting-key="' + key + '" data-change="settings-input"' + (state.values[field.key] ? ' checked' : '') + '>'
                + '<div><div class="checkbox-title">' + label + '</div>'
                + (field.hintZh ? '<div class="checkbox-desc">' + Admin.esc(Admin.L(field.hintZh, field.hintEn)) + '</div>' : '')
                + '</div></label></div>';
        }
        const value = field.type === 'bool' ? '' : String(state.values[field.key] === undefined ? '' : state.values[field.key]);
        let control;
        if (field.type === 'textarea') {
            control = '<textarea id="' + id + '" rows="4" spellcheck="false" data-setting-key="' + key
                + '" data-change="settings-input"' + (field.placeholder ? ' placeholder="' + Admin.esc(field.placeholder) + '"' : '') + '>'
                + Admin.esc(value) + '</textarea>';
        } else if (field.type === 'select') {
            control = '<select id="' + id + '" data-setting-key="' + key + '" data-change="settings-input">'
                + optionHtml(field) + '</select>';
        } else {
            const type = field.type === 'secret' ? 'password'
                : (field.type === 'int' || field.type === 'num') ? 'number' : 'text';
            control = '<input type="' + type + '" id="' + id + '" data-setting-key="' + key + '" data-change="settings-input"'
                + (type === 'number' ? ' step="' + (field.type === 'int' ? '1' : 'any') + '"'
                    + (field.min !== undefined ? ' min="' + field.min + '"' : '')
                    + (field.max !== undefined ? ' max="' + field.max + '"' : '') : '')
                + (field.type === 'secret' ? ' autocomplete="new-password"' : '')
                + (field.placeholder ? ' placeholder="' + Admin.esc(field.placeholder) + '"' : '')
                + ' value="' + Admin.esc(value) + '">';
        }
        return '<div class="form-group' + (field.type === 'textarea' || field.type === 'json' || field.type === 'jsonArray' ? ' form-span' : '') + '">'
            + '<label for="' + id + '">' + label + '</label>' + control + hintHtml(field) + '</div>';
    }

    function passkeyCardHtml() {
        const read = function (key) {
            const v = state.values[key] !== undefined ? state.values[key] : state.base[key];
            return v === undefined || v === null ? '' : String(v);
        };
        const row = function (name, zh, en) {
            const id = 'set-passkey-domain-' + name;
            return '<div class="form-group"><label for="' + id + '">' + Admin.esc(Admin.L(zh, en)) + '</label>'
                + '<input type="text" id="' + id + '" data-passkey-field="' + name + '" data-change="settings-input"'
                + ' value="' + Admin.esc(read('passkey.' + name)) + '" spellcheck="false"></div>';
        };
        return '<div class="settings-card" id="settings-passkey-card">'
            + '<h3 class="card-title">' + Admin.esc(Admin.L('Passkey 域名', 'Passkey domains')) + '</h3>'
            + '<div class="form-grid">'
            + row('rp_id', 'RP ID', 'RP ID')
            + row('origins', '来源（逗号分隔）', 'Origins (comma-separated)')
            + row('legacy_rp_ids', '历史 RP ID（逗号分隔）', 'Legacy RP IDs (comma-separated)')
            + '</div>'
            + '<div class="admin-card-actions">'
            + '<button type="button" class="btn-action" data-action="settings-passkey-save">'
            + Admin.esc(Admin.L('保存域名', 'Save domains')) + '</button></div>'
            + '</div>';
    }

    function sectionHtml(section) {
        const dirty = state.dirty[section.id] ? ' is-dirty' : '';
        return '<div class="settings-card" data-settings-section="' + section.id + '"' + (section.id === state.active ? '' : ' hidden') + '>'
            + '<div class="admin-summary' + dirty + '"><strong>' + Admin.esc(Admin.L(section.zh, section.en)) + '</strong></div>'
            + '<div class="form-grid">' + section.fields.map(fieldHtml).join('') + '</div>'
            + (section.special === 'passkey_domains' ? passkeyCardHtml() : '')
            + '<div class="admin-card-actions">'
            + '<button type="button" class="btn-action" data-action="settings-save" data-section="' + section.id + '">'
            + Admin.esc(Admin.L('保存', 'Save')) + '</button>'
            + '<button type="button" class="btn-secondary" data-action="settings-reload" data-section="' + section.id + '">'
            + Admin.esc(Admin.L('放弃修改并重新加载', 'Discard and reload')) + '</button>'
            + '</div></div>';
    }

    function render() {
        const nav = document.getElementById('settings-section-nav');
        const body = document.getElementById('settings-sections');
        if (!nav || !body) return;
        nav.innerHTML = Schema.SECTIONS.map(function (section) {
            const active = section.id === state.active ? ' active' : '';
            const dirty = state.dirty[section.id] ? ' is-dirty' : '';
            return '<button type="button" class="topup-tab-btn' + active + dirty + '" data-action="settings-section"'
                + ' data-section="' + section.id + '">' + Admin.esc(Admin.L(section.zh, section.en)) + '</button>';
        }).join('');
        body.innerHTML = Schema.SECTIONS.map(sectionHtml).join('');
    }

    function showSection(id) {
        if (!Schema.section(id)) return;
        capture();
        state.active = id;
        render();
    }

    function markDirty(sectionId) {
        if (!sectionId) return;
        state.dirty[sectionId] = true;
        const chip = document.querySelector('#settings-section-nav [data-section="' + sectionId + '"]');
        if (chip) chip.classList.add('is-dirty');
        const card = document.querySelector('[data-settings-section="' + sectionId + '"]');
        if (card) {
            const summary = card.querySelector('.admin-summary');
            if (summary) summary.classList.add('is-dirty');
        }
    }

    function clearDirty(sectionId) {
        delete state.dirty[sectionId];
        const chip = document.querySelector('#settings-section-nav [data-section="' + sectionId + '"]');
        if (chip) chip.classList.remove('is-dirty');
        const card = document.querySelector('[data-settings-section="' + sectionId + '"]');
        if (card) {
            const summary = card.querySelector('.admin-summary');
            if (summary) summary.classList.remove('is-dirty');
        }
    }

    // ---------- 数据 ----------

    async function loadFromServer() {
        const res = await Admin.api('/api/option/');
        if (!res.success) throw new Error(res.message || Admin.L('读取设置失败', 'Failed to load settings'));
        // GET /api/option/ 已经返回编译后的请求策略 / 亲和配置行，不需要再请求
        // /api/option/request_policy。
        state.base = window.AdminLogic.optionRowsToMap(res.data || []);
        resetValues();
        state.loaded = true;
    }

    function sectionIdOf(el) {
        if (!el) return '';
        const card = el.closest('[data-settings-section]');
        return card ? card.dataset.settingsSection : '';
    }

    // ---------- 保存 ----------

    async function saveSection(sectionId, btn) {
        const section = Schema.section(sectionId);
        if (!section) return;
        capture();
        const r = Settings.buildPatch(section, state.values, state.base);
        if (!r.ok) {
            const first = r.errors[0];
            Admin.toast(Admin.L(first.error.zh, first.error.en) + ' · ' + first.key, 'error');
            return;
        }
        if (!r.changed.length) {
            Admin.toast(Admin.L('没有需要保存的修改', 'Nothing to save'), 'info');
            return;
        }
        const requests = Settings.saveRequests(section, r.patch);
        await Admin.withBusy(btn, async function () {
            let saved = 0;
            for (let i = 0; i < requests.length; i++) {
                const req = requests[i];
                const res = await Admin.api(req.path, { method: req.method, body: req.body });
                if (!res.success) {
                    if (saved) capture();
                    Admin.toast((res.message || Admin.L('保存失败', 'Save failed'))
                        + ' · ' + (req.keys || []).join(', '), 'error');
                    return;
                }
                (req.keys || []).forEach(function (key) { state.base[key] = r.patch[key]; });
                saved += 1;
            }
            clearDirty(sectionId);
            Admin.toast(Admin.L('已保存', 'Saved'), 'success');
        });
    }

    async function reloadSection(sectionId, btn) {
        if (state.dirty[sectionId]) {
            const ok = await Admin.confirm(
                Admin.L('将丢弃本页未保存的修改并重新读取服务器上的设置，确定吗？',
                    'Discard unsaved changes on this page and reload from the server?'));
            if (!ok) return;
        }
        await Admin.withBusy(btn, async function () {
            try {
                await loadFromServer();
                render();
                Admin.toast(Admin.L('已重新加载', 'Reloaded'), 'success');
            } catch (e) {
                Admin.toast(e.message, 'error');
            }
        });
    }

    async function savePasskeyDomains(btn) {
        const read = function (name) {
            const el = document.querySelector('[data-passkey-field="' + name + '"]');
            return el ? String(el.value || '') : '';
        };
        const body = { rp_id: read('rp_id'), legacy_rp_ids: read('legacy_rp_ids'), origins: read('origins') };
        await Admin.withBusy(btn, async function () {
            const preview = await Admin.api('/api/option/passkey/domains', {
                method: 'PUT', body: Object.assign({ preview: true }, body),
            });
            if (!preview.success) {
                Admin.toast(preview.message || Admin.L('域名校验失败', 'Domain validation failed'), 'error');
                return;
            }
            const change = preview.data || {};
            const info = Settings.describePasskeyChange(change);
            if (info.required) {
                const ok = await Admin.confirm(Admin.L(info.zh, info.en), { danger: true });
                if (!ok) return;
            }
            const applied = await Admin.api('/api/option/passkey/domains', {
                method: 'PUT',
                body: Object.assign({ preview: false, removal_confirmation: change.removal_confirmation || '' }, body),
            });
            if (!applied.success) {
                Admin.toast(applied.message || Admin.L('保存失败', 'Save failed'), 'error');
                return;
            }
            const data = applied.data || {};
            PASSKEY_FIELDS.forEach(function (name) {
                const saved = data[name] === undefined ? body[name] : String(data[name]);
                state.base['passkey.' + name] = saved;
                state.values['passkey.' + name] = saved;
            });
            clearDirty('auth');
            render();
            Admin.toast(Admin.L('已保存', 'Saved'), 'success');
        });
    }

    // ---------- 注册 ----------

    Admin.views.settings = {
        show: async function () {
            if (state.loaded) return;
            try {
                await loadFromServer();
                render();
            } catch (e) {
                Admin.toast(e.message, 'error');
                state.loaded = true; // 避免每次进入都重复请求；用"重载"按钮重试
                render();
            }
        },
        render: function () {
            if (!state.loaded) return;
            capture();
            render();
        },
    };

    Admin.actions['settings-section'] = function (el) { showSection(el.dataset.section); };
    Admin.actions['settings-save'] = function (el) {
        const id = el.dataset.section || sectionIdOf(el);
        return saveSection(id, el);
    };
    Admin.actions['settings-reload'] = function (el) {
        const id = el.dataset.section || sectionIdOf(el);
        return reloadSection(id, el);
    };
    Admin.actions['settings-passkey-save'] = function (el) { return savePasskeyDomains(el); };

    Admin.changes['settings-input'] = function (el) {
        const key = el.dataset.settingKey;
        if (key) {
            const field = Schema.field(key);
            if (field) state.values[key] = field.type === 'bool' ? !!el.checked : el.value;
        }
        markDirty(sectionIdOf(el) || (el.dataset.passkeyField ? 'auth' : ''));
    };

    // 输入过程中就标记未保存，避免只有 change（失焦）才提示。
    document.addEventListener('input', function (e) {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        if (!target.closest('#settings-sections')) return;
        const key = target.dataset.settingKey;
        if (key && state.loaded) {
            const field = Schema.field(key);
            if (field) state.values[key] = field.type === 'bool' ? !!target.checked : target.value;
        }
        markDirty(sectionIdOf(target) || (target.dataset.passkeyField ? 'auth' : ''));
    });
})();
