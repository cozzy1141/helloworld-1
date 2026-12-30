// 安全中心（GAP-055）：密码、2FA、访问令牌、账户注销。
// 所有操作均调用 src/index.js 已接线的端点；未接线的会话/Passkey/绑定不放置按钮。
(function () {
    'use strict';

    function en() {
        if (typeof isEnglish === 'function') return isEnglish();
        return (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en');
    }
    function T(zh, english) {
        if (window.I18n && typeof window.I18n.t === 'function') return window.I18n.t(english || zh, zh);
        return en() ? (english || zh) : zh;
    }
    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v === null || v === undefined ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
    }

    async function api(path, options) {
        const o = options || {};
        const headers = { Accept: 'application/json' };
        if (o.body !== undefined) headers['Content-Type'] = 'application/json';
        if (o.headers && typeof o.headers === 'object') {
            Object.keys(o.headers).forEach(function (k) { headers[k] = o.headers[k]; });
        }
        const res = await fetchWithAuth(path, {
            method: o.method || 'GET', headers,
            credentials: 'include',
            body: o.body === undefined ? undefined : JSON.stringify(o.body),
        });
        let json = null;
        try { json = await res.json(); } catch (e) { json = null; }
        if (!json || typeof json !== 'object') return { success: false, message: T('服务器返回异常', 'Unexpected server response') };
        if (json.success === false && !json.message && json.code) json.message = json.code;
        return json;
    }

    function fmtTime(ts) {
        const n = Number(ts);
        if (!n) return T('从未', 'Never');
        try { return new Date(n * 1000).toLocaleString(); } catch (e) { return String(ts); }
    }

    // ---------- 两步验证 ----------

    async function loadTwoFA() {
        const res = await api('/api/user/2fa/status');
        const el = $('twofa-status');
        if (!el) return;
        if (!res.success || !res.data) {
            el.textContent = res.message || T('无法读取两步验证状态', 'Unable to read 2FA status');
            return;
        }
        const d = res.data;
        el.textContent = T(
            `当前状态：${d.enabled ? '已启用' : '未启用'} · 剩余备用码 ${d.backup_codes_remaining} 个${d.locked ? ' · 已锁定' : ''}`,
            `Status: ${d.enabled ? 'enabled' : 'disabled'} · ${d.backup_codes_remaining} backup codes${d.locked ? ' · locked' : ''}`
        );
    }

    function showSecret(el, text) {
        if (!el) return;
        el.textContent = text;
        el.classList.remove('is-hidden');
    }

    async function twoFA(action) {
        const password = ($('twofa-password') || {}).value || '';
        const code = ($('twofa-code') || {}).value || '';
        let body = {};
        if (action === 'setup' || action === 'disable' || action === 'backup') {
            if (!password) {
                showToast(T('请先输入账户密码', 'Enter your account password first'), 'error');
                return;
            }
            body = { password };
        } else if (action === 'enable') {
            if (!/^\d{6}$/.test(code)) {
                showToast(T('请输入 6 位验证码', 'Enter the 6-digit code'), 'error');
                return;
            }
            body = { code };
        }
        if (action === 'disable' && !(await showConfirm(
            T('关闭两步验证会降低账户安全性，确定继续吗？', 'Disabling 2FA weakens your account. Continue?'),
            { title: T('关闭两步验证', 'Disable 2FA'), confirmText: T('关闭', 'Disable') }
        ))) return;
        if (action === 'backup' && !(await showConfirm(
            T('重置后旧备用码立即失效，确定继续吗？', 'Old backup codes will be revoked. Continue?'),
            { title: T('重置备用码', 'Regenerate backup codes') }
        ))) return;

        const res = await api('/api/user/2fa/' + action, { method: 'POST', body });
        if (!res.success) {
            showToast(res.message || T('操作失败', 'Operation failed'), 'error');
            return;
        }
        if (action === 'setup' && res.data) {
            const lines = [
                T('密钥（请保存到验证器）：', 'Secret (add it to your authenticator):'),
                res.data.secret || '',
                T('otpauth URI：', 'otpauth URI:'),
                res.data.otpauth_uri || '',
                T('备用码（仅显示一次）：', 'Backup codes (shown once):'),
                (res.data.backup_codes || []).join('\n'),
            ];
            showSecret($('twofa-secret'), lines.join('\n'));
            showToast(T('已生成待启用的验证器密钥', 'Pending authenticator secret generated'), 'success');
        } else if (action === 'backup' && res.data) {
            const codes = res.data.backup_codes || res.data.codes || [];
            showSecret($('twofa-backup'), T('新备用码（仅显示一次）：\n', 'New backup codes (shown once):\n') + codes.join('\n'));
            showToast(T('备用码已重置', 'Backup codes regenerated'), 'success');
        } else {
            showToast(res.message || T('操作成功', 'Done'), 'success');
        }
        await loadTwoFA();
    }

    // ---------- 登录会话 ----------

    async function loadSessions() {
        const body = $('session-list');
        if (!body) return;
        const res = await api('/api/user/sessions');
        if (!res.success || !Array.isArray(res.data)) {
            body.innerHTML = '<tr><td colspan="5">' + esc(explainError(res, T('加载失败', 'Load failed'))) + '</td></tr>';
            return;
        }
        // 后端保留已撤销的行（revoked:true）作为审计记录，这里只展示有效会话。
        const rows = res.data.filter(function (item) { return !item.revoked; });
        if (!rows.length) {
            body.innerHTML = '<tr><td colspan="5">' + esc(T('暂无登录会话', 'No login sessions')) + '</td></tr>';
            return;
        }
        body.innerHTML = rows.map(function (item) {
            const device = item.user_agent || item.ua || '';
            const current = item.current
                ? '<span class="security-badge">' + esc(T('当前设备', 'This device')) + '</span>' : '';
            const action = item.current ? '' :
                '<button class="btn-modal-cancel" data-action="session-revoke" data-sid="' +
                esc(item.sid) + '">' + esc(T('撤销', 'Revoke')) + '</button>';
            return '<tr>' +
                '<td><span class="security-session-ua" title="' + esc(device) + '">' +
                    esc(device || T('未知设备', 'Unknown device')) + '</span>' + current + '</td>' +
                '<td>' + esc(item.ip || '-') + '</td>' +
                '<td>' + esc(fmtTime(item.last_active)) + '</td>' +
                '<td>' + esc(fmtTime(item.created_at)) + '</td>' +
                '<td>' + action + '</td></tr>';
        }).join('');
    }

    async function revokeSession(sid) {
        if (!sid) return;
        const confirmed = await showConfirm(
            T('该设备将立即退出登录，确定继续吗？', 'This device will be signed out. Continue?'),
            { title: T('撤销会话', 'Revoke session'), confirmText: T('撤销', 'Revoke') }
        ).catch(function () { return false; });
        if (!confirmed) return;
        const res = await api('/api/user/sessions/' + encodeURIComponent(sid), { method: 'DELETE' });
        if (!res.success) {
            showToast(explainError(res, T('操作失败', 'Operation failed')), 'error');
            return;
        }
        showToast(T('会话已撤销', 'Session revoked'), 'success');
        await loadSessions();
    }

    async function revokeOtherSessions() {
        const confirmed = await showConfirm(
            T('除当前设备外的所有会话将退出登录，确定继续吗？', 'Every other session will be signed out. Continue?'),
            { title: T('撤销其他会话', 'Revoke other sessions'), confirmText: T('撤销', 'Revoke') }
        ).catch(function () { return false; });
        if (!confirmed) return;
        const res = await api('/api/user/sessions/revoke-others', { method: 'POST' });
        if (!res.success) {
            showToast(explainError(res, T('操作失败', 'Operation failed')), 'error');
            return;
        }
        showToast(T('其他会话已撤销', 'Other sessions revoked'), 'success');
        await loadSessions();
    }

    // ---------- 通行密钥（Passkey）----------

    // Worker 错误码 -> 可操作提示（其余情况沿用后端 message）。
    function explainError(res, fallback) {
        const code = res && res.code;
        if (code === 'STEPUP_IDENTITY_REQUIRED') {
            return T('登录会话过旧，请重新登录后再试', 'Sign in again to continue');
        }
        if (code === 'SECURITY_VERIFICATION_REQUIRED') {
            return T('该操作需要先完成安全验证', 'Security verification is required');
        }
        return (res && res.message) || fallback;
    }

    function b64uToBuffer(value) {
        let s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out.buffer;
    }

    function bufferToB64u(buffer) {
        const view = new Uint8Array(buffer || new ArrayBuffer(0));
        let bin = '';
        for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function credentialRequestOptions(publicKey) {
        const options = {
            challenge: b64uToBuffer(publicKey.challenge),
            rpId: publicKey.rpId,
            timeout: publicKey.timeout,
            userVerification: publicKey.userVerification || 'required',
        };
        if (Array.isArray(publicKey.allowCredentials) && publicKey.allowCredentials.length) {
            options.allowCredentials = publicKey.allowCredentials.map(function (cred) {
                return { type: cred.type || 'public-key', id: b64uToBuffer(cred.id) };
            });
        }
        return options;
    }

    function credentialCreateOptions(publicKey) {
        const rp = publicKey.rp || {};
        const user = publicKey.user || {};
        const options = {
            challenge: b64uToBuffer(publicKey.challenge),
            rp: { id: rp.id || rp.rpId, name: rp.name || rp.rpName || location.hostname },
            user: {
                id: b64uToBuffer(user.id),
                name: user.name || '',
                displayName: user.displayName || user.name || '',
            },
            pubKeyCredParams: Array.isArray(publicKey.pubKeyCredParams) && publicKey.pubKeyCredParams.length
                ? publicKey.pubKeyCredParams : [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            timeout: publicKey.timeout,
            attestation: publicKey.attestation || 'none',
            authenticatorSelection: publicKey.authenticatorSelection || {},
        };
        if (Array.isArray(publicKey.excludeCredentials) && publicKey.excludeCredentials.length) {
            options.excludeCredentials = publicKey.excludeCredentials.map(function (cred) {
                return { type: cred.type || 'public-key', id: b64uToBuffer(cred.id) };
            });
        }
        return options;
    }

    function webauthnSupported() {
        return !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
    }

    function serializeAssertion(credential) {
        const response = credential.response || {};
        return {
            credential_id: bufferToB64u(credential.rawId),
            authenticatorData: bufferToB64u(response.authenticatorData),
            clientDataJSON: bufferToB64u(response.clientDataJSON),
            signature: bufferToB64u(response.signature),
            userHandle: response.userHandle ? bufferToB64u(response.userHandle) : undefined,
        };
    }

    async function loadPasskey() {
        const el = $('passkey-status');
        if (!el) return;
        const res = await api('/api/user/passkey');
        if (!res.success || !res.data) {
            el.textContent = explainError(res, T('无法读取 Passkey 状态', 'Unable to read passkey status'));
            return;
        }
        const d = res.data;
        // 只有已注册时才能移除；注册按钮保留（首台设备 + 轮换凭证）。
        const removeBtn = $('passkey-remove-btn');
        if (removeBtn) removeBtn.disabled = !d.enabled;
        const state = d.enabled ? T('已注册', 'Registered') : T('未注册', 'Not registered');
        el.textContent = d.enabled && d.last_used_at
            ? state + ' · ' + T('最后使用', 'Last used') + ' ' + fmtTime(d.last_used_at)
            : state;
    }

    async function registerPasskey() {
        if (!webauthnSupported()) {
            showToast(T('当前浏览器不支持 Passkey', 'This browser does not support passkeys'), 'error');
            return;
        }
        const begin = await api('/api/user/passkey/register/begin', { method: 'POST', body: {} });
        if (!begin.success || !begin.data || !begin.data.publicKey) {
            showToast(explainError(begin, T('无法开始 Passkey 注册', 'Unable to start passkey registration')), 'error');
            return;
        }
        let credential;
        try {
            credential = await navigator.credentials.create({ publicKey: credentialCreateOptions(begin.data.publicKey) });
        } catch (e) {
            showToast(T('Passkey 注册已取消', 'Passkey registration cancelled'), 'error');
            return;
        }
        if (!credential) return;
        const response = credential.response || {};
        const res = await api('/api/user/passkey/register/finish', {
            method: 'POST',
            body: {
                flow_token: begin.data.flow_token,
                credential_id: bufferToB64u(credential.rawId),
                clientDataJSON: bufferToB64u(response.clientDataJSON),
                attestationObject: bufferToB64u(response.attestationObject),
                transports: typeof response.getTransports === 'function' ? response.getTransports() : undefined,
            },
        });
        if (!res.success) {
            showToast(explainError(res, T('Passkey 注册失败', 'Passkey registration failed')), 'error');
            return;
        }
        showToast(T('Passkey 已注册', 'Passkey registered'), 'success');
        await loadPasskey();
    }

    // 删除是敏感操作：先用一次 passkey 断言换 60 秒安全凭证（x-security-proof）。
    async function passkeyProof(scope) {
        if (!webauthnSupported()) {
            return { error: T('当前浏览器不支持 Passkey', 'This browser does not support passkeys') };
        }
        const begin = await api('/api/user/passkey/verify/begin', { method: 'POST', body: { scope, context: {} } });
        if (!begin.success || !begin.data || !begin.data.publicKey) {
            return { error: explainError(begin, T('无法开始安全验证', 'Unable to start verification')) };
        }
        let assertion;
        try {
            assertion = await navigator.credentials.get({ publicKey: credentialRequestOptions(begin.data.publicKey) });
        } catch (e) {
            return { error: T('安全验证已取消', 'Verification cancelled') };
        }
        if (!assertion) return { error: T('安全验证已取消', 'Verification cancelled') };
        const finish = await api('/api/user/passkey/verify/finish', {
            method: 'POST',
            body: Object.assign(
                { flow_token: begin.data.flow_token, pending_id: begin.data.pending_id },
                serializeAssertion(assertion)
            ),
        });
        if (!finish.success || !finish.data || !finish.data.proof) {
            return { error: explainError(finish, T('安全验证失败', 'Verification failed')) };
        }
        return { proof: finish.data.proof };
    }

    async function removePasskey() {
        const confirmed = await showConfirm(
            T('移除后该设备将无法使用 Passkey 登录，确定继续吗？', 'Passkey sign-in will stop working. Continue?'),
            { title: T('移除 Passkey', 'Remove passkey'), confirmText: T('移除', 'Remove') }
        ).catch(function () { return false; });
        if (!confirmed) return;
        const verified = await passkeyProof('passkey:delete');
        if (verified.error) {
            showToast(verified.error, 'error');
            return;
        }
        const res = await api('/api/user/passkey', {
            method: 'DELETE', headers: { 'x-security-proof': verified.proof },
        });
        if (!res.success) {
            showToast(explainError(res, T('移除失败', 'Removal failed')), 'error');
            return;
        }
        showToast(T('Passkey 已移除', 'Passkey removed'), 'success');
        await loadPasskey();
    }

    // ---------- 访问令牌 ----------

    let catalog = { scopes: [], max_tokens: 0, default_expiry_days: 30 };
    let tokens = [];

    async function loadCatalog() {
        const res = await api('/api/user/access_tokens/catalog');
        if (!res.success || !res.data) return;
        catalog = res.data;
        const box = $('token-scopes');
        if (!box) return;
        const scopes = Array.from(new Set(Array.isArray(catalog.scopes) ? catalog.scopes : []));
        box.innerHTML = scopes.length ? scopes.map(function (scope) {
            return '<label><input type="checkbox" class="token-scope" value="' + esc(scope) + '"> ' + esc(scope) + '</label>';
        }).join('') : '<span class="security-muted">' + esc(T('当前角色无可用作用域', 'No scopes available for your role')) + '</span>';
    }

    async function loadTokens() {
        const body = $('access-token-list');
        if (!body) return;
        const res = await api('/api/user/access_tokens');
        if (!res.success || !res.data) {
            body.innerHTML = '<tr><td colspan="6">' + esc(res.message || T('加载失败', 'Load failed')) + '</td></tr>';
            return;
        }
        tokens = Array.isArray(res.data.items) ? res.data.items : [];
        if (!tokens.length) {
            body.innerHTML = '<tr><td colspan="6">' + esc(T('暂无访问令牌', 'No access tokens yet')) + '</td></tr>';
            return;
        }
        body.innerHTML = tokens.map(function (item) {
            const scopes = Array.isArray(item.scopes) ? item.scopes.join(', ') : esc(item.scopes || '');
            return '<tr>' +
                '<td>' + esc(item.name) + '</td>' +
                '<td><code>' + esc(item.token_hint || '') + '</code></td>' +
                '<td>' + esc(scopes) + '</td>' +
                '<td>' + esc(fmtTime(item.expires_at)) + '</td>' +
                '<td>' + esc(fmtTime(item.last_used_at)) + (item.last_used_ip ? ' (' + esc(item.last_used_ip) + ')' : '') + '</td>' +
                '<td>' +
                    '<button class="btn-action" data-action="token-edit" data-id="' + Number(item.id) + '">' + esc(T('编辑', 'Edit')) + '</button> ' +
                    '<button class="btn-modal-cancel" data-action="token-delete" data-id="' + Number(item.id) + '">' + esc(T('删除', 'Delete')) + '</button>' +
                '</td></tr>';
        }).join('');
    }

    async function createToken(form) {
        const name = ($('token-name').value || '').trim();
        if (!name || name.length > 64) {
            showToast(T('令牌名称需为 1-64 个字符', 'Token name must be 1-64 characters'), 'error');
            return;
        }
        const scopes = Array.from(document.querySelectorAll('.token-scope:checked')).map(function (el) { return el.value; });
        const days = Number($('token-expiry').value) || 0;
        const body = { name, scopes, expires_at: days > 0 ? Math.floor(Date.now() / 1000) + days * 86400 : 0 };
        const btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
            const res = await api('/api/user/access_tokens', { method: 'POST', body });
            if (!res.success || !res.data) {
                showToast(res.message || T('创建失败', 'Create failed'), 'error');
                return;
            }
            showSecret($('token-created'), T('令牌（仅显示一次，请立即保存）：\n', 'Token (shown once — save it now):\n') + (res.data.token || ''));
            showToast(T('令牌已创建', 'Token created'), 'success');
            form.reset();
            await loadTokens();
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function editToken(id) {
        const item = tokens.find(function (t) { return Number(t.id) === Number(id); });
        if (!item) return;
        const name = window.prompt(T('输入新的令牌名称', 'Enter a new token name'), item.name || '');
        if (name === null) return;
        const chosen = window.prompt(
            T('输入新的作用域（逗号分隔，留空表示不变）', 'Enter new scopes (comma separated, blank = unchanged)'),
            (Array.isArray(item.scopes) ? item.scopes : []).join(', ')
        );
        if (chosen === null) return;
        const body = { name: name.trim() };
        if (chosen.trim()) body.scopes = chosen.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        const res = await api('/api/user/access_tokens/' + Number(id), { method: 'PUT', body });
        if (!res.success) {
            showToast(res.message || T('更新失败', 'Update failed'), 'error');
            return;
        }
        showToast(T('令牌已更新', 'Token updated'), 'success');
        await loadTokens();
    }

    async function deleteToken(id) {
        if (!(await showConfirm(T('确定删除该访问令牌吗？使用它的客户端会立即失效。', 'Delete this token? Clients using it will stop working.'),
            { title: T('删除令牌', 'Delete token'), confirmText: T('删除', 'Delete') }))) return;
        const res = await api('/api/user/access_tokens/' + Number(id), { method: 'DELETE' });
        if (!res.success) {
            showToast(res.message || T('删除失败', 'Delete failed'), 'error');
            return;
        }
        showToast(T('令牌已删除', 'Token deleted'), 'success');
        await loadTokens();
    }

    async function changePassword(form) {
        const current = $('security-current-password').value;
        const password = $('security-new-password').value;
        const confirm = $('security-confirm-password').value;
        if (!current || !password || !confirm) {
            showToast(T('请填写所有必填项', 'Fill in all fields'), 'error');
            return;
        }
        if (password.length < 8 || password.length > 20) {
            showToast(T('新密码长度必须为 8-20 个字符', 'Password must be 8-20 characters'), 'error');
            return;
        }
        if (password === current) {
            showToast(T('新密码不能与原密码相同', 'New password must differ from the old one'), 'error');
            return;
        }
        if (password !== confirm) {
            showToast(T('两次输入的新密码不一致', 'Passwords do not match'), 'error');
            return;
        }
        const btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
            const res = await api('/api/user/self', {
                method: 'PUT', body: { original_password: current, password },
            });
            if (!res.success) {
                showToast(res.message || T('修改密码失败', 'Password change failed'), 'error');
                return;
            }
            showToast(T('密码修改成功！即将退出，请使用新密码重新登录', 'Password changed. Signing out...'), 'success', 3000);
            form.reset();
            setTimeout(function () { if (typeof logout === 'function') logout(); }, 3000);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function deleteAccount() {
        if (!(await showConfirm(T('注销后账户将无法恢复，确定继续吗？', 'This cannot be undone. Delete your account?'),
            { title: T('注销账户', 'Delete account'), confirmText: T('注销', 'Delete') }))) return;
        const res = await api('/api/user/self', { method: 'DELETE' });
        if (!res.success) {
            showToast(res.message || T('注销失败', 'Deletion failed'), 'error');
            return;
        }
        showToast(T('账户已注销', 'Account deleted'), 'success');
        setTimeout(function () { window.location.href = 'login.html'; }, 1500);
    }

    document.addEventListener('submit', function (e) {
        const form = e.target;
        if (!(form instanceof HTMLFormElement)) return;
        if (form.id === 'security-password-form') { e.preventDefault(); changePassword(form); }
        else if (form.id === 'access-token-form') { e.preventDefault(); createToken(form); }
    });

    // 与 Admin.actions 相同风格的显式注册表，便于静态接线检查逐项核对。
    const PageActions = {};
    PageActions['twofa-enable'] = function () { twoFA('enable'); };
    PageActions['twofa-disable'] = function () { twoFA('disable'); };
    PageActions['twofa-backup'] = function () { twoFA('backup'); };
    PageActions['twofa-setup'] = function () { twoFA('setup'); };
    PageActions['session-revoke'] = function (el) { revokeSession(el.dataset.sid); };
    PageActions['session-revoke-others'] = function () { revokeOtherSessions(); };
    PageActions['passkey-register'] = function () { registerPasskey(); };
    PageActions['passkey-remove'] = function () { removePasskey(); };
    PageActions['token-edit'] = function (el) { editToken(el.dataset.id); };
    PageActions['token-delete'] = function (el) { deleteToken(el.dataset.id); };
    PageActions['account-delete'] = function () { deleteAccount(); };

    document.addEventListener('click', function (e) {
        const el = e.target instanceof Element ? e.target.closest('[data-action]') : null;
        if (!el) return;
        const handler = PageActions[el.dataset.action];
        if (handler) handler(el);
    });

    async function loadSecurityPage() {
        await Promise.all([loadTwoFA(), loadCatalog(), loadTokens(), loadSessions(), loadPasskey()]);
    }
    window.loadSecurityPage = loadSecurityPage;
})();
