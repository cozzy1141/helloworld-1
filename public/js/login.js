const messageBox = document.getElementById('message-box');
const authTitle = document.getElementById('auth-title');
const authSubtitle = document.getElementById('auth-subtitle');
// Brand name handling: fetch from /config and only update UI after we know if env is set.
// No immediate default to avoid flash of 'NewAPI Lite' before server is checked.
let BRAND;
let authMode = 'login';

function getAuthLangKey() {
    return (typeof getCurrentLanguage === 'function' && getCurrentLanguage() === 'en') ? 'En' : 'Zh';
}

function updateAuthCopy(mode) {
    const langKey = getAuthLangKey();
    if (authTitle) {
        const key = `${mode}${langKey}`;
        authTitle.textContent = authTitle.dataset[key] || authTitle.textContent;
    }
    if (authSubtitle) {
        const key = `${mode}${langKey}`;
        const base = authSubtitle.dataset[key] || '';
        authSubtitle.textContent = BRAND && base ? `${BRAND} · ${base}` : base;
    }
}

function getAuthLabel(mode) {
    const langKey = getAuthLangKey();
    if (authTitle) {
        const key = `${mode}${langKey}`;
        const label = authTitle.dataset[key];
        if (label) return label;
    }
    if (mode === 'twofa') return t('Two-factor verification');
    return mode === 'register' ? t('注册') : t('登录');
}

function updateDocumentTitle() {
    if (!BRAND) return;
    const suffix = getAuthLabel(authMode);
    document.title = `${BRAND} - ${suffix}`;
}

function isRegisterPath() {
    const path = window.location.pathname.replace(/\/+$/, '');
    return path.endsWith('/register') || path.endsWith('/register.html');
}

function shouldStartInRegisterMode() {
    const params = new URLSearchParams(window.location.search);
    return params.get('mode') === 'register' || isRegisterPath();
}

async function loadBrand() {
    try {
        const res = await fetch('/config');
        const json = await res.json();
        if (json && json.apiName) {
            BRAND = json.apiName;
        } else if (json && json.defaultName) {
            // Only use default when server indicates no API_NAME is set
            BRAND = json.defaultName;
        }
    } catch (e) {
        // If fetch fails, do not set BRAND so UI stays neutral.
        BRAND = undefined;
    }
    // Update UI only after we resolved BRAND (or lack of it)
    if (BRAND) {
        updateDocumentTitle();
        updateAuthCopy(authMode);
    }
}
loadBrand();
updateAuthCopy(authMode);

const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const twofaForm = document.getElementById('twofaForm');
const twofaCodeInput = document.getElementById('twofa-code');
const twofaBackLink = document.getElementById('twofa-back');
const toggleRegisterLink = document.getElementById('toggleRegister');
const toggleLoginLink = document.getElementById('toggleLogin');
const githubLoginBtn = document.getElementById('github-login-btn');
const loginActions = document.getElementById('loginActions');
const registerActions = document.getElementById('registerActions');

const EYE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';

function setAuthMode(mode) {
    if (mode !== 'login' && mode !== 'register' && mode !== 'twofa') return;
    authMode = mode;

    if (loginForm && registerForm && twofaForm) {
        loginForm.classList.toggle('active', mode === 'login');
        registerForm.classList.toggle('active', mode === 'register');
        twofaForm.classList.toggle('active', mode === 'twofa');
    } else if (loginForm && registerForm) {
        if (mode === 'register') {
            loginForm.classList.remove('active');
            registerForm.classList.add('active');
        } else {
            registerForm.classList.remove('active');
            loginForm.classList.add('active');
        }
    }

    if (document.body) document.body.dataset.authMode = mode;

    updateAuthCopy(authMode);
    updateDocumentTitle();

    if (loginActions) loginActions.classList.toggle('is-hidden', mode === 'register');
    if (registerActions) registerActions.classList.toggle('is-hidden', mode !== 'register');

    clearMessage();
}

// Password toggle functionality
document.querySelectorAll('.password-toggle').forEach(btn => {
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        const targetId = btn.dataset.target;
        const input = document.getElementById(targetId);
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        btn.innerHTML = isPassword ? EYE_OFF_SVG : EYE_SVG;
    });
});

// Toggle between login and register forms
if (toggleRegisterLink) {
    toggleRegisterLink.addEventListener('click', (e) => {
        e.preventDefault();
        setAuthMode('register');
    });
}

if (toggleLoginLink) {
    toggleLoginLink.addEventListener('click', (e) => {
        e.preventDefault();
        setAuthMode('login');
    });
}

if (githubLoginBtn) {
    githubLoginBtn.addEventListener('click', handleGitHubLogin);
}

if (shouldStartInRegisterMode()) {
    setAuthMode('register');
} else {
    setAuthMode('login');
}

// Check for referral code in URL - Moved after event listeners are attached
function checkAffCode() {
    const urlParams = new URLSearchParams(window.location.search);
    const affCode = urlParams.get('aff') || urlParams.get('aff_code');
    if (affCode) {
        // Persist aff code for OAuth flow even if user navigates or refreshes
        localStorage.setItem('aff', affCode);
        const affInput = document.getElementById('reg-aff-code');
        if (affInput) {
            affInput.value = affCode;
        }
        // Switch to register view automatically if aff code is present
        setAuthMode('register');
    }
}
checkAffCode();

// 登录第二因子：密码通过后后端只返回短期 challenge，需再用 TOTP 或恢复码
// 换 cookie（POST /api/user/login/2fa）。
let pendingTwoFA = null;

function finishLogin(data) {
    if (data && data.id) localStorage.setItem('userId', data.id);
    window.location.href = 'dashboard.html';
}

function startTwoFA(data) {
    pendingTwoFA = {
        challenge: String(data.challenge || ''),
        flowToken: String(data.flow_token || ''),
    };
    if (loginForm) loginForm.reset();
    setAuthMode('twofa');
    if (twofaCodeInput) {
        twofaCodeInput.value = '';
        twofaCodeInput.focus();
    }
}

// Login handler
loginForm.addEventListener('submit', async function(e) {
    e.preventDefault();
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;

    try {
        const res = await fetch('/api/user/login', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({ username, password })
        });

        const json = await res.json();

        if (json.success && json.data && json.data.twofa_required) {
            startTwoFA(json.data);
        } else if (json.success && json.data) {
            finishLogin(json.data);
        } else {
            showMessage(json.message || '登录失败', 'error');
        }
    } catch (e) {
        console.error('Login error:', e);
        showMessage('网络错误，请稍后重试', 'error');
    }
});

// 第二因子提交：验证码或恢复码 -> cookie
twofaForm.addEventListener('submit', async function(e) {
    e.preventDefault();
    if (!pendingTwoFA || !pendingTwoFA.challenge) {
        setAuthMode('login');
        showMessage(t('Your verification request expired. Please sign in again.'), 'error');
        return;
    }
    const code = String(twofaCodeInput.value || '').trim();
    if (!code) {
        showMessage(t('Please enter the code'), 'error');
        return;
    }
    const btn = twofaForm.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/user/login/2fa', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({ challenge: pendingTwoFA.challenge, code })
        });
        const json = await res.json();
        if (json.success && json.data) {
            pendingTwoFA = null;
            finishLogin(json.data);
            return;
        }
        showMessage(json.message || t('Verification failed'), 'error');
        if (twofaCodeInput) {
            twofaCodeInput.value = '';
            twofaCodeInput.focus();
        }
    } catch (err) {
        console.error('Two-factor error:', err);
        showMessage(t('网络错误，请稍后重试'), 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
});

if (twofaBackLink) {
    twofaBackLink.addEventListener('click', function(e) {
        e.preventDefault();
        pendingTwoFA = null;
        setAuthMode('login');
    });
}

// 验证码发送逻辑
let sendCodeCountdown = 0;
const sendCodeBtn = document.getElementById('send-code-btn');

sendCodeBtn.addEventListener('click', async function() {
    if (sendCodeCountdown > 0) return;

    const email = document.getElementById('reg-email').value.trim();

    if (!email) {
        showMessage('请先输入邮箱地址', 'error');
        return;
    }

    if (!isValidEmail(email)) {
        showMessage('邮箱格式不正确', 'error');
        return;
    }

    // 禁用按钮并显示加载状态
    sendCodeBtn.disabled = true;
    sendCodeBtn.textContent = t('发送中...');

    try {
        const result = await sendEmailVerification(email);

        if (result.success) {
            showMessage('验证码已发送，请查收邮箱', 'success');

            // 开始倒计时
            sendCodeCountdown = 60;
            const countdownInterval = setInterval(() => {
                sendCodeCountdown--;
                sendCodeBtn.textContent = t(`${sendCodeCountdown}秒后重试`);

                if (sendCodeCountdown <= 0) {
                    clearInterval(countdownInterval);
                    sendCodeBtn.disabled = false;
                    sendCodeBtn.textContent = t('发送验证码');
                }
            }, 1000);
        } else {
            showMessage(result.message || '发送验证码失败', 'error');
            sendCodeBtn.disabled = false;
            sendCodeBtn.textContent = t('发送验证码');
        }
    } catch (e) {
        console.error('Send verification code error:', e);
        showMessage('网络错误，请稍后重试', 'error');
        sendCodeBtn.disabled = false;
        sendCodeBtn.textContent = t('发送验证码');
    }
});

// Register handler
registerForm.addEventListener('submit', async function(e) {
    e.preventDefault();

    const username = document.getElementById('reg-username').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const verificationCode = document.getElementById('reg-verification-code').value.trim();
    const password = document.getElementById('reg-password').value;
    const passwordConfirm = document.getElementById('reg-password-confirm').value;
    const affCode = document.getElementById('reg-aff-code').value.trim();

    // Validation
    if (username.length < 3 || username.length > 20) {
        showMessage('用户名长度必须在3-20字符之间', 'error');
        return;
    }

    if (password.length < 8 || password.length > 20) {
        showMessage('密码长度必须在8-20字符之间', 'error');
        return;
    }

    if (password !== passwordConfirm) {
        showMessage('两次输入的密码不一致', 'error');
        return;
    }

    if (email && !isValidEmail(email)) {
        showMessage('邮箱格式不正确', 'error');
        return;
    }

    try {
        const requestBody = {
            username,
            password,
            password2: password
        };

        if (email) {
            requestBody.email = email;
        }

        if (verificationCode) {
            requestBody.verification_code = verificationCode;
        }

        if (affCode) {
            requestBody.aff_code = affCode;
        }

        const res = await fetch('/api/user/register', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify(requestBody)
        });

        const json = await res.json();

        if (json.success) {
            // Remove aff code from localStorage on successful registration
            localStorage.removeItem('aff');

            showMessage('注册成功！正在为您登录...', 'success');
            // Auto-login after registration
            setTimeout(() => {
                const autoLoginRes = fetch('/api/user/login', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    credentials: 'include',
                    body: JSON.stringify({ username, password })
                }).then(r => r.json()).then(data => {
                    if (data.success && data.data) {
                        localStorage.setItem('userId', data.data.id);
                        window.location.href = 'dashboard.html';
                    }
                });
            }, 1500);
        } else {
            showMessage(json.message || '注册失败，请重试', 'error');
        }
    } catch (e) {
        console.error('Register error:', e);
        showMessage('网络错误，请稍后重试', 'error');
    }
});

function showMessage(msg, type) {
    messageBox.textContent = t(msg);
    messageBox.className = '';
    if (type === 'error') messageBox.classList.add('error');
    if (type === 'success') messageBox.classList.add('success');
}

function clearMessage() {
    messageBox.textContent = '';
    messageBox.className = '';
}

function isValidEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
}

document.addEventListener('languageChanged', () => {
    updateAuthCopy(authMode);
    updateDocumentTitle();
    if (sendCodeCountdown > 0) {
        sendCodeBtn.textContent = t(`${sendCodeCountdown}秒后重试`);
    } else {
        sendCodeBtn.textContent = t('发送验证码');
    }
});

// GitHub OAuth 登录处理 - 添加防抖、重试和会话清理机制
let isGitHubLoginInProgress = false;

async function handleGitHubLogin() {
    // 防抖：防止重复点击
    if (isGitHubLoginInProgress) {
        console.log('[OAuth] 登录正在进行中，请勿重复点击');
        return;
    }

    isGitHubLoginInProgress = true;

    try {
        // 0. 清除现有会话，确保是全新登录而非绑定操作
        console.log('[OAuth] 步骤 1: 清除本地会话标识');
        await clearSessionForOAuth();

        // 1. 获取 GitHub Client ID（从配置端点）
        console.log('[OAuth] 步骤 2: 获取 GitHub Client ID');
        const configRes = await fetch('/config');
        const config = await configRes.json();

        if (!config.githubClientId) {
            showMessage('GitHub 登录功能未启用', 'error');
            return;
        }

        // 2. 获取 state 参数（带重试）
        console.log('[OAuth] 步骤 3: 获取 OAuth state');
        // 获取推荐码：优先级为 输入框 > URL参数 > localStorage
        const affInput = document.getElementById('reg-aff-code');
        const urlParams = new URLSearchParams(window.location.search);
        const aff = (affInput && affInput.value) || urlParams.get('aff') || urlParams.get('aff_code') || localStorage.getItem('aff') || '';
        console.log('[OAuth] 请求新的 state', aff ? `with aff: ${aff}` : '');
        const state = await fetchOAuthStateWithRetry(aff);

        if (!state) {
            showMessage('请求过于频繁，请稍后再试', 'error');
            return;
        }

        // 3. 构建 GitHub 授权 URL
        const redirectUri = `${window.location.origin}/oauth/callback`;
        sessionStorage.setItem('githubOauthRedirectUri', redirectUri);
        const githubAuthUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(config.githubClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}&scope=user:email`;
        console.log('[OAuth] 步骤 4: 跳转到 GitHub 授权页面');

        // 4. 跳转到 GitHub 授权页面
        window.location.href = githubAuthUrl;

    } catch (err) {
        console.error('[OAuth] 错误:', err);
        showMessage('启动 GitHub 登录失败', 'error');
    } finally {
        // 延迟重置标志，防止跳转前被重置
        setTimeout(() => {
            isGitHubLoginInProgress = false;
        }, 1000);
    }
}

// 清除会话标识，确保 OAuth 登录而非绑定
async function clearSessionForOAuth() {
    try {
        // 1. 清除 localStorage
        localStorage.removeItem('userId');
        console.log('[Session] 已清除 localStorage');
        // 2. 调用后端登出 API，避免仍处于登录态而触发绑定流程
        try {
            const logoutRes = await fetch('/api/user/logout', {
                method: 'GET',
                credentials: 'include',
                headers: {
                    'Cache-Control': 'no-cache'
                }
            });

            if (logoutRes.ok) {
                console.log('[Session] 后端会话已清除');
            } else if (logoutRes.status !== 404) {
                console.warn('[Session] 登出请求未成功，状态码:', logoutRes.status);
            }
        } catch (err) {
            console.warn('[Session] 登出请求异常:', err);
        }
    } catch (err) {
        console.error('[Session] 清除会话时发生错误:', err);
        // 即使失败也继续，让用户尝试登录
    }
}

// 带重试机制的 OAuth state 获取函数
async function fetchOAuthStateWithRetry(aff = '', maxRetries = 2, delayMs = 2000) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const url = aff ? `/api/oauth/state?aff=${encodeURIComponent(aff)}` : '/api/oauth/state';
            const stateRes = await fetch(url, {
                method: 'GET',
                credentials: 'include'
            });

            // 处理 429 错误
            if (stateRes.status === 429) {
                console.warn(`OAuth state 请求被限流 (429)，尝试 ${attempt + 1}/${maxRetries + 1}`);

                if (attempt < maxRetries) {
                    // 等待后重试
                    await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)));
                    continue;
                } else {
                    // 最后一次尝试失败
                    console.error('OAuth state 请求失败：请求过于频繁');
                    return null;
                }
            }

            const stateData = await stateRes.json();

            if (!stateData.success || !stateData.data) {
                console.error('OAuth state 响应无效:', stateData);
                return null;
            }

            return stateData.data;

        } catch (err) {
            console.error(`OAuth state 请求异常 (尝试 ${attempt + 1}/${maxRetries + 1}):`, err);

            if (attempt < maxRetries) {
                await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)));
            } else {
                return null;
            }
        }
    }

    return null;
}
