const messageBox = document.getElementById('message-box');
const confirmBtn = document.getElementById('confirm-btn');
const emailDisplay = document.getElementById('email-display');
const loadingText = document.getElementById('loading-text');
const resultBox = document.getElementById('result-box');
const passwordDisplay = document.getElementById('password-display');
const loginBtn = document.getElementById('login-btn');
const initialView = document.getElementById('initial-view');

let email = '';
let token = '';
let invalidLink = false;

// Brand name handling
let BRAND;

function updateBrandTitle() {
    if (!BRAND) return;
    document.title = `${BRAND} - ${t('确认重置密码')}`;
}
async function loadBrand() {
    try {
        const res = await fetch('/config');
        const json = await res.json();
        if (json && json.apiName) {
            BRAND = json.apiName;
        } else if (json && json.defaultName) {
            BRAND = json.defaultName;
        }
    } catch (e) {
        BRAND = undefined;
    }
    if (BRAND) {
        updateBrandTitle();
    }
}
loadBrand();

// 从URL提取参数
function extractParams() {
    const params = new URLSearchParams(window.location.search);
    email = params.get('email') || '';
    token = params.get('token') || '';

    if (!email || !token) {
        showMessage('无效的重置链接，请重新发起密码重置请求', 'error');
        confirmBtn.disabled = true;
        invalidLink = true;
        emailDisplay.textContent = t('无效链接');
        return false;
    }

    emailDisplay.textContent = email;
    return true;
}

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

// 重置密码API调用（本地定义）
async function resetPassword(email, token) {
    try {
        const res = await fetch('/api/user/reset', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({ email, token })
        });
        const json = await res.json();
        return json;
    } catch (e) {
        console.error('重置密码失败:', e);
        return { success: false, message: '网络错误，请稍后重试' };
    }
}

// 复制到剪贴板
async function copyToClipboard(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (err) {
        console.error('复制失败:', err);
        // 降级方案
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        try {
            document.execCommand('copy');
            document.body.removeChild(textarea);
            return true;
        } catch (e) {
            console.error('降级复制也失败:', e);
            document.body.removeChild(textarea);
            return false;
        }
    }
}

// 确认重置处理
confirmBtn.addEventListener('click', async function() {
    if (!email || !token) {
        showMessage('无效的重置链接', 'error');
        return;
    }

    confirmBtn.disabled = true;
    confirmBtn.textContent = t('处理中...');
    loadingText.classList.remove('is-hidden');
    clearMessage();

    try {
        const result = await resetPassword(email, token);

        if (result.success && result.data) {
            const newPassword = result.data;

            // 复制到剪贴板
            await copyToClipboard(newPassword);

            // 显示结果
            passwordDisplay.textContent = newPassword;
            resultBox.classList.add('show');
            initialView.style.display = 'none';
            loginBtn.classList.remove('is-hidden');

            showMessage('', 'success');
        } else {
            showMessage(result.message || '重置失败，请重试', 'error');
            confirmBtn.disabled = false;
            confirmBtn.textContent = t('确认重置密码');
            loadingText.classList.add('is-hidden');
        }
    } catch (e) {
        console.error('重置密码错误:', e);
        showMessage('网络错误，请稍后重试', 'error');
        confirmBtn.disabled = false;
        confirmBtn.textContent = t('确认重置密码');
        loadingText.classList.add('is-hidden');
    }
});

loginBtn.addEventListener('click', () => {
    window.location.href = 'login.html';
});

// 初始化：提取URL参数
extractParams();

document.addEventListener('languageChanged', () => {
    updateBrandTitle();
    if (!confirmBtn.disabled) {
        confirmBtn.textContent = t('确认重置密码');
    }
    if (invalidLink) {
        emailDisplay.textContent = t('无效链接');
    }
});
