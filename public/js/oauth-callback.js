// 处理 OAuth 回调
(async function() {
    const statusText = document.getElementById('status-text');
    const errorText = document.getElementById('error-text');
    const t = (text) => (typeof translateText === 'function' ? translateText(text) : text);

    try {
        // 从 URL 获取参数
        const urlParams = new URLSearchParams(window.location.search);
        const code = urlParams.get('code');
        const state = urlParams.get('state');
        const error = urlParams.get('error');

        // 检查是否有错误
        if (error) {
            throw new Error('GitHub 授权失败: ' + (urlParams.get('error_description') || error));
        }

        // 检查必需参数
        if (!code || !state) {
            throw new Error('缺少必需的参数');
        }

        statusText.textContent = t('正在验证授权...');

        const storedRedirectUri = sessionStorage.getItem('githubOauthRedirectUri');
        const redirectUri = storedRedirectUri || `${window.location.origin}/oauth/callback`;
        if (storedRedirectUri) {
            sessionStorage.removeItem('githubOauthRedirectUri');
        }

        // 调用后端 API 完成登录
        const redirectParam = redirectUri ? `&redirect_uri=${encodeURIComponent(redirectUri)}` : '';
        const response = await fetch(`/api/oauth/github?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}${redirectParam}`, {
            method: 'GET',
            credentials: 'include'
        });

        const data = await response.json();

        if (!data.success) {
            throw new Error(data.message || '登录失败');
        }

        // 保存用户信息
        if (data.data && data.data.id) {
            // Remove aff code from localStorage on successful OAuth login
            localStorage.removeItem('aff');

            localStorage.setItem('userId', data.data.id);
            statusText.textContent = t('登录成功！正在跳转...');

            // 跳转到控制台
            setTimeout(() => {
                window.location.href = '/dashboard.html';
            }, 500);
        } else {
            throw new Error('未能获取用户信息');
        }

    } catch (err) {
        console.error('OAuth callback error:', err);
        statusText.classList.add('is-hidden');
        errorText.classList.remove('is-hidden');
        errorText.textContent = t(err.message || '登录过程中发生错误');

        // 3秒后返回登录页
        setTimeout(() => {
            window.location.href = '/login.html';
        }, 3000);
    }
})();
