// GAP-011 · Playground 前端（GAP-055 静态页面体系，无 React/Vite）。
// 页面由 ui.js 动态注入，脚本不会自动执行，因此使用 document 级事件委托 +
// page-loaded 事件初始化。请求直接走会话 Cookie（fetchWithAuth），不读取也不
// 保存 API Key；流式响应按 SSE 增量渲染（textContent，避免 XSS）。
(function () {
    'use strict';

    const ENDPOINT = '/pg/chat/completions';
    const MODELS_ENDPOINT = '/api/user/models';
    const GROUPS_ENDPOINT = '/api/user/groups';
    const PARAM_KEYS = [
        ['pg-temperature', 'pg-temperature-toggle', 'temperature'],
        ['pg-top-p', 'pg-top-p-toggle', 'top_p'],
        ['pg-max-tokens', 'pg-max-tokens-toggle', 'max_tokens'],
        ['pg-presence-penalty', 'pg-presence-penalty-toggle', 'presence_penalty'],
        ['pg-frequency-penalty', 'pg-frequency-penalty-toggle', 'frequency_penalty'],
        ['pg-seed', 'pg-seed-toggle', 'seed'],
    ];

    function en() {
        if (typeof isEnglish === 'function') return isEnglish();
        return (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en');
    }
    function T(zh, english) {
        if (window.I18n && typeof window.I18n.t === 'function') return window.I18n.t(english || zh, zh);
        return en() ? (english || zh) : zh;
    }
    function $(id) { return typeof document !== 'undefined' ? document.getElementById(id) : null; }
    function numberOrNull(value) {
        if (value === '' || value === null || value === undefined) return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    // 与上游 playground/payload-builder.ts 一致：只提交勾选的参数，消息过滤空内容，
    // 且默认 stream=true。group 为空时省略，让后端使用用户自身分组。
    function buildPayload(state) {
        const s = state || {};
        const messages = (Array.isArray(s.messages) ? s.messages : [])
            .filter(m => m && m.role && typeof m.content === 'string' && m.content.trim())
            .map(m => ({ role: String(m.role), content: String(m.content).trim() }));
        const payload = {
            model: String(s.model || ''),
            messages: messages,
            stream: s.stream !== false,
        };
        const group = String(s.group || '').trim();
        if (group) payload.group = group;
        PARAM_KEYS.forEach(([domId, toggleId, key]) => {
            const enabled = s.params && s.params[toggleId];
            if (!enabled) return;
            const value = numberOrNull(s.params[domId]);
            if (value !== null) payload[key] = value;
        });
        return payload;
    }

    // 增量 SSE 解析：按空行切分事件，最后一段未完成的内容留给下一次读取。
    function parseSseBuffer(buffer) {
        const chunks = String(buffer || '').split(/\r?\n\r?\n/);
        const rest = chunks.pop();
        const data = [];
        chunks.forEach((block) => {
            block.split(/\r?\n/).forEach((line) => {
                if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            });
        });
        return { data, rest };
    }

    // OpenAI chunk / Anthropic 风格 delta / 错误对象统一成可显示的文本。
    function extractDelta(chunk) {
        if (!chunk || typeof chunk !== 'object') return '';
        if (chunk.error) {
            const e = chunk.error;
            throw new Error(String(e.message || e.type || 'upstream error'));
        }
        let text = '';
        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        choices.forEach((choice) => {
            const delta = choice && choice.delta;
            if (delta && typeof delta.content === 'string') text += delta.content;
            if (choice && typeof choice.text === 'string') text += choice.text;
        });
        return text;
    }

    function extractMessage(data) {
        if (!data || typeof data !== 'object') return '';
        if (data.error) throw new Error(String(data.error.message || data.error.type || 'upstream error'));
        const choices = Array.isArray(data.choices) ? data.choices : [];
        const message = choices.length && choices[0] && choices[0].message;
        return message && typeof message.content === 'string' ? message.content : '';
    }

    const logic = { ENDPOINT, MODELS_ENDPOINT, GROUPS_ENDPOINT, buildPayload, parseSseBuffer, extractDelta, extractMessage };
    const root = typeof globalThis !== 'undefined' ? globalThis : window;
    root.PlaygroundLogic = logic;
    if (typeof window !== 'undefined') window.PlaygroundLogic = logic;
    if (typeof document === 'undefined') return;

    let activeController = null;

    function setStatus(text, isError) {
        const el = $('pg-status');
        if (!el) return;
        el.textContent = String(text || '');
        el.classList.toggle('pg-error-text', !!isError);
    }

    function appendOutput(text) {
        const el = $('pg-output');
        if (!el || !text) return;
        el.textContent += text;
        el.scrollTop = el.scrollHeight;
    }

    function fillSelect(select, values, selected) {
        if (!select) return;
        select.textContent = '';
        values.forEach((value) => {
            const option = document.createElement('option');
            option.value = String(value);
            option.textContent = String(value);
            if (String(value) === String(selected)) option.selected = true;
            select.appendChild(option);
        });
    }

    async function loadOptions() {
        setStatus(T('正在加载模型…', 'Loading models…'));
        try {
            const [modelRes, groupRes] = await Promise.all([
                fetchWithAuth(MODELS_ENDPOINT),
                fetchWithAuth(GROUPS_ENDPOINT),
            ]);
            const modelJson = modelRes && modelRes.ok ? await modelRes.json() : null;
            const groupJson = groupRes && groupRes.ok ? await groupRes.json() : null;
            const models = modelJson && modelJson.success && Array.isArray(modelJson.data) ? modelJson.data : [];
            const preferred = $('pg-model') && $('pg-model').value;
            fillSelect($('pg-model'), models, preferred || 'gpt-4o');
            const groups = groupJson && groupJson.success && groupJson.data && typeof groupJson.data === 'object'
                ? Object.keys(groupJson.data) : [];
            fillSelect($('pg-group'), groups.length ? groups : ['default'], 'default');
            setStatus(models.length
                ? T(`已加载 ${models.length} 个模型`, `Loaded ${models.length} models`)
                : T('没有可用模型', 'No models available'), !models.length);
        } catch (err) {
            setStatus(err && err.message ? err.message : T('加载失败', 'Failed to load'), true);
        }
    }

    function addMessage(role, content) {
        const list = $('pg-messages');
        if (!list) return;
        const row = document.createElement('div');
        row.className = 'pg-message';
        const select = document.createElement('select');
        select.className = 'pg-role';
        select.setAttribute('aria-label', T('角色', 'Role'));
        ['user', 'assistant', 'system'].forEach((value) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            if (value === (role || 'user')) option.selected = true;
            select.appendChild(option);
        });
        const textarea = document.createElement('textarea');
        textarea.className = 'pg-content';
        textarea.rows = 3;
        textarea.placeholder = T('输入消息内容…', 'Type a message…');
        textarea.value = content || '';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn-text btn-text-outline pg-remove';
        remove.dataset.action = 'pg-remove';
        remove.textContent = T('删除', 'Remove');
        row.appendChild(select);
        row.appendChild(textarea);
        row.appendChild(remove);
        list.appendChild(row);
    }

    function collectState() {
        const params = {};
        PARAM_KEYS.forEach(([id, toggleId]) => {
            const toggle = $(toggleId);
            const input = $(id);
            params[toggleId] = !!(toggle && toggle.checked);
            params[id] = input ? input.value : '';
        });
        const messages = [];
        document.querySelectorAll('#pg-messages .pg-message').forEach((row) => {
            const role = row.querySelector('.pg-role');
            const content = row.querySelector('.pg-content');
            if (role && content) messages.push({ role: role.value, content: content.value });
        });
        return {
            model: $('pg-model') ? $('pg-model').value : '',
            group: $('pg-group') ? $('pg-group').value : '',
            stream: !!($('pg-stream') && $('pg-stream').checked),
            messages,
            params,
        };
    }

    function updateRunButtons() {
        const send = document.querySelector('[data-action="pg-send"]');
        const stop = document.querySelector('[data-action="pg-stop"]');
        if (send) send.disabled = !!activeController;
        if (stop) stop.disabled = !activeController;
    }

    async function consumeStream(body) {
        if (!body || typeof body.getReader !== 'function') {
            appendOutput(await body.text());
            return;
        }
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
            for (;;) {
                const read = await reader.read();
                if (read.done) break;
                buffer += decoder.decode(read.value, { stream: true });
                const parsed = parseSseBuffer(buffer);
                buffer = parsed.rest;
                parsed.data.forEach((data) => {
                    if (!data || data === '[DONE]') return;
                    let chunk;
                    try { chunk = JSON.parse(data); } catch { return; }
                    appendOutput(extractDelta(chunk));
                });
            }
        } finally {
            reader.releaseLock();
        }
    }

    async function send() {
        if (activeController) return;
        const state = collectState();
        if (!state.model || !state.messages.length) {
            setStatus(T('请选择模型并至少添加一条消息', 'Choose a model and add at least one message'), true);
            return;
        }
        const payload = buildPayload(state);
        const output = $('pg-output');
        if (output) output.textContent = '';
        const controller = new AbortController();
        activeController = controller;
        updateRunButtons();
        setStatus(T('请求中…', 'Sending…'));
        try {
            const res = await fetchWithAuth(ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: payload.stream ? 'text/event-stream' : 'application/json',
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
            if (!res) throw new Error(T('请求失败', 'Request failed'));
            if (!res.ok) {
                let detail = `${res.status} ${res.statusText || ''}`.trim();
                try {
                    const errJson = await res.json();
                    detail = (errJson && errJson.error && errJson.error.message) || errJson?.message || detail;
                } catch { /* 非 JSON 错误体直接显示状态码 */ }
                throw new Error(detail);
            }
            const contentType = res.headers.get('content-type') || '';
            if (payload.stream && contentType.includes('text/event-stream')) {
                await consumeStream(res.body);
            } else {
                const data = await res.json();
                appendOutput(extractMessage(data));
            }
            setStatus(T('完成', 'Done'));
        } catch (err) {
            if (err && err.name === 'AbortError') {
                setStatus(T('已停止', 'Stopped'));
            } else {
                const message = err && err.message ? err.message : T('请求失败', 'Request failed');
                setStatus(message, true);
                appendOutput(`\n[${T('错误', 'Error')}] ${message}`);
            }
        } finally {
            activeController = null;
            updateRunButtons();
        }
    }

    const PageActions = {};
    PageActions['pg-add'] = function () { addMessage('user', ''); };
    PageActions['pg-remove'] = function (el) {
        const row = el && el.closest ? el.closest('.pg-message') : null;
        if (row && row.parentNode) row.parentNode.removeChild(row);
    };
    PageActions['pg-clear'] = function () {
        const list = $('pg-messages');
        if (list) list.textContent = '';
        const output = $('pg-output');
        if (output) output.textContent = '';
        setStatus('');
        addMessage('user', '');
    };
    PageActions['pg-send'] = function () { send(); };
    PageActions['pg-stop'] = function () { if (activeController) activeController.abort(); };
    PageActions['pg-reload'] = function () { loadOptions(); };

    document.addEventListener('click', function (event) {
        const el = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
        if (!el || !el.dataset || !el.dataset.action) return;
        const handler = PageActions[el.dataset.action];
        if (typeof handler === 'function') handler(el);
    });
    document.addEventListener('page-loaded', function (event) {
        if (event && event.detail && event.detail.tabId === 'playground') loadOptions();
    });
})();
