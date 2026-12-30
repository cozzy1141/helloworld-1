// Fetch product name from server; only update UI after we confirm whether API_NAME is set
(async function() {
    let brand;
    try {
        const res = await fetch('/config');
        const json = await res.json();
        if (json && json.apiName) brand = json.apiName;
        else if (json && json.defaultName) brand = json.defaultName;
    } catch (e) {}
    if (brand) {
        const suffix = typeof translateText === 'function' ? translateText('控制台') : '控制台';
        document.title = `${brand} - ${suffix}`;
        const el = document.querySelector('.logo-area h1');
        if (el) el.textContent = brand;
    }
})();

document.addEventListener('languageChanged', () => {
    const brand = document.querySelector('.logo-area h1')?.textContent?.trim();
    if (brand && typeof translateText === 'function') {
        document.title = `${brand} - ${translateText('控制台')}`;
    }
});

function handleDashboardAction(action, target) {
    switch (action) {
        case 'toggle-sidebar':
            toggleSidebar();
            break;
        case 'close-token-modal':
            closeTokenModal();
            break;
        case 'submit-token-form':
            submitTokenForm();
            break;
        case 'open-token-modal':
            openTokenModal();
            break;
        case 'close-topup-modal':
            closeTopupModal();
            break;
        case 'submit-topup-form':
            submitTopupForm();
            break;
        case 'open-topup-modal':
            openTopupModal();
            break;
        case 'show-topup-history':
            showTopupHistory();
            break;
        case 'do-checkin':
            handleCheckin();
            break;
        case 'close-confirm-modal':
            closeConfirmModal();
            break;
        case 'logout':
            logout();
            break;
        case 'log-prev':
            changeLogPage(-1);
            break;
        case 'log-next':
            changeLogPage(1);
            break;
        case 'log-export':
            exportLogs();
            break;
        case 'mj-refresh':
            if (typeof resetMjPage === 'function') resetMjPage();
            break;
        case 'mj-prev':
            if (typeof changeMjPage === 'function') changeMjPage(-1);
            break;
        case 'mj-next':
            if (typeof changeMjPage === 'function') changeMjPage(1);
            break;
        case 'topup-prev':
            prevTopupPage();
            break;
        case 'topup-next':
            nextTopupPage();
            break;
        case 'aff-transfer':
            handleAffTransfer();
            break;
        case 'copy-aff-link':
            copyAffLink();
            break;
        case 'copy-aff-code':
            copyAffCode();
            break;
        case 'reset-password-form':
            resetPasswordForm();
            break;
        case 'copy-model':
            if (target.dataset.model) {
                copyModelName(target.dataset.model);
            }
            break;
        case 'copy-key':
            if (target.dataset.key) {
                copyKey(target.dataset.key);
            }
            break;
        case 'delete-token': {
            const tokenId = parseInt(target.dataset.tokenId, 10);
            if (!Number.isNaN(tokenId)) {
                confirmDeleteToken(tokenId, target);
            }
            break;
        }
        default:
            break;
    }
}

document.addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
        handleDashboardAction(actionEl.dataset.action, actionEl);
        return;
    }

    const navEl = event.target.closest('[data-nav]');
    if (navEl) {
        const tabId = navEl.dataset.nav;
        if (typeof navigateTo === 'function') {
            navigateTo(tabId);
        } else if (typeof switchTab === 'function') {
            switchTab(tabId);
        }
        return;
    }

    const tabEl = event.target.closest('[data-tab]');
    if (tabEl) {
        switchTopupTab(tabEl.dataset.tab);
        return;
    }

    const amountEl = event.target.closest('[data-amount]');
    if (amountEl) {
        const amount = parseInt(amountEl.dataset.amount, 10);
        if (!Number.isNaN(amount)) {
            selectTopupAmount(amount);
        }
        return;
    }

    const methodEl = event.target.closest('.topup-method-btn');
    if (methodEl && methodEl.dataset.method) {
        selectPaymentMethod(methodEl.dataset.method, methodEl);
    }
});

// ===== 每日签到 UI (iteration 5) =====
let checkinEnabled = false;

// 读取 /config 决定是否展示签到卡片，并刷新状态文案
async function refreshCheckinCard() {
    try {
        let enabled = checkinEnabled;
        if (!enabled) {
            const cfg = await (await fetch('/config')).json();
            enabled = !!(cfg && cfg.checkinEnabled);
            checkinEnabled = enabled;
        }
        const card = document.getElementById('checkin-card');
        if (!card) return;
        if (!enabled) { card.classList.add('is-hidden'); return; }
        card.classList.remove('is-hidden');
        const st = typeof getCheckinStatus === 'function' ? await getCheckinStatus() : null;
        const btn = document.getElementById('checkin-btn');
        const desc = document.getElementById('checkin-desc');
        if (st && st.checked_in_today) {
            if (btn) {
                btn.disabled = true;
                btn.textContent = (typeof translateText === 'function' && typeof isEnglish === 'function' && isEnglish())
                    ? 'Checked in' : '今日已签到';
            }
            if (desc && st.stats) {
                const n = st.stats.total_checkins || 0;
                desc.textContent = (typeof isEnglish === 'function' && isEnglish())
                    ? `Total ${n} check-ins` : `累计签到 ${n} 天`;
            }
        } else if (btn) {
            btn.disabled = false;
        }
    } catch (e) {
        console.error('[Checkin] 刷新卡片失败:', e);
    }
}

// 执行签到：调用 API、提示奖励、刷新余额与卡片
async function handleCheckin() {
    if (typeof showToast !== 'function') return;
    const res = await doCheckin();
    if (res && res.success) {
        const award = (res.data && res.data.quota_awarded) || 0;
        const usd = (award / 500000).toFixed(3);
        showToast((typeof isEnglish === 'function' && isEnglish())
            ? `Checked in! +${usd} USD credits`
            : `签到成功，获得 ${usd} 美元额度`, 'success');
        if (typeof loadUserSelf === 'function') loadUserSelf();
        refreshCheckinCard();
    } else {
        showToast((res && res.message) || '签到失败', 'error');
    }
}

// Load settings page
(async function() {
    try {
        const res = await fetch('pages/settings.html');
        const html = await res.text();
        const placeholder = document.getElementById('settings-page-placeholder');
        if (placeholder) {
            placeholder.innerHTML = html;
            if (typeof applyI18n === 'function') {
                applyI18n(placeholder);
            }
        }
    } catch (e) {
        console.error('Failed to load settings page:', e);
    }
})();
