/* GAP-055 follow-up · vanilla i18n runtime.
 *
 * Key convention is intentionally identical to upstream
 * QuantumNous/new-api@185e1e5 (`web/src/i18n/config.ts`): a key is the English
 * source string, and every locale file maps it to the translated string under
 * `translation`. The upstream language set is authoritative: en, zhCN, fr, ru,
 * ja, vi, zhTW (there is no ko-KR upstream; ko-KR therefore falls back to en).
 *
 * The runtime has no React/i18next dependency: it preloads the small extracted
 * language packs so switching languages is synchronous and never re-renders the
 * page. Missing keys fall back to en (which is an identity map) and finally to
 * the key itself, so a missing translation can never produce a blank label.
 */
(function () {
    'use strict';

    const SCOPE = typeof window !== 'undefined' ? window : globalThis;
    const DOC = typeof document !== 'undefined' ? document : null;

    const LANGUAGES = [
        { code: 'en', label: 'English', locale: 'en-US' },
        { code: 'zhCN', label: '简体中文', locale: 'zh-CN' },
        { code: 'zhTW', label: '繁體中文', locale: 'zh-TW' },
        { code: 'ja', label: '日本語', locale: 'ja-JP' },
        { code: 'ko', label: '한국어', locale: 'ko-KR' },
        { code: 'fr', label: 'Français', locale: 'fr-FR' },
        { code: 'ru', label: 'Русский', locale: 'ru-RU' },
        { code: 'vi', label: 'Tiếng Việt', locale: 'vi-VN' },
    ];
    // Only codes with an upstream locale file are translatable. 'ko' is kept
    // in the picker so a ko-KR browser gets an explicit, non-empty fallback.
    const SUPPORTED = ['en', 'zhCN', 'zhTW', 'ja', 'fr', 'ru', 'vi'];
    const FALLBACK = 'en';
    const ALIASES = {
        en: 'en', 'en-us': 'en', 'en-gb': 'en',
        zh: 'zhCN', zhcn: 'zhCN', 'zh-cn': 'zhCN', 'zh-hans': 'zhCN',
        zhtw: 'zhTW', 'zh-tw': 'zhTW', 'zh-hk': 'zhTW', 'zh-mo': 'zhTW', 'zh-hant': 'zhTW',
        ja: 'ja', 'ja-jp': 'ja',
        // Upstream has no ko-KR locale; map it directly onto the en fallback.
        ko: 'en', 'ko-kr': 'en',
        fr: 'fr', 'fr-fr': 'fr',
        ru: 'ru', 'ru-ru': 'ru',
        vi: 'vi', 'vi-vn': 'vi',
    };

    const resources = Object.create(null);
    let language = FALLBACK;
    let readyResolve = null;
    const ready = new Promise(function (resolve) { readyResolve = resolve; });

    function normalize(value) {
        if (value === null || value === undefined) return '';
        const raw = String(value).trim();
        if (!raw || raw === 'system') return '';
        if (raw === 'zhCN' || raw === 'zhTW') return raw;
        return ALIASES[raw.replace(/_/g, '-').toLowerCase()] || FALLBACK;
    }

    function isSupported(code) {
        return SUPPORTED.indexOf(code) >= 0;
    }

    function detect() {
        if (!SCOPE.navigator) return FALLBACK;
        const raw = (SCOPE.navigator.languages && SCOPE.navigator.languages[0]) || SCOPE.navigator.language || '';
        return normalize(raw) || FALLBACK;
    }

    function registerResources(code, data) {
        const safe = normalize(code) || FALLBACK;
        const table = data && data.translation && typeof data.translation === 'object'
            ? data.translation : data;
        resources[safe] = table && typeof table === 'object' ? table : {};
    }

    async function loadResources(fetchImpl) {
        const fetcher = fetchImpl || (SCOPE.fetch ? SCOPE.fetch.bind(SCOPE) : null);
        if (!fetcher) { readyResolve && readyResolve(); return; }
        await Promise.all(SUPPORTED.map(async function (code) {
            try {
                const res = await fetcher('i18n/' + code + '.json');
                if (res && res.ok !== false) {
                    const json = res.json ? await res.json() : res;
                    registerResources(code, json);
                }
            } catch (error) {
                // A missing pack must not break the page: t() falls back to en.
            }
        }));
        if (readyResolve) readyResolve();
    }

    function setLanguage(value) {
        const code = normalize(value) || detect();
        language = isSupported(code) ? code : FALLBACK;
        return language;
    }

    function current() {
        return language;
    }

    function isEnglish() {
        return language === FALLBACK;
    }

    function localeTag() {
        const found = LANGUAGES.filter(function (item) { return item.code === language; })[0];
        return found ? found.locale : 'en-US';
    }

    function interpolate(text, vars) {
        if (!vars || typeof vars !== 'object') return text;
        return String(text).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, function (all, key) {
            const value = vars[key];
            return value === undefined || value === null ? '' : String(value);
        });
    }

    /** Translate an English-source key. Second argument is an optional legacy
     *  Chinese source used only when no pack has the key (never blank). */
    function t(key, varsOrZh) {
        if (key === null || key === undefined || key === '') return '';
        const name = String(key);
        const active = resources[language] && resources[language][name];
        if (typeof active === 'string' && active.length) return interpolate(active, varsOrZh);
        const fallback = resources[FALLBACK] && resources[FALLBACK][name];
        if (typeof fallback === 'string' && fallback.length) return interpolate(fallback, varsOrZh);
        // Dynamic messages (e.g. "共 3 条" / "3 total") have no static pack
        // entry: Simplified Chinese keeps its source, all other locales fall
        // back to the English source rather than showing a blank or wrong text.
        if (typeof varsOrZh === 'string' && varsOrZh.length && language === 'zhCN') {
            return interpolate(varsOrZh, null);
        }
        return interpolate(name, varsOrZh);
    }

    function updateElement(el, lang) {
        if (!el) return;
        const keyed = el.getAttribute('data-i18n-key');
        if (keyed) {
            const value = t(keyed);
            if (value) el.textContent = value;
        }
        const kinds = [
            { name: 'text', attr: null, prefix: 'data-i18n' },
            { name: 'html', attr: 'innerHTML', prefix: 'data-i18n-html' },
            { name: 'placeholder', attr: 'placeholder', prefix: 'data-i18n-placeholder' },
            { name: 'title', attr: 'title', prefix: 'data-i18n-title' },
            { name: 'aria-label', attr: 'aria-label', prefix: 'data-i18n-aria-label' },
        ];
        kinds.forEach(function (kind) {
            const zh = el.getAttribute(kind.prefix + '-zh');
            const en = el.getAttribute(kind.prefix + '-en');
            if (zh === null && en === null && !(kind.name === 'text' && keyed)) return;
            const value = t(en || keyed || zh, zh);
            if (!value) return;
            if (kind.name === 'text') {
                if (el.childNodes.length === 1 && DOC && el.firstChild && el.firstChild.nodeType === 3) {
                    el.firstChild.nodeValue = value;
                } else {
                    el.textContent = value;
                }
            } else if (kind.name === 'html') {
                el.innerHTML = value;
            } else {
                el.setAttribute(kind.attr, value);
            }
        });
    }

    function applyI18n(scope) {
        if (!DOC) return;
        const root = scope || DOC;
        const selector = [
            '[data-i18n-key]', '[data-i18n-zh]', '[data-i18n-html-zh]',
            '[data-i18n-placeholder-zh]', '[data-i18n-title-zh]', '[data-i18n-aria-label-zh]',
        ].join(',');
        if (root !== DOC && root.matches && root.matches(selector)) updateElement(root, language);
        if (root.querySelectorAll) root.querySelectorAll(selector).forEach(function (el) { updateElement(el, language); });
        const title = DOC.querySelector && DOC.querySelector('title');
        if (title && (title.getAttribute('data-i18n-title-zh') || title.getAttribute('data-i18n-key'))) {
            updateElement(title, language);
        }
    }

    SCOPE.I18n = {
        LANGUAGES: LANGUAGES,
        SUPPORTED: SUPPORTED,
        FALLBACK: FALLBACK,
        ready: ready,
        normalize: normalize,
        isSupported: isSupported,
        detect: detect,
        registerResources: registerResources,
        loadResources: loadResources,
        setLanguage: setLanguage,
        current: current,
        isEnglish: isEnglish,
        localeTag: localeTag,
        t: t,
        applyI18n: applyI18n,
    };
})();
