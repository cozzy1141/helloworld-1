const messageBox = document.getElementById('message-box');
const submitBtn = document.getElementById('submit-btn');
const resetForm = document.getElementById('resetForm');
const emailInput = document.getElementById('email');

let countdown = 0;
let countdownInterval = null;

// Brand name handling
let BRAND;

function updateBrandTitle() {
    if (!BRAND) return;
    document.title = `${BRAND} - ${t('重置密码')}`;
    const p = document.querySelector('.logo-area p');
    if (p) p.textContent = `${BRAND} · ${t('重置密码')}`;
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

// 邮箱格式验证
function isValidEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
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

// 倒计时功能
function startCountdown() {
    countdown = 60;
    submitBtn.disabled = true;
    submitBtn.textContent = t(`${countdown}秒后重试`);

    countdownInterval = setInterval(() => {
        countdown--;
        submitBtn.textContent = t(`${countdown}秒后重试`);

        if (countdown <= 0) {
            clearInterval(countdownInterval);
            submitBtn.disabled = false;
            submitBtn.textContent = t('发送重置邮件');
        }
    }, 1000);
}

// 表单提交处理
resetForm.addEventListener('submit', async function(e) {
    e.preventDefault();

    const email = emailInput.value.trim();

    // 邮箱格式验证
    if (!email) {
        showMessage('请输入邮箱地址', 'error');
        return;
    }

    if (!isValidEmail(email)) {
        showMessage('邮箱格式不正确', 'error');
        return;
    }

    // 禁用按钮
    submitBtn.disabled = true;
    submitBtn.textContent = t('发送中...');
    clearMessage();

    try {
        // 调用API发送重置邮件
        const result = await sendPasswordResetEmail(email, '');

        if (result.success) {
            showMessage('重置邮件已发送，请查收邮箱！', 'success');
            emailInput.value = '';
            startCountdown();
        } else {
            showMessage(result.message || '发送失败，请重试', 'error');
            submitBtn.disabled = false;
            submitBtn.textContent = t('发送重置邮件');
        }
    } catch (e) {
        console.error('发送重置邮件错误:', e);
        showMessage('网络错误，请稍后重试', 'error');
        submitBtn.disabled = false;
        submitBtn.textContent = t('发送重置邮件');
    }
});

// 清理定时器
window.addEventListener('beforeunload', function() {
    if (countdownInterval) {
        clearInterval(countdownInterval);
    }
});

document.addEventListener('languageChanged', () => {
    updateBrandTitle();
    if (countdown > 0) {
        submitBtn.textContent = t(`${countdown}秒后重试`);
    } else {
        submitBtn.textContent = t('发送重置邮件');
    }
});
