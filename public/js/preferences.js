/* GAP-055 follow-up · language + theme preferences.
 *
 * Language packs live in public/i18n/*.json and are owned by i18n.js (upstream
 * key convention). This file keeps the pre-existing global API
 * (getCurrentLanguage / setLanguage / translateText / getCurrentTheme / setTheme
 * and the `languageChanged` / `themeChanged` events) so no page needs a rewrite.
 */
(function () {
    'use strict';

    const SCOPE = typeof window !== 'undefined' ? window : globalThis;
    const DOC = typeof document !== 'undefined' ? document : null;
    const root = DOC ? DOC.documentElement : null;
    const I18n = SCOPE.I18n;

    const LANG_KEY = 'ui-language';
    const THEME_KEY = 'ui-theme';
    // Upstream uses newapi:theme:v1:mode; accept it for users who carried the
    // preference over from the React build, but keep writing the legacy key too.
    const LEGACY_THEME_KEYS = ['newapi:theme:v1:mode'];
    const THEME_OPTIONS = ['system', 'light', 'dark'];
    const LANG_OPTIONS = ['system'].concat((I18n && I18n.LANGUAGES ? I18n.LANGUAGES : [])
        .map(function (item) { return item.code; }));

    function getStoredValue(key) {
        try { return SCOPE.localStorage ? SCOPE.localStorage.getItem(key) : null; }
        catch (e) { return null; }
    }

    function setStoredValue(key, value) {
        try {
            if (SCOPE.localStorage) {
                if (value === null) SCOPE.localStorage.removeItem(key);
                else SCOPE.localStorage.setItem(key, value);
            }
        } catch (e) { /* storage may be blocked or full; controls still work */ }
    }

    function normalizeLanguagePreference(value) {
        if (value === 'system') return 'system';
        // Legacy values from the original two-language toggle.
        if (value === 'zh') return 'zhCN';
        const code = I18n ? I18n.normalize(value) : (value === 'en' ? 'en' : '');
        return code && LANG_OPTIONS.indexOf(code) >= 0 ? code : 'system';
    }

    function normalizeThemePreference(value) {
        return THEME_OPTIONS.indexOf(value) >= 0 ? value : 'system';
    }

    function detectSystemLanguage() {
        return I18n ? I18n.detect() : 'en';
    }

    function detectSystemTheme() {
        if (!SCOPE.matchMedia) return 'light';
        try {
            return SCOPE.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        } catch (e) { return 'light'; }
    }

    function getLanguagePreference() {
        const stored = getStoredValue(LANG_KEY) || (root && root.getAttribute('data-lang-pref'));
        return normalizeLanguagePreference(stored);
    }

    function getThemePreference() {
        const stored = getStoredValue(THEME_KEY);
        const legacy = LEGACY_THEME_KEYS.map(getStoredValue).filter(Boolean)[0];
        return normalizeThemePreference(stored || legacy || (root && root.getAttribute('data-theme-pref')));
    }

    function getCurrentLanguage() {
        const pref = getLanguagePreference();
        return pref === 'system' ? detectSystemLanguage() : pref;
    }

    function getCurrentTheme() {
        const pref = getThemePreference();
        return pref === 'system' ? detectSystemTheme() : pref;
    }

    function translateText(text, vars) {
        if (text === null || text === undefined || text === '') return '';
        return I18n ? I18n.t(String(text), vars) : String(text);
    }

    function applyI18n(scope) {
        if (I18n) I18n.applyI18n(scope);
    }

    function languageLabel(code) {
        const found = (I18n && I18n.LANGUAGES ? I18n.LANGUAGES : [])
            .filter(function (item) { return item.code === code; })[0];
        return found ? found.label : code;
    }

    function updateControlLabels() {
        if (!DOC) return;
        const langToggle = DOC.querySelector('[data-lang-toggle]');
        const langSelect = DOC.querySelector('[data-lang-select]');
        const themeToggle = DOC.querySelector('[data-theme-toggle]');
        const langPreference = getLanguagePreference();

        if (langSelect) {
            if (!langSelect.options.length) {
                LANG_OPTIONS.forEach(function (code) {
                    const option = DOC.createElement('option');
                    option.value = code;
                    option.textContent = code === 'system'
                        ? (I18n ? I18n.t('System') : 'System') : languageLabel(code);
                    langSelect.appendChild(option);
                });
                langSelect.addEventListener('change', function () { setLanguage(langSelect.value); });
            }
            langSelect.value = langPreference;
            langSelect.setAttribute('aria-label', I18n ? I18n.t('Language') : 'Language');
        }

        if (langToggle) {
            const label = langPreference === 'system'
                ? (I18n ? I18n.t('System') : 'System') : languageLabel(langPreference);
            langToggle.textContent = label;
            langToggle.setAttribute('aria-label', label);
            langToggle.setAttribute('title', label);
            langToggle.dataset.langMode = langPreference;
        }

        if (themeToggle) {
            const pref = getThemePreference();
            const label = I18n ? I18n.t(pref === 'system' ? 'System' : (pref === 'dark' ? 'Dark' : 'Light')) : pref;
            themeToggle.textContent = label;
            themeToggle.dataset.themeMode = pref;
            themeToggle.dataset.themeBadge = pref === 'system' ? label : '';
            themeToggle.setAttribute('aria-label', label);
            themeToggle.setAttribute('title', label);
        }
    }

    function setLanguage(value) {
        const preference = normalizeLanguagePreference(value);
        const resolved = I18n ? I18n.setLanguage(preference === 'system' ? detectSystemLanguage() : preference)
            : (preference === 'system' ? detectSystemLanguage() : preference);
        if (root) {
            root.setAttribute('data-lang', resolved);
            root.setAttribute('lang', I18n ? I18n.localeTag() : (resolved === 'zhCN' ? 'zh-CN' : 'en'));
            root.setAttribute('data-lang-pref', preference);
        }
        setStoredValue(LANG_KEY, preference);
        applyI18n();
        updateControlLabels();
        if (DOC) {
            DOC.dispatchEvent(new CustomEvent('languageChanged', {
                detail: { lang: resolved, preference: preference },
            }));
        }
        return resolved;
    }

    function setTheme(theme) {
        const safePreference = normalizeThemePreference(theme);
        const resolvedTheme = safePreference === 'system' ? detectSystemTheme() : safePreference;
        if (root) {
            root.setAttribute('data-theme', resolvedTheme);
            root.setAttribute('data-theme-pref', safePreference);
        }
        setStoredValue(THEME_KEY, safePreference);
        setStoredValue('newapi:theme:v1:mode', safePreference);
        updateControlLabels();
        if (DOC) {
            DOC.dispatchEvent(new CustomEvent('themeChanged', {
                detail: { theme: resolvedTheme, preference: safePreference },
            }));
        }
        return resolvedTheme;
    }

    function getNextPreference(current, options) {
        const idx = options.indexOf(current);
        return options[(idx + 1) % options.length];
    }

    function bindControls() {
        if (!DOC) return;
        const langToggle = DOC.querySelector('[data-lang-toggle]');
        const themeToggle = DOC.querySelector('[data-theme-toggle]');
        if (langToggle) {
            langToggle.addEventListener('click', function () {
                setLanguage(getNextPreference(getLanguagePreference(), LANG_OPTIONS));
            });
        }
        if (themeToggle) {
            themeToggle.addEventListener('click', function () {
                setTheme(getNextPreference(getThemePreference(), THEME_OPTIONS));
            });
        }
        if (SCOPE.addEventListener) {
            SCOPE.addEventListener('languagechange', function () {
                if (getLanguagePreference() === 'system') setLanguage('system');
            });
        }
        const mediaQuery = SCOPE.matchMedia ? SCOPE.matchMedia('(prefers-color-scheme: dark)') : null;
        if (mediaQuery) {
            const handleThemeChange = function () { if (getThemePreference() === 'system') setTheme('system'); };
            if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', handleThemeChange);
            else if (typeof mediaQuery.addListener === 'function') mediaQuery.addListener(handleThemeChange);
        }
    }

    function init() {
        setTheme(getThemePreference());
        bindControls();
        if (I18n && I18n.loadResources) {
            I18n.loadResources().then(function () {
                setLanguage(getLanguagePreference());
            });
        } else {
            setLanguage(getLanguagePreference());
        }
    }

    SCOPE.getCurrentLanguage = getCurrentLanguage;
    SCOPE.getCurrentTheme = getCurrentTheme;
    SCOPE.setLanguage = setLanguage;
    SCOPE.setTheme = setTheme;
    SCOPE.applyI18n = applyI18n;
    SCOPE.translateText = translateText;
    SCOPE.t = translateText;

    if (!DOC || DOC.readyState !== 'loading') init();
    else DOC.addEventListener('DOMContentLoaded', init);
})();
