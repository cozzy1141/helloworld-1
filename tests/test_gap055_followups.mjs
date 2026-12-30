// GAP-055 follow-ups: 7-language i18n, light/dark/system theme and the
// dashboard snapshot/polling stream. Everything runs offline in vm sandboxes —
// no Worker, D1, browser or network is required.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); pass++; console.log('  ok  - ' + name); }
    catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function fakeElement(attrs = {}) {
    return {
        attrs: { ...attrs },
        textContent: '',
        innerHTML: '',
        children: [],
        childNodes: [],
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
        setAttribute(name, value) { this.attrs[name] = String(value); },
        removeAttribute(name) { delete this.attrs[name]; },
        addEventListener() {},
        appendChild(child) { this.children.push(child); },
        matches() { return true; },
        querySelectorAll() { return []; },
    };
}

function sandboxFor({ documentEl = null, elements = [], store = {}, dark = true, fetchImpl = null } = {}) {
    const listeners = {};
    const storage = { ...store };
    const doc = {
        readyState: 'complete',
        documentElement: documentEl || fakeElement(),
        title: null,
        querySelector(selector) {
            if (selector === 'title') return doc.title;
            if (selector === '[data-lang-toggle]' || selector === '[data-theme-toggle]' || selector === '[data-lang-select]') {
                return elements.find((el) => el.attrs[selector.slice(1, -1)] !== undefined) || null;
            }
            return null;
        },
        querySelectorAll(selector) {
            if (selector.indexOf('data-i18n') < 0) return [];
            return elements.filter((el) => Object.keys(el.attrs).some((k) => k.startsWith('data-i18n')));
        },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        dispatchEvent(event) { (listeners[event.type] || []).forEach((fn) => fn(event)); return true; },
        createElement() { return fakeElement(); },
    };
    const media = {
        matches: dark,
        listeners: [],
        addEventListener(_type, fn) { media.listeners.push(fn); },
        removeEventListener() {},
    };
    const box = {
        document: doc,
        navigator: { language: 'en-US', languages: ['en-US'] },
        localStorage: {
            getItem(k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
            setItem(k, v) { storage[k] = String(v); },
            removeItem(k) { delete storage[k]; },
        },
        matchMedia() { return media; },
        CustomEvent: class CustomEvent {
            constructor(type, options) { this.type = type; this.detail = options && options.detail; }
        },
        setTimeout, clearTimeout, URLSearchParams, console,
        fetch: fetchImpl,
        __events: [],
        __listeners: listeners,
        __media: media,
        __storage: storage,
    };
    box.window = box;
    box.globalThis = box;
    // Record dispatched language/theme events for persistence assertions.
    const dispatch = doc.dispatchEvent.bind(doc);
    doc.dispatchEvent = (event) => { box.__events.push(event); return dispatch(event); };
    return box;
}

function load(rel, box) {
    vm.runInNewContext(read(rel), box, { filename: rel });
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

const CODES = ['en', 'zhCN', 'zhTW', 'ja', 'fr', 'ru', 'vi'];
const PACKS = Object.fromEntries(CODES.map((code) => [code, readJson(`public/i18n/${code}.json`)]));

console.log('\n=== GAP-055 follow-up: i18n ===');

await test('all 7 upstream language packs exist with non-empty translations', () => {
    assert.equal(CODES.length, 7);
    for (const code of CODES) {
        assert.ok(existsSync(path.join(ROOT, 'public/i18n', code + '.json')), code);
        const table = PACKS[code].translation;
        assert.ok(table && Object.keys(table).length > 500, code + ' table');
        assert.ok(Object.values(table).every((v) => typeof v === 'string' && v.length > 0), code + ' blank value');
    }
});

await test('English is the fallback superset; no locale drops a key', () => {
    const keys = Object.keys(PACKS.en.translation);
    for (const code of CODES) {
        for (const key of keys) {
            assert.ok(Object.prototype.hasOwnProperty.call(PACKS[code].translation, key), `${code}:${key}`);
        }
    }
});

await test('locale file set matches upstream 185e1e5 — no ko-KR pack', () => {
    const files = readdirSync(path.join(ROOT, 'public/i18n'))
        .filter((name) => name.endsWith('.json')).sort();
    assert.deepEqual(files, ['en.json', 'fr.json', 'ja.json', 'ru.json', 'vi.json', 'zhCN.json', 'zhTW.json']);
    assert.ok(!existsSync(path.join(ROOT, 'public/i18n/ko.json')));
    assert.ok(!existsSync(path.join(ROOT, 'public/i18n/ko-KR.json')));
    const box = sandboxFor();
    load('public/js/i18n.js', box);
    assert.deepEqual([...box.I18n.SUPPORTED].sort(), [...CODES].sort());
    assert.ok(box.I18n.LANGUAGES.some((lang) => lang.locale === 'ko-KR'),
        'picker keeps 한국어 so a ko-KR browser gets an explicit fallback');
    box.I18n.registerResources('en', PACKS.en);
    box.I18n.setLanguage('ko-KR');
    assert.equal(box.I18n.current(), 'en');
    assert.equal(box.I18n.t('Cancel'), 'Cancel', 'no blank Korean labels');
});

await test('all 7 packs share the same key set, including polling labels', () => {
    const keys = Object.keys(PACKS.en.translation).sort();
    for (const code of CODES) {
        assert.deepEqual(Object.keys(PACKS[code].translation).sort(), keys, code + ' key parity');
    }
    for (const key of ['Polling updates', 'Polling paused', '轮询中', '轮询已暂停', '轮询更新中']) {
        assert.ok(keys.includes(key), key);
        for (const code of CODES) assert.ok(PACKS[code].translation[key].length > 0, code + ':' + key);
    }
});

await test('upstream wording is preserved for shared keys', () => {
    assert.equal(PACKS.zhCN.translation['Loading...'], '加载中...');
    assert.equal(PACKS.ja.translation['Loading...'], '読み込み中...');
    assert.equal(PACKS.zhTW.translation['Cancel'], PACKS.zhTW.translation['取消']);
});

await test('language codes and browser locales normalise onto upstream codes', () => {
    const box = sandboxFor();
    load('public/js/i18n.js', box);
    const n = box.I18n.normalize;
    assert.equal(n('zh-CN'), 'zhCN');
    assert.equal(n('zh-Hant'), 'zhTW');
    assert.equal(n('ja-JP'), 'ja');
    assert.equal(n('fr_FR'), 'fr');
    assert.equal(n('en-US'), 'en');
    assert.equal(n('ko-KR'), 'en', 'upstream has no ko locale -> en fallback');
    assert.equal(n('not-a-language'), 'en');
    assert.equal(n('system'), '');
    assert.equal(box.I18n.SUPPORTED.length, 7);
});

await test('missing keys fall back to en and never return blank', async () => {
    const box = sandboxFor();
    load('public/js/i18n.js', box);
    box.I18n.registerResources('en', PACKS.en);
    box.I18n.registerResources('ja', { translation: { Cancel: 'キャンセル' } });
    box.I18n.setLanguage('ja');
    assert.equal(box.I18n.t('Cancel'), 'キャンセル');
    assert.equal(box.I18n.t('This key does not exist'), 'This key does not exist');
    assert.equal(box.I18n.t('This key does not exist', '中文回退'), 'This key does not exist');
    assert.equal(box.I18n.t(''), '');
    // Unsupported locale codes degrade to English rather than showing blanks.
    box.I18n.setLanguage('ko-KR');
    assert.equal(box.I18n.isEnglish(), true);
    assert.equal(box.I18n.t('Cancel'), 'Cancel');
});

await test('switching language rewrites DOM labels from the language pack', async () => {
    const el = fakeElement({ 'data-i18n-zh': '取消', 'data-i18n-en': 'Cancel' });
    const box = sandboxFor({ elements: [el] });
    load('public/js/i18n.js', box);
    load('public/js/preferences.js', box);
    for (const code of CODES) box.I18n.registerResources(code, PACKS[code]);
    await flush();
    box.setLanguage('ja');
    assert.equal(box.I18n.current(), 'ja');
    assert.equal(el.textContent, box.I18n.t('Cancel'), 'label updated synchronously');
    assert.ok(box.__events.some((e) => e.type === 'languageChanged'));
    box.setLanguage('en');
    assert.equal(el.textContent, 'Cancel');
});

await test('language preference persists and is restored from localStorage', async () => {
    const box = sandboxFor({ store: { 'ui-language': 'zhTW' } });
    load('public/js/i18n.js', box);
    load('public/js/preferences.js', box);
    for (const code of CODES) box.I18n.registerResources(code, PACKS[code]);
    await flush();
    assert.equal(box.I18n.current(), 'zhTW');
    assert.equal(box.document.documentElement.getAttribute('data-lang'), 'zhTW');
    assert.equal(box.document.documentElement.getAttribute('lang'), 'zh-TW');
    box.setLanguage('fr');
    assert.equal(box.__storage['ui-language'], 'fr');
    assert.equal(box.document.documentElement.getAttribute('lang'), 'fr-FR');
});

console.log('\n=== GAP-055 follow-up: theme ===');

await test('theme tokens are centralised for light and dark', () => {
    const css = read('public/styles/theme-tokens.css');
    assert.match(css, /:root\s*\{/);
    assert.match(css, /html\[data-theme="dark"\]\s*\{/);
    for (const token of ['--ui-bg', '--ui-text', '--ui-text-muted', '--ui-border', '--ui-accent', '--ui-warning']) {
        assert.ok(css.includes(token), token);
    }
    // Low-contrast hard-coded warning yellow was replaced with the token.
    assert.ok(!read('public/styles/admin.css').includes('#ecc94b'));
    assert.match(css, /\.status-warning[\s\S]*var\(--ui-warning\)/);
});

await test('theme switching persists and system follows media changes', async () => {
    const box = sandboxFor({ dark: true });
    load('public/js/i18n.js', box);
    load('public/js/preferences.js', box);
    for (const code of CODES) box.I18n.registerResources(code, PACKS[code]);
    await flush();
    assert.equal(box.setTheme('dark'), 'dark');
    assert.equal(box.document.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(box.__storage['ui-theme'], 'dark');
    assert.equal(box.__storage['newapi:theme:v1:mode'], 'dark');
    assert.ok(box.__events.some((e) => e.type === 'themeChanged' && e.detail.theme === 'dark'));

    assert.equal(box.setTheme('system'), 'dark');
    assert.equal(box.__storage['ui-theme'], 'system');
    box.__media.matches = false;
    box.__media.listeners.forEach((fn) => fn());
    assert.equal(box.document.documentElement.getAttribute('data-theme'), 'light');
    assert.equal(box.__storage['ui-theme'], 'system', 'system mode keeps its persisted preference');
    assert.equal(box.setTheme('light'), 'light');
    assert.equal(box.document.documentElement.getAttribute('data-theme'), 'light');
});

await test('legacy theme storage key is honoured, invalid values ignored', async () => {
    const box = sandboxFor({ store: { 'newapi:theme:v1:mode': 'dark' }, dark: false });
    load('public/js/i18n.js', box);
    load('public/js/preferences.js', box);
    await flush();
    assert.equal(box.getCurrentTheme(), 'dark');
    box.setTheme('nonsense');
    assert.equal(box.__storage['ui-theme'], 'system', 'invalid values normalise to system');
    assert.equal(box.getCurrentTheme(), 'light');
});

console.log('\n=== GAP-055 follow-up: dashboard stream ===');

await test('snapshot event format covers usage, balance and channel status', () => {
    const box = sandboxFor();
    load('public/js/dashboard-stream.js', box);
    const event = box.DashboardStream.buildSnapshot({
        usage: { success: true, data: [{ count: 3, token_used: 100, quota: 500000 }, { count: 2, token_used: 50, quota: 250000 }] },
        balance: { success: true, data: { quota: 1500000 } },
        channels: {
            enabled: { success: true, data: { total: 4 } },
            disabled: { success: true, data: { total: 1 } },
        },
    }, { now: 1700000000, perUsd: 500000 });
    assert.deepEqual(JSON.parse(JSON.stringify(event)), {
        type: 'snapshot',
        ts: 1700000000,
        data: {
            usage: { requests: 5, tokens: 150, quota: 750000, rows: 2, usd: 1.5 },
            balance: { quota: 1500000, usd: 3 },
            channels: { enabled: 4, disabled: 1, total: 5 },
        },
    });
    const frame = box.DashboardStream.toFrame(event);
    assert.match(frame, /^event: snapshot\ndata: \{.*\}\n\n$/s);
    assert.deepEqual(JSON.parse(JSON.stringify(box.DashboardStream.parseFrame(frame))), JSON.parse(JSON.stringify(event)));
    assert.equal(box.DashboardStream.parseFrame('data: {broken\n\n'), null);
    assert.equal(box.DashboardStream.parseFrame('data: {"type":"unknown"}\n\n'), null);
});

await test('polling emits live snapshots, keeps data on disconnect and recovers on manual refresh', async () => {
    const box = sandboxFor();
    load('public/js/dashboard-stream.js', box);
    const events = [], statuses = [];
    let online = true;
    const good = (path) => {
        if (path === '/api/data') return { success: true, data: [{ count: 1, token_used: 10, quota: 500000 }] };
        if (path === '/api/user/self') return { success: true, data: { quota: 1000000 } };
        if (path.indexOf('status=1') >= 0) return { success: true, data: { total: 2 } };
        return { success: true, data: { total: 3 } };
    };
    const stream = box.DashboardStream.createStream({
        request: async (path) => {
            if (!online) throw new Error('socket closed');
            if (path === '/api/user/self' && globalThis.__probeBusinessFailure) return { success: false, message: 'unauthorized' };
            return good(path);
        },
        onEvent: (event) => events.push(event),
        onStatus: (state) => statuses.push(state),
        intervalMs: 10000,
        perUsd: 500000,
        now: () => 1700000000,
        timer: () => 1,
        clearTimer: () => {},
    });

    await stream.start();
    assert.equal(stream.state.status, 'live');
    assert.equal(events.filter((e) => e.type === 'snapshot').length, 1);
    assert.equal(stream.lastSnapshot.data.balance.usd, 2);
    assert.equal(stream.lastSnapshot.data.channels.total, 5);
    assert.equal(stream.state.retryInMs, 10000);

    online = false;
    await stream.refresh();
    assert.equal(stream.state.status, 'degraded');
    assert.ok(stream.state.retryInMs > 10000, 'backoff after disconnect');
    assert.equal(stream.lastSnapshot.data.balance.usd, 2, 'last good data retained');
    assert.ok(events.some((e) => e.type === 'status' && e.status === 'degraded'));
    assert.ok(statuses.some((s) => s.status === 'degraded'));

    globalThis.__probeBusinessFailure = true;
    online = true;
    await stream.refresh();
    assert.equal(stream.state.status, 'degraded', 'success:false envelope also degrades');
    delete globalThis.__probeBusinessFailure;
    await stream.refresh();
    assert.equal(stream.state.status, 'live');
    assert.equal(stream.state.failures, 0);
    assert.equal(events.filter((e) => e.type === 'snapshot').length, 2);
    stream.stop();
    assert.equal(stream.state.status, 'stopped');
});

await test('dashboard transport is explicitly polling-equivalent, non-streaming', () => {
    const src = read('public/js/dashboard-stream.js');
    assert.match(src, /轮询等价实现、非流式/);
    assert.ok(!/\bnew\s+EventSource\b/.test(src), 'no EventSource socket');
    assert.ok(!/\bfetch\s*\(/.test(src), 'the adapter never fetches an SSE route');
    const box = sandboxFor();
    load('public/js/dashboard-stream.js', box);
    assert.equal(box.DashboardStream.TRANSPORT, 'polling');
    assert.equal(box.DashboardStream.STREAM_MODE, 'poll-equivalent-not-sse');
    const stream = box.DashboardStream.createStream({
        request: async () => ({ success: true, data: [] }),
        timer: () => 1,
        clearTimer: () => {},
    });
    assert.equal(stream.transport, 'polling');
    assert.equal(stream.mode, 'poll-equivalent-not-sse');
    stream.stop();
});

await test('dashboard status copy says polling, not streaming', () => {
    const js = read('public/js/admin-dashboard.js');
    assert.match(js, /Polling updates/);
    assert.match(js, /Polling paused/);
    assert.ok(!/Streaming updates/.test(js), 'no claim of a real stream in the UI');
    assert.ok(!/\bnew\s+EventSource\b/.test(js));
    assert.ok(!/text\/event-stream/.test(js));
    for (const code of CODES) {
        assert.equal(PACKS[code].translation['Polling updates'] && PACKS[code].translation['Polling updates'].length > 0, true, code);
    }
});

await test('dashboard page binds the stream adapter and manual refresh', () => {
    const html = read('public/admin.html');
    assert.match(html, /js\/dashboard-stream\.js/);
    assert.match(html, /id="dashboard-stream-status"/);
    assert.match(html, /data-action="dashboard-stream-refresh"/);
    const js = read('public/js/admin-dashboard.js');
    assert.match(js, /createStream\(/);
    assert.match(js, /Admin\.actions\['dashboard-stream-refresh'\]/);
    assert.match(js, /\/api\/user\/self/);
    assert.match(js, /\/api\/channel\//);
    assert.ok(!/location\.reload/.test(js), 'no full page reload');
    const core = read('public/js/admin-core.js');
    assert.match(core, /DashboardStream\.stopAll/);
});

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
if (fail) process.exitCode = 1;
