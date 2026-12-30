// 主应用逻辑

// 分页状态
let currentLogPage = 1;
const PAGE_SIZE = 10;
let logTotalPages = 1;
let allLogs = []; // 存储所有日志数据

// 应用初始化
document.addEventListener('DOMContentLoaded', () => {
    if (!currentUserId) {
        window.location.href = 'login.html';
        return;
    }
    
    // 初始化路由
    initRouter();
    
    // 加载用户信息
    loadUserSelf();
    
    // 预加载模型
    loadModels();
    
    // 初始化设置页面表单
    setTimeout(initSettingsPage, 500);
});

// ===== 个人设置页面相关 =====

// 初始化设置页面
function initSettingsPage() {
    const form = document.getElementById('change-password-form');
    if (form) {
        form.addEventListener('submit', handlePasswordChange);
    }
}

// 加载个人设置页面
function loadSettings() {
    loadSettingsUserInfo();
}

// 加载用户信息到设置页面
async function loadSettingsUserInfo() {
    try {
        const res = await fetchWithAuth('/api/user/self');
        const json = await res.json();
        
        if (json.success && json.data) {
            const user = json.data;
            const usernameEl = document.getElementById('settings-username');
            const displaynameEl = document.getElementById('settings-displayname');
            
            if (usernameEl) usernameEl.textContent = user.username || '--';
            if (displaynameEl) displaynameEl.textContent = user.display_name || user.username || '--';
        }
    } catch (e) {
        console.error('加载用户信息失败:', e);
    }
}

// 处理密码修改
async function handlePasswordChange(e) {
    e.preventDefault();
    
    const currentPassword = document.getElementById('current-password').value;
    const newPassword = document.getElementById('new-password').value;
    const confirmPassword = document.getElementById('confirm-password').value;
    
    // 前端验证
    if (!currentPassword || !newPassword || !confirmPassword) {
        showToast('请填写所有必填项', 'error');
        return;
    }
    
    if (newPassword.length < 8 || newPassword.length > 20) {
        showToast('新密码长度必须为8-20个字符', 'error');
        return;
    }
    
    if (newPassword === currentPassword) {
        showToast('新密码不能与原密码相同', 'error');
        return;
    }
    
    if (newPassword !== confirmPassword) {
        showToast('两次输入的新密码不一致', 'error');
        return;
    }
    
    // 提交
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const originalText = submitBtn.textContent;
    submitBtn.disabled = true;
        submitBtn.textContent = t('处理中...');
    
    try {
        const result = await changePassword(currentPassword, newPassword);
        
        if (result.success) {
            showToast('密码修改成功！即将退出，请使用新密码重新登录', 'success', 3000);
            resetPasswordForm();
            
            // 3秒后自动登出
            setTimeout(() => {
                logout();
            }, 3000);
        } else {
            showToast(result.message || '修改密码失败', 'error');
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
        }
    } catch (e) {
        console.error('修改密码错误:', e);
        showToast('网络错误，请稍后重试', 'error');
        submitBtn.disabled = false;
        submitBtn.textContent = originalText;
    }
}

// 重置密码表单
function resetPasswordForm() {
    const form = document.getElementById('change-password-form');
    if (form) {
        form.reset();
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) {
            submitBtn.disabled = false;
        submitBtn.textContent = t('修改密码');
        }
    }
}
