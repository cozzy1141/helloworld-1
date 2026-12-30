const brandNameEl = document.getElementById('brand-name');
const taglineEl = document.getElementById('brand-tagline');
const loginLink = document.querySelector('.btn.primary');
const taglineZh = taglineEl?.dataset?.i18nZh || taglineEl.textContent;
const taglineEn = taglineEl?.dataset?.i18nEn || taglineZh;
let currentBrand = brandNameEl.textContent.trim();

function applyAffCode() {
    if (!loginLink) return;
    const params = new URLSearchParams(window.location.search);
    const aff = params.get('aff') || params.get('aff_code');
    if (aff) {
        loginLink.href = `register?aff=${encodeURIComponent(aff)}`;
    }
}

function getLocalizedTagline() {
    if (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') {
        return taglineEn;
    }
    return taglineZh;
}

function updateTagline() {
    if (!taglineEl) return;
    const base = getLocalizedTagline();
    if (currentBrand) {
        taglineEl.textContent = `${currentBrand} · ${base}`;
    } else {
        taglineEl.textContent = base;
    }
}

async function loadBrand() {
    let brand = brandNameEl.textContent.trim();
    try {
        const res = await fetch('/config');
        const json = await res.json();
        if (json && json.apiName) {
            brand = json.apiName;
        } else if (json && json.defaultName) {
            brand = json.defaultName;
        }
    } catch (e) {
        brand = brandNameEl.textContent.trim();
    }

    if (brand) {
        currentBrand = brand;
        brandNameEl.textContent = brand;
        if (typeof translateText === 'function') {
            document.title = `${brand} - ${translateText('首页')}`;
        } else {
            document.title = `${brand} - 首页`;
        }
        updateTagline();
    } else {
        updateTagline();
    }
}

applyAffCode();
loadBrand();

document.addEventListener('languageChanged', () => {
    if (currentBrand && typeof translateText === 'function') {
        document.title = `${currentBrand} - ${translateText('首页')}`;
    }
    updateTagline();
});
